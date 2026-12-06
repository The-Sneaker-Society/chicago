/**
 * Single source of truth for contract vocabularies. Values are the exact
 * strings persisted in Mongo / returned by the API — never change them here
 * without a data migration.
 */

// ─── Contract Statuses (The State Machine) ───────────────────
export const contractStatus = Object.freeze({
  // Negotiation Phase
  pendingReview: "PENDING_REVIEW",
  priceProposed: "PRICE_PROPOSED",
  awaitingPayment: "AWAITING_PAYMENT",

  // Logistics & Custody Phase
  readyToShip: "READY_TO_SHIP",
  inboundShipped: "INBOUND_SHIPPED",
  arrivedAtMember: "ARRIVED_AT_MEMBER",

  // Work Phase
  workInProgress: "WORK_IN_PROGRESS",
  readyForReturn: "READY_FOR_RETURN",
  returnShipped: "RETURN_SHIPPED",
  deliveredToUser: "DELIVERED_TO_USER",

  // Terminal States
  completed: "COMPLETED",
  canceled: "CANCELED",

  // Exception State
  underManualReview: "UNDER_MANUAL_REVIEW",
  awaitingReturnForRefund: "AWAITING_RETURN_FOR_REFUND",
});

// ─── Timeline Events (The Audit Trail) ───────────────────────
export const contractEvent = Object.freeze({
  contractCreated: "CONTRACT_CREATED",
  chatInitiated: "CHAT_INITIATED",
  priceProposedByMember: "PRICE_PROPOSED_BY_MEMBER",
  priceReproposed: "PRICE_REPROPOSED",
  paymentCompleted: "PAYMENT_COMPLETED",
  shippingSelected: "SHIPPING_SELECTED",
  insuranceDeclined: "INSURANCE_DECLINED",
  inboundLabelGenerated: "INBOUND_LABEL_GENERATED",
  outboundLabelGenerated: "OUTBOUND_LABEL_GENERATED",
  outboundLabelFailed: "OUTBOUND_LABEL_FAILED",
  outboundServiceFallback: "OUTBOUND_SERVICE_FALLBACK",
  returnAddressUpdated: "RETURN_ADDRESS_UPDATED",
  labelGenerationFailed: "LABEL_GENERATION_FAILED",
  inboundShipped: "INBOUND_SHIPPED",
  inboundDelivered: "INBOUND_DELIVERED",
  unboxingPhotosUploaded: "UNBOXING_PHOTOS_UPLOADED",
  packagingPhotosUploaded: "PACKAGING_PHOTOS_UPLOADED",
  workStarted: "WORK_STARTED",
  readyForReturn: "READY_FOR_RETURN",
  returnPackagingPhotosUploaded: "RETURN_PACKAGING_PHOTOS_UPLOADED",
  returnShipped: "RETURN_SHIPPED",
  returnDelivered: "RETURN_DELIVERED",
  reviewWindowOpened: "REVIEW_WINDOW_OPENED",
  payoutReleased: "PAYOUT_RELEASED",
  contractCompleted: "CONTRACT_COMPLETED",
  contractCanceled: "CONTRACT_CANCELED",
  disputeOpened: "DISPUTE_OPENED",
  disputeResolved: "DISPUTE_RESOLVED",
  disputeDismissed: "DISPUTE_DISMISSED",
  adminRuledForUser: "ADMIN_RULED_FOR_USER",
  adminRuledForMember: "ADMIN_RULED_FOR_MEMBER",
  adminRuledInconclusive: "ADMIN_RULED_INCONCLUSIVE",
  returnForRefundApproved: "RETURN_FOR_REFUND_APPROVED",
  returnForRefundDelivered: "RETURN_FOR_REFUND_DELIVERED",
  returnForRefundCompleted: "RETURN_FOR_REFUND_COMPLETED",
  chargebackOpened: "CHARGEBACK_OPENED",
  chargebackClosed: "CHARGEBACK_CLOSED",
  returnShipmentChargedToMember: "RETURN_SHIPMENT_CHARGED_TO_MEMBER",
  payoutWithheldForDebt: "PAYOUT_WITHHELD_FOR_DEBT",
  debtWrittenOff: "DEBT_WRITTEN_OFF",
  changeOrderProposed: "CHANGE_ORDER_PROPOSED",
  changeOrderPaid: "CHANGE_ORDER_PAID",
  changeOrderDeclined: "CHANGE_ORDER_DECLINED",
  changeOrderCanceled: "CHANGE_ORDER_CANCELED",
  changeOrderExpired: "CHANGE_ORDER_EXPIRED",
  changeOrderLatePaymentRefunded: "CHANGE_ORDER_LATE_PAYMENT_REFUNDED",
  canceledLabelScanned: "CANCELED_LABEL_SCANNED",
  latePaymentRefunded: "LATE_PAYMENT_REFUNDED",
});

