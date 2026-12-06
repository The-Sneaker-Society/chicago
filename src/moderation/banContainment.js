import path from "path";
import { contractRepository } from "../contracts/contract.repository.js";
import { chatRepository } from "../chat/chat.repository.js";
import { memberRepository } from "../members/member.repository.js";
import { userRepository } from "../users/user.repository.js";
import { expireCheckoutSession } from "../stripe/stripe.service.js";
import { sendEmail } from "../utils/sendEmail.js";
import {
  contractStatus,
  contractEvent,
  payoutStatus,
  changeOrderStatus,
} from "../contracts/contract.constants.js";

const SUPPORT_EMAIL = () =>
  process.env.EMAIL_FROM || "support@thesneakersociety.com";

const ORDER_CANCELED_TEMPLATE = path.resolve(
  __dirname,
  "../emails/order_canceled_neutral.html"
);

const NEUTRAL_ORDER_CANCELED_SUBJECT =
  "Your Sneaker Society order has been canceled";

const UNPAID_STATUSES = new Set([
  contractStatus.pendingReview,
  contractStatus.priceProposed,
  contractStatus.awaitingPayment,
]);

const TERMINAL_STATUSES = new Set([
  contractStatus.completed,
  contractStatus.canceled,
]);

const toMessagePayload = (msg) => ({
  id: msg._id,
  chatId: msg.chatId,
  senderId: msg.senderId,
  content: msg.content,
  senderType: msg.senderType,
  type: msg.type,
  metadata: msg.metadata,
  createdAt: msg.createdAt,
});

const updateChangeOrderMessageStatus = async (co, chatId, newStatus, publish) => {
  try {
    let updatedMsg = null;
    if (
      co?.messageId &&
      typeof chatRepository.updateMessageStatusById === "function"
    ) {
      updatedMsg = await chatRepository.updateMessageStatusById(
        co.messageId,
        newStatus
      );
    } else if (
      co?.stripeCheckoutSessionId &&
      typeof chatRepository.updateMessageStatusByCheckoutSessionId === "function"
    ) {
      updatedMsg = await chatRepository.updateMessageStatusByCheckoutSessionId(
        co.stripeCheckoutSessionId,
        newStatus
      );
    }
    if (updatedMsg && publish) {
      const targetChatId = updatedMsg.chatId || chatId;
      publish(`MESSAGE_UPDATED ${targetChatId}`, {
        messageUpdated: toMessagePayload(updatedMsg),
      });
    }
  } catch (err) {
    // Best-effort chat sync — never block containment sweep.
  }
};

/**
 * Post-ban contract containment sweep.
 *
 * One-directional: imports ONLY repositories, stripe.service, sendEmail, and
 * contract.constants — NEVER contract.service (no circular dependency).
 *
 * 1. Auto-cancels unpaid contracts (PENDING_REVIEW, PRICE_PROPOSED,
 *    AWAITING_PAYMENT) atomically, expires all active checkout sessions and
 *    pending chat proposals, and sends a neutral cancellation email to the
 *    innocent counterparty.
 * 2. Cancels PENDING supplemental change orders on all non-terminal contracts,
 *    expiring their Stripe Checkout sessions and updating chat proposal cards.
 * 3. Freezes DELIVERED_TO_USER pending payouts when a member is banned so the
 *    72h auto-payout cron cannot auto-release funds.
 */
