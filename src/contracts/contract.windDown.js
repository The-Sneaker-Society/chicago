import {
  contractStatus,
  contractEvent,
  outboundLabelStatus,
} from "./contract.constants.js";

/** Pure return/wind-down helpers shared across contract repository and service. */

export const hasOutboundLabelArtifact = (contract) =>
  Boolean(
    contract?.outboundLabelUrl ||
      contract?.outboundTransactionId ||
      contract?.outboundShipmentId
  );

export const findLatestTimelineMatch = (timeline = [], eventNames = []) => {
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
  if (lastUndated && (!best || lastUndated.index > best.index)) {
    return lastUndated;
  }
  return best;
};

export const hasEventAtOrAfterBoundary = (
  timeline = [],
  targetEvents = [],
  boundaryEvents = []
) => {
  const list = Array.isArray(timeline) ? timeline : [];
  const boundary = findLatestTimelineMatch(list, boundaryEvents);
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    if (!targetEvents.includes(entry?.event)) continue;
    if (!boundary) return true;
    const entryTime = entry.date ? new Date(entry.date).getTime() : NaN;
    if (Number.isFinite(entryTime) && Number.isFinite(boundary.time)) {
      if (
        entryTime > boundary.time ||
        (entryTime === boundary.time && i >= boundary.index)
      ) {
        return true;
      }
    } else if (i >= boundary.index) {
      return true;
    }
  }
  return false;
};

const RETURN_SHIPPED_EVENTS = [
  contractEvent.returnShipped,
  contractEvent.returnDelivered,
  contractEvent.returnForRefundDelivered,
];

export const hasReturnShippedInCurrentCycle = (contract) => {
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
    return hasEventAtOrAfterBoundary(contract.timeline, RETURN_SHIPPED_EVENTS, [
      contractEvent.returnForRefundApproved,
      contractEvent.disputeOpened,
      contractEvent.chargebackOpened,
    ]);
  }
  if (contract.status === contractStatus.underManualReview) {
    if (
      contract.preDisputeStatus === contractStatus.returnShipped ||
      contract.preDisputeStatus === contractStatus.deliveredToUser
    ) {
      return true;
    }
    return hasEventAtOrAfterBoundary(contract.timeline, RETURN_SHIPPED_EVENTS, [
      contractEvent.disputeOpened,
      contractEvent.chargebackOpened,
    ]);
  }
  return false;
};

export const isReturnAuthorizedForMember = (contract) => {
  if (!contract || hasReturnShippedInCurrentCycle(contract)) return false;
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

export const isValidReturnPhotoKey = (key) => {
  if (typeof key !== "string") return false;
  const trimmed = key.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\u0000-\u001f]/.test(trimmed)) {
    return false;
  }
  if (trimmed.includes(":")) {
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === "https:" && Boolean(parsed.hostname);
    } catch {
      return false;
    }
  }
  if (trimmed.includes("..")) return false;
  return /^[a-zA-Z0-9][a-zA-Z0-9/_\-.]*$/.test(trimmed);
};
