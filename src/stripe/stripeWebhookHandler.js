import { syncStripeDataToKV } from "../utils/redis/stripeSubscritpitonCache";
import dotenv from "dotenv";
import { stripe } from "./config";
import ContractModel from "../models/Contract.model";
import MessageModel from "../models/Messages.Model";
import pubsub from "../pubsub";
import {
  contractStatus,
  contractEvent,
  payoutStatus,
  platformFee as platformFeeConfig,
  changeOrderStatus,
  CHANGE_ORDER_ELIGIBLE_STATUSES,
} from "../contracts/contract.constants.js";
import { refundContractPayment, cancelMemberSubscriptionImmediately } from "./stripe.service";
import { memberRepository } from "../members/member.repository.js";
import { userRepository } from "../users/user.repository.js";
import { shippingService } from "../shipping/shipping.service.js";
import { shippingRepository } from "../shipping/shipping.repository.js";

dotenv.config({ path: "config.env" });

const PLATFORM_FEE_CENTS = 1200; // $12 platform fee per contract — fallback only, see handleContractPayment

export const allowedEvents = [
  "checkout.session.completed",
  "checkout.session.expired",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  "customer.subscription.paused",
  "customer.subscription.resumed",
  "subscription_schedule.created",
  "subscription_schedule.updated",
  "customer.subscription.pending_update_applied",
  "customer.subscription.pending_update_expired",
  "customer.subscription.trial_will_end",
  "invoice.paid",
  "invoice.payment_failed",
  "invoice.payment_action_required",
  "invoice.upcoming",
  "invoice.marked_uncollectible",
  "invoice.payment_succeeded",
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "payment_intent.canceled",
  "charge.dispute.created",
  "charge.dispute.closed",
];

export async function handleStripeWebhook(request, response, next) {
  const sig = request.headers["stripe-signature"];
  let event;

  try {
    const endpointSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (!endpointSecret) {
      console.error(
        "STRIPE_WEBHOOK_SECRET is not set. Webhook signature verification will fail!"
      );
      return response.status(500).send("STRIPE_WEBHOOK_SECRET is not set.");
    }

    try {
      event = stripe.webhooks.constructEvent(
        request.rawBody,
        sig,
        endpointSecret
      );
    } catch (err) {
      console.error(`Webhook Error: ${err.message}`);
      return response.status(400).send(`Webhook Error: ${err.message}`);
    }

    if (!allowedEvents.includes(event.type)) {
      console.log(`Skipping event: ${event.type}`);
      return response.json({ received: true });
    }

    await handleStripeEvent(event);
    response.json({ received: true });
  } catch (error) {
    console.error("Error handling Stripe webhook:", error);
    next(error);
  }
}

async function expireProposal(checkoutSessionId) {
  const msg = await MessageModel.findOneAndUpdate(
    {
      "metadata.checkoutSessionId": checkoutSessionId,
      "metadata.status": "pending",
    },
    { "metadata.status": "expired" },
    { new: true },
  );
  if (msg) {
    pubsub.publish(`MESSAGE_UPDATED ${msg.chatId}`, {
      messageUpdated: {
        id: msg._id,
        chatId: msg.chatId,
        senderId: msg.senderId,
        content: msg.content,
        senderType: msg.senderType,
        type: msg.type,
        metadata: msg.metadata,
        createdAt: msg.createdAt,
      },
    });
  }
}

const escapeRegExp = (str) => String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const isAccountBanned = (doc) =>
  Boolean(doc && (doc.isActive === false || doc.suspendedAt || doc.deletedAt));

