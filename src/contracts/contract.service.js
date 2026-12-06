import mongoose from "mongoose";
import {
  createPaymentIntent,
  createSupplementalCheckoutSession,
  expireCheckoutSession,
  releasePayoutToMember,
  refundContractPayment,
  getPaymentIntentDetails,
} from "../stripe/stripe.service";
import {
  refundAcrossContractPayments,
  computeContractCapturedCents,
  computeRemainingRefundableCents,
} from "../stripe/refundAcrossContractPayments.js";
import { assertTransition } from "./contract.transitions.js";
// One-directional: moderation.service never imports contract.service.
import { banAccount } from "../moderation/moderation.service.js";
import { moderationErrors } from "../moderation/moderation.constants.js";
import { contractRepository } from "./contract.repository.js";
import { memberRepository } from "../members/member.repository.js";
import { userRepository } from "../users/user.repository.js";
import { chatRepository } from "../chat/chat.repository.js";
import { memberLedgerRepository } from "../member-ledger/member-ledger.repository.js";
import {
  ledgerEntryType,
  ledgerEntryStatus,
  ledgerErrors,
  getMemberDebtCapCents,
} from "../member-ledger/member-ledger.constants.js";
import {
  shippingPreset,
  shippingSpeed,
  shippingFees,
  insuranceConfig,
} from "../shipping/shipping.constants.js";
// One-directional: shipping.service never imports contract.service (no
// cycle), mirroring the existing stripe.service import below.
import { shippingService } from "../shipping/shipping.service.js";
import { shippingRepository } from "../shipping/shipping.repository.js";
import {
  contractStatus,
  payoutStatus,
  contractEvent,
  timelineEvent,
  statusToKey,
  contractErrors,
  platformFee,
  disputableStatuses,
  IN_FLIGHT_WIND_DOWN_STATUSES,
  UNBOXING_MIN_PHOTOS,
  HIGH_VALUE_PHOTO_THRESHOLD,
  PUBLIC_SUSPENSION_REASON,
  changeOrderType,
  changeOrderStatus,
  CHANGE_ORDER_MIN_AMOUNT,
  CHANGE_ORDER_ELIGIBLE_STATUSES,
  outboundLabelStatus,
} from "./contract.constants.js";

// Mongo status value -> camelCase response key, derived so it can never
// drift out of sync with contractStatus.
const STAGE_MAP = statusToKey;

// Human order handle: SS- + 6 unambiguous chars (no 0/O/1/I).
// Retries on collision; unique index backs the guarantee.
const ORDER_REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const ORDER_REF_PREFIX = "SS-";

const randomOrderRef = () => {
  let suffix = "";
  for (let i = 0; i < 6; i += 1) {
    suffix += ORDER_REF_ALPHABET[Math.floor(Math.random() * ORDER_REF_ALPHABET.length)];
  }
  return `${ORDER_REF_PREFIX}${suffix}`;
};

export const generateOrderRef = async () => {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = randomOrderRef();
    const existing = await contractRepository.findByOrderRef(candidate);
    if (!existing) return candidate;
  }
  throw new Error(contractErrors.ORDER_REF_UNAVAILABLE);
};

// Dispute rulings contain money movement that has already happened by the time
// bans run, so a vanished account is logged instead of failing the ruling.
// Everything else (DB errors) still propagates. `reason` is the admin memo and
// stays internal; the account only ever sees PUBLIC_SUSPENSION_REASON.
const applyBan = async (partyId, role, { adminActor, reason, publish } = {}) => {
  try {
    return await banAccount({
      partyId,
      partyRole: role,
      adminActor,
      internalReason: reason,
      publicReason: PUBLIC_SUSPENSION_REASON,
      publish,
    });
  } catch (err) {
    if (err?.message === moderationErrors.ACCOUNT_NOT_FOUND) {
      console.error(`[MODERATION] ban skipped: ${role} ${partyId} not found`);
      return null;
    }
    throw err;
  }
};

const EMPTY_STATUS_COUNTS = Object.fromEntries(
  Object.keys(contractStatus).map((key) => [key, 0])
);

const buildShoeProductName = (shoeDetails) => {
  const brand = shoeDetails?.brand || "";
  const model = shoeDetails?.model || "";
  const shoeLabel = [brand, model].filter(Boolean).join(" ") || "Sneaker";
  return `Sneaker Society - ${shoeLabel}`;
};

// Latest entry for an event by timestamp (ties → later array index). A
// re-flagged contract carries several DISPUTE_OPENED entries; the queue must
// show the open dispute, not the first one ever recorded. Entries without a
// valid date only win if no dated entry exists.
const findLatestTimelineEvent = (timeline = [], eventName) => {
  const events = Array.isArray(eventName) ? eventName : [eventName];
  let best = null;
  let bestTime = -Infinity;
  let lastUndated = null;
  for (const entry of timeline || []) {
    if (!events.includes(entry?.event)) continue;
    const time = entry.date ? new Date(entry.date).getTime() : NaN;
    if (!Number.isFinite(time)) {
      lastUndated = entry;
      continue;
    }
    if (time >= bestTime) {
      best = entry;
      bestTime = time;
    }
  }
  return best || lastUndated;
};

const INTERNAL_DEBT_EVENTS = new Set([
  contractEvent.returnShipmentChargedToMember,
  contractEvent.payoutWithheldForDebt,
  contractEvent.debtWrittenOff,
]);

const INTERNAL_ADMIN_EVENTS = new Set([
  contractEvent.canceledLabelScanned,
]);

const PUBLIC_TIMELINE_NOTES = Object.freeze({
  [contractEvent.disputeOpened]: "Dispute opened for review",
  [contractEvent.disputeResolved]: "Dispute closed",
  [contractEvent.disputeDismissed]: "Dispute dismissed — order resumed",
  [contractEvent.adminRuledForUser]: "Resolved in favor of customer",
  [contractEvent.adminRuledForMember]: "Resolved in favor of restorer",
  [contractEvent.adminRuledInconclusive]: "Resolved with split settlement",
  [contractEvent.returnForRefundApproved]:
    "Return-for-refund approved pending return delivery",
  [contractEvent.returnForRefundDelivered]: "Return shipment delivered",
  [contractEvent.returnForRefundCompleted]: "Return completed and refund issued",
  [contractEvent.chargebackOpened]: "Payment dispute opened with card issuer",
  [contractEvent.chargebackClosed]: "Payment dispute closed with card issuer",
  [contractEvent.changeOrderProposed]: "Change order proposed",
  [contractEvent.changeOrderPaid]: "Change order accepted and paid",
  [contractEvent.changeOrderDeclined]: "Change order declined",
  [contractEvent.changeOrderCanceled]: "Change order canceled",
  [contractEvent.changeOrderExpired]: "Change order expired",
  [contractEvent.changeOrderLatePaymentRefunded]:
    "Late change order payment automatically refunded",
  [contractEvent.latePaymentRefunded]: "Late payment automatically refunded",
  [contractEvent.returnAddressUpdated]: "Return shipping address updated",
  [contractEvent.outboundLabelFailed]: "Return shipping label delayed",
});

const isRedactedTimelineEvent = (eventName = "") =>
  eventName.startsWith("ADMIN_") ||
  eventName.startsWith("DISPUTE_") ||
  eventName.startsWith("DEBT_") ||
  eventName.startsWith("CHARGEBACK_") ||
  eventName.startsWith("RETURN_FOR_REFUND_") ||
  eventName === contractEvent.latePaymentRefunded ||
  INTERNAL_DEBT_EVENTS.has(eventName) ||
  INTERNAL_ADMIN_EVENTS.has(eventName);

const isAdminActor = (actor) =>
  typeof actor === "string" && actor.toLowerCase().startsWith("admin");

const sanitizeTimelineForParty = (timeline = []) => {
  const result = [];
  for (const entry of timeline || []) {
    const event = entry?.event;
    if (!event) continue;
    // Exclude internal debt accounting and admin-only alert events from user/party views.
    if (
      INTERNAL_DEBT_EVENTS.has(event) ||
      INTERNAL_ADMIN_EVENTS.has(event) ||
      event.startsWith("DEBT_")
    ) {
      continue;
    }
    const date = entry.date ? new Date(entry.date).toISOString() : null;
    const redact = isRedactedTimelineEvent(event) || isAdminActor(entry.actor);
    const publicNote = redact
      ? PUBLIC_TIMELINE_NOTES[event] || null
      : entry.reason || null;
    result.push({ event, date, publicNote });
  }
  return result;
};

/**
 * GraphQL `Contract.timeline` view for non-admin callers. Same redaction rules
 * as sanitizeTimelineForParty (admin dispute memos → fixed public note, admin
 * actors and refund figures dropped, internal debt & admin-only alert events
 * removed) but keeps the TimelineEvent shape so existing clients keep working.
 */
export const sanitizeTimelineForDisplay = (timeline = []) => {
  const result = [];
  for (const entry of timeline || []) {
    const event = entry?.event;
    if (!event) continue;
    if (
      INTERNAL_DEBT_EVENTS.has(event) ||
      INTERNAL_ADMIN_EVENTS.has(event) ||
      event.startsWith("DEBT_")
    ) {
      continue;
    }
    const redact = isRedactedTimelineEvent(event) || isAdminActor(entry.actor);
    result.push({
      event,
      date: entry.date ?? null,
      reason: redact
        ? event === contractEvent.disputeOpened
          ? null
          : PUBLIC_TIMELINE_NOTES[event] || null
        : entry.reason ?? null,
      actor: redact ? null : entry.actor ?? null,
      refundCents: redact ? null : entry.refundCents ?? null,
    });
  }
  return result;
};

const RESOLUTION_OUTCOME_EVENTS = new Set([
  contractEvent.adminRuledForUser,
  contractEvent.adminRuledForMember,
  contractEvent.adminRuledInconclusive,
  contractEvent.returnForRefundCompleted,
  contractEvent.disputeDismissed,
  contractEvent.chargebackClosed,
]);

const derivePublicResolutionOutcome = (contract) => {
  if (!contract) return null;
  if (contract.status === contractStatus.underManualReview) {
    return "Under review";
  }
  if (contract.status === contractStatus.awaitingReturnForRefund) {
    return "Return approved — awaiting return delivery";
  }
  let bestEvent = null;
  let bestTime = -Infinity;
  let lastUndatedEvent = null;
  for (const entry of contract.timeline || []) {
    if (!entry?.event || !RESOLUTION_OUTCOME_EVENTS.has(entry.event)) continue;
    const time = entry.date ? new Date(entry.date).getTime() : NaN;
    if (!Number.isFinite(time)) {
      lastUndatedEvent = entry.event;
      continue;
    }
    if (time >= bestTime) {
      bestEvent = entry.event;
      bestTime = time;
    }
  }
  const winningEvent = bestEvent || lastUndatedEvent;
  return winningEvent ? PUBLIC_TIMELINE_NOTES[winningEvent] || null : null;
};

const RETURN_SHIPPED_CYCLE_EVENTS = [
  contractEvent.returnShipped,
  contractEvent.returnDelivered,
  contractEvent.returnForRefundDelivered,
];

const hasOutboundLabelArtifact = (contract) =>
  Boolean(
    contract?.outboundLabelUrl ||
      contract?.outboundTransactionId ||
      contract?.outboundShipmentId
  );

const isReturnAuthorizedForMember = (contract) => {
  if (!contract) return false;
  if (
    contract.status === contractStatus.readyForReturn ||
    contract.status === contractStatus.awaitingReturnForRefund
  ) {
    return true;
  }
  if (contract.status === contractStatus.underManualReview) {
    return Boolean(
      hasOutboundLabelArtifact(contract) ||
        contract.outboundLabelStatus === outboundLabelStatus.failed ||
        contract.outboundLabelStatus === outboundLabelStatus.purchasing
    );
  }
  return false;
};

const findLatestTimelineMatch = (timeline = [], eventNames = []) => {
  const events = Array.isArray(eventNames) ? eventNames : [eventNames];
  let best = null;
  let lastUndated = null;
  const list = Array.isArray(timeline) ? timeline : [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!events.includes(entry?.event)) continue;
    const time = entry.date ? new Date(entry.date).getTime() : NaN;
    if (!Number.isFinite(time)) {
      lastUndated = { entry, time: NaN, index: i };
      continue;
    }
    if (!best || time >= best.time) {
      best = { entry, time, index: i };
    }
  }
  return best || lastUndated;
};

const hasEventAtOrAfterBoundary = (timeline = [], targetEvents = [], boundaryEvents = []) => {
  const list = Array.isArray(timeline) ? timeline : [];
  const boundary = findLatestTimelineMatch(list, boundaryEvents);
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!targetEvents.includes(entry?.event)) continue;
    if (!boundary) return true;
    const entryTime = entry.date ? new Date(entry.date).getTime() : NaN;
    if (Number.isFinite(entryTime) && Number.isFinite(boundary.time)) {
      if (entryTime > boundary.time || (entryTime === boundary.time && i >= boundary.index)) {
        return true;
      }
    } else if (i >= boundary.index) {
      return true;
    }
  }
  return false;
};

const hasReturnShippedInCurrentCycle = (contract) => {
  if (!contract) return false;
  if (
    contract.status === contractStatus.returnShipped ||
    contract.status === contractStatus.deliveredToUser
  ) {
    return true;
  }
  if (contract.status === contractStatus.awaitingReturnForRefund) {
    if (contract.pendingResolution?.returnDeliveredAt) {
      return true;
    }
    return hasEventAtOrAfterBoundary(
      contract.timeline,
      RETURN_SHIPPED_CYCLE_EVENTS,
      [
        contractEvent.returnForRefundApproved,
        contractEvent.disputeOpened,
        contractEvent.chargebackOpened,
      ]
    );
  }
  if (contract.status === contractStatus.underManualReview) {
    if (
      contract.preDisputeStatus === contractStatus.returnShipped ||
      contract.preDisputeStatus === contractStatus.deliveredToUser
    ) {
      return true;
    }
    return hasEventAtOrAfterBoundary(
      contract.timeline,
      RETURN_SHIPPED_CYCLE_EVENTS,
      [contractEvent.disputeOpened, contractEvent.chargebackOpened]
    );
  }
  return false;
};

const resolveServicePrice = (contract) =>
  contract?.price != null
    ? Number(contract.price)
    : contract?.proposedPrice != null
    ? Number(contract.proposedPrice)
    : null;

const formatTracking = (tracking) =>
  tracking
    ? {
        carrier: tracking.carrier || null,
        trackingNumber: tracking.trackingNumber || null,
      }
    : null;

const loadCounterpartyDisplayName = async (contract, isClient, cache = null) => {
  if (!contract) return null;
  if (isClient) {
    if (!contract.memberId) return null;
    const key = `m:${String(contract.memberId)}`;
    if (cache && cache.has(key)) return cache.get(key);
    const member = await memberRepository.findById(contract.memberId);
    const displayName = member?.businessName || member?.firstName || null;
    if (cache) cache.set(key, displayName);
    return displayName;
  }
  if (!contract.clientId) return null;
  const key = `u:${String(contract.clientId)}`;
  if (cache && cache.has(key)) return cache.get(key);
  const client = await userRepository.findById(contract.clientId);
  const displayName = client?.firstName || null;
  if (cache) cache.set(key, displayName);
  return displayName;
};

const computeCanReturnShip = (contract, isMemberOfContract, returnMarkedShipped) =>
  Boolean(
    isMemberOfContract &&
      !returnMarkedShipped &&
      (contract.status === contractStatus.readyForReturn ||
        contract.status === contractStatus.awaitingReturnForRefund ||
        (contract.status === contractStatus.underManualReview &&
          hasOutboundLabelArtifact(contract)))
  );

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
    if (co?.messageId && typeof chatRepository.updateMessageStatusById === "function") {
      updatedMsg = await chatRepository.updateMessageStatusById(co.messageId, newStatus);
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
  } catch (e) {
    // Best-effort chat sync — never block state transition
  }
};

const expireStalePendingChangeOrders = async (contract, publish, now = new Date()) => {
  const pending = (contract?.changeOrders || []).filter(
    (co) => co?.status === changeOrderStatus.pending
  );
  if (pending.length === 0) return [];

  const livePending = [];
  for (const co of pending) {
    const expTime = co.expiresAt ? new Date(co.expiresAt).getTime() : NaN;
    if (Number.isFinite(expTime) && expTime <= now.getTime()) {
      const coId = co._id != null ? co._id : co.id;
      const transitioned = await contractRepository.transitionPendingChangeOrder(
        contract._id,
        coId,
        changeOrderStatus.expired,
        {
          respondedAt: now,
          timelineEntry: {
            event: contractEvent.changeOrderExpired,
            date: now,
            actor: "system",
            reason: `Expired change order: ${co.title || coId}`,
          },
        }
      );
      if (transitioned) {
        co.status = changeOrderStatus.expired;
        co.respondedAt = now;
        if (co.stripeCheckoutSessionId) {
          await expireCheckoutSession(co.stripeCheckoutSessionId).catch(() => {});
        }
        await updateChangeOrderMessageStatus(co, contract.chatId, "expired", publish);
      }
    } else {
      livePending.push(co);
    }
  }
  return livePending;
};

const cancelPendingChangeOrdersForContract = async (
  contract,
  { reason = "Auto-canceled", actor = "system", publish = null } = {}
) => {
  const pending = (contract?.changeOrders || []).filter(
    (co) => co?.status === changeOrderStatus.pending
  );
  if (pending.length === 0) return;

  const now = new Date();
  for (const co of pending) {
    const coId = co._id != null ? co._id : co.id;
    const transitioned = await contractRepository.transitionPendingChangeOrder(
      contract._id,
      coId,
      changeOrderStatus.canceled,
      {
        respondedAt: now,
        timelineEntry: {
          event: contractEvent.changeOrderCanceled,
          date: now,
          actor,
          reason,
        },
      }
    );
    if (transitioned) {
      co.status = changeOrderStatus.canceled;
      co.respondedAt = now;
      if (co.stripeCheckoutSessionId) {
        await expireCheckoutSession(co.stripeCheckoutSessionId).catch(() => {});
      }
      await updateChangeOrderMessageStatus(co, contract.chatId, "canceled", publish);
    }
  }
};