// Backwards-compat alias — prefer contractEvent in new code
export const timelineEvent = contractEvent;

// Statuses a contract may be flagged into UNDER_MANUAL_REVIEW from — and,
// symmetrically, the only statuses a dismissed dispute may restore to.
// Derived from contractStatus so values can never drift.
export const disputableStatuses = Object.freeze([
  contractStatus.readyToShip,
  contractStatus.inboundShipped,
  contractStatus.arrivedAtMember,
  contractStatus.workInProgress,
  contractStatus.readyForReturn,
  contractStatus.returnShipped,
  contractStatus.deliveredToUser,
]);

// Post-payment / in-flight statuses surfaced in the banned-account wind-down
// flow so suspended parties can track custody and finish authorized returns.
export const IN_FLIGHT_WIND_DOWN_STATUSES = Object.freeze([
  contractStatus.readyToShip,
  contractStatus.inboundShipped,
  contractStatus.arrivedAtMember,
  contractStatus.workInProgress,
  contractStatus.readyForReturn,
  contractStatus.returnShipped,
  contractStatus.deliveredToUser,
  contractStatus.underManualReview,
  contractStatus.awaitingReturnForRefund,
]);

// ─── Payout Statuses ─────────────────────────────────────────
export const payoutStatus = Object.freeze({
  pending: "pending",
  paid: "paid",
  canceled: "canceled",
  frozen: "frozen",
});

// ─── Derived Lookups ─────────────────────────────────────────
// Mongo value → camelCase key (useful for the memberContractStatus aggregation)
export const statusToKey = Object.freeze(
  Object.fromEntries(
    Object.entries(contractStatus).map(([k, v]) => [v, k])
  )
);

/**
 * Domain error codes thrown by the contract service and translated to
 * user-facing messages by resolvers.
 */
// ─── Unboxing Evidence Gate (plan-escrow-dispute.md §1) ─────────────
// Minimum unboxing shots to unlock Start Work (sealed-box, open-box,
// shoes-out close-ups). Minimum, not maximum — extra condition close-ups
// stay uploadable after Start Work up to a soft max of 12 (enforced as a
// slice cap in the service, not a constant).
export const UNBOXING_MIN_PHOTOS = 3;

// High-value photo gate ($300+): requires sizeTag (and boxLabel when boxIncluded)
export const HIGH_VALUE_PHOTO_THRESHOLD = 300;

// Public-safe suspension reason shown to banned accounts (never internal admin memos)
export const PUBLIC_SUSPENSION_REASON =
  "Your account was suspended following a Sneaker Society dispute review.";

// ─── Platform Fee Configuration ──────────────────────────────
export const platformFee = Object.freeze({
  rate: 0.15, // 15%
});

// ─── Supplemental Change Orders & Mid-Contract Upsells ───────
export const changeOrderType = Object.freeze({
  scopeExpansion: "SCOPE_EXPANSION",
  upsell: "UPSELL",
});

export const changeOrderStatus = Object.freeze({
  pending: "PENDING",
  paid: "PAID",
  declined: "DECLINED",
  expired: "EXPIRED",
  canceled: "CANCELED",
  refunded: "REFUNDED",
});

export const CHANGE_ORDER_MIN_AMOUNT = 5;

export const CHANGE_ORDER_ELIGIBLE_STATUSES = Object.freeze([
  contractStatus.arrivedAtMember,
  contractStatus.workInProgress,
]);

// Deferred outbound-label purchase lifecycle.
export const outboundLabelStatus = Object.freeze({
  none: "NONE",
  purchasing: "PURCHASING",
  ready: "READY",
  failed: "FAILED",
});