export const sweepContractsOnBan = async ({
  partyId,
  partyRole,
  adminActor,
  publish = null,
} = {}) => {
  const result = {
    canceledContracts: [],
    canceledChangeOrders: [],
    frozenPayouts: [],
  };
  if (!partyId) return result;

  const contracts =
    typeof contractRepository.findForParty === "function"
      ? (await contractRepository.findForParty(partyId)) || []
      : [];

  const actor = adminActor || "admin";
  const isMemberBan = partyRole === "member";

  for (const c of contracts) {
    if (!c || !c._id) continue;

    try {
    // 1. Auto-cancel unpaid contracts atomically.
    if (UNPAID_STATUSES.has(c.status)) {
      const now = new Date();
      const updated = await contractRepository.updateIfStatus(c._id, c.status, {
        status: contractStatus.canceled,
        $push: {
          timeline: {
            event: contractEvent.contractCanceled,
            date: now,
            actor,
            reason: "Auto-canceled due to account suspension",
          },
        },
      });

      if (updated) {
        result.canceledContracts.push(String(c._id));
        const expiredSessionIds = new Set();

        for (const sessionId of c.activeCheckoutSessionIds || []) {
          if (!sessionId || expiredSessionIds.has(sessionId)) continue;
          expiredSessionIds.add(sessionId);
          try {
            await expireCheckoutSession(sessionId);
          } catch (e) {
            // Session may already be expired or paid
          }
        }

        if (c.chatId && typeof chatRepository.findPendingProposals === "function") {
          const pendingProposals =
            (await chatRepository.findPendingProposals(c.chatId)) || [];
          for (const proposal of pendingProposals) {
            proposal.metadata = proposal.metadata || {};
            proposal.metadata.status = "canceled";
            if (typeof chatRepository.saveMessage === "function") {
              await chatRepository.saveMessage(proposal);
            }
            const sid = proposal.metadata?.checkoutSessionId;
            if (sid && !expiredSessionIds.has(sid)) {
              expiredSessionIds.add(sid);
              try {
                await expireCheckoutSession(sid);
              } catch (e) {
                // Session may already be expired or paid
              }
            }
            if (publish) {
              publish(`MESSAGE_UPDATED ${c.chatId}`, {
                messageUpdated: toMessagePayload(proposal),
              });
            }
          }
        }

        // Send neutral cancellation email to the innocent counterparty (fail-safe).
        try {
          const bannedIsMember =
            isMemberBan ||
            (c.memberId && String(c.memberId) === String(partyId));
          const counterparty = bannedIsMember
            ? c.clientId
              ? await userRepository.findById(c.clientId)
              : null
            : c.memberId
              ? await memberRepository.findById(c.memberId)
              : null;
          if (counterparty?.email) {
            await sendEmail(
              NEUTRAL_ORDER_CANCELED_SUBJECT,
              counterparty.email,
              {
                firstName: counterparty.firstName || "",
                orderRef: c.orderRef || "",
                supportEmail: SUPPORT_EMAIL(),
              },
              ORDER_CANCELED_TEMPLATE
            );
          }
        } catch (emailErr) {
          console.error(
            `[BAN_SWEEP] failed to send neutral cancellation email for contract ${c._id}:`,
            emailErr?.message || emailErr
          );
        }
      }
      continue;
    }

    if (TERMINAL_STATUSES.has(c.status)) {
      continue;
    }

    // 2. Sweep pending change orders on all non-terminal contracts.
    const pendingCos = (c.changeOrders || []).filter(
      (co) => co?.status === changeOrderStatus.pending
    );
    for (const co of pendingCos) {
      const coId = co._id != null ? co._id : co.id;
      const now = new Date();
      const transitioned =
        typeof contractRepository.transitionPendingChangeOrder === "function"
          ? await contractRepository.transitionPendingChangeOrder(
              c._id,
              coId,
              changeOrderStatus.canceled,
              {
                respondedAt: now,
                timelineEntry: {
                  event: contractEvent.changeOrderCanceled,
                  date: now,
                  actor,
                  reason: "Auto-canceled due to account suspension",
                },
              }
            )
          : null;
      if (transitioned) {
        result.canceledChangeOrders.push(String(coId));
        if (co.stripeCheckoutSessionId) {
          try {
            await expireCheckoutSession(co.stripeCheckoutSessionId);
          } catch (e) {
            // Session may already be expired or paid
          }
        }
        await updateChangeOrderMessageStatus(co, c.chatId, "canceled", publish);
      }
    }

    // 3. Freeze DELIVERED_TO_USER pending payouts when a member is banned.
    if (
      isMemberBan &&
      c.status === contractStatus.deliveredToUser &&
      c.payoutStatus === payoutStatus.pending
    ) {
      const frozen =
        typeof contractRepository.freezePendingPayout === "function"
          ? await contractRepository.freezePendingPayout(c._id)
          : await contractRepository.updateIfStatus(
              c._id,
              contractStatus.deliveredToUser,
              { payoutStatus: payoutStatus.frozen }
            );
      if (frozen) {
        result.frozenPayouts.push(String(c._id));
      }
    }
    } catch (contractErr) {
      console.error(
        `[MODERATION] failed containment sweep for contract ${c._id}:`,
        contractErr?.message || contractErr
      );
    }
  }

  return result;
};