async function handleChargeDisputeCreated(dispute) {
  const paymentIntentId =
    typeof dispute?.payment_intent === "string"
      ? dispute.payment_intent
      : dispute?.payment_intent?.id;
  if (!paymentIntentId) {
    return;
  }

  const contract = await ContractModel.findOne({
    $or: [
      { stripePaymentIntentId: paymentIntentId },
      { "changeOrders.stripePaymentIntentId": paymentIntentId },
    ],
  });
  if (!contract) {
    console.log(
      `[STRIPE HOOK] charge.dispute.created ${dispute.id}: no contract for payment_intent ${paymentIntentId}`
    );
    return;
  }

  const alreadyRecorded = (contract.timeline || []).some(
    (t) =>
      t.event === contractEvent.chargebackOpened &&
      t.reason?.includes(dispute.id)
  );
  if (alreadyRecorded) {
    return;
  }

  // Terminal or already-frozen statuses must never be reopened or lose their
  // existing preDispute snapshot; in particular COMPLETED contracts stay
  // COMPLETED so they can never be dismissed or double-paid later.
  const frozenOrTerminal = new Set([
    contractStatus.underManualReview,
    contractStatus.awaitingReturnForRefund,
    contractStatus.canceled,
    contractStatus.completed,
  ]);

  const update = {
    $push: {
      timeline: {
        event: contractEvent.chargebackOpened,
        date: new Date(),
        actor: "stripe",
        reason: `Stripe chargeback ${dispute.id} (${dispute.reason || "dispute"}) for $${((dispute.amount || 0) / 100).toFixed(2)}`,
      },
    },
  };

  if (
    contract.payoutStatus !== payoutStatus.paid &&
    contract.payoutStatus !== payoutStatus.canceled
  ) {
    update.payoutStatus = payoutStatus.frozen;
  }

  if (!frozenOrTerminal.has(contract.status)) {
    update.status = contractStatus.underManualReview;
    update.preDisputeStatus = contract.status;
    update.preDisputePayoutStatus = contract.payoutStatus || payoutStatus.pending;
  }

  await ContractModel.findOneAndUpdate(
    {
      _id: contract._id,
      status: contract.status,
      timeline: {
        $not: {
          $elemMatch: {
            event: contractEvent.chargebackOpened,
            reason: { $regex: escapeRegExp(dispute.id) },
          },
        },
      },
    },
    update
  );
}

async function handleChargeDisputeClosed(dispute) {
  const paymentIntentId =
    typeof dispute?.payment_intent === "string"
      ? dispute.payment_intent
      : dispute?.payment_intent?.id;
  if (!paymentIntentId) {
    return;
  }

  const contract = await ContractModel.findOne({
    $or: [
      { stripePaymentIntentId: paymentIntentId },
      { "changeOrders.stripePaymentIntentId": paymentIntentId },
    ],
  });
  if (!contract) {
    console.log(
      `[STRIPE HOOK] charge.dispute.closed ${dispute.id}: no contract for payment_intent ${paymentIntentId}`
    );
    return;
  }

  const alreadyRecorded = (contract.timeline || []).some(
    (t) =>
      t.event === contractEvent.chargebackClosed &&
      t.reason?.includes(dispute.id)
  );
  if (alreadyRecorded) {
    return;
  }

  await ContractModel.findOneAndUpdate(
    {
      _id: contract._id,
      timeline: {
        $not: {
          $elemMatch: {
            event: contractEvent.chargebackClosed,
            reason: { $regex: escapeRegExp(dispute.id) },
          },
        },
      },
    },
    {
      $push: {
        timeline: {
          event: contractEvent.chargebackClosed,
          date: new Date(),
          actor: "stripe",
          reason: `Stripe chargeback ${dispute.id} closed (${dispute.status})`,
        },
      },
    }
  );
}