const teardownCanceledContractMessaging = async (
  contract,
  { reason = "Auto-canceled", actor = "system", publish = null } = {}
) => {
  const expiredSessionIds = new Set();
  if (contract?.chatId && typeof chatRepository.findPendingProposals === "function") {
    const pendingProposals =
      (await chatRepository.findPendingProposals(contract.chatId)) || [];
    for (const proposal of pendingProposals) {
      proposal.metadata = proposal.metadata || {};
      proposal.metadata.status = "canceled";
      if (typeof chatRepository.saveMessage === "function") {
        await chatRepository.saveMessage(proposal);
      }
      if (proposal.metadata?.checkoutSessionId) {
        expiredSessionIds.add(proposal.metadata.checkoutSessionId);
        try {
          await expireCheckoutSession(proposal.metadata.checkoutSessionId);
        } catch (e) {
          // Session may already be expired or paid
        }
      }
      if (publish) {
        publish(`MESSAGE_UPDATED ${contract.chatId}`, {
          messageUpdated: toMessagePayload(proposal),
        });
      }
    }
  }
  for (const sessionId of contract?.activeCheckoutSessionIds || []) {
    if (!sessionId || expiredSessionIds.has(sessionId)) continue;
    expiredSessionIds.add(sessionId);
    try {
      await expireCheckoutSession(sessionId);
    } catch (e) {
      // Session may already be expired or paid
    }
  }
  await cancelPendingChangeOrdersForContract(contract, {
    reason,
    actor,
    publish,
  });
};

const hasRefundablePayment = (contract) =>
  Boolean(
    contract?.stripePaymentIntentId ||
      (contract?.changeOrders || []).some(
        (co) => co?.status === changeOrderStatus.paid && Boolean(co?.stripePaymentIntentId)
      )
  );

const persistRefundedPi = async (contractId, target, sliceCents, refund) => {
  if (target.kind === "change_order") {
    const newRefundedCents = (target.refundedCents || 0) + sliceCents;
    const isFullyRefunded =
      target.capturedCents > 0 ? newRefundedCents >= target.capturedCents : true;
    await contractRepository.recordChangeOrderRefund(
      contractId,
      target.changeOrderId,
      sliceCents,
      refund?.id,
      isFullyRefunded
    );
  } else {
    await contractRepository.recordBaseRefund(contractId, sliceCents);
  }
};

