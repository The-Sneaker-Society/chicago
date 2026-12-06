import mongoose from "mongoose";
import {
  contractStatus,
  payoutStatus,
  changeOrderType,
  changeOrderStatus,
  outboundLabelStatus,
} from "../contracts/contract.constants.js";

const ChangeOrderSchema = new mongoose.Schema({
  type: {
    type: String,
    enum: Object.values(changeOrderType),
    required: true,
  },
  title: { type: String, required: true },
  description: { type: String },
  evidencePhotos: [{ type: String }],
  amount: { type: Number, required: true },
  platformFee: { type: Number },
  payoutAmount: { type: Number },
  taxFee: { type: Number, default: 0 },
  capturedCents: { type: Number },
  refundedCents: { type: Number, default: 0 },
  status: {
    type: String,
    enum: Object.values(changeOrderStatus),
    default: changeOrderStatus.pending,
  },
  checkoutUrl: { type: String },
  stripeCheckoutSessionId: { type: String },
  stripePaymentIntentId: { type: String },
  stripeRefundIds: [{ type: String }],
  messageId: { type: mongoose.Schema.Types.ObjectId, ref: "Message" },
  proposedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Members" },
  proposedAt: { type: Date, default: Date.now },
  expiresAt: { type: Date },
  respondedAt: { type: Date },
  declineReason: { type: String },
});

const PendingResolutionSchema = new mongoose.Schema(
  {
    refundCents: { type: Number },
    payoutCents: { type: Number },
    banUser: { type: Boolean },
    banMember: { type: Boolean },
    memberBanAppliedAt: { type: Date, default: null },
    userBanAppliedAt: { type: Date, default: null },
    reason: { type: String },
    approvedBy: { type: String },
    approvedAt: { type: Date },
    returnDeliveredAt: { type: Date },
  },
  { _id: false }
);