async function handleStripeEvent(event) {
  try {
    // --- Chargeback / Dispute branch ---
    // Handle before customerId extraction so charge.dispute.* events never
    // fall into subscription KV sync or fail on missing customerId.
    if (event.type === "charge.dispute.created") {
      await handleChargeDisputeCreated(event.data.object);
      return;
    }

    if (event.type === "charge.dispute.closed") {
      await handleChargeDisputeClosed(event.data.object);
      return;
    }

    // --- Contract payment branch ---
    // A checkout session with a changeOrderId or contractId in metadata is a
    // one-time contract/supplemental payment — not a subscription event.
    // Branch on changeOrderId BEFORE handleContractPayment so supplemental
    // checkouts never overwrite base contract status or trigger label creation.
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      if (session.metadata?.changeOrderId) {
        await handleChangeOrderPayment(session);
        return;
      }
      if (session.metadata?.contractId) {
        await handleContractPayment(session);
        return;
      }
    }

    if (event.type === "checkout.session.expired") {
      const session = event.data.object;
      if (session.metadata?.changeOrderId) {
        const { contractId, changeOrderId } = session.metadata;
        const now = new Date();
        const expiredContract = contractId
          ? await ContractModel.findOneAndUpdate(
              {
                _id: contractId,
                changeOrders: {
                  $elemMatch: {
                    _id: changeOrderId,
                    status: changeOrderStatus.pending,
                  },
                },
              },
              {
                $set: {
                  "changeOrders.$.status": changeOrderStatus.expired,
                  "changeOrders.$.respondedAt": now,
                },
                $push: {
                  timeline: {
                    event: contractEvent.changeOrderExpired,
                    date: now,
                    actor: "stripe",
                    reason: `Change order ${changeOrderId} checkout session expired`,
                  },
                },
              },
              { new: true }
            )
          : null;
        if (session.id && (!contractId || expiredContract)) {
          await expireProposal(session.id);
        }
        return;
      }
      if (session.id) await expireProposal(session.id);
    }

    if (event.type === "payment_intent.canceled") {
      const pi = event.data.object;
      if (pi.id) {
        const sessions = await stripe.checkout.sessions.list({ payment_intent: pi.id, limit: 1 });
        const session = sessions.data[0];
        if (session?.id) await expireProposal(session.id);
      }
    }

    let customerId;

    // Extract customerId (handle different event structures)
    if (event.data.object.customer) {
      customerId = event.data.object.customer;
    } else if (event.data.object.subscription) {
      customerId = event.data.object.subscription.customer;
    } else if (event.data.object.payment_intent) {
      customerId = event.data.object.payment_intent.customer;
    } else if (event.data.object.invoice) {
      customerId = event.data.object.invoice.customer;
    } else if (event.data.object.checkout) {
      customerId = event.data.object.checkout.customer;
    }

    if (typeof customerId !== "string") {
      console.error(
        `[STRIPE HOOK][CANCER] customerId isn't a string for event: ${event.type}`
      );
      return;
    }

    // Ban guard: a suspended member must never (re)gain a live subscription,
    // e.g. by checking out from a stale tab or an incomplete sub settling later.
    // Cancel on arrival instead of activating. Errors propagate for Stripe retry.
    const subStatus = event.data?.object?.status;
    const isCancelableSubEvent =
      event.type === "customer.subscription.created" ||
      (event.type === "customer.subscription.updated" &&
        !["canceled", "incomplete_expired"].includes(subStatus));
    if (isCancelableSubEvent) {
      const member = await memberRepository.findByStripeCustomerId(customerId);
      if (member && (member.isActive === false || member.suspendedAt || member.deletedAt)) {
        console.warn(
          `[STRIPE HOOK] Banned member ${member._id} subscription event (${event.type}) — canceling immediately`
        );
        await cancelMemberSubscriptionImmediately(customerId);
        return;
      }
    }

    if (customerId) {
      await syncStripeDataToKV(customerId);
    } else {
      console.warn(
        `[STRIPE HOOK] No customerId found for event: ${event.type}`
      );
    }

    // Additional database updates (if necessary)
    switch (event.type) {
      case "checkout.session.completed":
        // You might want to verify the session and update order status in your DB
        // But the core subscription data is now in KV
        // TODO Updatefor subscription created success and update in DB
        console.log("checkout.session.completed");
        break;

      // Add any other specific DB updates you need here
      default:
        break;
    }
  } catch (error) {
    console.error("Error handling Stripe event:", error);
    throw error; // Propagate the error for handling in the webhook handler
  }
}