export const contractService = {
  async getContractsForContext(dbUser, role) {
    if (!dbUser && role !== "admin") {
      return [];
    }

    const filter = {};
    if (role === "member") {
      filter.memberId = dbUser._id;
    } else if (role === "client") {
      filter.clientId = dbUser._id;
    }

    return await contractRepository.findAll(filter);
  },

  async getAdminContracts({ status, search, timeframe, limit = 50, offset = 0 } = {}) {
    let contracts = await contractRepository.findAll({});
    // Sort newest first
    contracts.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));

    // Apply timeframe filter before metrics so KPIs, counts, and rows stay consistent.
    const tf = typeof timeframe === "string" ? timeframe.trim().toUpperCase() : "ALL";
    const now = new Date();
    let cutoff = null;
    if (tf === "7D") {
      cutoff = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    } else if (tf === "30D") {
      cutoff = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    } else if (tf === "MTD") {
      cutoff = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    } else if (tf === "YTD") {
      cutoff = new Date(Date.UTC(now.getUTCFullYear(), 0, 1));
    } else if (tf === "1Y") {
      cutoff = new Date(now.getTime() - 365 * 24 * 60 * 60 * 1000);
    }
    if (cutoff) {
      contracts = contracts.filter((c) => {
        const created = c.createdAt ? new Date(c.createdAt) : null;
        return created && created >= cutoff;
      });
    }

    // Calculate portfolio-wide metrics across all contracts
    // Realized metrics only: unpaid negotiation-stage contracts (and unpaid
    // pre-payment cancels) have no captured money, so they are excluded.
    // Paid canceled/refunded contracts still contributed net GMV, payouts and
    // platform profit, so include them. Status counts below still span every
    // contract.
    const UNPAID_STATUSES = new Set([
      contractStatus.pendingReview,
      contractStatus.priceProposed,
      contractStatus.awaitingPayment,
    ]);
    let totalVolume = 0;
    let totalPayouts = 0;
    let totalNetProfit = 0;
    let completedCount = 0;
    let inFlightCount = 0;
    let disputeCount = 0;

    for (const c of contracts) {
      const pnl = computeContractPnL(c);
      const isPaidCanceled =
        c.status === contractStatus.canceled &&
        (c.paymentStatus === "paid" ||
          Boolean(c.stripePaymentIntentId) ||
          Number(c.refundedAmount || 0) > 0 ||
          (pnl?.refundedAmount || 0) > 0 ||
          c.payoutStatus === payoutStatus.paid ||
          c.payoutStatus === payoutStatus.canceled);
      if (
        pnl &&
        !UNPAID_STATUSES.has(c.status) &&
        (c.status !== contractStatus.canceled || isPaidCanceled)
      ) {
        totalVolume += Math.max(0, pnl.grossCollected - (pnl.refundedAmount || 0));
        totalPayouts += pnl.payoutAmount;
        totalNetProfit += pnl.netPlatformProfit;
      }
      if (c.status === contractStatus.completed) completedCount += 1;
      else if (
        c.status === contractStatus.underManualReview ||
        c.status === contractStatus.awaitingReturnForRefund
      ) {
        disputeCount += 1;
      } else if (c.status !== contractStatus.canceled) inFlightCount += 1;
    }

    totalVolume = Math.round(totalVolume * 100) / 100;
    totalPayouts = Math.round(totalPayouts * 100) / 100;
    totalNetProfit = Math.round(totalNetProfit * 100) / 100;
    const avgMarginPercent = totalVolume > 0
      ? Math.round((totalNetProfit / totalVolume) * 1000) / 10
      : 0;

    // Filter by status if requested
    if (status === "IN_FLIGHT") {
      // Mirrors metrics.inFlightCount so the card count matches the list.
      contracts = contracts.filter(
        (c) =>
          c.status !== contractStatus.completed &&
          c.status !== contractStatus.underManualReview &&
          c.status !== contractStatus.awaitingReturnForRefund &&
          c.status !== contractStatus.canceled
      );
    } else if (status === "DISPUTES") {
      // Mirrors metrics.disputeCount so the Disputes tab matches the badge count.
      contracts = contracts.filter(
        (c) =>
          c.status === contractStatus.underManualReview ||
          c.status === contractStatus.awaitingReturnForRefund
      );
    } else if (status && status !== "ALL") {
      contracts = contracts.filter((c) => c.status === status);
    }

    // Filter by search term if requested
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      contracts = contracts.filter((c) => {
        const orderRef = (c.orderRef || "").toLowerCase();
        const model = (c.shoeDetails?.model || "").toLowerCase();
        const brand = (c.shoeDetails?.brand || "").toLowerCase();
        return orderRef.includes(q) || model.includes(q) || brand.includes(q);
      });
    }

    const total = contracts.length;
    const items = contracts.slice(offset, offset + limit);

    return {
      items,
      total,
      metrics: {
        totalVolume,
        totalPayouts,
        totalNetProfit,
        avgMarginPercent,
        completedCount,
        inFlightCount,
        disputeCount,
      },
    };
  },

  /**
   * Party-scoped read: a contract you're not a party to looks identical to
   * one that doesn't exist (NOT_FOUND-not-FORBIDDEN doctrine). Admins can
   * inspect any contract.
   */
  async getContractById(id, requesterDbId, isAdmin = false) {
    const contract = isAdmin
      ? await contractRepository.findById(id)
      : requesterDbId
      ? await contractRepository.findByIdForParty(id, requesterDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    return contract;
  },

  /**
   * Same scoping as getContractById, keyed by the human orderRef for
   * readable URLs (plan: order numbers). Unknown refs and non-parties
   * are indistinguishable (CONTRACT_NOT_FOUND). Admins can inspect any ref.
   */
  async getContractByOrderRef(orderRef, requesterDbId, isAdmin = false) {
    let contract = isAdmin
      ? await contractRepository.findByOrderRef(orderRef)
      : requesterDbId
      ? await contractRepository.findByOrderRefForParty(orderRef, requesterDbId)
      : null;
    if (!contract && orderRef && mongoose.Types.ObjectId.isValid(orderRef)) {
      contract = isAdmin
        ? await contractRepository.findById(orderRef)
        : requesterDbId
        ? await contractRepository.findByIdForParty(orderRef, requesterDbId)
        : null;
    }
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    return contract;
  },

  /**
   * Per-status contract counts for a member. The raw memberId string is
   * passed straight through — Mongo casts it, no ObjectId coercion needed.
   */
  async getMemberContractStatus(memberId) {
    const contractCounts = await contractRepository.aggregateByMemberStatus(
      memberId
    );

    const statusCounts = { ...EMPTY_STATUS_COUNTS };

    contractCounts.forEach((stage) => {
      const statusKey = STAGE_MAP[stage._id];
      if (statusKey) {
        statusCounts[statusKey] = stage.count;
      }
    });

    return statusCounts;
  },

  async getContractList(contractIds) {
    const contracts = await contractRepository.findByIds(contractIds);

    return contracts.map((contract) => ({
      id: contract._id,
      orderRef: contract.orderRef || null,
      name: `${contract.shoeDetails.brand} ${contract.shoeDetails.model}`,
      status: contract.status,
      createdAt: contract.createdAt,
      updatedAt: contract.updatedAt,
    }));
  },

  /**
   * Creates a contract with defaults and links it to both the client user
   * and the member. Client-only: the intake form lives on the user side
   * (user/new-contract/:memberId), so the requester's own id becomes the
   * clientId — it can never be spoofed via input. Throws UNAUTHORIZED for
   * non-clients and MEMBER_NOT_FOUND for unknown members.
   */
  async createContract(requester, input) {
    if (!requester?.dbId || requester.role !== "client") {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    const clientId = requester.dbId;
    const { memberId, shoeDetails, repairDetails, declaredMarketValue, boxIncluded, selectedServiceMenuItem } = input;

    if (!mongoose.Types.ObjectId.isValid(memberId)) {
      throw new Error(contractErrors.INVALID_MEMBER_ID);
    }

    const member = await memberRepository.findById(memberId);
    if (!member) {
      throw new Error(contractErrors.MEMBER_NOT_FOUND);
    }
    // Suspended accounts (admin bans set isActive:false + deletedAt) can't
    // enter new contracts. Strict checks so partially-populated docs pass.
    if (member.isActive === false || member.deletedAt || member.suspendedAt) {
      throw new Error(contractErrors.MEMBER_INACTIVE);
    }
    const client = await userRepository.findById(clientId);
    if (client && (client.isActive === false || client.deletedAt || client.suspendedAt)) {
      throw new Error(contractErrors.ACCOUNT_SUSPENDED);
    }

    // Soft member debt cap: prevent members over their debt cap from taking new orders.
    // A cap of 0 (via override) disables enforcement for that member.
    const outstandingCents =
      Number(await memberLedgerRepository.outstandingBalanceCents(member._id)) || 0;
    const capCents = getMemberDebtCapCents(member);
    if (capCents > 0 && outstandingCents >= capCents) {
      throw new Error(contractErrors.MEMBER_DEBT_CAP_EXCEEDED);
    }

    // High-value photo gate ($300+): require sizeTag photo, plus boxLabel when boxIncluded.
    if (Number(declaredMarketValue) >= HIGH_VALUE_PHOTO_THRESHOLD) {
      const hasValidPhoto = (arr) =>
        Array.isArray(arr) &&
        arr.some((p) => typeof p?.url === "string" && p.url.trim().length > 0);
      const hasSizeTag = hasValidPhoto(shoeDetails?.photos?.sizeTag);
      const hasBoxLabel = hasValidPhoto(shoeDetails?.photos?.boxLabel);
      if (!hasSizeTag || (boxIncluded === true && !hasBoxLabel)) {
        throw new Error(contractErrors.HIGH_VALUE_PHOTOS_REQUIRED);
      }
    }

    // Validate service-menu snapshot server-side: only trust canonical name/price
    let snapshot = null;
    if (selectedServiceMenuItem?.id) {
      const menu = member.serviceMenu || [];
      const canonical = menu.find((it) => String(it.id) === String(selectedServiceMenuItem.id));
      if (!canonical) {
        throw new Error(contractErrors.SERVICE_MENU_ITEM_NOT_FOUND);
      }
      if (canonical.isActive === false) {
        throw new Error(contractErrors.SERVICE_MENU_ITEM_INACTIVE);
      }
      snapshot = { id: String(canonical.id), name: canonical.name, price: canonical.price };
    }

    const savedContract = await contractRepository.create({
      clientId,
      memberId,
      orderRef: await generateOrderRef(),
      declaredMarketValue,
      boxIncluded,
      shoeDetails,
      repairDetails: {
        ...repairDetails,
        memberNotes: "",
      },
      proposedPrice: null,
      price: null,
      chatId: null,
      status: contractStatus.pendingReview,
      paymentStatus: null,
      selectedServiceMenuItem: snapshot,
      timeline: [
        {
          event: contractEvent.contractCreated,
          date: new Date(),
        },
      ],
    });

    await userRepository.pushContractToUser(clientId, savedContract._id, memberId);
    await memberRepository.pushContractToMember(memberId, savedContract._id, clientId);

    // Every contract gets its chat at creation so both parties can message
    // immediately — previously the chat only existed after the member
    // manually initiated it, leaving client intake with no chat at all.
    const chatName =
      `${shoeDetails?.brand || ""} ${shoeDetails?.model || ""}`.trim() ||
      "Contract Chat";
    const savedChat = await chatRepository.createChat({
      name: chatName,
      memberId,
      userId: clientId,
      contractId: savedContract._id,
    });

    savedContract.chatId = savedChat._id;
    savedContract.timeline.push({ event: contractEvent.chatInitiated, date: new Date() });
    await contractRepository.save(savedContract);

    return savedContract;
  },

  /**
   * Single shared path for proposing a price (used by both the direct
   * createContractPrice mutation and any in-chat flow): builds the Stripe
   * product name, creates the payment intent, and updates the contract with
   * a PRICE_PROPOSED timeline event so every proposal is recorded.
   */
  async proposePrice(stripeConnectAccountId, contractId, price) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (
      contract.status === contractStatus.canceled ||
      contract.status === contractStatus.completed
    ) {
      throw new Error(contractErrors.INVALID_TRANSITION);
    }

    const productName = buildShoeProductName(contract.shoeDetails);

    const { url, id: sessionId } = await createPaymentIntent(
      stripeConnectAccountId,
      price,
      contractId.toString(),
      productName
    );

    const platformFeeCents = Math.round(price * platformFee.rate * 100);
    const payoutAmountCents = price * 100 - platformFeeCents;

    await contractRepository.updateById(contractId, {
      proposedPrice: price,
      platformFee: platformFeeCents / 100,
      payoutAmount: payoutAmountCents / 100,
      status: contractStatus.priceProposed,
      $push: { timeline: { event: contractEvent.priceProposedByMember, date: new Date() } },
      ...(sessionId ? { $addToSet: { activeCheckoutSessionIds: sessionId } } : {}),
    });

    return url;
  },

  /**
   * Client-side Review & Protect path (plan-shipping.md §2.8): either party
   * on the contract may persist the chosen preset/speed. Fees are always
   * recomputed server-side so the client can never spoof the Stripe total.
   * Party-scoped read — a non-party sees CONTRACT_NOT_FOUND, not FORBIDDEN.
   */
  /**
   * Live rate options for Review & Protect. Party-scoped; the quote is
   * created fresh per call (Shippo shipment creation is free).
   */
  async quoteShipping(requesterDbId, orderRef, { preset, withInsurance, withSignature } = {}) {
    const contract = requesterDbId
      ? await contractRepository.findByOrderRefForParty(orderRef, requesterDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    const declined =
      withInsurance === undefined
        ? !!contract.insuranceDeclined
        : !withInsurance;
    return shippingService.quoteRoundTrip(contract, {
      preset: preset ?? undefined,
      withInsurance: !declined,
      withSignature,
    });
  },

  /**
   * Resolves client-chosen live rate ids against the CACHED quote for this
   * contract (never a fresh re-quote — Shippo mints new rate ids per
   * shipment, so re-quoting could never match). Returns the exact fees +
   * tokens to persist.
   */
  async resolveQuotedChoice(contract, preset, declined, inboundRateId, outboundRateId, signatureRequired) {
    const match = await shippingService.matchCachedChoice(
      contract._id,
      inboundRateId,
      outboundRateId,
      signatureRequired
    );
    if (!match) {
      throw new Error(contractErrors.INVALID_SHIPPING_RATE);
    }
    // Stored semantics: shippingFee is postage ONLY.
    // When declared >= threshold and not declined, insuranceFee is charged to user.
    // When declared < threshold, Sneaker Society covers insurance, so insuranceFee = 0.
    const insuranceEligible = shippingService.insuranceEligible(contract);
    const insuranceFee = declined || !insuranceEligible ? 0 : match.insuranceTotal;
    const shippingFee =
      Math.round((match.roundTripTotal - (match.insuranceTotal || 0)) * 100) / 100;
    return {
      shippingFee,
      insuranceFee,
      speed: shippingService.speedForServiceToken(match.serviceToken),
      inboundServiceToken: match.serviceToken,
      outboundServiceToken: match.serviceToken,
      carrier: match.carrier,
      service: match.service,
    };
  },

  /**
   * Client-side Review & Protect path (plan-shipping.md §2.8): either party
   * on the contract may persist the shipping choice. With live rate ids the
   * fees resolve authoritatively from a fresh quote; without them the legacy
   * flat schedule applies. Party-scoped read — a non-party sees
   * CONTRACT_NOT_FOUND, not FORBIDDEN.
   */
  async updateShipping(requesterDbId, id, data = {}) {
    const contract = requesterDbId
      ? await contractRepository.findByIdForParty(id, requesterDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }

    const preset = data.shippingPreset ?? contract.shippingPreset ?? shippingPreset.single;
    if (!Object.values(shippingPreset).includes(preset)) {
      throw new Error(contractErrors.INVALID_SHIPPING_PRESET);
    }
    const declined = data.insuranceDeclined ?? contract.insuranceDeclined ?? false;
    // Persisted choice only counts once a carrier has actually been chosen —
    // before that the field is just the Mongoose default (false), which must
    // not masquerade as an explicit opt-out and kill the threshold default.
    // Null is normalized to undefined so it also falls through to it.
    const persistedSignature =
      contract.shippingCarrier && contract.signatureRequired != null
        ? contract.signatureRequired
        : undefined;
    const signatureRequired = shippingService.signatureApplies(
      contract,
      data.signatureRequired ?? persistedSignature ?? undefined
    );

    const timelinePush = [{ event: contractEvent.shippingSelected, date: new Date() }];
    if (declined && !contract.insuranceDeclined) {
      timelinePush.push({ event: contractEvent.insuranceDeclined, date: new Date() });
    }

    if (data.inboundRateId && data.outboundRateId) {
      const resolved = await this.resolveQuotedChoice(
        contract,
        preset,
        declined,
        data.inboundRateId,
        data.outboundRateId,
        signatureRequired
      );
      await contractRepository.updateById(id, {
        shippingPreset: preset,
        shippingSpeed: resolved.speed,
        shippingFee: resolved.shippingFee,
        insuranceFee: resolved.insuranceFee,
        insuranceDeclined: declined,
        signatureRequired,
        shippingCarrier: `${resolved.carrier} ${resolved.service}`,
        inboundRateId: data.inboundRateId,
        outboundRateId: data.outboundRateId,
        inboundServiceToken: resolved.inboundServiceToken,
        outboundServiceToken: resolved.outboundServiceToken,
        $push: { timeline: { $each: timelinePush } },
      });
      return true;
    }

    const speed = data.shippingSpeed ?? contract.shippingSpeed ?? shippingSpeed.standard;
    if (!Object.values(shippingSpeed).includes(speed)) {
      throw new Error(contractErrors.INVALID_SHIPPING_SPEED);
    }

    const declared = Number(contract.declaredMarketValue) || 0;
    const shippingFee = shippingFees[speed];
    // Insurance auto-applies at/over threshold; the client may explicitly
    // decline it on the review page (waiver modal). Declined => fee 0 and
    // no XCover coverage on either label (see shipping.service).
    const insuranceFee =
      !declined && declared >= insuranceConfig.threshold
        ? Math.round(declared * insuranceConfig.rate * 100) / 100
        : 0;

    await contractRepository.updateById(id, {
      shippingPreset: preset,
      shippingSpeed: speed,
      shippingFee,
      insuranceFee,
      insuranceDeclined: declined,
      signatureRequired,
      $push: { timeline: { $each: timelinePush } },
    });

    return true;
  },

  /**
   * Issues the itemized Stripe session for Review & Protect "Continue to
   * Payment": Service + Shipping + Insurance line_items (plan §2.6).
   * Caller must be the paying client. Supersedes older pending proposal
   * sessions so only the itemized total can be paid. `publish` is the
   * injected pubsub callback (AGENTS.md: pubsub-via-injected-callback).
   */
  async createContractCheckout(requesterDbId, contractId, data = {}, publish = null) {
    const contract = requesterDbId
      ? await contractRepository.findByIdForParty(contractId, requesterDbId)
      : null;
    if (!contract || contract.clientId.toString() !== requesterDbId.toString()) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (
      contract.status !== contractStatus.priceProposed &&
      contract.status !== contractStatus.awaitingPayment
    ) {
      throw new Error(contractErrors.CHECKOUT_NOT_ALLOWED);
    }

    const servicePrice =
      contract.price ?? contract.proposedPrice ?? contract.selectedServiceMenuItem?.price ?? null;
    if (servicePrice == null) {
      throw new Error(contractErrors.CHECKOUT_NOT_ALLOWED);
    }

    const member = await memberRepository.findById(contract.memberId);
    if (member && (member.isActive === false || member.deletedAt || member.suspendedAt)) {
      throw new Error(contractErrors.MEMBER_INACTIVE);
    }
    if (!member?.stripeConnectAccountId) {
      throw new Error(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
    }

    // Prefill Stripe Checkout with the client's saved address when complete
    // enough (street/city/zip) — the buyer can still edit it, and Stripe Tax
    // calculates off whatever they confirm. Incomplete or unreadable =>
    // guest collection. Never blocks checkout on a DB failure here.
    let customerEmail = null;
    let customerShipping = null;
    let customerDbId = null;
    try {
      const client = await userRepository.findById(contract.clientId);
      customerEmail = client?.email || null;
      customerDbId = client?._id ? String(client._id) : null;
      customerShipping =
        client?.addressLineOne && client?.city && client?.zipcode
          ? {
              name: [client.firstName, client.lastName].filter(Boolean).join(" ") || undefined,
              line1: client.addressLineOne,
              line2: client.addressLineTwo || undefined,
              city: client.city,
              state: client.state || undefined,
              postal_code: client.zipcode,
              country: client.country || "US",
            }
          : null;
    } catch (e) {
      console.log(`[CHECKOUT_PREFILL_SKIP] contract ${contractId}: ${e.message}`);
    }

    await this.updateShipping(requesterDbId, contractId, data);
    const updated = await contractRepository.findById(contractId);

    // Receipt lines: stored shippingFee is already postage-only (live path
    // splits at persist; legacy path stores the flat postage), so both lines
    // sum to the exact total the client approved. The waiver opt-out flows
    // through updateShipping (insuranceFee 0, no coverage).
    const embeddedInsurance = updated.insuranceFee || 0;
    const postageOnly = updated.shippingFee || 0;
    const session = await createPaymentIntent(
      member.stripeConnectAccountId,
      servicePrice,
      contractId.toString(),
      buildShoeProductName(contract.shoeDetails),
      {
        shippingFee: postageOnly,
        insuranceFee: embeddedInsurance,
        shippingSpeed: updated.shippingSpeed,
        shippingName: updated.shippingCarrier || null,
        orderRef: updated.orderRef || contract.orderRef || null,
        customerEmail,
        customerShipping,
        dbUserId: customerDbId,
      }
    );

    if (session?.id) {
      await contractRepository.updateById(contractId, {
        $addToSet: { activeCheckoutSessionIds: session.id },
      });
    }

    // Supersede older pending proposal sessions so the itemized total is
    // the only payable link (same pattern as proposePriceInChat).
    if (contract.chatId) {
      const previousProposals = await chatRepository.findPendingProposals(contract.chatId);
      for (const prev of previousProposals) {
        if (prev.metadata?.checkoutSessionId === session.id) continue;
        prev.metadata.status = "superseded";
        await chatRepository.saveMessage(prev);
        if (prev.metadata?.checkoutSessionId) {
          try {
            await expireCheckoutSession(prev.metadata.checkoutSessionId);
          } catch (e) {
            // Session may already be expired or paid — that's fine
          }
        }
        if (publish) {
          publish(`MESSAGE_UPDATED ${contract.chatId}`, {
            messageUpdated: {
              id: prev._id,
              chatId: prev.chatId,
              senderId: prev.senderId,
              content: prev.content,
              senderType: prev.senderType,
              type: prev.type,
              metadata: prev.metadata,
              createdAt: prev.createdAt,
            },
          });
        }
      }
    }

    return session.url;
  },

  /**
   * Merges allowed fields onto an existing contract. Nested objects are
   * merged per-key instead of replaced. Throws UNAUTHORIZED when the
   * requester is not the owning member.
   */
  async updateContract(requesterMemberId, id, data) {
    const contract = await contractRepository.findById(id);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (requesterMemberId && contract.memberId.toString() !== requesterMemberId) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }

    const DENYLIST = [
      "status",
      "payoutStatus",
      "stripePaymentIntentId",
      "stripeTransferId",
      "paidAt",
      "payoutAmount",
      "platformFee",
      "refundedAmount",
      "taxFee",
      "disputeResolutionInProgress",
      "pendingResolution",
      "changeOrders",
      "supplementalServiceTotal",
      "baseCapturedCents",
      "baseRefundedCents",
      "declaredMarketValue",
      "shippingFee",
      "insuranceFee",
      "insuranceDeclined",
      "signatureRequired",
      "shippingPreset",
      "shippingSpeed",
      "shippingCarrier",
      "inboundRateId",
      "outboundRateId",
      "inboundServiceToken",
      "outboundServiceToken",
      "inboundShipmentId",
      "inboundTransactionId",
      "inboundLabelUrl",
      "inboundTracking",
      "outboundShipmentId",
      "outboundTransactionId",
      "outboundLabelUrl",
      "outboundTracking",
      "outboundLabelStatus",
      "outboundLabelError",
      "outboundLabelAttemptedAt",
      "returnShipTo",
      "returnShipToUpdatedAt",
      "returnShipToUpdatedBy",
      "labelCostActual",
      "insurancePremiumActual",
      "addressSnapshot",
      "addressMismatch",
      "activeCheckoutSessionIds",
      "inboundLabelAccessedAt",
      "inboundLabelAccessCount",
      "inboundLabelRefundId",
      "inboundLabelRefundStatus",
      "canceledLabelAlert",
      "canceledLabelScannedAt",
    ];
    const cleanData = { ...data };
    for (const key of DENYLIST) {
      delete cleanData[key];
    }

    const nestedPaths = ["repairDetails", "shoeDetails", "inboundTracking", "outboundTracking"];
    Object.keys(cleanData).forEach((key) => {
      if (cleanData[key] === undefined) return;
      if (nestedPaths.includes(key) && typeof cleanData[key] === "object" && !Array.isArray(cleanData[key])) {
        Object.keys(cleanData[key]).forEach((subKey) => {
          if (cleanData[key][subKey] !== undefined) {
            contract[key][subKey] = cleanData[key][subKey];
          }
        });
      } else {
        contract[key] = cleanData[key];
      }
    });

    await contractRepository.save(contract);
    return true;
  },

  /**
   * Reuses the contract's existing chat or creates one, then records a
   * CHAT_INITIATED timeline event. Throws UNAUTHORIZED for non-owning members.
   */
  async initiateContractChat(memberId, contractId) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (!memberId || contract.memberId.toString() !== memberId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }

    if (contract.chatId) {
      const existingChat = await chatRepository.findChatById(contract.chatId);
      if (existingChat) {
        return existingChat;
      }
    }

    const name =
      `${contract.shoeDetails?.brand || ""} ${contract.shoeDetails?.model || ""}`.trim() ||
      "Contract Chat";

    const savedChat = await chatRepository.createChat({
      name,
      memberId,
      userId: contract.clientId,
      contractId: contract._id,
    });

    contract.chatId = savedChat._id;
    contract.timeline.push({ event: contractEvent.chatInitiated, date: new Date() });
    await contractRepository.save(contract);

    return savedChat;
  },

  /**
   * Releases a pending payout to the owning member via Stripe and marks the
   * contract paid with a PAYOUT_RELEASED timeline event.
   */
  async releasePayout(contractId) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.payoutStatus !== payoutStatus.pending) {
      throw new Error(contractErrors.NO_PENDING_PAYOUT);
    }

    const member = await memberRepository.findById(contract.memberId);
    if (member && (member.isActive === false || member.suspendedAt || member.deletedAt)) {
      throw new Error(contractErrors.MEMBER_INACTIVE);
    }
    if (!member?.stripeConnectAccountId) {
      throw new Error(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
    }

    const amountCents = Math.round(contract.payoutAmount * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      throw new Error(contractErrors.INVALID_PAYOUT_AMOUNT);
    }
    const { netCents, plan } = await this.planDebtNetting(contract.memberId, amountCents);
    let transfer = null;
    if (netCents > 0) {
      transfer = await releasePayoutToMember(
        member.stripeConnectAccountId,
        netCents,
        contractId
      );
    }
    const withheldCents = amountCents - netCents;
    const timelineEvents = [
      { event: contractEvent.payoutReleased, date: new Date() },
    ];
    if (withheldCents > 0) {
      timelineEvents.push({
        event: contractEvent.payoutWithheldForDebt,
        date: new Date(),
        reason: `Withheld $${(withheldCents / 100).toFixed(2)} of $${(amountCents / 100).toFixed(2)} payout against member debt`,
        actor: "admin",
      });
    }
    await this.settleAndMarkPaid({
      plan,
      contractId,
      update: {
        payoutStatus: payoutStatus.paid,
        ...(transfer?.id ? { stripeTransferId: transfer.id } : {}),
        paidAt: new Date(),
        status: contractStatus.completed,
        $push: { timeline: { $each: timelineEvents } },
      },
      payingOrderRef: contract.orderRef || contractId.toString(),
      transferId: transfer?.id,
    });

    return true;
  },

  /**
   * Member debt ledger (Option B): records platform-fronted costs (return
   * labels, sunk outbound shipping) as member debt at dispute resolution.
   * Debts net against future payouts via applyDebtNetting — never negative.
   */
  async chargeMemberDebt({ memberId, contractId, type, amountCents, reason, adminActor } = {}) {
    const member = memberId ? await memberRepository.findById(memberId) : null;
    if (!member) {
      throw new Error(ledgerErrors.MEMBER_NOT_FOUND);
    }
    const contract = contractId ? await contractRepository.findById(contractId) : null;
    if (!contract) {
      throw new Error(ledgerErrors.CONTRACT_NOT_FOUND);
    }
    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      throw new Error(ledgerErrors.INVALID_AMOUNT);
    }
    const entry = await memberLedgerRepository.create({
      memberId: member._id,
      contractId: contract._id,
      orderRef: contract.orderRef || undefined,
      type: Object.values(ledgerEntryType).includes(type) ? type : ledgerEntryType.other,
      amountCents,
      settledCents: 0,
      reason: reason || "",
      createdBy: adminActor || "admin",
      status: ledgerEntryStatus.outstanding,
    });
    const now = new Date();
    await contractRepository.updateById(contract._id, {
      $push: {
        timeline: {
          event: contractEvent.returnShipmentChargedToMember,
          date: now,
          reason: reason || `Charged ${amountCents / 100} to member`,
          actor: adminActor || "admin",
        },
      },
    });
    return entry._id.toString();
  },

  async memberOutstandingDebt(memberId) {
    if (!memberId) return 0;
    return await memberLedgerRepository.outstandingBalanceCents(memberId);
  },

  async writeOffMemberDebt(entryId, { reason, adminActor } = {}) {
    const entry = entryId ? await memberLedgerRepository.findById(entryId) : null;
    if (!entry) {
      throw new Error(ledgerErrors.ENTRY_NOT_FOUND);
    }
    // Only live debt can be forgiven: re-writing-off a settled entry would
    // erase a record of money actually collected.
    if (entry.status !== ledgerEntryStatus.outstanding) {
      throw new Error(ledgerErrors.ENTRY_NOT_OUTSTANDING);
    }
    // Conditional write — null means a concurrent settle/write-off won the race.
    const writtenOff = await memberLedgerRepository.writeOff(entryId);
    if (!writtenOff) {
      throw new Error(ledgerErrors.ENTRY_NOT_OUTSTANDING);
    }
    // What was actually forgiven is the unsettled remainder from the post-write doc,
    // not a stale pre-write snapshot.
    const finalAmountCents = Number(writtenOff.amountCents ?? entry.amountCents) || 0;
    const finalSettledCents = Number(writtenOff.settledCents ?? entry.settledCents) || 0;
    const remainingCents = Math.max(0, finalAmountCents - finalSettledCents);
    try {
      let origin = entry.contractId
        ? await contractRepository.findById(entry.contractId)
        : null;
      if (!origin && entry.orderRef) {
        origin = await contractRepository.findByOrderRef(entry.orderRef);
      }
      if (origin) {
        await contractRepository.updateById(origin._id, {
          $push: {
            timeline: {
              event: contractEvent.debtWrittenOff,
              date: new Date(),
              reason: `Member debt written off: $${(remainingCents / 100).toFixed(2)} (${reason || "no reason given"})`,
              actor: adminActor || "admin",
            },
          },
        });
      }
    } catch (e) {
      console.error("Failed to note debt write-off on origin:", e?.message || e);
    }
    return true;
  },

  async memberLedgerEntries(memberId) {
    if (!memberId) return [];
    const all = await memberLedgerRepository.findAllByMember(memberId);
    return (all || []).map((e) => ({
      id: e._id.toString(),
      memberId: e.memberId ? e.memberId.toString() : "",
      contractId: e.contractId ? e.contractId.toString() : "",
      orderRef: e.orderRef || null,
      type: e.type,
      amountCents: e.amountCents,
      settledCents: e.settledCents || 0,
      reason: e.reason || null,
      createdBy: e.createdBy || null,
      status: e.status,
      createdAt: e.createdAt ? new Date(e.createdAt).toISOString() : null,
    }));
  },

  /**
   * Two-phase debt netting (read plan → transfer → commit). The plan is
   * read-only so a failed Stripe transfer leaves nothing persisted and a
   * retry recomputes the identical plan — replaying the same idempotent
   * transfer instead of double-paying. Floor zero: remainder carries forward.
   */
  async planDebtNetting(memberId, grossCents) {
    if (!Number.isFinite(grossCents) || grossCents < 0) {
      throw new Error(ledgerErrors.INVALID_AMOUNT);
    }
    const outstanding = await memberLedgerRepository.findOutstandingByMember(memberId);
    let remaining = grossCents;
    const plan = [];
    for (const entry of outstanding || []) {
      if (remaining <= 0) break;
      const settledSoFar = Number(entry.settledCents) || 0;
      const owed = (Number(entry.amountCents) || 0) - settledSoFar;
      if (owed <= 0) continue;
      const take = Math.min(owed, remaining);
      const newSettled = settledSoFar + take;
      remaining -= take;
      plan.push({
        entryId: entry._id.toString(),
        orderRef: entry.orderRef || "",
        contractId: entry.contractId ? entry.contractId.toString() : null,
        takeCents: take,
        expectedSettledCents: settledSoFar,
        newSettledCents: newSettled,
        willSettle: newSettled >= (Number(entry.amountCents) || 0),
      });
    }
    return { netCents: Math.max(0, remaining), plan };
  },

  async commitDebtSettlement(plan) {
    const applied = [];
    for (const p of plan || []) {
      const ok = p.willSettle
        ? await memberLedgerRepository.settleIfExpected(p.entryId, p.expectedSettledCents, p.newSettledCents)
        : await memberLedgerRepository.partialIfExpected(p.entryId, p.expectedSettledCents, p.newSettledCents);
      if (!ok) {
        throw new Error(contractErrors.LEDGER_CONCURRENT_MODIFICATION);
      }
      applied.push({ entryId: p.entryId, orderRef: p.orderRef, amountCents: p.takeCents });
    }
    return applied;
  },

  // Post-transfer persistence (contract update + ledger settlements). Money has
  // already moved when this runs: on failure we log the transfer id and throw
  // PAYOUT_SETTLEMENT_FAILED (never silently) so an admin reconciles instead
  // of retrying blindly. True atomicity needs replica-set transactions (follow-up).
  // When expectedStatus is given, the contract CAS runs BEFORE commitDebtSettlement
  // so a lost dispute race never mutates member ledger entries.
  async settleAndMarkPaid({
    plan,
    contractId,
    update,
    payingOrderRef,
    adminActor,
    transferId,
    expectedStatus,
    conflictError = contractErrors.DISPUTE_NOT_OPEN,
  }) {
    let applied = [];
    try {
      if (expectedStatus) {
        const updated = await contractRepository.updateIfStatus(contractId, expectedStatus, update);
        if (!updated) {
          throw new Error(conflictError);
        }
        applied = await this.commitDebtSettlement(plan);
      } else {
        applied = await this.commitDebtSettlement(plan);
        await contractRepository.updateById(contractId, update);
      }
    } catch (e) {
      if (transferId || applied.length > 0) {
        console.error(
          `[PAYOUT_SETTLEMENT] contract ${contractId} transfer ${transferId || "none"} appliedEntries=[${applied.map((a) => a.entryId).join(",")}] persistence failed:`,
          e?.message || e
        );
      }
      if (
        e?.message === contractErrors.LEDGER_CONCURRENT_MODIFICATION ||
        e?.message === conflictError ||
        e?.message === contractErrors.DISPUTE_NOT_OPEN
      ) {
        throw e;
      }
      if (!transferId && applied.length === 0) {
        console.error(
          `[PAYOUT_SETTLEMENT] transfer none moved money but persistence failed:`,
          e?.message || e
        );
      }
      throw new Error(
        `${contractErrors.PAYOUT_SETTLEMENT_FAILED}: transfer ${transferId || "none"} moved money but the ledger/contract update did not persist — reconcile before retrying (cause: ${e?.message || e})`
      );
    }
    await this.noteDebtSettlementOnOrigins(applied, payingOrderRef, adminActor);
    return applied;
  },

  // Best-effort cross-links on origin dispute contracts. Never throws — a
  // failed note must not fail a payout that already moved money.
  async noteDebtSettlementOnOrigins(applied, payingOrderRef, adminActor) {
    for (const a of applied || []) {
      try {
        const origin = a.orderRef
          ? await contractRepository.findByOrderRef(a.orderRef)
          : null;
        if (!origin) continue;
        await contractRepository.updateById(origin._id, {
          $push: {
            timeline: {
              event: contractEvent.payoutWithheldForDebt,
              date: new Date(),
              reason: `Settled $${(a.amountCents / 100).toFixed(2)} of member debt via payout on ${payingOrderRef}`,
              actor: adminActor || "admin",
            },
          },
        });
      } catch (e) {
        console.error("Failed to note debt settlement on origin:", e?.message || e);
      }
    }
  },

  /**
   * Unboxing gate (plan-escrow-dispute.md §1): the owning member may start
   * work only from ARRIVED_AT_MEMBER with >= UNBOXING_MIN_PHOTOS evidence
   * shots. Wrong status → BAD_TRANSITION, too few photos →
   * UNBOXING_PHOTOS_REQUIRED. Non-parties see CONTRACT_NOT_FOUND.
   */
  async startWork(contractId, memberDbId) {
    const contract = memberDbId
      ? await contractRepository.findByIdForParty(contractId, memberDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.memberId.toString() !== memberDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    if (contract.status !== contractStatus.arrivedAtMember) {
      throw new Error(contractErrors.BAD_TRANSITION);
    }
    if ((contract.unboxingPhotos || []).length < UNBOXING_MIN_PHOTOS) {
      throw new Error(contractErrors.UNBOXING_PHOTOS_REQUIRED);
    }
    // transitionTo returns the updated doc — resolvers expose Boolean!,
    // so await for effect and return true (reaching here means success).
    await this.transitionTo(contractId, contractStatus.workInProgress, {
      timelinePayload: { event: contractEvent.workStarted },
    });
    return true;
  },

  /**
   * Appends member unboxing evidence keys (mock ticket flow — keys only, no
   * Image docs). Open during ARRIVED_AT_MEMBER and stays open after Start
   * Work (WORK_IN_PROGRESS) for extra condition close-ups, capped at a
   * soft max of 12 total — beyond that the call is a no-op success.
   */
  async uploadUnboxingPhotos(contractId, memberDbId, keys = []) {
    const contract = memberDbId
      ? await contractRepository.findByIdForParty(contractId, memberDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.memberId.toString() !== memberDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    if (
      contract.status !== contractStatus.arrivedAtMember &&
      contract.status !== contractStatus.workInProgress
    ) {
      throw new Error(contractErrors.BAD_TRANSITION);
    }
    const UNBOXING_SOFT_MAX = 12;
    const room = Math.max(0, UNBOXING_SOFT_MAX - (contract.unboxingPhotos || []).length);
    const toAdd = (keys || []).slice(0, room);
    if (toAdd.length === 0) {
      return true;
    }
    await contractRepository.updateById(contractId, {
      $push: {
        unboxingPhotos: { $each: toAdd },
        timeline: { event: contractEvent.unboxingPhotosUploaded, date: new Date() },
      },
    });
    return true;
  },

  /**
   * Appends client packaging evidence keys (plan-escrow-dispute.md §1b).
   * Prompted, never blocking: allowed only while READY_TO_SHIP
   * (post-dropoff photos prove nothing), soft max 3.
   */
  async uploadPackagingPhotos(contractId, clientDbId, keys = []) {
    const contract = clientDbId
      ? await contractRepository.findByIdForParty(contractId, clientDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.clientId.toString() !== clientDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    if (contract.status !== contractStatus.readyToShip) {
      throw new Error(contractErrors.BAD_TRANSITION);
    }
    const PACKAGING_SOFT_MAX = 3;
    const room = Math.max(0, PACKAGING_SOFT_MAX - (contract.packagingPhotos || []).length);
    const toAdd = (keys || []).slice(0, room);
    if (toAdd.length === 0) {
      return true;
    }
    await contractRepository.updateById(contractId, {
      $push: {
        packagingPhotos: { $each: toAdd },
        timeline: { event: contractEvent.packagingPhotosUploaded, date: new Date() },
      },
    });
    return true;
  },

  /**
   * Flag → freeze (plan-escrow-dispute.md §2, no-transfer-yet design).
   * Either party may flag from any post-payment status; the payout freezes
   * (payoutStatus:frozen so releasePayout/cron skip it) and the contract
   * moves to UNDER_MANUAL_REVIEW with a DISPUTE_OPENED entry carrying
   * actor + reason. No Stripe reversal at flag time — admin resolution
   * (#11) reuses refundContractPayment.
   */
  async flagContract(contractId, partyDbId, reason = "", publish = null) {
    const contract = partyDbId
      ? await contractRepository.findByIdForParty(contractId, partyDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    const flaggable = [...disputableStatuses];
    if (!flaggable.includes(contract.status)) {
      throw new Error(contractErrors.BAD_TRANSITION);
    }
    const actor =
      contract.clientId.toString() === partyDbId.toString() ? "client" : "member";
    // transitionTo returns the updated doc — resolvers expose Boolean!,
    // so await for effect and return true (reaching here means success).
    await this.transitionTo(contractId, contractStatus.underManualReview, {
      timelinePayload: { event: contractEvent.disputeOpened, reason, actor },
      extraUpdates: {
        payoutStatus: payoutStatus.frozen,
        preDisputeStatus: contract.status,
        preDisputePayoutStatus: contract.payoutStatus || payoutStatus.pending,
      },
    });
    // Auto-cancel any pending change orders so the client cannot pay a stale
    // supplemental checkout while the contract is under dispute review.
    await cancelPendingChangeOrdersForContract(contract, {
      reason: "Auto-canceled because contract entered dispute review",
      actor,
      publish,
    });
    return true;
  },

  /**
   * 72h auto-payout funnel (plan-escrow-dispute.md §4), called hourly by
   * src/cron-jobs/payout.cron.js. Re-reads and re-checks every candidate
   * (another run/webhook may have moved it), funnels into the existing
   * releasePayout, catches per-contract and continues. Failures stay
   * pending + eligible and are retried next hour.
   */
  async autoReleasePayouts(now = new Date()) {
    const due = await contractRepository.findPayoutDue(now);
    let released = 0;
    const failed = [];
    for (const candidate of due || []) {
      try {
        const fresh = await contractRepository.findById(candidate._id);
        if (!fresh) continue;
        if (fresh.status !== contractStatus.deliveredToUser) continue;
        if (fresh.payoutStatus !== payoutStatus.pending) continue;
        if (!fresh.payoutEligibleAt || new Date(fresh.payoutEligibleAt) > new Date(now)) continue;
        const member = fresh.memberId
          ? await memberRepository.findById(fresh.memberId)
          : null;
        if (member && (member.isActive === false || member.suspendedAt || member.deletedAt)) {
          await contractRepository.freezePendingPayout(fresh._id);
          continue;
        }
        await this.releasePayout(fresh._id);
        released += 1;
      } catch (e) {
        console.log(`[PAYOUT_CRON] contract ${candidate._id} failed: ${e.message}`);
        failed.push(String(candidate._id));
      }
    }
    return { checked: (due || []).length, released, failed };
  },

  /**
   * Manual "Accept work" path (plan-escrow-dispute.md §4): the owning
   * client clears the 72h wait and funnels into the same releasePayout as
   * the cron. Non-parties see CONTRACT_NOT_FOUND.
   */
  async confirmReceipt(contractId, clientDbId) {
    const contract = clientDbId
      ? await contractRepository.findByIdForParty(contractId, clientDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.clientId.toString() !== clientDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    // Idempotent accept: a retried/double-clicked confirm after success is
    // already paid (or completed with frozen payout) — return true instead of erroring.
    if (
      contract.status === contractStatus.completed &&
      (contract.payoutStatus === payoutStatus.paid ||
        contract.payoutStatus === payoutStatus.frozen)
    ) {
      return true;
    }
    if (contract.status !== contractStatus.deliveredToUser) {
      throw new Error(contractErrors.BAD_TRANSITION);
    }
    const member = contract.memberId
      ? await memberRepository.findById(contract.memberId)
      : null;
    const memberBanned = Boolean(
      member && (member.isActive === false || member.suspendedAt || member.deletedAt)
    );
    if (contract.payoutStatus === payoutStatus.frozen || memberBanned) {
      await this.transitionTo(contractId, contractStatus.completed, {
        timelinePayload: { event: contractEvent.contractCompleted, actor: "client" },
        extraUpdates: { payoutStatus: payoutStatus.frozen },
        expectedStatus: contractStatus.deliveredToUser,
      });
      return true;
    }
    await contractRepository.updateById(contractId, { payoutEligibleAt: new Date() });
    return await this.releasePayout(contractId);
  },

  /**
   * Idempotent outbound-label mint. The caller may be the member button, an
   * admin retry, or markReturnShipped. Claiming is atomic so only one
   * Shippo purchase can run per contract at a time.
   */
  async ensureOutboundLabel(
    contractId,
    {
      actor = "system",
      isAdmin = false,
      allowApprovedReturn = false,
      throwOnError = true,
    } = {}
  ) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (hasOutboundLabelArtifact(contract)) {
      return true;
    }

    const allowed = [contractStatus.readyForReturn];
    if (isAdmin) {
      allowed.push(
        contractStatus.returnShipped,
        contractStatus.awaitingReturnForRefund,
        contractStatus.underManualReview
      );
    } else if (allowApprovedReturn) {
      allowed.push(contractStatus.awaitingReturnForRefund);
      if (contract.outboundLabelStatus === outboundLabelStatus.failed) {
        allowed.push(contractStatus.underManualReview);
      }
    }
    if (!allowed.includes(contract.status)) {
      throw new Error(contractErrors.OUTBOUND_LABEL_NOT_READY);
    }

    const claimed = await shippingRepository.claimOutboundLabel(contractId);
    if (!claimed) {
      const fresh = await contractRepository.findById(contractId);
      if (
        fresh?.outboundLabelUrl ||
        fresh?.outboundTransactionId ||
        fresh?.outboundShipmentId
      ) {
        return true;
      }
      throw new Error(contractErrors.OUTBOUND_LABEL_IN_PROGRESS);
    }

    let label;
    try {
      label = await shippingService.createOutboundLabel(claimed);
    } catch (err) {
      await shippingRepository.markOutboundLabelFailed(contractId, err.message);
      await shippingRepository.pushTimeline(
        contractId,
        contractEvent.outboundLabelFailed,
        { reason: err.message, actor }
      );
      if (throwOnError) throw err;
      console.log(
        `[OUTBOUND_LABEL_FAIL] contract ${contractId}: ${err.message}`
      );
      return false;
    }

    // Once Shippo has minted a paid label, NEVER reset outboundLabelStatus to
    // FAILED — a retry would purchase a duplicate label. Log full transaction
    // identifiers for manual reconciliation instead.
    try {
      await shippingRepository.saveLabels(contractId, "outbound", label);
    } catch (err) {
      console.error(
        `[OUTBOUND_LABEL_PERSIST_FAIL] contract ${contractId}: ${err.message} ` +
          `txn=${label.transactionId} shipment=${label.shipmentId} ` +
          `tracking=${label.trackingNumber} url=${label.labelUrl}`
      );
      throw err;
    }

    // Post-save bookkeeping is best-effort: the label already exists, so a
    // timeline write failure must never trigger a retry purchase.
    // Note: actual postage and insurancePremium are already atomically $inc'd
    // by shippingRepository.saveLabels on both inbound and outbound legs.
    try {
      if (label.serviceFallback) {
        await shippingRepository.pushTimeline(
          contractId,
          contractEvent.outboundServiceFallback,
          {
            reason: `Requested ${label.requestedServiceToken}; used ${label.serviceToken}`,
            actor: "system",
          }
        );
      }
    } catch (err) {
      console.log(
        `[OUTBOUND_LABEL_BOOKKEEPING_FAIL] contract ${contractId}: ${err.message}`
      );
    }

    return true;
  },

  /**
   * Member/admin retry for a failed or missed deferred outbound purchase.
   * RETURN_SHIPPED repair is admin-only.
   */
  async retryOutboundLabel(contractId, ctx = {}) {
    const isAdmin = ctx?.role === "admin";
    const requesterDbId = ctx?.dbUser?._id;
    const contract = isAdmin
      ? await contractRepository.findById(contractId)
      : requesterDbId
        ? await contractRepository.findByIdForParty(contractId, requesterDbId)
        : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (!isAdmin && String(contract.memberId) !== String(requesterDbId)) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    return await this.ensureOutboundLabel(contractId, {
      actor: isAdmin ? `admin:${ctx.userId || "unknown"}` : "member",
      isAdmin,
      allowApprovedReturn: !isAdmin,
      throwOnError: true,
    });
  },

  /**
   * Admin-only return destination override. The address is locked once the
   * outbound label exists or the contract has left READY_FOR_RETURN.
   */
  async updateReturnShipTo(contractId, input = {}, adminActor = "admin") {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (
      contract.outboundLabelUrl ||
      contract.outboundTransactionId ||
      contract.outboundShipmentId ||
      contract.outboundLabelStatus === outboundLabelStatus.purchasing
    ) {
      throw new Error(contractErrors.RETURN_ADDRESS_LOCKED);
    }
    if (
      [
        contractStatus.returnShipped,
        contractStatus.deliveredToUser,
        contractStatus.completed,
        contractStatus.canceled,
      ].includes(contract.status)
    ) {
      throw new Error(contractErrors.RETURN_ADDRESS_LOCKED);
    }

    const clean = (value) =>
      typeof value === "string" ? value.trim() : "";
    const rawCountry = clean(input.country);
    const normalizedCountry = (rawCountry || "US").toUpperCase();
    const address = {
      name: clean(input.name) || null,
      street1: clean(input.street1),
      street2: clean(input.street2) || null,
      city: clean(input.city),
      state: clean(input.state),
      zip: clean(input.zip),
      country: normalizedCountry,
      phone: clean(input.phone) || null,
      email: clean(input.email) || null,
    };
    if (
      !address.street1 ||
      !address.city ||
      !address.state ||
      !address.zip ||
      !/^[A-Z]{2}$/.test(address.country)
    ) {
      throw new Error(contractErrors.INVALID_RETURN_ADDRESS);
    }

    const saved = await shippingRepository.saveReturnShipTo(
      contractId,
      address,
      adminActor
    );
    if (!saved) {
      throw new Error(contractErrors.RETURN_ADDRESS_LOCKED);
    }
    return true;
  },

  /**
   * Member marks restoration work done — shoes stay in member custody,
   * awaiting batch dropoff (READY_FOR_RETURN). The return-label + packing
   * photo + ship flow lives on that state; payout/cancel/cron are untouched.
   */
  async markWorkComplete(contractId, memberDbId, publish = null) {
    const contract = memberDbId
      ? await contractRepository.findByIdForParty(contractId, memberDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.memberId.toString() !== memberDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    if (contract.status !== contractStatus.workInProgress) {
      throw new Error(contractErrors.BAD_TRANSITION);
    }
    // Auto-expire any stale PENDING change orders first; block completion if a
    // live PENDING change order still awaits client response.
    const livePending = await expireStalePendingChangeOrders(contract, publish);
    if (livePending.length > 0) {
      throw new Error(contractErrors.PENDING_CHANGE_ORDER_BLOCKS_COMPLETION);
    }
    // transitionTo returns the updated doc — resolvers expose Boolean!.
    await this.transitionTo(contractId, contractStatus.readyForReturn, {
      timelinePayload: { event: contractEvent.readyForReturn },
    });
    // Best-effort mint: a Shippo/address/claim error must not undo completion.
    try {
      await this.ensureOutboundLabel(contractId, {
        actor: "member",
        isAdmin: false,
        throwOnError: false,
      });
    } catch (err) {
      console.log(
        `[OUTBOUND_LABEL_DEFERRED] contract ${contractId}: ${err.message}`
      );
    }
    return true;
  },

  /**
   * Proposes a supplemental change order (SCOPE_EXPANSION or UPSELL) while
   * shoes are in restorer custody (ARRIVED_AT_MEMBER or WORK_IN_PROGRESS).
   * Enforces max 1 live PENDING change order, $5 minimum floor, and
   * SCOPE_EXPANSION evidence/unboxing gates.
   */
  async proposeChangeOrder(memberDbId, input = {}, publish = null) {
    const { contractId, type, title, description, amount, evidencePhotos } = input;
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (!memberDbId || contract.memberId.toString() !== memberDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }

    const member = await memberRepository.findById(memberDbId);
    if (!member) {
      throw new Error(contractErrors.MEMBER_NOT_FOUND);
    }
    if (member.isActive === false || member.deletedAt || member.suspendedAt) {
      throw new Error(contractErrors.MEMBER_INACTIVE);
    }
    if (!member.stripeConnectAccountId) {
      throw new Error(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
    }

    if (!CHANGE_ORDER_ELIGIBLE_STATUSES.includes(contract.status)) {
      throw new Error(contractErrors.CHANGE_ORDER_INVALID_STATE);
    }

    if (!Object.values(changeOrderType).includes(type)) {
      throw new Error(contractErrors.CHANGE_ORDER_DETAILS_REQUIRED);
    }

    const trimmedTitle = typeof title === "string" ? title.trim() : "";
    if (!trimmedTitle) {
      throw new Error(contractErrors.CHANGE_ORDER_DETAILS_REQUIRED);
    }

    const numericAmount = Number(amount);
    const amountCents = Math.round(numericAmount * 100);
    if (
      !Number.isFinite(numericAmount) ||
      amountCents < CHANGE_ORDER_MIN_AMOUNT * 100
    ) {
      throw new Error(contractErrors.CHANGE_ORDER_TOO_SMALL);
    }
    const normalizedAmount = amountCents / 100;

    const trimmedDescription = typeof description === "string" ? description.trim() : "";
    const cleanPhotos = Array.isArray(evidencePhotos)
      ? evidencePhotos
          .map((p) => (typeof p === "string" ? p.trim() : ""))
          .filter(Boolean)
      : [];

    if (type === changeOrderType.scopeExpansion) {
      if (!trimmedDescription || cleanPhotos.length < 1) {
        throw new Error(contractErrors.CHANGE_ORDER_DETAILS_REQUIRED);
      }
      if (
        contract.status === contractStatus.arrivedAtMember &&
        (contract.unboxingPhotos || []).length < UNBOXING_MIN_PHOTOS
      ) {
        throw new Error(contractErrors.CHANGE_ORDER_UNBOXING_REQUIRED);
      }
    }

    // Auto-expire any stale PENDING change orders before enforcing max-1-pending
    const livePending = await expireStalePendingChangeOrders(contract, publish);
    if (livePending.length > 0) {
      throw new Error(contractErrors.CHANGE_ORDER_ALREADY_PENDING);
    }

    // Best-effort client address prefill for Stripe Tax (matches createContractCheckout)
    let customerEmail = null;
    let customerShipping = null;
    let customerDbId = null;
    try {
      const client = await userRepository.findById(contract.clientId);
      customerEmail = client?.email || null;
      customerDbId = client?._id ? String(client._id) : null;
      customerShipping =
        client?.addressLineOne && client?.city && client?.zipcode
          ? {
              name: [client.firstName, client.lastName].filter(Boolean).join(" ") || undefined,
              line1: client.addressLineOne,
              line2: client.addressLineTwo || undefined,
              city: client.city,
              state: client.state || undefined,
              postal_code: client.zipcode,
              country: client.country || "US",
            }
          : null;
    } catch (e) {
      console.log(`[CHANGE_ORDER_PREFILL_SKIP] contract ${contractId}: ${e.message}`);
    }

    const changeOrderId = new mongoose.Types.ObjectId();
    const platformFeeCents = Math.round(normalizedAmount * platformFee.rate * 100);
    const payoutAmountCents = amountCents - platformFeeCents;
    const platformFeeDollars = platformFeeCents / 100;
    const payoutAmountDollars = payoutAmountCents / 100;

    const session = await createSupplementalCheckoutSession({
      connectAccountId: member.stripeConnectAccountId,
      amount: normalizedAmount,
      contractId: contract._id.toString(),
      changeOrderId: changeOrderId.toString(),
      title: trimmedTitle,
      orderRef: contract.orderRef || null,
      customerEmail,
      customerShipping,
      dbUserId: customerDbId,
    });

    const now = new Date();
    const changeOrderDoc = {
      _id: changeOrderId,
      type,
      title: trimmedTitle,
      description: trimmedDescription || null,
      evidencePhotos: cleanPhotos,
      amount: normalizedAmount,
      platformFee: platformFeeDollars,
      payoutAmount: payoutAmountDollars,
      taxFee: 0,
      refundedCents: 0,
      status: changeOrderStatus.pending,
      checkoutUrl: session.url,
      stripeCheckoutSessionId: session.id,
      stripeRefundIds: [],
      proposedBy: member._id || memberDbId,
      proposedAt: now,
      expiresAt: session.expiresAt,
    };

    const updatedContract = await contractRepository.pushPendingChangeOrder(
      contract._id,
      CHANGE_ORDER_ELIGIBLE_STATUSES,
      changeOrderDoc,
      {
        event: contractEvent.changeOrderProposed,
        date: now,
        actor: "member",
        reason: `${
          type === changeOrderType.scopeExpansion ? "Scope expansion" : "Upsell"
        }: ${trimmedTitle} ($${normalizedAmount.toFixed(2)})`,
      }
    );

    if (!updatedContract) {
      if (session?.id) {
        await expireCheckoutSession(session.id).catch(() => {});
      }
      throw new Error(contractErrors.CHANGE_ORDER_ALREADY_PENDING);
    }

    // Ensure contract chat exists (auto-create & link if missing)
    let chatId = contract.chatId;
    if (!chatId) {
      const chatName =
        `${contract.shoeDetails?.brand || ""} ${contract.shoeDetails?.model || ""}`.trim() ||
        "Contract Chat";
      const savedChat = await chatRepository.createChat({
        name: chatName,
        memberId: contract.memberId,
        userId: contract.clientId,
        contractId: contract._id,
      });
      chatId = savedChat._id;
      await contractRepository.updateById(contract._id, {
        chatId,
        $push: { timeline: { event: contractEvent.chatInitiated, date: new Date() } },
      });
    }

    const newMessage = await chatRepository.createMessage({
      senderId: memberDbId.toString(),
      content: `Change order proposal: ${trimmedTitle} ($${normalizedAmount.toFixed(2)})`,
      senderType: "MEMBER",
      chatId: chatId.toString(),
      type: "CHANGE_ORDER_PROPOSAL",
      metadata: {
        price: normalizedAmount,
        checkoutUrl: session.url,
        checkoutSessionId: session.id,
        expiresAt: session.expiresAt,
        status: "pending",
        changeOrderId: changeOrderId.toString(),
        changeOrderType: type,
        title: trimmedTitle,
        description: trimmedDescription || null,
        evidencePhotos: cleanPhotos,
      },
    });

    if (newMessage?._id) {
      changeOrderDoc.messageId = newMessage._id;
      await contractRepository.setChangeOrderMessageId(
        contract._id,
        changeOrderId,
        newMessage._id
      );
      await chatRepository.updateChatById(chatId, {
        $push: { messages: newMessage._id },
      });
      if (publish) {
        publish(`MESSAGE_CREATED ${chatId}`, {
          subscribeToChat: toMessagePayload(newMessage),
        });
      }
    }

    return {
      ...changeOrderDoc,
      id: changeOrderId.toString(),
    };
  },

  /**
   * Client declines a pending supplemental change order. Expires the Stripe
   * checkout session and marks the chat proposal card as "declined".
   */
  async declineChangeOrder(
    contractId,
    changeOrderId,
    clientDbId,
    reason = "",
    publish = null
  ) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (!clientDbId || contract.clientId.toString() !== clientDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }

    const co = (contract.changeOrders || []).find(
      (c) => String(c._id || c.id) === String(changeOrderId)
    );
    if (!co) {
      throw new Error(contractErrors.CHANGE_ORDER_NOT_FOUND);
    }
    if (co.status !== changeOrderStatus.pending) {
      throw new Error(contractErrors.CHANGE_ORDER_ALREADY_SETTLED);
    }

    const now = new Date();
    const trimmedReason = typeof reason === "string" ? reason.trim() : "";
    const transitioned = await contractRepository.transitionPendingChangeOrder(
      contract._id,
      co._id || changeOrderId,
      changeOrderStatus.declined,
      {
        respondedAt: now,
        declineReason: trimmedReason || null,
        timelineEntry: {
          event: contractEvent.changeOrderDeclined,
          date: now,
          actor: "client",
          reason: trimmedReason || `Declined change order: ${co.title}`,
        },
      }
    );
    if (!transitioned) {
      throw new Error(contractErrors.CHANGE_ORDER_ALREADY_SETTLED);
    }

    if (co.stripeCheckoutSessionId) {
      await expireCheckoutSession(co.stripeCheckoutSessionId).catch(() => {});
    }
    await updateChangeOrderMessageStatus(co, contract.chatId, "declined", publish);

    return true;
  },

  /**
   * Owning member cancels (withdraws) a pending supplemental change order.
   * Expires the Stripe checkout session and marks the chat card as "canceled".
   */
  async cancelChangeOrder(contractId, changeOrderId, memberDbId, publish = null) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (!memberDbId || contract.memberId.toString() !== memberDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }

    const co = (contract.changeOrders || []).find(
      (c) => String(c._id || c.id) === String(changeOrderId)
    );
    if (!co) {
      throw new Error(contractErrors.CHANGE_ORDER_NOT_FOUND);
    }
    if (co.status !== changeOrderStatus.pending) {
      throw new Error(contractErrors.CHANGE_ORDER_ALREADY_SETTLED);
    }

    const now = new Date();
    const transitioned = await contractRepository.transitionPendingChangeOrder(
      contract._id,
      co._id || changeOrderId,
      changeOrderStatus.canceled,
      {
        respondedAt: now,
        timelineEntry: {
          event: contractEvent.changeOrderCanceled,
          date: now,
          actor: "member",
          reason: `Canceled change order: ${co.title}`,
        },
      }
    );
    if (!transitioned) {
      throw new Error(contractErrors.CHANGE_ORDER_ALREADY_SETTLED);
    }

    if (co.stripeCheckoutSessionId) {
      await expireCheckoutSession(co.stripeCheckoutSessionId).catch(() => {});
    }
    await updateChangeOrderMessageStatus(co, contract.chatId, "canceled", publish);

    return true;
  },

  /**
   * Member confirms the return box is with the carrier. Idempotent with the
   * Shippo scan webhook (transition() no-ops when already RETURN_SHIPPED),
   * so the button and a later carrier scan can never double-advance.
   */
  async markReturnShipped(contractId, memberDbId) {
    const contract = memberDbId
      ? await contractRepository.findByIdForParty(contractId, memberDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.memberId.toString() !== memberDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    if (contract.status === contractStatus.returnShipped) {
      return true;
    }
    if (contract.status === contractStatus.readyForReturn) {
      if (!hasOutboundLabelArtifact(contract)) {
        // A manual "shipped" click is a final chance to mint; if Shippo still
        // fails, do not advance into a label-less shipment.
        await this.ensureOutboundLabel(contractId, {
          actor: "member",
          isAdmin: false,
          throwOnError: true,
        });
      }
      const fresh = await contractRepository.findById(contractId);
      if (!fresh?.outboundTracking?.trackingNumber && !fresh?.outboundLabelUrl) {
        throw new Error(contractErrors.OUTBOUND_LABEL_NOT_READY);
      }
      // transitionTo returns the updated doc — resolvers expose Boolean!.
      await this.transitionTo(contractId, contractStatus.returnShipped, {
        timelinePayload: { event: contractEvent.returnShipped },
      });
      return true;
    }
    if (contract.status === contractStatus.awaitingReturnForRefund) {
      if (!hasOutboundLabelArtifact(contract)) {
        await this.ensureOutboundLabel(contractId, {
          actor: "member",
          isAdmin: false,
          allowApprovedReturn: true,
          throwOnError: true,
        });
      }
      const fresh = await contractRepository.findById(contractId);
      if (!fresh?.outboundTracking?.trackingNumber && !fresh?.outboundLabelUrl) {
        throw new Error(contractErrors.OUTBOUND_LABEL_NOT_READY);
      }
      if (hasReturnShippedInCurrentCycle(fresh)) {
        return true;
      }
      const updated = await contractRepository.updateIfStatusUnlocked(
        contractId,
        contractStatus.awaitingReturnForRefund,
        {
          $push: {
            timeline: {
              event: contractEvent.returnShipped,
              date: new Date(),
              actor: "member",
              reason:
                "Member marked return shipment dropped off (awaiting return for refund)",
            },
          },
        }
      );
      if (!updated) {
        throw new Error(contractErrors.BAD_TRANSITION);
      }
      return true;
    }
    if (contract.status === contractStatus.underManualReview) {
      if (
        !hasOutboundLabelArtifact(contract) ||
        (!contract.outboundTracking?.trackingNumber && !contract.outboundLabelUrl)
      ) {
        throw new Error(contractErrors.OUTBOUND_LABEL_NOT_READY);
      }
      if (hasReturnShippedInCurrentCycle(contract)) {
        return true;
      }
      const updated = await contractRepository.updateIfStatusUnlocked(
        contractId,
        contractStatus.underManualReview,
        {
          $push: {
            timeline: {
              event: contractEvent.returnShipped,
              date: new Date(),
              actor: "member",
              reason:
                "Member marked return shipment dropped off while under manual review",
            },
          },
        }
      );
      if (!updated) {
        throw new Error(contractErrors.BAD_TRANSITION);
      }
      return true;
    }
    throw new Error(contractErrors.BAD_TRANSITION);
  },

  /**
   * Member-snapped packed-box evidence for the return leg (mirrors the
   * client §1b flow). Optional, never a gate — taken in the return-label
   * modal after printing, capped at a soft max of 3.
   */
  async uploadReturnPackagingPhotos(contractId, memberDbId, keys = []) {
    const contract = memberDbId
      ? await contractRepository.findByIdForParty(contractId, memberDbId)
      : null;
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.memberId.toString() !== memberDbId.toString()) {
      throw new Error(contractErrors.UNAUTHORIZED);
    }
    if (!isReturnAuthorizedForMember(contract)) {
      throw new Error(contractErrors.BAD_TRANSITION);
    }
    const RETURN_PACKAGING_SOFT_MAX = 3;
    const room = Math.max(0, RETURN_PACKAGING_SOFT_MAX - (contract.returnPackagingPhotos || []).length);
    const toAdd = (keys || []).slice(0, room);
    if (toAdd.length === 0) {
      return true;
    }
    await contractRepository.updateById(contractId, {
      $push: {
        returnPackagingPhotos: { $each: toAdd },
        timeline: { event: contractEvent.returnPackagingPhotosUploaded, date: new Date() },
      },
    });
    return true;
  },

  /**
   * Central state machine transition method.
   * Validates allowed transitions via assertTransition.
   */
  async transitionTo(
    contractId,
    toStatus,
    {
      isAdmin = false,
      timelinePayload = {},
      extraUpdates = {},
      expectedStatus = null,
      conflictError = contractErrors.BAD_TRANSITION,
    } = {}
  ) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    assertTransition(contract.status, toStatus, isAdmin);

    const update = { status: toStatus, ...extraUpdates };
    if (timelinePayload.event) {
      update.$push = {
        timeline: {
          event: timelinePayload.event,
          date: new Date(),
          ...(timelinePayload.reason !== undefined ? { reason: timelinePayload.reason } : {}),
          ...(timelinePayload.actor !== undefined ? { actor: timelinePayload.actor } : {}),
          ...(typeof timelinePayload.refundCents === "number" ? { refundCents: timelinePayload.refundCents } : {}),
        },
      };
    }
    if (expectedStatus) {
      // Atomic compare-and-set: lose the race → the expected state is gone.
      const updated = await contractRepository.updateIfStatus(contractId, expectedStatus, update);
      if (!updated) {
        throw new Error(conflictError);
      }
      return updated;
    }
    return await contractRepository.updateById(contractId, update, { new: true });
  },

  /**
   * Cancels a contract and performs stage-appropriate teardown:
   * - Stage A (Pre-payment): expires pending checkout sessions & cancels chat proposals
   * - Stage B (READY_TO_SHIP): refunds client minus non-recoverable label fees (shipping + insurance) and processing fees
   * - Stage C+ (INBOUND_SHIPPED onward): throws CANCEL_NOT_ALLOWED for clients/members. Admin force-cancel
   *   supported without auto-refund (goes to manual/prorated review per mid-flight policy).
   */
  async cancelContract(contractId, reason = "", ctx = {}, publish = null) {
    const isAdmin = ctx?.role === "admin";
    let contract;
    if (isAdmin) {
      contract = await contractRepository.findById(contractId);
    } else {
      const requesterDbId = ctx?.dbUser?._id;
      if (!requesterDbId) {
        throw new Error(contractErrors.UNAUTHORIZED);
      }
      contract = await contractRepository.findByIdForParty(contractId, requesterDbId);
    }

    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }

    if (contract.status === contractStatus.canceled || contract.status === contractStatus.completed) {
      throw new Error(contractErrors.ALREADY_CANCELED);
    }

    // Members can only cancel pre-payment; once paid (READY_TO_SHIP), only client or admin can cancel
    const cancellableStatuses =
      ctx?.role === "member"
        ? [
            contractStatus.pendingReview,
            contractStatus.priceProposed,
            contractStatus.awaitingPayment,
          ]
        : [
            contractStatus.pendingReview,
            contractStatus.priceProposed,
            contractStatus.awaitingPayment,
            contractStatus.readyToShip,
          ];

    if (!isAdmin && !cancellableStatuses.includes(contract.status)) {
      throw new Error(contractErrors.CANCEL_NOT_ALLOWED);
    }

    const isReadyToShip = contract.status === contractStatus.readyToShip;
    if (isReadyToShip) {
      const claimed = await contractRepository.claimForResolution(
        contract._id,
        contractStatus.readyToShip
      );
      if (!claimed) {
        throw new Error(contractErrors.CANCEL_NOT_ALLOWED);
      }
    }

    let moneyMoved = false;
    try {
      const actor = ctx?.role || "client";
      let refundCents = 0;

      // Stage B: Post-payment cancellation — gate auto-refund strictly to READY_TO_SHIP.
      // Post-shipment admin cancels (INBOUND_SHIPPED, WORK_IN_PROGRESS, etc.) do NOT auto-refund
      // service-minus-labels because member labor/materials must be reviewed manually per mid-flight policy.
      if (isReadyToShip && contract.stripePaymentIntentId) {
        const hasLabels = Boolean(
          contract.inboundShipmentId ||
          contract.inboundTransactionId ||
          contract.inboundLabelUrl ||
          contract.outboundShipmentId ||
          contract.outboundTransactionId ||
          contract.outboundLabelUrl
        );
        // Deferred outbound means only the inbound label exists at this stage.
        // Use the real purchased cost when recorded; older contracts that
        // predate labelCostActual keep the legacy full-roundtrip deduction.
        const labelCost =
          Number(contract.labelCostActual) > 0
            ? Number(contract.labelCostActual)
            : hasLabels
              ? (contract.shippingFee || 0) + (contract.insuranceFee || 0)
              : 0;
        const labelCostCents = Math.round(labelCost * 100);

        let details = null;
        try {
          details = await getPaymentIntentDetails(contract.stripePaymentIntentId);
        } catch (err) {
          console.error("Failed to retrieve payment intent details:", err);
        }

        const totalPaidDollars =
          (contract.proposedPrice ?? contract.price ?? 0) +
          (contract.shippingFee || 0) +
          (contract.insuranceFee || 0) +
          (contract.taxFee || 0);
        const totalPaidCents = details?.amountTotalCents ?? Math.round(totalPaidDollars * 100);
        const stripeFeeCents = details?.feeCents ?? Math.round(totalPaidCents * 0.029 + 30);

        refundCents = Math.max(0, totalPaidCents - labelCostCents - stripeFeeCents);

        if (refundCents > 0) {
          await refundContractPayment({
            paymentIntentId: contract.stripePaymentIntentId,
            amountCents: refundCents,
            reason: "requested_by_customer",
            contractId: contract._id,
          });
          moneyMoved = true;
          if (typeof contractRepository.recordBaseRefund === "function") {
            await contractRepository.recordBaseRefund(contract._id, refundCents);
          }
        }
      }

      const extraUpdates = {};
      if (isReadyToShip) {
        extraUpdates.disputeResolutionInProgress = false;
      }
      if (contract.stripePaymentIntentId) {
        extraUpdates.payoutStatus = payoutStatus.canceled;
        extraUpdates.payoutAmount = 0;
        extraUpdates.platformFee = 0;
        if (refundCents > 0) {
          extraUpdates.refundedAmount = Math.round(refundCents) / 100;
        }
      }

      await this.transitionTo(contract._id, contractStatus.canceled, {
        isAdmin,
        timelinePayload: {
          event: contractEvent.contractCanceled,
          reason,
          actor,
          refundCents,
        },
        extraUpdates,
        expectedStatus: contract.status,
        conflictError: contractErrors.CANCEL_NOT_ALLOWED,
      });

      await teardownCanceledContractMessaging(contract, {
        reason: "Auto-canceled due to contract cancellation",
        actor,
        publish,
      });

      return true;
    } catch (err) {
      if (isReadyToShip && !moneyMoved) {
        await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      }
      throw err;
    }
  },

  /**
   * Admin-only ban cancellation helper for READY_TO_SHIP and pre-payment
   * contracts:
   * - Acquires atomic claimForResolution for READY_TO_SHIP before moving money.
   * - When bannedPartyRole === "member" on READY_TO_SHIP: refunds 100% of
   *   remaining captured funds via refundAcrossContractPayments + persistRefundedPi.
   * - Requests async Shippo refund on unused inboundTransactionId (fail-safe).
   * - Records unrecovered sunk costs as MemberLedgerEntry (Stripe fee + label
   *   cost ONLY when Shippo refund failed/errored, never double-charging postage).
   * - Atomically transitions to CANCELED and expires all checkout sessions,
   *   pending chat proposals, and pending change orders.
   */
  async cancelContractForBan(
    contractId,
    { reason = "", bannedPartyRole = "member", adminActor } = {},
    publish = null
  ) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (
      contract.status === contractStatus.canceled ||
      contract.status === contractStatus.completed
    ) {
      throw new Error(contractErrors.ALREADY_CANCELED);
    }

    const prePaymentStatuses = [
      contractStatus.pendingReview,
      contractStatus.priceProposed,
      contractStatus.awaitingPayment,
    ];
    const isPrePayment = prePaymentStatuses.includes(contract.status);
    const isReadyToShip = contract.status === contractStatus.readyToShip;
    if (!isPrePayment && !isReadyToShip) {
      throw new Error(contractErrors.CANCEL_NOT_ALLOWED);
    }

    if (isReadyToShip) {
      const claimed = await contractRepository.claimForResolution(
        contract._id,
        contractStatus.readyToShip
      );
      if (!claimed) {
        throw new Error(contractErrors.CANCEL_NOT_ALLOWED);
      }
    }

    const actor = adminActor || "admin";
    const cancelReason = reason || "Canceled due to account suspension";
    const expectedStatus = contract.status;
    let moneyMoved = false;

    try {
      let totalRefundedCents = 0;
      let inboundLabelRefundId = null;
      let inboundLabelRefundStatus = null;
      let shippoRefundFailed = false;
      let sunkCostCents = 0;
      let unrecoveredLabelCents = 0;

      if (isReadyToShip) {
        let details = null;
        if (contract.stripePaymentIntentId) {
          try {
            details = await getPaymentIntentDetails(contract.stripePaymentIntentId);
          } catch (err) {
            console.error("Failed to retrieve payment intent details:", err);
          }
        }
        const totalPaidDollars =
          (contract.proposedPrice ?? contract.price ?? 0) +
          (contract.shippingFee || 0) +
          (contract.insuranceFee || 0) +
          (contract.taxFee || 0);
        const totalPaidCents =
          details?.amountTotalCents ??
          (contract.baseCapturedCents != null && Number.isFinite(Number(contract.baseCapturedCents))
            ? Number(contract.baseCapturedCents)
            : Math.round(totalPaidDollars * 100));
        const stripeFeeCents =
          details?.feeCents ??
          (totalPaidCents > 0 ? Math.round(totalPaidCents * 0.029 + 30) : 0);

        const hasLabels = Boolean(
          contract.inboundShipmentId ||
          contract.inboundTransactionId ||
          contract.inboundLabelUrl ||
          contract.outboundShipmentId ||
          contract.outboundTransactionId ||
          contract.outboundLabelUrl
        );
        const labelCost =
          Number(contract.labelCostActual) > 0
            ? Number(contract.labelCostActual)
            : hasLabels
              ? (contract.shippingFee || 0) + (contract.insuranceFee || 0)
              : 0;
        const labelCostCents = Math.round(labelCost * 100);

        if (bannedPartyRole === "member") {
          if (hasRefundablePayment(contract)) {
            const refundRes = await refundAcrossContractPayments({
              contract,
              amountCents: null,
              reason: "requested_by_customer",
              metadata: {
                banCancel: "true",
                bannedPartyRole: "member",
                ...(reason ? { adminReason: String(reason).slice(0, 500) } : {}),
              },
              idempotencyPrefix: `ban_cancel_refund_${contract._id}`,
              onPiRefunded: async (target, sliceCents, refund) => {
                moneyMoved = true;
                await persistRefundedPi(contract._id, target, sliceCents, refund);
              },
            });
            totalRefundedCents = refundRes?.totalRefundedCents || 0;
          }
        } else if (hasRefundablePayment(contract)) {
          const clientRefundCents = Math.max(
            0,
            totalPaidCents - labelCostCents - stripeFeeCents
          );
          if (clientRefundCents > 0) {
            const refundRes = await refundAcrossContractPayments({
              contract,
              amountCents: clientRefundCents,
              reason: "requested_by_customer",
              metadata: {
                banCancel: "true",
                bannedPartyRole: String(bannedPartyRole || "client"),
                ...(reason ? { adminReason: String(reason).slice(0, 500) } : {}),
              },
              idempotencyPrefix: `ban_cancel_refund_${contract._id}`,
              onPiRefunded: async (target, sliceCents, refund) => {
                moneyMoved = true;
                await persistRefundedPi(contract._id, target, sliceCents, refund);
              },
            });
            totalRefundedCents = refundRes?.totalRefundedCents || clientRefundCents;
          }
        }

        // Fail-safe Shippo refund for unused inbound label
        if (contract.inboundTransactionId) {
          try {
            const labelRefund = await shippingService.refundLabel(
              contract.inboundTransactionId
            );
            inboundLabelRefundId = labelRefund?.id || null;
            const rawStatus = String(labelRefund?.status || "QUEUED").toUpperCase();
            if (rawStatus === "SUCCESS") {
              inboundLabelRefundStatus = "SUCCESS";
            } else if (rawStatus === "ERROR" || rawStatus === "FAILED") {
              inboundLabelRefundStatus = "FAILED";
              shippoRefundFailed = true;
            } else {
              inboundLabelRefundStatus = "QUEUED";
            }
          } catch (shippoErr) {
            console.error(
              `[BAN_CANCEL] Shippo refund failed for contract ${contract._id} txn ${contract.inboundTransactionId}:`,
              shippoErr?.message || shippoErr
            );
            inboundLabelRefundStatus = "FAILED";
            shippoRefundFailed = true;
          }
        }

        if (bannedPartyRole === "member") {
          unrecoveredLabelCents = shippoRefundFailed ? labelCostCents : 0;
          sunkCostCents = Math.max(0, stripeFeeCents + unrecoveredLabelCents);
        }
      }

      const extraUpdates = {};
      if (isReadyToShip) {
        extraUpdates.disputeResolutionInProgress = false;
      }
      if (inboundLabelRefundId) {
        extraUpdates.inboundLabelRefundId = inboundLabelRefundId;
      }
      if (inboundLabelRefundStatus) {
        extraUpdates.inboundLabelRefundStatus = inboundLabelRefundStatus;
      }
      if (contract.stripePaymentIntentId || totalRefundedCents > 0) {
        extraUpdates.payoutStatus = payoutStatus.canceled;
        extraUpdates.payoutAmount = 0;
        extraUpdates.platformFee = 0;
        if (totalRefundedCents > 0) {
          extraUpdates.refundedAmount = Math.round(totalRefundedCents) / 100;
        }
      }

      await this.transitionTo(contract._id, contractStatus.canceled, {
        isAdmin: true,
        timelinePayload: {
          event: contractEvent.contractCanceled,
          reason: cancelReason,
          actor,
          refundCents: totalRefundedCents,
        },
        extraUpdates,
        expectedStatus,
        conflictError: contractErrors.CANCEL_NOT_ALLOWED,
      });

      await teardownCanceledContractMessaging(contract, {
        reason: cancelReason,
        actor,
        publish,
      });

      if (
        isReadyToShip &&
        bannedPartyRole === "member" &&
        contract.memberId &&
        sunkCostCents > 0
      ) {
        try {
          await memberLedgerRepository.create({
            memberId: contract.memberId,
            contractId: contract._id,
            orderRef: contract.orderRef || undefined,
            type: ledgerEntryType.other,
            amountCents: sunkCostCents,
            settledCents: 0,
            reason:
              shippoRefundFailed && unrecoveredLabelCents > 0
                ? `Ban cancellation sunk costs (Stripe fee + unrecovered shipping label): ${cancelReason}`
                : `Ban cancellation sunk costs (non-refundable Stripe fee): ${cancelReason}`,
            createdBy: actor,
            status: ledgerEntryStatus.outstanding,
          });
        } catch (ledgerErr) {
          console.error(
            `[BAN_CANCEL] failed to record member ledger debt for contract ${contract._id}:`,
            ledgerErr?.message || ledgerErr
          );
        }
      }

      return true;
    } catch (err) {
      if (isReadyToShip && !moneyMoved) {
        await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      }
      throw err;
    }
  },

  /**
   * Tracked client access to the inbound shipping label. Verifies client
   * ownership, READY_TO_SHIP status, label presence, and that neither party is
   * banned, then atomically records first access time & increments access count.
   */
  async accessInboundLabel(contractId, ctx) {
    const clientDbId = ctx?.dbUser?._id;
    const contract = clientDbId
      ? await contractRepository.findByIdForParty(contractId, clientDbId)
      : null;
    if (!contract || String(contract.clientId) !== String(clientDbId)) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (
      contract.status !== contractStatus.readyToShip ||
      !contract.inboundLabelUrl
    ) {
      throw new Error(contractErrors.INBOUND_LABEL_UNAVAILABLE);
    }
    const [member, client] = await Promise.all([
      contract.memberId ? memberRepository.findById(contract.memberId) : null,
      contract.clientId ? userRepository.findById(contract.clientId) : null,
    ]);
    const isBanned = (doc) =>
      Boolean(doc && (doc.isActive === false || doc.suspendedAt || doc.deletedAt));
    if (isBanned(member) || isBanned(client)) {
      throw new Error(contractErrors.INBOUND_LABEL_UNAVAILABLE);
    }
    await contractRepository.recordInboundLabelAccess(contract._id, new Date());
    return contract.inboundLabelUrl;
  },

  async getContractMember(memberId) {
    return await memberRepository.findById(memberId);
  },

  async getContractClient(clientId) {
    return await userRepository.findById(clientId);
  },

  computeContractPnL(contract) {
    return computeContractPnL(contract);
  },

  async getDisputeQueue({ limit = 20, offset = 0 } = {}) {
    const contracts = await contractRepository.findFlagged();
    const uniqIds = (ids) => [...new Set(ids.filter(Boolean).map(String))];
    const [clientDisputeCounts, memberDisputeCounts] = await Promise.all([
      contractRepository.countDisputedByClients(uniqIds((contracts || []).map((c) => c.clientId))),
      contractRepository.countDisputedByMembers(uniqIds((contracts || []).map((c) => c.memberId))),
    ]);
    const enriched = await Promise.all(
      contracts.map(async (c) => {
        const [member, client] = await Promise.all([
          memberRepository.findById(c.memberId),
          userRepository.findById(c.clientId),
        ]);
        const clientName = client
          ? `${client.firstName || ""} ${client.lastName || ""}`.trim() || client.email || "Unknown"
          : "Unknown";
        const memberName = member
          ? `${member.firstName || ""} ${member.lastName || ""}`.trim() || member.businessName || "Unknown"
          : "Unknown";
        const price = Number(c.price ?? c.proposedPrice ?? 0);
        const declared = Number(c.declaredMarketValue || 0);
        const ratio = price > 0 ? declared / price : declared;
        const severityScore = Math.round((ratio * 10 + declared) * 10) / 10;

        const disputeTimeline = findLatestTimelineEvent(c.timeline, [
          contractEvent.disputeOpened,
          contractEvent.chargebackOpened,
        ]);
        const disputeOpenedAt = disputeTimeline?.date ? new Date(disputeTimeline.date).toISOString() : null;
        const returnDeliveredAt = c.pendingResolution?.returnDeliveredAt
          ? new Date(c.pendingResolution.returnDeliveredAt).toISOString()
          : null;

        return {
          id: c._id.toString(),
          orderRef: c.orderRef || c._id.toString(),
          status: c.status,
          clientName,
          clientId: c.clientId ? c.clientId.toString() : "",
          memberName,
          memberId: c.memberId ? c.memberId.toString() : "",
          servicePrice: price,
          declaredMarketValue: declared,
          disputeOpenedAt,
          disputeOpenedBy: disputeTimeline?.actor || null,
          disputeOpenReason: disputeTimeline?.reason || null,
          // Prior disputes EXCLUDING this one (current contract is in the counts).
          clientPriorDisputes: Math.max(0, (clientDisputeCounts[String(c.clientId)] || 0) - 1),
          memberPriorDisputes: Math.max(0, (memberDisputeCounts[String(c.memberId)] || 0) - 1),
          createdAt: c.createdAt ? new Date(c.createdAt).toISOString() : new Date().toISOString(),
          severityScore,
          returnDeliveredAt,
        };
      })
    );

    enriched.sort((a, b) => {
      if (b.severityScore !== a.severityScore) {
        return b.severityScore - a.severityScore;
      }
      return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
    });

    const total = enriched.length;
    const items = enriched.slice(offset, offset + limit);
    return { items, total };
  },

  async getDisputeDetail(orderRef) {
    if (!orderRef) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    let contract = await contractRepository.findByOrderRef(orderRef);
    // Legacy contracts without an orderRef are linked by their _id.
    if (!contract && mongoose.Types.ObjectId.isValid(orderRef)) {
      contract = await contractRepository.findById(orderRef);
    }
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }

    let chatMessages = [];
    if (contract.chatId) {
      const messages = await chatRepository.findMessagesByChatId(contract.chatId);
      chatMessages = (messages || []).map((m) => ({
        id: m._id.toString(),
        chatId: m.chatId,
        content: m.content || "",
        senderId: m.senderId ? m.senderId.toString() : "",
        createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : new Date().toISOString(),
        senderType: m.senderType || "USER",
        type: m.type,
        metadata: m.metadata,
      }));
    }

    const pnl = computeContractPnL(contract);
    return {
      contract,
      chatMessages,
      pnl,
      changeOrders: contract.changeOrders || [],
      supplementalServiceTotal: contract.supplementalServiceTotal ?? 0,
      baseCapturedCents: contract.baseCapturedCents ?? null,
      baseRefundedCents: contract.baseRefundedCents ?? 0,
    };
  },

  async resolveDisputeForUser(contractId, { banMember, banUser, reason, adminActor, publish } = {}) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.status !== contractStatus.underManualReview) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    const claimed = await contractRepository.claimForResolution(
      contract._id,
      contractStatus.underManualReview
    );
    if (!claimed) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    let moneyMoved = false;
    let refundIds = [];
    try {
      if (hasRefundablePayment(contract)) {
        await refundAcrossContractPayments({
          contract,
          amountCents: null,
          // Stripe's `reason` is a fixed enum; our own outcome goes in metadata.
          reason: "requested_by_customer",
          metadata: {
            disputeOutcome: "dispute_resolved_customer",
            ...(reason ? { adminReason: String(reason).slice(0, 500) } : {}),
          },
          idempotencyPrefix: `dispute_refund_user_${contract._id}`,
          onPiRefunded: async (target, sliceCents, refund) => {
            moneyMoved = true;
            if (refund?.id) refundIds.push(refund.id);
            await persistRefundedPi(contract._id, target, sliceCents, refund);
          },
        });
      }

      const fullCapturedCents = Math.round(
        ((contract.price ?? contract.proposedPrice ?? 0) +
          (contract.shippingFee || 0) +
          (contract.insuranceFee || 0) +
          (contract.taxFee || 0)) *
          100
      );

      const now = new Date();
      const resolved = await contractRepository.updateIfStatus(contract._id, contractStatus.underManualReview, {
        status: contractStatus.canceled,
        payoutStatus: payoutStatus.canceled,
        payoutAmount: 0,
        platformFee: 0,
        refundedAmount: fullCapturedCents / 100,
        preDisputeStatus: null,
        preDisputePayoutStatus: null,
        disputeResolutionInProgress: false,
        $push: {
          timeline: {
            $each: [
              {
                event: contractEvent.adminRuledForUser,
                date: now,
                reason: reason || "Admin ruled in favor of customer",
                actor: adminActor || "admin",
                refundCents: fullCapturedCents,
              },
              {
                event: contractEvent.disputeResolved,
                date: now,
                actor: adminActor || "admin",
              },
            ],
          },
        },
      });
      if (!resolved) {
        // Another admin resolved/dismissed the dispute between our read and write.
        throw new Error(contractErrors.DISPUTE_NOT_OPEN);
      }
    } catch (err) {
      if (!moneyMoved) {
        await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      } else {
        console.error(
          `[DISPUTE_SETTLEMENT] contract ${contract._id} refund=${refundIds.join(",") || "none"} moved money before persistence failure:`,
          err?.message || err
        );
      }
      throw err;
    }

    if (banMember && contract.memberId) {
      await applyBan(contract.memberId, "member", { adminActor, reason, publish });
    }

    if (banUser && contract.clientId) {
      await applyBan(contract.clientId, "client", { adminActor, reason, publish });
    }

    return true;
  },

  async resolveDisputeForMember(contractId, { banUser, banMember, reason, adminActor, publish } = {}) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.status !== contractStatus.underManualReview) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }
    if (
      contract.payoutStatus === payoutStatus.paid ||
      Boolean(contract.stripeTransferId) ||
      Boolean(contract.paidAt)
    ) {
      throw new Error(contractErrors.NO_PENDING_PAYOUT);
    }

    const member = await memberRepository.findById(contract.memberId);
    if (!member?.stripeConnectAccountId) {
      throw new Error(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
    }

    const amountCents = Math.round((contract.payoutAmount || 0) * 100);
    if (!Number.isFinite(amountCents) || amountCents <= 0) {
      throw new Error(contractErrors.INVALID_PAYOUT_AMOUNT);
    }
    const { netCents, plan } = await this.planDebtNetting(contract.memberId, amountCents);

    const claimed = await contractRepository.claimForResolution(
      contract._id,
      contractStatus.underManualReview
    );
    if (!claimed) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    let moneyMoved = false;
    let transfer = null;
    try {
      if (netCents > 0) {
        transfer = await releasePayoutToMember(
          member.stripeConnectAccountId,
          netCents,
          contractId.toString()
        );
        moneyMoved = true;
      }
      const now = new Date();
      const withheldCents = amountCents - netCents;
      const resolutionEvents = [
        {
          event: contractEvent.adminRuledForMember,
          date: now,
          reason: reason || "Admin ruled in favor of restorer",
          actor: adminActor || "admin",
        },
        {
          event: contractEvent.disputeResolved,
          date: now,
          actor: adminActor || "admin",
        },
      ];
      if (withheldCents > 0) {
        resolutionEvents.push({
          event: contractEvent.payoutWithheldForDebt,
          date: now,
          reason: `Withheld $${(withheldCents / 100).toFixed(2)} of $${(amountCents / 100).toFixed(2)} payout against member debt`,
          actor: adminActor || "admin",
        });
      }
      await this.settleAndMarkPaid({
        plan,
        contractId: contract._id,
        update: {
          status: contractStatus.completed,
          payoutStatus: payoutStatus.paid,
          preDisputeStatus: null,
          preDisputePayoutStatus: null,
          disputeResolutionInProgress: false,
          ...(transfer?.id ? { stripeTransferId: transfer.id } : {}),
          paidAt: now,
          $push: {
            timeline: {
              $each: resolutionEvents,
            },
          },
        },
        payingOrderRef: contract.orderRef || contractId.toString(),
        adminActor,
        transferId: transfer?.id,
        expectedStatus: contractStatus.underManualReview,
      });
    } catch (err) {
      if (!moneyMoved) {
        await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      } else {
        console.error(
          `[DISPUTE_SETTLEMENT] contract ${contract._id} transfer=${transfer?.id || "none"} moved money before persistence failure:`,
          err?.message || err
        );
      }
      throw err;
    }

    if (banUser && contract.clientId) {
      await applyBan(contract.clientId, "client", { adminActor, reason, publish });
    }

    if (banMember && contract.memberId) {
      await applyBan(contract.memberId, "member", { adminActor, reason, publish });
    }

    return true;
  },

  async resolveDisputeInconclusive(
    contractId,
    { refundCents = 0, payoutCents = 0, banBoth, banUser, banMember, reason, adminActor, publish } = {}
  ) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.status !== contractStatus.underManualReview) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    const totalCapturedCents = computeContractCapturedCents(contract);
    const maxRefundableCents = computeRemainingRefundableCents(contract);

    // Integer cents only: NaN/float/negative inputs must never reach Stripe.
    if (
      !Number.isInteger(refundCents) ||
      !Number.isInteger(payoutCents) ||
      refundCents < 0 ||
      payoutCents < 0 ||
      !Number.isFinite(totalCapturedCents) ||
      !Number.isFinite(maxRefundableCents) ||
      refundCents > maxRefundableCents ||
      refundCents + payoutCents > maxRefundableCents
    ) {
      throw new Error(contractErrors.INVALID_SPLIT_AMOUNT);
    }

    // Validate everything that can fail BEFORE any money moves: a refund
    // issued and then a failed payout precondition would leave an orphaned
    // refund against a still-open dispute.
    let member = null;
    let nettingPlan = [];
    let netPayoutCents = payoutCents;
    if (payoutCents > 0) {
      if (
        contract.payoutStatus === payoutStatus.paid ||
        Boolean(contract.stripeTransferId) ||
        Boolean(contract.paidAt)
      ) {
        throw new Error(contractErrors.NO_PENDING_PAYOUT);
      }
      member = await memberRepository.findById(contract.memberId);
      if (!member?.stripeConnectAccountId) {
        throw new Error(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
      }
      const netting = await this.planDebtNetting(contract.memberId, payoutCents);
      netPayoutCents = netting.netCents;
      nettingPlan = netting.plan;
    }

    const claimed = await contractRepository.claimForResolution(
      contract._id,
      contractStatus.underManualReview
    );
    if (!claimed) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    let moneyMoved = false;
    let refundIds = [];
    let transfer = null;
    try {
      if (refundCents > 0 && hasRefundablePayment(contract)) {
        await refundAcrossContractPayments({
          contract,
          amountCents: refundCents,
          reason: "requested_by_customer",
          metadata: {
            disputeOutcome: "dispute_inconclusive",
            ...(reason ? { adminReason: String(reason).slice(0, 500) } : {}),
          },
          idempotencyPrefix: `dispute_refund_split_${contract._id}_${refundCents}`,
          onPiRefunded: async (target, sliceCents, refund) => {
            moneyMoved = true;
            if (refund?.id) refundIds.push(refund.id);
            await persistRefundedPi(contract._id, target, sliceCents, refund);
          },
        });
      }

      if (payoutCents > 0 && netPayoutCents > 0) {
        transfer = await releasePayoutToMember(
          member.stripeConnectAccountId,
          netPayoutCents,
          contractId.toString()
        );
        moneyMoved = true;
      }

      const now = new Date();
      const extraUpdates = {
        status: contractStatus.canceled,
        payoutStatus: payoutCents > 0 ? payoutStatus.paid : payoutStatus.canceled,
        payoutAmount: Math.round(payoutCents) / 100,
        platformFee: 0,
        refundedAmount: Math.round(refundCents) / 100,
        preDisputeStatus: null,
        preDisputePayoutStatus: null,
        disputeResolutionInProgress: false,
      };
      if (transfer?.id) {
        extraUpdates.stripeTransferId = transfer.id;
      }
      if (payoutCents > 0) {
        // paidAt marks adjudication even when the whole payout was withheld for debt
        extraUpdates.paidAt = now;
      }

      const withheldCents = payoutCents - netPayoutCents;
      const inconclusiveEvents = [
        {
          event: contractEvent.adminRuledInconclusive,
          date: now,
          reason: reason || "Admin resolved dispute inconclusive",
          actor: adminActor || "admin",
          refundCents,
        },
        {
          event: contractEvent.disputeResolved,
          date: now,
          actor: adminActor || "admin",
        },
      ];
      if (withheldCents > 0) {
        inconclusiveEvents.push({
          event: contractEvent.payoutWithheldForDebt,
          date: now,
          reason: `Withheld $${(withheldCents / 100).toFixed(2)} of $${(payoutCents / 100).toFixed(2)} payout against member debt`,
          actor: adminActor || "admin",
        });
      }

      await this.settleAndMarkPaid({
        plan: nettingPlan,
        contractId: contract._id,
        update: {
          ...extraUpdates,
          $push: {
            timeline: {
              $each: inconclusiveEvents,
            },
          },
        },
        payingOrderRef: contract.orderRef || contractId.toString(),
        adminActor,
        transferId: transfer?.id,
        expectedStatus: contractStatus.underManualReview,
      });
    } catch (err) {
      if (!moneyMoved) {
        await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      } else {
        console.error(
          `[DISPUTE_SETTLEMENT] contract ${contract._id} refund=${refundIds.join(",") || "none"} transfer=${transfer?.id || "none"} moved money before persistence failure:`,
          err?.message || err
        );
      }
      throw err;
    }

    if (banBoth || banMember) {
      if (contract.memberId) {
        await applyBan(contract.memberId, "member", { adminActor, reason, publish });
      }
    }
    if (banBoth || banUser) {
      if (contract.clientId) {
        await applyBan(contract.clientId, "client", { adminActor, reason, publish });
      }
    }

    return true;
  },

  /**
   * False-alarm dismissal ("no action needed"): restores the pre-dispute
   * status + payout state captured at flag time and unfreezes the contract.
   * Older disputes predate the snapshot — pass resumeStatus explicitly.
   * No money moves.
   */
  async dismissDispute(contractId, { resumeStatus, banUser, banMember, reason, adminActor, publish } = {}) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.status !== contractStatus.underManualReview) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }
    const target = resumeStatus || contract.preDisputeStatus;
    if (!target || !disputableStatuses.includes(target)) {
      throw new Error(contractErrors.RESUME_STATUS_UNKNOWN);
    }

    const claimed = await contractRepository.claimForResolution(
      contract._id,
      contractStatus.underManualReview
    );
    if (!claimed) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    try {
      await this.transitionTo(contractId, target, {
        timelinePayload: {
          event: contractEvent.disputeDismissed,
          reason: reason || "Admin dismissed dispute — no action needed",
          actor: adminActor || "admin",
        },
        extraUpdates: {
          payoutStatus: contract.preDisputePayoutStatus || payoutStatus.pending,
          preDisputeStatus: null,
          preDisputePayoutStatus: null,
          disputeResolutionInProgress: false,
        },
        expectedStatus: contractStatus.underManualReview,
        conflictError: contractErrors.DISPUTE_NOT_OPEN,
      });
    } catch (err) {
      await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      throw err;
    }

    if (banMember && contract.memberId) {
      await applyBan(contract.memberId, "member", { adminActor, reason, publish });
    }
    if (banUser && contract.clientId) {
      await applyBan(contract.clientId, "client", { adminActor, reason, publish });
    }

    return true;
  },

  /**
   * Approves a return-for-refund while holding funds until carrier return
   * delivery is confirmed. Moves UNDER_MANUAL_REVIEW -> AWAITING_RETURN_FOR_REFUND.
   */
  async approveReturnForRefund(
    contractId,
    { refundCents = 0, payoutCents = 0, banUser = false, banMember = false, reason, adminActor, publish } = {}
  ) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (contract.status !== contractStatus.underManualReview) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    const normalizedPayoutCents = payoutCents == null ? 0 : payoutCents;
    const totalCapturedCents = computeContractCapturedCents(contract);
    const maxRefundableCents = computeRemainingRefundableCents(contract);

    if (
      !Number.isInteger(refundCents) ||
      !Number.isInteger(normalizedPayoutCents) ||
      refundCents < 0 ||
      normalizedPayoutCents < 0 ||
      !Number.isFinite(totalCapturedCents) ||
      !Number.isFinite(maxRefundableCents) ||
      refundCents > maxRefundableCents ||
      refundCents + normalizedPayoutCents > maxRefundableCents
    ) {
      throw new Error(contractErrors.INVALID_SPLIT_AMOUNT);
    }

    if (normalizedPayoutCents > 0) {
      const member = await memberRepository.findById(contract.memberId);
      if (!member?.stripeConnectAccountId) {
        throw new Error(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
      }
    }

    const claimed = await contractRepository.claimForResolution(
      contract._id,
      contractStatus.underManualReview
    );
    if (!claimed) {
      throw new Error(contractErrors.DISPUTE_NOT_OPEN);
    }

    try {
      const now = new Date();
      const updated = await contractRepository.updateIfStatus(
        contract._id,
        contractStatus.underManualReview,
        {
          status: contractStatus.awaitingReturnForRefund,
          payoutStatus: payoutStatus.frozen,
          disputeResolutionInProgress: false,
          pendingResolution: {
            refundCents,
            payoutCents: normalizedPayoutCents,
            banUser: Boolean(banUser),
            banMember: Boolean(banMember),
            reason: reason || "",
            approvedBy: adminActor || "admin",
            approvedAt: now,
            returnDeliveredAt: null,
          },
          $push: {
            timeline: {
              event: contractEvent.returnForRefundApproved,
              date: now,
              reason: reason || "Approved return-for-refund pending carrier delivery",
              actor: adminActor || "admin",
              refundCents,
            },
          },
        }
      );
      if (!updated) {
        throw new Error(contractErrors.DISPUTE_NOT_OPEN);
      }
      // Immediate containment: a banned party must not wait for carrier
      // delivery (could be days) to lose access. Record applied timestamps so
      // an explicit interim unban isn't undone at completion time, while any
      // failed ban here is still retried in completeReturnForRefund.
      const banFieldUpdates = {};
      if (banMember && contract.memberId) {
        try {
          const banRes = await applyBan(contract.memberId, "member", { adminActor, reason, publish });
          if (banRes) {
            banFieldUpdates["pendingResolution.memberBanAppliedAt"] = new Date();
          }
        } catch (banErr) {
          console.error(
            `[RETURN_FOR_REFUND_BAN] contract ${contract._id} member ban failed:`,
            banErr?.message || banErr
          );
        }
      }
      if (banUser && contract.clientId) {
        try {
          const banRes = await applyBan(contract.clientId, "client", { adminActor, reason, publish });
          if (banRes) {
            banFieldUpdates["pendingResolution.userBanAppliedAt"] = new Date();
          }
        } catch (banErr) {
          console.error(
            `[RETURN_FOR_REFUND_BAN] contract ${contract._id} client ban failed:`,
            banErr?.message || banErr
          );
        }
      }
      if (Object.keys(banFieldUpdates).length > 0) {
        try {
          await contractRepository.updateById(contract._id, { $set: banFieldUpdates });
        } catch (markErr) {
          console.error(
            `[RETURN_FOR_REFUND_BAN] contract ${contract._id} failed to record ban timestamps:`,
            markErr?.message || markErr
          );
        }
      }
      // Best-effort deferred outbound label mint when a return-for-refund is
      // approved before READY_FOR_RETURN. Never rolls back the ruling; admins
      // can retry from the contract detail page if Shippo is unavailable.
      try {
        await this.ensureOutboundLabel(contract._id, {
          actor: adminActor || "admin",
          isAdmin: true,
          throwOnError: false,
        });
      } catch (labelErr) {
        console.log(
          `[RETURN_FOR_REFUND_LABEL_DEFERRED] contract ${contract._id}: ${labelErr.message}`
        );
      }
      return true;
    } catch (err) {
      await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      throw err;
    }
  },

  /**
   * Completes a previously approved return-for-refund: issues Stripe refund,
   * optional Connect payout (netted against member debt), settles the contract,
   * clears pendingResolution, and applies any pending account bans.
   */
  async completeReturnForRefund(contractId, { adminActor, publish } = {}) {
    const contract = await contractRepository.findById(contractId);
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }
    if (
      contract.status !== contractStatus.awaitingReturnForRefund ||
      !contract.pendingResolution
    ) {
      throw new Error(contractErrors.RETURN_NOT_AWAITING);
    }

    const pr = contract.pendingResolution;
    const refundCents = pr.refundCents ?? 0;
    const payoutCents = pr.payoutCents ?? 0;
    const banUser = Boolean(pr.banUser);
    const banMember = Boolean(pr.banMember);
    const reason = pr.reason || "";

    const totalCapturedCents = computeContractCapturedCents(contract);
    const maxRefundableCents = computeRemainingRefundableCents(contract);

    if (
      !Number.isInteger(refundCents) ||
      !Number.isInteger(payoutCents) ||
      refundCents < 0 ||
      payoutCents < 0 ||
      !Number.isFinite(totalCapturedCents) ||
      !Number.isFinite(maxRefundableCents) ||
      refundCents > maxRefundableCents ||
      refundCents + payoutCents > maxRefundableCents
    ) {
      throw new Error(contractErrors.INVALID_SPLIT_AMOUNT);
    }

    // Pre-refund validation: verify Stripe Connect & debt netting plan BEFORE any money moves.
    let member = null;
    let nettingPlan = [];
    let netPayoutCents = payoutCents;
    if (payoutCents > 0) {
      if (
        contract.payoutStatus === payoutStatus.paid ||
        Boolean(contract.stripeTransferId) ||
        Boolean(contract.paidAt)
      ) {
        throw new Error(contractErrors.NO_PENDING_PAYOUT);
      }
      member = await memberRepository.findById(contract.memberId);
      if (!member?.stripeConnectAccountId) {
        throw new Error(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
      }
      const netting = await this.planDebtNetting(contract.memberId, payoutCents);
      netPayoutCents = netting.netCents;
      nettingPlan = netting.plan;
    }

    const claimed = await contractRepository.claimForResolution(
      contract._id,
      contractStatus.awaitingReturnForRefund
    );
    if (!claimed) {
      throw new Error(contractErrors.RETURN_NOT_AWAITING);
    }

    let moneyMoved = false;
    let refundIds = [];
    let transfer = null;
    try {
      if (refundCents > 0 && hasRefundablePayment(contract)) {
        await refundAcrossContractPayments({
          contract,
          amountCents: refundCents,
          reason: "requested_by_customer",
          metadata: {
            disputeOutcome: "return_for_refund_completed",
            ...(reason ? { adminReason: String(reason).slice(0, 500) } : {}),
          },
          idempotencyPrefix: `return_refund_${contract._id}_${refundCents}`,
          onPiRefunded: async (target, sliceCents, refund) => {
            moneyMoved = true;
            if (refund?.id) refundIds.push(refund.id);
            await persistRefundedPi(contract._id, target, sliceCents, refund);
          },
        });
      }

      if (payoutCents > 0 && netPayoutCents > 0) {
        transfer = await releasePayoutToMember(
          member.stripeConnectAccountId,
          netPayoutCents,
          contractId.toString()
        );
        moneyMoved = true;
      }

      const now = new Date();
      const extraUpdates = {
        status: contractStatus.canceled,
        payoutStatus: payoutCents > 0 ? payoutStatus.paid : payoutStatus.canceled,
        payoutAmount: Math.round(payoutCents) / 100,
        platformFee: 0,
        refundedAmount: Math.round(refundCents) / 100,
        preDisputeStatus: null,
        preDisputePayoutStatus: null,
        pendingResolution: null,
        disputeResolutionInProgress: false,
      };
      if (transfer?.id) {
        extraUpdates.stripeTransferId = transfer.id;
      }
      if (payoutCents > 0) {
        extraUpdates.paidAt = now;
      }

      const withheldCents = payoutCents - netPayoutCents;
      const completionEvents = [
        {
          event: contractEvent.returnForRefundCompleted,
          date: now,
          reason: reason || "Return-for-refund completed after return delivery",
          actor: adminActor || "admin",
          refundCents,
        },
        {
          event: contractEvent.disputeResolved,
          date: now,
          actor: adminActor || "admin",
        },
      ];
      if (withheldCents > 0) {
        completionEvents.push({
          event: contractEvent.payoutWithheldForDebt,
          date: now,
          reason: `Withheld $${(withheldCents / 100).toFixed(2)} of $${(payoutCents / 100).toFixed(2)} payout against member debt`,
          actor: adminActor || "admin",
        });
      }

      await this.settleAndMarkPaid({
        plan: nettingPlan,
        contractId: contract._id,
        update: {
          ...extraUpdates,
          $push: {
            timeline: {
              $each: completionEvents,
            },
          },
        },
        payingOrderRef: contract.orderRef || contractId.toString(),
        adminActor,
        transferId: transfer?.id,
        expectedStatus: contractStatus.awaitingReturnForRefund,
        conflictError: contractErrors.RETURN_NOT_AWAITING,
      });
    } catch (err) {
      if (!moneyMoved) {
        await contractRepository.releaseResolutionClaim(contract._id).catch(() => {});
      } else {
        console.error(
          `[DISPUTE_SETTLEMENT] contract ${contract._id} refund=${refundIds.join(",") || "none"} transfer=${transfer?.id || "none"} moved money before persistence failure:`,
          err?.message || err
        );
      }
      throw err;
    }

    if (banMember && contract.memberId && !pr.memberBanAppliedAt) {
      await applyBan(contract.memberId, "member", { adminActor, reason, publish });
    }
    if (banUser && contract.clientId && !pr.userBanAppliedAt) {
      await applyBan(contract.clientId, "client", { adminActor, reason, publish });
    }

    return true;
  },

  async getMemberDebtStatus(memberId) {
    const member = memberId ? await memberRepository.findById(memberId) : null;
    if (!member) {
      throw new Error(contractErrors.MEMBER_NOT_FOUND);
    }
    const outstandingCents =
      Number(await memberLedgerRepository.outstandingBalanceCents(member._id)) || 0;
    const capCents = getMemberDebtCapCents(member);
    const capOverrideCents =
      member.debtCapOverrideCents != null && Number.isFinite(Number(member.debtCapOverrideCents))
        ? Number(member.debtCapOverrideCents)
        : null;
    return {
      outstandingCents,
      capCents,
      capOverrideCents,
      isOverCap: capCents > 0 && outstandingCents >= capCents,
    };
  },

  async setMemberDebtCapOverride(memberId, capCents) {
    const member = memberId ? await memberRepository.findById(memberId) : null;
    if (!member) {
      throw new Error(contractErrors.MEMBER_NOT_FOUND);
    }
    if (capCents === null || capCents === undefined) {
      await memberRepository.updateById(member._id, { debtCapOverrideCents: null });
      return true;
    }
    if (!Number.isInteger(capCents) || capCents < 0) {
      throw new Error(ledgerErrors.INVALID_AMOUNT);
    }
    await memberRepository.updateById(member._id, { debtCapOverrideCents: capCents });
    return true;
  },

  /**
   * Wind-down guard predicate for suspended members: authorizes only
   * member-owned contracts in states where return shipping, label retry,
   * or return-packaging photo uploads are permitted.
   */
  async canMemberWindDownContract(contractId, memberDbId, action) {
    if (!contractId || !memberDbId) return false;
    const contract = await contractRepository.findByIdForParty(
      contractId,
      memberDbId
    );
    if (
      !contract ||
      !contract.memberId ||
      String(contract.memberId) !== String(memberDbId)
    ) {
      return false;
    }
    if (action === "uploadReturnPackagingPhotos") {
      return isReturnAuthorizedForMember(contract);
    }
    if (action === "retryOutboundLabel") {
      return Boolean(
        contract.status === contractStatus.readyForReturn ||
          contract.status === contractStatus.awaitingReturnForRefund ||
          (contract.status === contractStatus.underManualReview &&
            contract.outboundLabelStatus === outboundLabelStatus.failed)
      );
    }
    if (action === "markReturnShipped") {
      return Boolean(
        contract.status === contractStatus.readyForReturn ||
          contract.status === contractStatus.returnShipped ||
          contract.status === contractStatus.awaitingReturnForRefund ||
          (contract.status === contractStatus.underManualReview &&
            hasOutboundLabelArtifact(contract))
      );
    }
    return false;
  },

  /**
   * Read-only account & dispute summary reachable by banned accounts via
   * requireAuthAllowBanned. Exposes only public-safe suspension info,
   * party-owned dispute summaries, and in-flight wind-down contracts
   * (never internal admin memos or PII).
   */
  async getMyAccountStatus(ctx) {
    const role = ctx?.role || "";
    const dbUser = ctx?.dbUser || null;
    const isBanned = Boolean(
      ctx?.isBanned || dbUser?.isActive === false || dbUser?.deletedAt || dbUser?.suspendedAt
    );

    if (!dbUser?._id || role === "admin") {
      return {
        isBanned: role === "admin" ? false : isBanned,
        role,
        suspendedAt: null,
        banReason:
          role === "admin"
            ? null
            : dbUser?.banReason || (isBanned ? PUBLIC_SUSPENSION_REASON : null),
        disputes: [],
        inFlightContracts: [],
      };
    }

    const allContracts = (await contractRepository.findForParty(dbUser._id)) || [];
    const disputed = allContracts.filter(
      (c) =>
        c.status === contractStatus.underManualReview ||
        c.status === contractStatus.awaitingReturnForRefund ||
        (c.timeline || []).some(
          (t) =>
            t?.event === contractEvent.disputeOpened ||
            t?.event === contractEvent.chargebackOpened
        )
    );

    disputed.sort(
      (a, b) =>
        new Date(b.updatedAt || b.createdAt || 0).getTime() -
        new Date(a.updatedAt || a.createdAt || 0).getTime()
    );

    const disputes = disputed.map((c) => ({
      id: c._id.toString(),
      orderRef: c.orderRef || null,
      status: c.status,
      shoeBrand: c.shoeDetails?.brand || null,
      shoeModel: c.shoeDetails?.model || null,
      servicePrice: resolveServicePrice(c),
      declaredMarketValue:
        c.declaredMarketValue != null ? Number(c.declaredMarketValue) : null,
      resolutionOutcome: derivePublicResolutionOutcome(c),
      updatedAt: c.updatedAt ? new Date(c.updatedAt).toISOString() : null,
    }));

    const inFlight = allContracts.filter((c) =>
      IN_FLIGHT_WIND_DOWN_STATUSES.includes(c.status)
    );
    inFlight.sort(
      (a, b) =>
        new Date(b.updatedAt || b.createdAt || 0).getTime() -
        new Date(a.updatedAt || a.createdAt || 0).getTime()
    );

    const displayNameCache = new Map();
    const inFlightContracts = await Promise.all(
      inFlight.map(async (c) => {
        const isMemberOfContract =
          role === "member" &&
          Boolean(c.memberId && String(c.memberId) === String(dbUser._id));
        const isClientOfContract = c.clientId
          ? String(c.clientId) === String(dbUser._id)
          : role === "client";
        const counterpartyDisplayName = await loadCounterpartyDisplayName(
          c,
          isClientOfContract,
          displayNameCache
        );
        const returnMarkedShipped = hasReturnShippedInCurrentCycle(c);
        const canReturnShip = computeCanReturnShip(
          c,
          isMemberOfContract,
          returnMarkedShipped
        );
        return {
          id: c._id.toString(),
          orderRef: c.orderRef || null,
          status: c.status,
          payoutStatus: c.payoutStatus || null,
          shoeBrand: c.shoeDetails?.brand || null,
          shoeModel: c.shoeDetails?.model || null,
          servicePrice: resolveServicePrice(c),
          declaredMarketValue:
            c.declaredMarketValue != null ? Number(c.declaredMarketValue) : null,
          counterpartyDisplayName,
          inboundTracking: formatTracking(c.inboundTracking),
          outboundTracking: formatTracking(c.outboundTracking),
          outboundLabelUrl: isMemberOfContract ? c.outboundLabelUrl || null : null,
          outboundLabelStatus: c.outboundLabelStatus || null,
          returnPackagingPhotos: Array.isArray(c.returnPackagingPhotos)
            ? c.returnPackagingPhotos.filter(Boolean)
            : [],
          chatId: c.chatId ? c.chatId.toString() : null,
          canReturnShip,
          returnMarkedShipped,
          updatedAt: c.updatedAt ? new Date(c.updatedAt).toISOString() : null,
        };
      })
    );

    return {
      isBanned,
      role,
      suspendedAt: (() => {
        const at = dbUser.suspendedAt || dbUser.deletedAt;
        return at ? new Date(at).toISOString() : null;
      })(),
      banReason: dbUser.banReason || (isBanned ? PUBLIC_SUSPENSION_REASON : null),
      disputes,
      inFlightContracts,
    };
  },

  /**
   * Read-only party-scoped dispute view reachable by banned accounts via
   * requireAuthAllowBanned. Redacts counterparty PII and internal admin/debt notes.
   */
  async getMyDisputeView(orderRef, ctx) {
    const partyDbId = ctx?.dbUser?._id;
    if (!orderRef || !partyDbId) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }

    let contract = await contractRepository.findByOrderRefForParty(orderRef, partyDbId);
    if (!contract && mongoose.Types.ObjectId.isValid(orderRef)) {
      contract = await contractRepository.findByIdForParty(orderRef, partyDbId);
    }
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }

    const isClient = Boolean(
      contract.clientId && String(contract.clientId) === String(partyDbId)
    );
    const counterpartyDisplayName = await loadCounterpartyDisplayName(contract, isClient);

    return {
      id: contract._id.toString(),
      orderRef: contract.orderRef || null,
      status: contract.status,
      payoutStatus: contract.payoutStatus || null,
      shoeBrand: contract.shoeDetails?.brand || null,
      shoeModel: contract.shoeDetails?.model || null,
      servicePrice: resolveServicePrice(contract),
      declaredMarketValue:
        contract.declaredMarketValue != null ? Number(contract.declaredMarketValue) : null,
      counterpartyDisplayName,
      inboundTracking: formatTracking(contract.inboundTracking),
      outboundTracking: formatTracking(contract.outboundTracking),
      resolutionOutcome: derivePublicResolutionOutcome(contract),
      timeline: sanitizeTimelineForParty(contract.timeline),
      createdAt: contract.createdAt ? new Date(contract.createdAt).toISOString() : null,
      updatedAt: contract.updatedAt ? new Date(contract.updatedAt).toISOString() : null,
    };
  },

  /**
   * Party-scoped wind-down contract detail reachable by banned accounts via
   * requireAuthAllowBanned. Redacts checkout links, inbound labels, PII, and
   * admin/debt memos while providing read-only chat history and return-action flags.
   */
  async getMyWindDownContract(orderRef, ctx) {
    const partyDbId = ctx?.dbUser?._id;
    if (!orderRef || !partyDbId) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }

    let contract = await contractRepository.findByOrderRefForParty(orderRef, partyDbId);
    if (!contract && mongoose.Types.ObjectId.isValid(orderRef)) {
      contract = await contractRepository.findByIdForParty(orderRef, partyDbId);
    }
    if (!contract) {
      throw new Error(contractErrors.CONTRACT_NOT_FOUND);
    }

    const isMember =
      ctx?.role === "member" &&
      Boolean(contract.memberId && String(contract.memberId) === String(partyDbId));
    const isClient = contract.clientId
      ? String(contract.clientId) === String(partyDbId)
      : ctx?.role === "client";
    const counterpartyDisplayName = await loadCounterpartyDisplayName(contract, isClient);

    let chatMessages = [];
    if (contract.chatId) {
      const messages = await chatRepository.findMessagesByChatId(contract.chatId);
      chatMessages = (messages || []).map((m) => ({
        id: m._id != null ? m._id.toString() : String(m.id || ""),
        senderId: m.senderId ? m.senderId.toString() : "",
        senderType: m.senderType || "USER",
        content: m.content || "",
        type: m.type || null,
        createdAt: m.createdAt ? new Date(m.createdAt).toISOString() : null,
        metadata: m.metadata
          ? {
              price: m.metadata.price != null ? Number(m.metadata.price) : null,
              status: m.metadata.status || null,
              title: m.metadata.title || null,
              changeOrderType: m.metadata.changeOrderType || null,
            }
          : null,
      }));
    }

    const isInFlight = IN_FLIGHT_WIND_DOWN_STATUSES.includes(contract.status);
    const returnMarkedShipped = hasReturnShippedInCurrentCycle(contract);
    const canReturnShip = computeCanReturnShip(contract, isMember, returnMarkedShipped);
    const canRetryOutboundLabel = Boolean(
      isMember &&
        !hasOutboundLabelArtifact(contract) &&
        (contract.status === contractStatus.readyForReturn ||
          contract.status === contractStatus.awaitingReturnForRefund ||
          (contract.status === contractStatus.underManualReview &&
            contract.outboundLabelStatus === outboundLabelStatus.failed))
    );
    const canUploadReturnPhotos = Boolean(
      isMember &&
        isReturnAuthorizedForMember(contract) &&
        (contract.returnPackagingPhotos || []).length < 3
    );

    return {
      id: contract._id.toString(),
      orderRef: contract.orderRef || null,
      status: contract.status,
      payoutStatus: contract.payoutStatus || null,
      shoeBrand: contract.shoeDetails?.brand || null,
      shoeModel: contract.shoeDetails?.model || null,
      servicePrice: resolveServicePrice(contract),
      declaredMarketValue:
        contract.declaredMarketValue != null ? Number(contract.declaredMarketValue) : null,
      counterpartyDisplayName,
      inboundTracking: formatTracking(contract.inboundTracking),
      outboundTracking: formatTracking(contract.outboundTracking),
      outboundLabelUrl: isMember && isInFlight ? contract.outboundLabelUrl || null : null,
      outboundLabelStatus: contract.outboundLabelStatus || null,
      returnPackagingPhotos: Array.isArray(contract.returnPackagingPhotos)
        ? contract.returnPackagingPhotos.filter(Boolean)
        : [],
      chatId: contract.chatId ? contract.chatId.toString() : null,
      chatMessages,
      canReturnShip,
      canRetryOutboundLabel,
      canUploadReturnPhotos,
      returnMarkedShipped,
      resolutionOutcome: derivePublicResolutionOutcome(contract),
      timeline: sanitizeTimelineForParty(contract.timeline),
      createdAt: contract.createdAt ? new Date(contract.createdAt).toISOString() : null,
      updatedAt: contract.updatedAt ? new Date(contract.updatedAt).toISOString() : null,
    };
  },
};

