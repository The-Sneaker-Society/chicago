import mongoose from "mongoose";
import ContractModel from "../models/Contract.model";
import {
  contractStatus,
  contractEvent,
  payoutStatus,
  changeOrderStatus,
  outboundLabelStatus,
} from "./contract.constants.js";
import { hasReturnShippedInCurrentCycle } from "./contract.windDown.js";

// Aggregation pipelines do NOT cast query values, so string ids must be
// converted explicitly or `$in` silently matches nothing.
const toObjectIds = (ids) =>
  (Array.isArray(ids) ? ids : [])
    .filter((id) => mongoose.isValidObjectId(id))
    .map((id) => new mongoose.Types.ObjectId(id));

export const contractRepository = {
  async findAll(filter = {}) {
    return await ContractModel.find(filter);
  },

  async findById(id) {
    return await ContractModel.findById(id);
  },

  /**
   * Party-scoped read: matches only when the requester is the client or the
   * member on the contract. Backs the NOT_FOUND-not-FORBIDDEN scoping
   * doctrine for id-based reads.
   */
  async findByIdForParty(id, partyDbId) {
    return await ContractModel.findOne({
      _id: id,
      $or: [{ clientId: partyDbId }, { memberId: partyDbId }],
    });
  },

  async findByOrderRef(orderRef) {
    if (!orderRef) return null;
    return await ContractModel.findOne({ orderRef });
  },

  /**
   * Party-scoped orderRef lookup: backs the human-readable contract URLs.
   * Non-parties see nothing (NOT_FOUND-not-FORBIDDEN doctrine).
   */
  async findByOrderRefForParty(orderRef, partyDbId) {
    if (!orderRef || !partyDbId) return null;
    return await ContractModel.findOne({
      orderRef,
      $or: [{ clientId: partyDbId }, { memberId: partyDbId }],
    });
  },

  async findByIds(ids) {
    return await ContractModel.find({ _id: { $in: ids } });
  },

  async findByClient(clientId) {
    return await ContractModel.find({ clientId });
  },

  async findForParty(partyDbId) {
    if (!partyDbId) return [];
    return await ContractModel.find({
      $or: [{ clientId: partyDbId }, { memberId: partyDbId }],
    });
  },

  async create(data) {
    const contract = new ContractModel(data);
    return await contract.save();
  },

  async updateById(id, updates, options = {}) {
    return await ContractModel.findByIdAndUpdate(id, updates, options);
  },

  /**
   * Atomic compare-and-set: applies `updates` only while the contract is
   * still in `expectedStatus`. Returns null when the status moved underneath
   * the caller (e.g. a concurrent dispute resolution).
   */
  async updateIfStatus(id, expectedStatus, updates, options = {}) {
    return await ContractModel.findOneAndUpdate(
      { _id: id, status: expectedStatus },
      updates,
      { new: true, ...options }
    );
  },

  async updateIfStatusUnlocked(id, expectedStatus, updates, options = {}) {
    return await ContractModel.findOneAndUpdate(
      {
        _id: id,
        status: expectedStatus,
        disputeResolutionInProgress: { $ne: true },
      },
      updates,
      { new: true, ...options }
    );
  },

  /**
   * Atomic pre-Stripe claim: acquires an exclusive in-flight resolution lock
   * while the contract is still in `expectedStatus`. Prevents competing
   * dispute rulings from both executing Stripe refunds/transfers.
   */
  async claimForResolution(id, expectedStatus = "UNDER_MANUAL_REVIEW") {
    return await ContractModel.findOneAndUpdate(
      {
        _id: id,
        status: expectedStatus,
        disputeResolutionInProgress: { $ne: true },
      },
      { $set: { disputeResolutionInProgress: true } },
      { new: true }
    );
  },

  async releaseResolutionClaim(id) {
    return await ContractModel.findByIdAndUpdate(
      id,
      { $set: { disputeResolutionInProgress: false } },
      { new: true }
    );
  },

  /**
   * Persists a mutated document (used by flows that edit nested paths
   * directly on the loaded doc before saving).
   */
  async save(doc) {
    return await doc.save();
  },

  async aggregateByMemberStatus(memberId) {
    return await ContractModel.aggregate([
      { $match: { memberId } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
        },
      },
    ]);
  },

  async findPendingPayoutsByMember(memberId) {
    return await ContractModel.aggregate([
      { $match: { memberId, payoutStatus: "pending" } },
      {
        $group: {
          _id: null,
          total: { $sum: "$payoutAmount" },
          count: { $sum: 1 },
          totalFees: { $sum: "$platformFee" },
          totalGross: {
            $sum: {
              $add: [
                { $ifNull: ["$price", { $ifNull: ["$proposedPrice", 0] }] },
                { $ifNull: ["$supplementalServiceTotal", 0] },
              ],
            },
          },
        },
      },
    ]);
  },

  async findLatestPaidByMember(memberId) {
    return await ContractModel.findOne(
      { memberId, payoutStatus: "paid" },
      { payoutAmount: 1, paidAt: 1, updatedAt: 1 },
      { sort: { paidAt: -1, updatedAt: -1 } }
    );
  },

  async findContractsByIdsSince(contractIds, sinceDate) {
    return await ContractModel.find({
      _id: { $in: contractIds },
      createdAt: { $gte: sinceDate },
    }).sort({ createdAt: 1 });
  },

  /**
   * Party-scoped mutation helper for the client-side Review & Protect flow:
   * persists the chosen preset/speed plus the server-computed fees so
   * Stripe and the DB share the same source of truth.
   */
  async saveShippingSelection(id, { shippingPreset, shippingSpeed, shippingFee, insuranceFee }) {
    return await ContractModel.findByIdAndUpdate(id, {
      shippingPreset,
      shippingSpeed,
      shippingFee,
      insuranceFee,
    });
  },

  /**
   * Manual-review queue for escrow disputes (plan-escrow-dispute.md §2,
   * consumed by the #11 adjudication UI). Frozen payouts only — no rules.
   */
  async findFlagged() {
    return await ContractModel.find({
      status: {
        $in: [
          contractStatus.underManualReview,
          contractStatus.awaitingReturnForRefund,
        ],
      },
    });
  },

  // Prior-dispute counts per party (contracts with a DISPUTE_OPENED timeline
  // entry). Batched via aggregation — call once per queue load, not per row.
  // Returns { [partyIdString]: count }.
  async countDisputedByClients(clientIds) {
    const ids = toObjectIds(clientIds);
    if (!ids.length) return {};
    const rows = await ContractModel.aggregate([
      { $match: { clientId: { $in: ids }, "timeline.event": "DISPUTE_OPENED" } },
      { $group: { _id: "$clientId", count: { $sum: 1 } } },
    ]);
    return Object.fromEntries((rows || []).map((r) => [String(r._id), r.count]));
  },

  async countDisputedByMembers(memberIds) {
    const ids = toObjectIds(memberIds);
    if (!ids.length) return {};
    const rows = await ContractModel.aggregate([
      { $match: { memberId: { $in: ids }, "timeline.event": "DISPUTE_OPENED" } },
      { $group: { _id: "$memberId", count: { $sum: 1 } } },
    ]);
    return Object.fromEntries((rows || []).map((r) => [String(r._id), r.count]));
  },

  /**
   * 72h auto-payout eligibility (plan-escrow-dispute.md §4): delivered,
   * payout still pending, and the review window has elapsed. Rows with no
   * payoutEligibleAt (webhook backfill gap) are never auto-paid.
   */
  async findPayoutDue(now) {
    return await ContractModel.find({
      status: "DELIVERED_TO_USER",
      payoutStatus: "pending",
      payoutEligibleAt: { $lte: now },
    });
  },

  /**
   * Atomically pushes a PENDING change order onto `contract.changeOrders`
   * ONLY while the contract is in an eligible custody status and has no
   * existing PENDING change order. Returns null if the guard fails.
   */
  async pushPendingChangeOrder(contractId, eligibleStatuses, changeOrderDoc, timelineEntry) {
    return await ContractModel.findOneAndUpdate(
      {
        _id: contractId,
        status: { $in: eligibleStatuses },
        changeOrders: {
          $not: { $elemMatch: { status: changeOrderStatus.pending } },
        },
      },
      {
        $push: {
          changeOrders: changeOrderDoc,
          ...(timelineEntry ? { timeline: timelineEntry } : {}),
        },
      },
      { new: true }
    );
  },

  async setChangeOrderMessageId(contractId, changeOrderId, messageId) {
    return await ContractModel.findOneAndUpdate(
      { _id: contractId, "changeOrders._id": changeOrderId },
      { $set: { "changeOrders.$.messageId": messageId } },
      { new: true }
    );
  },

  /**
   * Atomically transitions a specific PENDING change order to DECLINED,
   * CANCELED, or EXPIRED, stamping respondedAt (and optional declineReason)
   * and appending a timeline entry. Returns null if no longer PENDING.
   */
  async transitionPendingChangeOrder(
    contractId,
    changeOrderId,
    newStatus,
    { respondedAt = new Date(), declineReason, timelineEntry } = {}
  ) {
    const setFields = {
      "changeOrders.$.status": newStatus,
      "changeOrders.$.respondedAt": respondedAt,
    };
    if (declineReason !== undefined) {
      setFields["changeOrders.$.declineReason"] = declineReason;
    }
    const update = { $set: setFields };
    if (timelineEntry) {
      update.$push = { timeline: timelineEntry };
    }
    return await ContractModel.findOneAndUpdate(
      {
        _id: contractId,
        changeOrders: {
          $elemMatch: {
            _id: changeOrderId,
            status: changeOrderStatus.pending,
          },
        },
      },
      update,
      { new: true }
    );
  },

  async recordBaseRefund(contractId, amountCents) {
    if (!amountCents || amountCents <= 0) return null;
    return await ContractModel.findByIdAndUpdate(
      contractId,
      { $inc: { baseRefundedCents: amountCents } },
      { new: true }
    );
  },

  async recordChangeOrderRefund(
    contractId,
    changeOrderId,
    amountCents,
    refundId,
    isFullyRefunded = false
  ) {
    const update = {
      $inc: { "changeOrders.$.refundedCents": amountCents },
    };
    if (refundId) {
      update.$addToSet = { "changeOrders.$.stripeRefundIds": refundId };
    }
    if (isFullyRefunded) {
      update.$set = { "changeOrders.$.status": changeOrderStatus.refunded };
    }
    return await ContractModel.findOneAndUpdate(
      { _id: contractId, "changeOrders._id": changeOrderId },
      update,
      { new: true }
    );
  },

  /**
   * Atomically freezes a pending payout on a DELIVERED_TO_USER contract so the
   * 72h auto-payout cron cannot release funds to a suspended member.
   */
  async freezePendingPayout(contractId) {
    return await ContractModel.findOneAndUpdate(
      {
        _id: contractId,
        status: contractStatus.deliveredToUser,
        payoutStatus: payoutStatus.pending,
      },
      { $set: { payoutStatus: payoutStatus.frozen } },
      { new: true }
    );
  },

  /**
   * Atomically records client access to the inbound shipping label: stamps
   * `inboundLabelAccessedAt` only on the first access (when currently null)
   * and increments `inboundLabelAccessCount`.
   */
  async recordInboundLabelAccess(contractId, now = new Date()) {
    await ContractModel.findOneAndUpdate(
      { _id: contractId, inboundLabelAccessedAt: null },
      { $set: { inboundLabelAccessedAt: now } }
    );
    return await ContractModel.findByIdAndUpdate(
      contractId,
      { $inc: { inboundLabelAccessCount: 1 } },
      { new: true }
    );
  },

  /**
   * Atomically flags a CANCELED contract whose shipping label was scanned by
   * the carrier. Preserves the first `canceledLabelScannedAt` timestamp and
   * appends `CANCELED_LABEL_SCANNED` once per scan state so webhook retries
   * never spam the timeline or support email.
   */
  async recordCanceledLabelScan(
    contractId,
    { leg, scanState, trackingNumber, now = new Date() } = {}
  ) {
    const safeLeg = String(leg || "shipping");
    const escapedLeg = safeLeg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const safeState = String(scanState || "unknown");
    const escapedState = safeState.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const reason = `Canceled contract ${safeLeg} label scanned (${safeState}${
      trackingNumber ? `, tracking ${trackingNumber}` : ""
    })`;
    await ContractModel.findOneAndUpdate(
      {
        _id: contractId,
        status: contractStatus.canceled,
        canceledLabelScannedAt: null,
      },
      { $set: { canceledLabelScannedAt: now } }
    );
    return await ContractModel.findOneAndUpdate(
      {
        _id: contractId,
        status: contractStatus.canceled,
        timeline: {
          $not: {
            $elemMatch: {
              event: contractEvent.canceledLabelScanned,
              reason: { $regex: `${escapedLeg} label scanned \\(${escapedState}` },
            },
          },
        },
      },
      {
        $set: { canceledLabelAlert: true },
        $push: {
          timeline: {
            event: contractEvent.canceledLabelScanned,
            date: now,
            actor: "shippo",
            reason,
          },
        },
      },
      { new: true }
    );
  },

  async addReturnPackagingPhotos(id, expectedStatus, keys = [], { maxPhotos = 3 } = {}) {
    return await ContractModel.findOneAndUpdate(
      {
        _id: id,
        status: expectedStatus,
        disputeResolutionInProgress: { $ne: true },
        [`returnPackagingPhotos.${maxPhotos - 1}`]: { $exists: false },
      },
      {
        $push: {
          returnPackagingPhotos: { $each: keys, $slice: maxPhotos },
          timeline: { event: contractEvent.returnPackagingPhotosUploaded, date: new Date() },
        },
      },
      { new: true }
    );
  },

  async recordFrozenReturnShipped(id, expectedStatus, timelineEntry, { sinceDate = null } = {}) {
    const matchCondition = {
      event: {
        $in: [
          contractEvent.returnShipped,
          contractEvent.returnDelivered,
          contractEvent.returnForRefundDelivered,
        ],
      },
      ...(sinceDate ? { date: { $gte: sinceDate } } : { actor: "member" }),
    };
    return await ContractModel.findOneAndUpdate(
      {
        _id: id,
        status: expectedStatus,
        disputeResolutionInProgress: { $ne: true },
        timeline: { $not: { $elemMatch: matchCondition } },
      },
      {
        $push: {
          timeline: timelineEntry,
        },
      },
      { new: true }
    );
  },

  /**
   * Returns true if the member owns at least one return-authorized contract
   * that still has room for return-packaging photos (< 3 photos). Used by
   * wind-down photo upload guards for suspended members.
   */
  async hasReturnPhotoWindDownContract(memberId) {
    if (!memberId) return false;
    const docs = await ContractModel.find({
      memberId,
      "returnPackagingPhotos.2": { $exists: false },
      disputeResolutionInProgress: { $ne: true },
      $or: [
        { status: contractStatus.readyForReturn },
        {
          status: contractStatus.awaitingReturnForRefund,
          "pendingResolution.returnDeliveredAt": null,
        },
        {
          status: contractStatus.underManualReview,
          preDisputeStatus: {
            $nin: [contractStatus.returnShipped, contractStatus.deliveredToUser],
          },
          $or: [
            { outboundLabelUrl: { $nin: [null, ""] } },
            { outboundTransactionId: { $nin: [null, ""] } },
            { outboundShipmentId: { $nin: [null, ""] } },
            { outboundLabelStatus: outboundLabelStatus.failed },
            { outboundLabelStatus: outboundLabelStatus.purchasing },
          ],
        },
      ],
    }).select("status preDisputeStatus pendingResolution.returnDeliveredAt timeline");
    return Array.isArray(docs) && docs.some((c) => !hasReturnShippedInCurrentCycle(c));
  },
};