// Handles a completed Stripe Checkout session for a contract payment.
// Funds land in the platform account. The contract is marked READY_TO_SHIP and
// payoutStatus set to pending until the member manually triggers releasePayout.
// The platform fee is read from session metadata (set by createPaymentIntent at
// session creation time) so that DB and Stripe share the same source of truth.
// Falls back to PLATFORM_FEE_CENTS for legacy sessions missing the metadata field.
//
// Idempotent: Stripe retries a 500'd webhook with the same payment_intent.
// A repeat delivery skips the payment update and only ensures labels exist,
// so retries can never double-charge math or duplicate labels.
export async function handleContractPayment(session) {
  const { contractId, platformFeeCents } = session.metadata || {};
  const feeCents = parseInt(platformFeeCents, 10) || PLATFORM_FEE_CENTS;
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id;

  if (!contractId) {
    return;
  }

  const contract = await ContractModel.findById(contractId);
  if (!contract) {
    console.warn(
      `[STRIPE HOOK] Contract ${contractId} not found for checkout session ${session.id}`
    );
    return;
  }

  if (
    contract.paymentStatus === "paid" &&
    contract.stripePaymentIntentId === paymentIntentId
  ) {
    console.log(`[STRIPE HOOK] Contract ${contractId} already processed — ensuring labels only.`);
    await ensureLabels(contractId);
    return;
  }

  const refundLateContractPayment = async (existingTimeline, detail) => {
    if (!paymentIntentId) return;
    await refundContractPayment({
      paymentIntentId,
      reason: "requested_by_customer",
      contractId,
      idempotencyKey: `late_contract_refund_${contractId}_${paymentIntentId}`,
      metadata: {
        reason: "late_contract_payment",
        detail,
      },
    });
    const alreadyLogged = (existingTimeline || []).some(
      (t) =>
        t.event === contractEvent.latePaymentRefunded &&
        t.reason?.includes(String(paymentIntentId))
    );
    if (!alreadyLogged) {
      await ContractModel.findOneAndUpdate(
        {
          _id: contractId,
          timeline: {
            $not: {
              $elemMatch: {
                event: contractEvent.latePaymentRefunded,
                reason: { $regex: escapeRegExp(paymentIntentId) },
              },
            },
          },
        },
        {
          $push: {
            timeline: {
              event: contractEvent.latePaymentRefunded,
              date: new Date(),
              actor: "stripe",
              reason: `Auto-refunded late payment ${paymentIntentId} (${detail})`,
            },
          },
        }
      );
    }
  };

  // Ban guard: if either party was suspended while checkout was open, refuse
  // to activate the contract, auto-refund immediately, and never mint labels.
  const [member, client] = await Promise.all([
    contract.memberId ? memberRepository.findById(contract.memberId) : null,
    contract.clientId ? userRepository.findById(contract.clientId) : null,
  ]);
  if (isAccountBanned(member) || isAccountBanned(client)) {
    // Re-read to avoid refunding a concurrent delivery of the same payment_intent
    // that already settled before the suspension landed.
    const fresh = await ContractModel.findById(contractId);
    if (
      fresh?.paymentStatus === "paid" &&
      (!paymentIntentId || fresh?.stripePaymentIntentId === paymentIntentId)
    ) {
      return;
    }
    console.warn(
      `[STRIPE HOOK] Contract ${contractId} payment ${paymentIntentId} rejected — party suspended; auto-refunding.`
    );
    await refundLateContractPayment(fresh?.timeline || contract.timeline, "party suspended");
    return;
  }

  const payoutAmount = await computePayoutAmount(session, feeCents);
  const platformFee = feeCents / 100;
  const taxFee = (session.total_details?.amount_tax || 0) / 100;

  const updated = await ContractModel.findOneAndUpdate(
    {
      _id: contractId,
      status: {
        $in: [
          contractStatus.pendingReview,
          contractStatus.priceProposed,
          contractStatus.awaitingPayment,
        ],
      },
      paymentStatus: { $ne: "paid" },
    },
    {
      stripePaymentIntentId: paymentIntentId,
      paymentStatus: "paid",
      status: contractStatus.readyToShip,
      payoutStatus: payoutStatus.pending,
      payoutAmount,
      platformFee,
      taxFee,
      baseCapturedCents: session.amount_total,
      $push: { timeline: { event: contractEvent.paymentCompleted, date: new Date() } },
    },
    { new: true }
  );

  if (!updated) {
    // Re-read to distinguish a concurrent delivery of the same payment_intent
    // from a contract that was canceled or moved out of unpaid states.
    const fresh = await ContractModel.findById(contractId);
    if (
      fresh?.paymentStatus === "paid" &&
      (!paymentIntentId || fresh?.stripePaymentIntentId === paymentIntentId)
    ) {
      await ensureLabels(contractId);
      return;
    }
    console.warn(
      `[STRIPE HOOK] Contract ${contractId} payment ${paymentIntentId} lost CAS (status=${fresh?.status}) — auto-refunding.`
    );
    await refundLateContractPayment(
      fresh?.timeline || contract.timeline,
      `contract status ${fresh?.status || "unavailable"}`
    );
    return;
  }

  // Mark the proposal message as paid
  const updatedMessage = await MessageModel.findOneAndUpdate(
    { "metadata.checkoutSessionId": session.id },
    { "metadata.status": "paid" },
    { new: true },
  );

  if (updatedMessage) {
    pubsub.publish(`MESSAGE_UPDATED ${updatedMessage.chatId}`, {
      messageUpdated: {
        id: updatedMessage._id,
        chatId: updatedMessage.chatId,
        senderId: updatedMessage.senderId,
        content: updatedMessage.content,
        senderType: updatedMessage.senderType,
        type: updatedMessage.type,
        metadata: updatedMessage.metadata,
        createdAt: updatedMessage.createdAt,
      },
    });
  }

  console.log(`[STRIPE HOOK] Contract ${contractId} payment received. Payout pending: $${payoutAmount}`);

  await ensureLabels(contractId);
}

