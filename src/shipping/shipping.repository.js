import ContractModel from "../models/Contract.model.js";
import {
  contractEvent,
  outboundLabelStatus,
} from "../contracts/contract.constants.js";

const OUTBOUND_LABEL_LEASE_MS = 15 * 60 * 1000;

/**
 * Thin persistence for the shipping domain. Owns no business rules —
 * all validation/pricing lives in shipping.service.js. Cross-domain reads
 * go through the owning repositories (AGENTS.md).
 */
export const shippingRepository = {
  /**
   * Finds a contract by Shippo shipment or transaction id
   * (for transaction_created/updated webhooks, which carry object_id).
   */
  async findByShippoId(id) {
    if (!id) return null;
    return await ContractModel.findOne({
      $or: [
        { inboundShipmentId: id },
        { outboundShipmentId: id },
        { inboundTransactionId: id },
        { outboundTransactionId: id },
      ],
    });
  },

  /**
   * Finds a contract by carrier tracking number (for track_updated
   * webhooks, which carry only tracking_number + carrier).
   * Returns { contract, leg } so the webhook can apply the leg matrix.
   */
  async findByTrackingNumber(number) {
    if (!number) return null;
    const contract = await ContractModel.findOne({
      $or: [
        { "inboundTracking.trackingNumber": number },
        { "outboundTracking.trackingNumber": number },
      ],
    });
    if (!contract) return null;
    const leg =
      contract?.inboundTracking?.trackingNumber === number
        ? "inbound"
        : "outbound";
    return { contract, leg };
  },

  /**
   * Persists a purchased label onto the contract and records the
   * INBOUND/OUTBOUND_LABEL_GENERATED timeline event.
   */
  async saveLabels(contractId, leg, label) {
    const prefix = leg === "inbound" ? "inbound" : "outbound";
    const event =
      leg === "inbound"
        ? contractEvent.inboundLabelGenerated
        : contractEvent.outboundLabelGenerated;
    const update = {
      [`${prefix}ShipmentId`]: label.shipmentId,
      [`${prefix}TransactionId`]: label.transactionId,
      [`${prefix}LabelUrl`]: label.labelUrl,
      [`${prefix}Tracking`]: {
        trackingNumber: label.trackingNumber,
        carrier: label.carrier,
      },
      $push: { timeline: { event, date: new Date() } },
    };
    if (prefix === "outbound") {
      update.outboundLabelStatus = outboundLabelStatus.ready;
      update.outboundLabelError = null;
    }
    const cost = Number(label?.amount || 0);
    const ins = Number(label?.insurancePremium || 0);
    const inc = {};
    if (cost > 0) inc.labelCostActual = cost;
    if (ins > 0) inc.insurancePremiumActual = ins;
    if (Object.keys(inc).length) {
      update.$inc = inc;
    }
    if (prefix === "outbound") {
      return await ContractModel.findOneAndUpdate(
        {
          _id: contractId,
          outboundTransactionId: null,
          outboundLabelUrl: null,
        },
        update,
        { new: true }
      );
    }
    return await ContractModel.findByIdAndUpdate(contractId, update);
  },

  /**
   * Atomic purchase lease. Prevents the member button, an admin retry, and
   * a webhook replay from buying the same outbound label concurrently.
   * Stale PURCHASING leases expire so a crashed process can be retried.
   */
  async claimOutboundLabel(contractId, { allowedStatuses } = {}) {
    const staleBefore = new Date(Date.now() - OUTBOUND_LABEL_LEASE_MS);
    return await ContractModel.findOneAndUpdate(
      {
        _id: contractId,
        disputeResolutionInProgress: { $ne: true },
        ...(Array.isArray(allowedStatuses) && allowedStatuses.length > 0
          ? { status: { $in: allowedStatuses } }
          : {}),
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
        $or: [
          { outboundLabelStatus: { $in: [outboundLabelStatus.none, outboundLabelStatus.failed] } },
          { outboundLabelStatus: { $exists: false } },
          {
            outboundLabelStatus: outboundLabelStatus.purchasing,
            $or: [
              { outboundLabelAttemptedAt: { $lt: staleBefore } },
              { outboundLabelAttemptedAt: null },
              { outboundLabelAttemptedAt: { $exists: false } },
            ],
          },
        ],
      },
      {
        $set: {
          outboundLabelStatus: outboundLabelStatus.purchasing,
          outboundLabelAttemptedAt: new Date(),
          outboundLabelError: null,
        },
      },
      { new: true }
    );
  },

  async markOutboundLabelFailed(contractId, message) {
    return await ContractModel.findByIdAndUpdate(contractId, {
      $set: {
        outboundLabelStatus: outboundLabelStatus.failed,
        outboundLabelError: String(message || "OUTBOUND_LABEL_FAILED"),
      },
    });
  },

  async pushTimeline(contractId, event, payload = {}) {
    return await ContractModel.findByIdAndUpdate(contractId, {
      $push: {
        timeline: {
          event,
          date: new Date(),
          ...(payload.reason !== undefined ? { reason: payload.reason } : {}),
          ...(payload.actor !== undefined ? { actor: payload.actor } : {}),
          ...(typeof payload.refundCents === "number"
            ? { refundCents: payload.refundCents }
            : {}),
        },
      },
    });
  },

  async saveAddressSnapshot(contractId, snapshot, addressMismatch) {
    return await ContractModel.findByIdAndUpdate(contractId, {
      addressSnapshot: snapshot,
      addressMismatch,
    });
  },

  /**
   * Per-contract return destination override. Kept separate from the
   * inbound evidence snapshot and locked by the service once a label exists.
   */
  async saveReturnShipTo(contractId, address, actor) {
    return await ContractModel.findOneAndUpdate(
      {
        _id: contractId,
        outboundLabelUrl: null,
        outboundTransactionId: null,
        outboundShipmentId: null,
        outboundLabelStatus: { $ne: outboundLabelStatus.purchasing },
      },
      {
        $set: {
          returnShipTo: address,
          returnShipToUpdatedAt: new Date(),
          returnShipToUpdatedBy: actor,
        },
        $push: {
          timeline: {
            event: contractEvent.returnAddressUpdated,
            date: new Date(),
            actor,
          },
        },
      },
      { new: true }
    );
  },
};