const ContractSchema = new mongoose.Schema(
  {
    clientId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Users",
      required: true,
    },
    memberId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Members",
      required: true,
    },
    chatId: { type: mongoose.Schema.Types.ObjectId, ref: "Chats" },
    // Human-facing order handle (receipts, support, disputes). Generated
    // at creation as SS-XXXXXX; unique + sparse so pre-number contracts
    // coexist until backfilled.
    orderRef: { type: String, unique: true, sparse: true },
    declaredMarketValue: { type: Number },
    boxIncluded: { type: Boolean, default: false },
    shoeDetails: {
      brand: { type: String },
      model: { type: String },
      color: { type: String },
      size: { type: String },
      soleCondition: { type: String },
      material: { type: String },
      year: { type: String },
      returnTimeframe: { type: String },
      odorLevel: { type: String },
      previousRepairs: { type: Boolean, default: false },
      previousRepairsNotes: { type: String },
      photos: {
        leftSide: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        rightSide: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        topView: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        bottomView: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        frontView: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        backView: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        inside: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        tongue: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        box: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        sizeTag: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        boxLabel: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
        other: [{ url: { type: String }, note: { type: String }, key: { type: String }, }],
      },
    },
    repairDetails: {
      clientNotes: { type: String },
      memberNotes: { type: String },
    },
    proposedPrice: { type: Number },
    price: { type: Number },
    // Shipping & Insurance fields
    shippingPreset: { type: String, enum: ["single", "multi"], default: "single" },
    shippingSpeed: { type: String, enum: ["standard", "expedited"], default: "standard" },
    insuranceFee: { type: Number, default: 0 },
    shippingFee: { type: Number, default: 0 },
    taxFee: { type: Number, default: 0 },
    // Explicit opt-out of the auto-applied XCover insurance (review page
    // waiver modal). When true, no `extra.insurance` is sent and no
    // Insurance line_item is charged.
    insuranceDeclined: { type: Boolean, default: false },
    // Signature confirmation (STANDARD) on both labels. Auto-required
    // at/over threshold, opt-in below via review page toggle.
    signatureRequired: { type: Boolean, default: false },
    inboundShipmentId: { type: String },
    outboundShipmentId: { type: String },
    inboundTransactionId: { type: String },
    outboundTransactionId: { type: String },
    inboundLabelUrl: { type: String },
    outboundLabelUrl: { type: String },
    // Deferred outbound purchase state, exposed to member/admin retry UIs.
    outboundLabelStatus: {
      type: String,
      enum: Object.values(outboundLabelStatus),
      default: outboundLabelStatus.none,
    },
    outboundLabelError: { type: String },
    outboundLabelAttemptedAt: { type: Date },
    // Admin-editable destination for the return leg. Frozen once the
    // outbound label is minted.
    returnShipTo: { type: mongoose.Schema.Types.Mixed, default: undefined },
    returnShipToUpdatedAt: { type: Date },
    returnShipToUpdatedBy: { type: String },
    // Checkout-chosen Shippo rates (live rate shopping): bought verbatim
    // post-payment. Service tokens back the stale-rate fallback.
    inboundRateId: { type: String },
    outboundRateId: { type: String },
    inboundServiceToken: { type: String },
    outboundServiceToken: { type: String },
    // Frozen at label-purchase time for the admin evidence viewer
    // (features.md:11). In-flight contracts keep their snapshot even if
    // the member later edits their profile.
    addressSnapshot: { type: mongoose.Schema.Types.Mixed, default: undefined },
    addressMismatch: { type: Boolean, default: undefined },
    status: {
      type: String,
      enum: Object.values(contractStatus),
      default: contractStatus.pendingReview,
    },
    inboundTracking: {
      trackingNumber: { type: String },
      carrier: { type: String },
    },
    outboundTracking: {
      trackingNumber: { type: String },
      carrier: { type: String },
    },
    unboxingPhotos: [{ type: String }],
    // Client-snapped as-shipped evidence (plan-escrow-dispute.md §1b).
    // Optional, never a gate — strengthens damage claims at resolution.
    packagingPhotos: [{ type: String }],
    // Member-snapped packed-box evidence for the return leg (mirrors §1b).
    // Optional, never a gate — taken in the return-label flow.
    returnPackagingPhotos: [{ type: String }],
    completionPhotos: [{ type: String }],
    afterFormNotes: { type: String },
    paymentStatus: { type: String },
    stripePaymentIntentId: { type: String },
    stripeTransferId: { type: String },
    payoutStatus: {
      type: String,
      enum: Object.values(payoutStatus),
    },
    payoutAmount: { type: Number },
    platformFee: { type: Number },
    refundedAmount: { type: Number, default: 0 },
    labelCostActual: { type: Number, default: 0 },
    insurancePremiumActual: { type: Number, default: 0 },
    payoutEligibleAt: { type: Date },
    paidAt: { type: Date },
    // Pre-dispute snapshot for false-alarm dismissals: where the contract was
    // (and its payout state) when flagged into UNDER_MANUAL_REVIEW. Cleared on
    // every resolution/dismissal. Older disputes predate this and fall back to
    // an admin-picked resume status.
    preDisputeStatus: { type: String, default: null },
    preDisputePayoutStatus: { type: String, default: null },
    disputeResolutionInProgress: { type: Boolean, default: false },
    pendingResolution: { type: PendingResolutionSchema, default: null },
    timeline: [
      {
        event: { type: String },
        date: { type: Date },
        reason: { type: String },
        actor: { type: String },
        refundCents: { type: Number },
      },
    ],
    selectedServiceMenuItem: {
      id: { type: String },
      name: { type: String },
      price: { type: Number },
    },
    changeOrders: [ChangeOrderSchema],
    supplementalServiceTotal: { type: Number, default: 0 },
    baseCapturedCents: { type: Number },
    baseRefundedCents: { type: Number, default: 0 },
    activeCheckoutSessionIds: [{ type: String }],
    inboundLabelAccessedAt: { type: Date, default: null },
    inboundLabelAccessCount: { type: Number, default: 0 },
    inboundLabelRefundId: { type: String, default: null },
    inboundLabelRefundStatus: { type: String, default: null },
    canceledLabelAlert: { type: Boolean, default: false },
    canceledLabelScannedAt: { type: Date, default: null },
  },
  {
    timestamps: true,
  }
);

export default mongoose.model("Contracts", ContractSchema, "contracts");