// Handles a completed Stripe Checkout session for a supplemental change order.
// Atomically transitions PENDING -> PAID and increments contract rollups
// (`supplementalServiceTotal`, `platformFee`, `payoutAmount`, `taxFee`) ONLY
// while the contract is still in custody statuses (ARRIVED_AT_MEMBER /
// WORK_IN_PROGRESS) and the change order is still PENDING.
// Late payments (after cancel/decline/expire or after contract left custody)
// are automatically refunded via Stripe.
export async function handleChangeOrderPayment(session) {
  const { contractId, changeOrderId, platformFeeCents } = session.metadata || {};
  const paymentIntentId =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent?.id;

  if (!contractId || !changeOrderId) {
    return;
  }

  const contract = await ContractModel.findById(contractId);
  if (!contract) {
    console.warn(
      `[STRIPE HOOK] ChangeOrder ${changeOrderId}: contract ${contractId} not found`
    );
    return;
  }

  const existingCo = (contract.changeOrders || []).find(
    (c) => String(c._id || c.id) === String(changeOrderId)
  );

  // Idempotent retry: same PI already settled as PAID (or later REFUNDED)
  if (
    (existingCo?.status === changeOrderStatus.paid ||
      existingCo?.status === changeOrderStatus.refunded) &&
    existingCo?.stripePaymentIntentId === paymentIntentId
  ) {
    console.log(
      `[STRIPE HOOK] ChangeOrder ${changeOrderId} on contract ${contractId} already processed.`
    );
    return;
  }

  const taxCents = session.total_details?.amount_tax || 0;
  const taxFeeDollars = taxCents / 100;
  const serviceCents =
    existingCo && Number.isFinite(Number(existingCo.amount))
      ? Math.round(Number(existingCo.amount) * 100)
      : Math.max(0, (session.amount_total || 0) - taxCents);
  const capturedCents =
    session.amount_total != null ? session.amount_total : serviceCents + taxCents;
  const serviceDollars = serviceCents / 100;
  const parsedFeeCents = parseInt(platformFeeCents, 10);
  const feeCents = Number.isFinite(parsedFeeCents)
    ? parsedFeeCents
    : Math.round(serviceCents * platformFeeConfig.rate);
  const platformFeeDollars = feeCents / 100;
  const payoutAmountDollars = (serviceCents - feeCents) / 100;

  // Ban guard: if either party was suspended while checkout was open, skip
  // transitioning to PAID and route straight to the late-payment auto-refund path.
  const [member, client] = await Promise.all([
    contract.memberId ? memberRepository.findById(contract.memberId) : null,
    contract.clientId ? userRepository.findById(contract.clientId) : null,
  ]);
  const partyBanned = isAccountBanned(member) || isAccountBanned(client);

  const now = new Date();
  const updated = partyBanned
    ? null
    : await ContractModel.findOneAndUpdate(
        {
          _id: contractId,
          status: { $in: CHANGE_ORDER_ELIGIBLE_STATUSES },
          changeOrders: {
            $elemMatch: {
              _id: changeOrderId,
              status: changeOrderStatus.pending,
            },
          },
        },
        {
          $set: {
            "changeOrders.$.status": changeOrderStatus.paid,
            "changeOrders.$.stripePaymentIntentId": paymentIntentId,
            "changeOrders.$.taxFee": taxFeeDollars,
            "changeOrders.$.capturedCents": capturedCents,
            "changeOrders.$.respondedAt": now,
          },
          $inc: {
            supplementalServiceTotal: serviceDollars,
            platformFee: platformFeeDollars,
            payoutAmount: payoutAmountDollars,
            taxFee: taxFeeDollars,
          },
          $push: {
            timeline: {
              event: contractEvent.changeOrderPaid,
              date: now,
              actor: "client",
              reason: `Change order paid: ${existingCo?.title || changeOrderId} ($${serviceDollars.toFixed(2)})`,
            },
          },
        },
        { new: true }
      );

  if (!updated) {
    // Re-read to distinguish a concurrent PAID/REFUNDED webhook from a genuine late payment
    const freshContract = await ContractModel.findById(contractId);
    const freshCo = (freshContract?.changeOrders || []).find(
      (c) => String(c._id || c.id) === String(changeOrderId)
    );
    if (
      (freshCo?.status === changeOrderStatus.paid ||
        freshCo?.status === changeOrderStatus.refunded) &&
      (!paymentIntentId || freshCo?.stripePaymentIntentId === paymentIntentId)
    ) {
      return;
    }

    if (paymentIntentId) {
      await refundContractPayment({
        paymentIntentId,
        reason: "requested_by_customer",
        contractId,
        idempotencyKey: `late_co_refund_${changeOrderId}_${paymentIntentId}`,
        metadata: {
          reason: "late_change_order_payment",
          changeOrderId: String(changeOrderId),
        },
      });

      const alreadyLogged = (freshContract?.timeline || contract.timeline || []).some(
        (t) =>
          t.event === contractEvent.changeOrderLatePaymentRefunded &&
          t.reason?.includes(String(paymentIntentId))
      );
      if (!alreadyLogged) {
        await ContractModel.findOneAndUpdate(
          {
            _id: contractId,
            timeline: {
              $not: {
                $elemMatch: {
                  event: contractEvent.changeOrderLatePaymentRefunded,
                  reason: { $regex: escapeRegExp(paymentIntentId) },
                },
              },
            },
          },
          {
            $push: {
              timeline: {
                event: contractEvent.changeOrderLatePaymentRefunded,
                date: new Date(),
                actor: "stripe",
                reason: `Auto-refunded late payment ${paymentIntentId} for change order ${changeOrderId}`,
              },
            },
          }
        );
      }
    }
    return;
  }

  const updatedMessage = await MessageModel.findOneAndUpdate(
    { "metadata.checkoutSessionId": session.id },
    { "metadata.status": "paid" },
    { new: true }
  );

  if (updatedMessage) {
    pubsub.publish(`MESSAGE_UPDATED ${updatedMessage.chatId}`, {
      messageUpdated: {
        id: updatedMessage._id,
        chatId: updatedMessage.chatId,
        senderId: updatedMessage.senderId,
        content: updatedMessage.content,
        senderType: updatedMessage.senderType,
        type: updatedMessage.type,
        metadata: updatedMessage.metadata,
        createdAt: updatedMessage.createdAt,
      },
    });
  }
}