export const contractErrors = Object.freeze({
  CONTRACT_NOT_FOUND: "CONTRACT_NOT_FOUND",
  MEMBER_NOT_FOUND: "MEMBER_NOT_FOUND",
  UNAUTHORIZED: "UNAUTHORIZED",
  NO_PENDING_PAYOUT: "NO_PENDING_PAYOUT",
  MEMBER_STRIPE_NOT_CONNECTED: "MEMBER_STRIPE_NOT_CONNECTED",
  INVALID_MEMBER_ID: "INVALID_MEMBER_ID",
  SERVICE_MENU_ITEM_NOT_FOUND: "SERVICE_MENU_ITEM_NOT_FOUND",
  SERVICE_MENU_ITEM_INACTIVE: "SERVICE_MENU_ITEM_INACTIVE",
  INVALID_SHIPPING_PRESET: "INVALID_SHIPPING_PRESET",
  INVALID_SHIPPING_SPEED: "INVALID_SHIPPING_SPEED",
  MISSING_SHIPPING_ADDRESS: "MISSING_SHIPPING_ADDRESS",
  CHECKOUT_NOT_ALLOWED: "CHECKOUT_NOT_ALLOWED",
  INSURANCE_OVER_MAX: "INSURANCE_OVER_MAX",
  SHIPPO_NOT_CONFIGURED: "SHIPPO_NOT_CONFIGURED",
  SHIPPO_RATE_UNAVAILABLE: "SHIPPO_RATE_UNAVAILABLE",
  SHIPPO_TRANSACTION_FAILED: "SHIPPO_TRANSACTION_FAILED",
  SHIPPO_BAD_WEBHOOK: "SHIPPO_BAD_WEBHOOK",
  INVALID_SHIPPING_RATE: "INVALID_SHIPPING_RATE",
  ORDER_REF_UNAVAILABLE: "ORDER_REF_UNAVAILABLE",
  INVALID_TRANSITION: "INVALID_TRANSITION",
  BAD_TRANSITION: "BAD_TRANSITION",
  UNBOXING_PHOTOS_REQUIRED: "UNBOXING_PHOTOS_REQUIRED",
  HIGH_VALUE_PHOTOS_REQUIRED: "HIGH_VALUE_PHOTOS_REQUIRED",
  MEMBER_DEBT_CAP_EXCEEDED: "MEMBER_DEBT_CAP_EXCEEDED",
  CANCEL_NOT_ALLOWED: "CANCEL_NOT_ALLOWED",
  ALREADY_CANCELED: "ALREADY_CANCELED",
  DISPUTE_NOT_OPEN: "DISPUTE_NOT_OPEN",
  RETURN_NOT_AWAITING: "RETURN_NOT_AWAITING",
  RESUME_STATUS_UNKNOWN: "RESUME_STATUS_UNKNOWN",
  INVALID_SPLIT_AMOUNT: "INVALID_SPLIT_AMOUNT",
  INVALID_PAYOUT_AMOUNT: "INVALID_PAYOUT_AMOUNT",
  PAYOUT_SETTLEMENT_FAILED: "PAYOUT_SETTLEMENT_FAILED",
  LEDGER_CONCURRENT_MODIFICATION: "LEDGER_CONCURRENT_MODIFICATION",
  ACCOUNT_SUSPENDED: "ACCOUNT_SUSPENDED",
  MEMBER_INACTIVE: "MEMBER_INACTIVE",
  CHANGE_ORDER_INVALID_STATE: "CHANGE_ORDER_INVALID_STATE",
  CHANGE_ORDER_ALREADY_PENDING: "CHANGE_ORDER_ALREADY_PENDING",
  CHANGE_ORDER_TOO_SMALL: "CHANGE_ORDER_TOO_SMALL",
  CHANGE_ORDER_NOT_FOUND: "CHANGE_ORDER_NOT_FOUND",
  CHANGE_ORDER_ALREADY_SETTLED: "CHANGE_ORDER_ALREADY_SETTLED",
  CHANGE_ORDER_DETAILS_REQUIRED: "CHANGE_ORDER_DETAILS_REQUIRED",
  CHANGE_ORDER_UNBOXING_REQUIRED: "CHANGE_ORDER_UNBOXING_REQUIRED",
  PENDING_CHANGE_ORDER_BLOCKS_COMPLETION: "PENDING_CHANGE_ORDER_BLOCKS_COMPLETION",
  OUTBOUND_LABEL_NOT_READY: "OUTBOUND_LABEL_NOT_READY",
  OUTBOUND_LABEL_ALREADY_MINTED: "OUTBOUND_LABEL_ALREADY_MINTED",
  OUTBOUND_LABEL_IN_PROGRESS: "OUTBOUND_LABEL_IN_PROGRESS",
  RETURN_ADDRESS_LOCKED: "RETURN_ADDRESS_LOCKED",
  INVALID_RETURN_ADDRESS: "INVALID_RETURN_ADDRESS",
  INBOUND_LABEL_UNAVAILABLE: "INBOUND_LABEL_UNAVAILABLE",
});