export function computeContractPnL(contract) {
  if (!contract) return null;
  const baseServicePrice = Number(contract.price != null ? contract.price : contract.proposedPrice || 0);
  const supplementalServiceTotal = Number(contract.supplementalServiceTotal || 0);
  const servicePrice = Math.round((baseServicePrice + supplementalServiceTotal) * 100) / 100;
  const shippingFee = Number(contract.shippingFee || 0);
  const insuranceFee = Number(contract.insuranceFee || 0);
  const taxFee = Number(contract.taxFee || 0);
  const grossCollected = Math.round((servicePrice + shippingFee + insuranceFee + taxFee) * 100) / 100;

  // Derive realized customer refunds (explicit field, timeline refundCents, or full refund ruling).
  let refundedAmount = Number(contract.refundedAmount || 0);
  if (refundedAmount <= 0 && Array.isArray(contract.timeline)) {
    const timelineRefundCents = contract.timeline.reduce(
      (sum, entry) => sum + (typeof entry?.refundCents === "number" && entry.refundCents > 0 ? entry.refundCents : 0),
      0
    );
    if (timelineRefundCents > 0) {
      refundedAmount = Math.round(timelineRefundCents) / 100;
    } else if (
      contract.status === contractStatus.canceled &&
      contract.timeline.some((entry) => entry?.event === contractEvent.adminRuledForUser)
    ) {
      refundedAmount = grossCollected;
    }
  }
  refundedAmount = Math.min(grossCollected, Math.max(0, Math.round(refundedAmount * 100) / 100));

  const isRefundedOrCanceled =
    refundedAmount > 0 || contract.status === contractStatus.canceled;

  const payoutAmount =
    contract.payoutStatus === payoutStatus.canceled
      ? 0
      : Number(
          contract.payoutAmount != null
            ? contract.payoutAmount
            : Math.max(0, Math.round((servicePrice - Math.round(servicePrice * platformFee.rate * 100) / 100) * 100) / 100)
        );

  const platformFeeEarned = isRefundedOrCanceled
    ? Math.round((servicePrice - payoutAmount) * 100) / 100
    : Number(
        contract.platformFee != null
          ? contract.platformFee
          : Math.round(servicePrice * platformFee.rate * 100) / 100
      );

  const hasLabels = Boolean(
    contract.inboundLabelUrl ||
    contract.outboundLabelUrl ||
    contract.inboundTracking?.trackingNumber ||
    contract.outboundTracking?.trackingNumber
  );

  // If labelCostActual was recorded, use it. If labels exist but actual cost wasn't recorded,
  // fall back to shippingFee so shipping is treated as pass-through at cost, rather than assuming labels were free ($0 cost).
  const actualLabelCost = Number(
    contract.labelCostActual != null && contract.labelCostActual > 0
      ? contract.labelCostActual
      : hasLabels
        ? shippingFee
        : 0
  );

  // Similarly for insurance: if premium was recorded, use it; otherwise if insurance was charged,
  // fall back to insuranceFee as pass-through cost rather than assuming insurance was free.
  const hasInsurance = insuranceFee > 0 && !contract.insuranceDeclined;
  const actualInsurancePremium = Number(
    contract.insurancePremiumActual != null && contract.insurancePremiumActual > 0
      ? contract.insurancePremiumActual
      : hasInsurance
        ? insuranceFee
        : 0
  );

  const paidCoCount = (contract.changeOrders || []).filter(
    (co) =>
      co?.status === changeOrderStatus.paid ||
      co?.status === changeOrderStatus.refunded
  ).length;
  const hasBasePayment = Boolean(
    contract.stripePaymentIntentId ||
      contract.baseCapturedCents > 0 ||
      baseServicePrice > 0 ||
      shippingFee > 0 ||
      insuranceFee > 0
  );
  const paymentCount =
    grossCollected > 0
      ? (hasBasePayment ? 1 : paidCoCount > 0 ? 0 : 1) + paidCoCount
      : 0;
  const estimatedStripeFee = grossCollected > 0
    ? Math.round((grossCollected * 0.029 + 0.30 * paymentCount) * 100) / 100
    : 0;

  // On canceled/refunded contracts, refunded sales tax is returned to the customer rather than remitted.
  const salesTaxRemittance =
    refundedAmount > 0 && contract.status === contractStatus.canceled
      ? refundedAmount >= Math.max(0, servicePrice + taxFee - payoutAmount)
        ? 0
        : Math.round(taxFee * Math.max(0, 1 - refundedAmount / (grossCollected || 1)) * 100) / 100
      : taxFee;

  const totalOutflows = Math.round(
    (payoutAmount + refundedAmount + actualLabelCost + actualInsurancePremium + estimatedStripeFee + salesTaxRemittance) * 100
  ) / 100;

  const netPlatformProfit = Math.round((grossCollected - totalOutflows) * 100) / 100;
  const netPlatformMarginPercent = grossCollected > 0
    ? Math.round((netPlatformProfit / grossCollected) * 1000) / 10
    : 0;

  const shippingSpread = Math.round((shippingFee - actualLabelCost) * 100) / 100;
  const insuranceSpread = Math.round((insuranceFee - actualInsurancePremium) * 100) / 100;

  return {
    grossCollected,
    servicePrice,
    shippingFee,
    insuranceFee,
    taxFee,
    payoutAmount,
    platformFee: platformFeeEarned,
    refundedAmount,
    actualLabelCost,
    actualInsurancePremium,
    estimatedStripeFee,
    salesTaxRemittance,
    totalOutflows,
    netPlatformProfit,
    netPlatformMarginPercent,
    shippingSpread,
    insuranceSpread,
  };
}