// The member earns service minus the platform fee ONLY. Shipping,
// insurance, and sales tax collections belong to the platform (postage
// + labels fund Shippo; tax is a government liability) and must never
// inflate the payout. Legacy service-only sessions persist no fees, so
// their math is unchanged.
export async function computePayoutAmount(session, feeCents) {
  const { contractId } = session.metadata;
  const contractFees = await ContractModel.findById(contractId).select(
    "shippingFee insuranceFee"
  );
  const shipCents = Math.round((contractFees?.shippingFee || 0) * 100);
  const insCents = Math.round((contractFees?.insuranceFee || 0) * 100);
  const taxCents = session.total_details?.amount_tax || 0;
  return (session.amount_total - feeCents - shipCents - insCents - taxCents) / 100;
}

// Shippo labels (plan-shipping.md §2.5): purchase ONLY the inbound label at
// payment completion. The outbound label is deferred until READY_FOR_RETURN
// because Shippo checkout rates expire after ~7 days; it is minted fresh by
// contractService.ensureOutboundLabel. Failures never roll back payment — the
// contract stays READY_TO_SHIP with a LABEL_GENERATION_FAILED event. Existing
// inbound identifiers are skipped so webhook retries can't buy duplicates.
export async function ensureLabels(contractId) {
  try {
    const fullContract = await ContractModel.findById(contractId);
    if (!fullContract || fullContract.status === contractStatus.canceled) {
      return;
    }
    const freshContract = await ContractModel.findById(contractId).select("status");
    if (freshContract?.status === contractStatus.canceled) {
      return;
    }
    const [member, client] = await Promise.all([
      fullContract.memberId ? memberRepository.findById(fullContract.memberId) : null,
      fullContract.clientId ? userRepository.findById(fullContract.clientId) : null,
    ]);
    if (isAccountBanned(member) || isAccountBanned(client)) {
      console.log(`[SHIPPING_SKIP] contract ${contractId}: party suspended`);
      return;
    }
    const alreadyHasInbound =
      fullContract.inboundShipmentId ||
      fullContract.inboundTransactionId ||
      fullContract.inboundLabelUrl ||
      fullContract.inboundTracking?.trackingNumber;
    if (alreadyHasInbound) {
      console.log(`[SHIPPING_SKIP] contract ${contractId} leg inbound: already labeled`);
    } else {
      try {
        const label = await shippingService.createInboundLabel(fullContract);
        await shippingRepository.saveLabels(contractId, "inbound", label);
      } catch (err) {
        await shippingRepository.pushTimeline(contractId, contractEvent.labelGenerationFailed);
        console.log(`[SHIPPING_FAIL] contract ${contractId} leg inbound: ${err.message}`);
      }
    }
    if (!fullContract.addressSnapshot) {
      try {
        const { snapshot, addressMismatch } =
          await shippingService.snapshotAddresses(fullContract);
        await shippingRepository.saveAddressSnapshot(contractId, snapshot, addressMismatch);
      } catch (err) {
        console.log(`[SHIPPING_SNAPSHOT_FAIL] contract ${contractId}: ${err.message}`);
      }
    }
  } catch (err) {
    console.log(`[SHIPPING_FAIL] contract ${contractId}: ${err.message}`);
  }
}

// Function to get the raw body (important for signature verification)
async function rawBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk.toString();
      console.log(body);
    });
    req.on("end", () => {
      resolve(body);
    });
    req.on("error", (err) => {
      reject(err);
    });
  });
}
