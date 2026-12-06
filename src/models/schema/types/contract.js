// contract.js

import { gql } from "apollo-server-core";

const contractTypeDefs = gql`
  enum StageType {
    PENDING_REVIEW
    PRICE_PROPOSED
    AWAITING_PAYMENT
    READY_TO_SHIP
    INBOUND_SHIPPED
    ARRIVED_AT_MEMBER
    WORK_IN_PROGRESS
    READY_FOR_RETURN
    RETURN_SHIPPED
    DELIVERED_TO_USER
    COMPLETED
    CANCELED
    UNDER_MANUAL_REVIEW
    AWAITING_RETURN_FOR_REFUND
  }

  type MemberContractStatus {
    pendingReview: String!
    priceProposed: String!
    awaitingPayment: String!
    readyToShip: String!
    inboundShipped: String!
    arrivedAtMember: String!
    workInProgress: String!
    returnShipped: String!
    deliveredToUser: String!
    completed: String!
    canceled: String!
    underManualReview: String!
    awaitingReturnForRefund: String!
  }

  enum ChangeOrderType {
    SCOPE_EXPANSION
    UPSELL
  }

  enum ChangeOrderStatus {
    PENDING
    PAID
    DECLINED
    EXPIRED
    CANCELED
    REFUNDED
  }

  type ChangeOrder {
    id: ID!
    type: ChangeOrderType!
    title: String!
    description: String
    evidencePhotos: [String!]!
    amount: Float!
    platformFee: Float
    payoutAmount: Float
    taxFee: Float
    capturedCents: Int
    refundedCents: Int
    status: ChangeOrderStatus!
    checkoutUrl: String
    stripeCheckoutSessionId: String
    stripePaymentIntentId: String
    stripeRefundIds: [String!]!
    messageId: ID
    proposedBy: ID
    proposedAt: String
    expiresAt: String
    respondedAt: String
    declineReason: String
  }

  input ProposeChangeOrderInput {
    contractId: ID!
    type: ChangeOrderType!
    title: String!
    description: String
    amount: Float!
    evidencePhotos: [String!]
  }

  type SelectedServiceMenuItem {
    id: String
    name: String
    price: Float
  }

  input SelectedServiceMenuItemInput {
    id: ID!
  }

  type Contract {
    id: ID!
    orderRef: String
    client: Client!
    member: Member!
    chatId: ID
    declaredMarketValue: Float
    boxIncluded: Boolean
    shoeDetails: ShoeDetails
    repairDetails: RepairDetails
    proposedPrice: Float
    price: Float
    status: String
    shippingPreset: String
    shippingSpeed: String
    insuranceFee: Float
    shippingFee: Float
    taxFee: Float
    insuranceDeclined: Boolean
    signatureRequired: Boolean
    inboundShipmentId: String
    outboundShipmentId: String
    inboundTransactionId: String
    outboundTransactionId: String
    inboundLabelUrl: String
    inboundLabelAccessedAt: String
    inboundLabelAccessCount: Int
    canceledLabelAlert: Boolean
    canceledLabelScannedAt: String
    hasInboundLabel: Boolean!
    outboundLabelUrl: String
    outboundLabelStatus: String
    outboundLabelError: String
    outboundLabelAttemptedAt: String
    returnShipTo: ReturnShipTo
    labelCostActual: Float
    inboundRateId: String
    outboundRateId: String
    inboundTracking: TrackingDetails
    outboundTracking: TrackingDetails
    unboxingPhotos: [String]
    packagingPhotos: [String]
    returnPackagingPhotos: [String]
    completionPhotos: [String]
    afterFormNotes: String
    timeline: [TimelineEvent]
    shippingCarrier: String
    paymentStatus: String
    stripePaymentIntentId: String
    stripeTransferId: String
    payoutStatus: String
    payoutAmount: Float
    platformFee: Float
    payoutEligibleAt: String
    paidAt: String
    preDisputeStatus: String
    preDisputePayoutStatus: String
    pendingResolution: PendingResolution
    selectedServiceMenuItem: SelectedServiceMenuItem
    changeOrders: [ChangeOrder!]
    supplementalServiceTotal: Float
    baseCapturedCents: Int
    baseRefundedCents: Int
    pnl: ContractPnL
    createdAt: String
    updatedAt: String
  }

  type PendingResolution {
    refundCents: Int
    payoutCents: Int
    banUser: Boolean
    banMember: Boolean
    reason: String
    approvedBy: String
    approvedAt: String
    returnDeliveredAt: String
  }

  type TrackingDetails {
    carrier: String
    trackingNumber: String
  }

  type TimelineEvent {
    event: String
    date: String
    reason: String
    actor: String
    refundCents: Int
  }

  type PhotoDetail {
    url: String!
    note: String
    key: String
  }

  type PhotoDetails {
    leftSide: [PhotoDetail]
    rightSide: [PhotoDetail]
    topView: [PhotoDetail]
    bottomView: [PhotoDetail]
    frontView: [PhotoDetail]
    backView: [PhotoDetail]
    inside: [PhotoDetail]
    tongue: [PhotoDetail]
    box: [PhotoDetail]
    sizeTag: [PhotoDetail]
    boxLabel: [PhotoDetail]
    other: [PhotoDetail]
  }

  type ShoeDetails {
    brand: String
    model: String
    color: String
    size: String
    soleCondition: String
    material: String
    year: String
    returnTimeframe: String
    odorLevel: String
    previousRepairs: Boolean
    previousRepairsNotes: String
    photos: PhotoDetails
  }

  type RepairDetails {
    clientNotes: String
    memberNotes: String
  }

  input CreateContractInput {
    memberId: ID!
    declaredMarketValue: Float
    boxIncluded: Boolean
    shoeDetails: ShoeDetailsInput!
    repairDetails: RepairDetailsInput!
    shippingPreset: String
    shippingSpeed: String
    insuranceFee: Float
    shippingFee: Float
    insuranceDeclined: Boolean
    signatureRequired: Boolean
    selectedServiceMenuItem: SelectedServiceMenuItemInput
  }

  input ShoeDetailsInput {
    brand: String
    model: String
    color: String
    size: String
    soleCondition: String
    material: String
    year: String
    returnTimeframe: String
    odorLevel: String
    previousRepairs: Boolean
    previousRepairsNotes: String
    photos: PhotoInput
  }

  input PhotoInputItem {
    url: String!
    note: String
    key: String
  }

  input PhotoInput {
    leftSide: [PhotoInputItem]
    rightSide: [PhotoInputItem]
    topView: [PhotoInputItem]
    bottomView: [PhotoInputItem]
    frontView: [PhotoInputItem]
    backView: [PhotoInputItem]
    inside: [PhotoInputItem]
    tongue: [PhotoInputItem]
    box: [PhotoInputItem]
    sizeTag: [PhotoInputItem]
    boxLabel: [PhotoInputItem]
    other: [PhotoInputItem]
  }

  input CreateContractPriceInput {
    contractId: ID!
    price: Int!
  }

  input RepairDetailsInput {
    clientNotes: String
    memberNotes: String
  }

  type ReturnShipTo {
    name: String
    street1: String
    street2: String
    city: String
    state: String
    zip: String
    country: String
    phone: String
    email: String
  }

  input ReturnShipToInput {
    name: String
    street1: String!
    street2: String
    city: String!
    state: String!
    zip: String!
    country: String
    phone: String
    email: String
  }

  input UpdateContractInput {
    memberId: ID
    declaredMarketValue: Float
    boxIncluded: Boolean
    shoeDetails: ShoeDetailsInput
    repairDetails: RepairDetailsInput
    proposedPrice: Float
    price: Float
    status: String
    shippingPreset: String
    shippingSpeed: String
    insuranceFee: Float
    shippingFee: Float
    insuranceDeclined: Boolean
    signatureRequired: Boolean
    inboundShipmentId: String
    outboundShipmentId: String
    inboundTransactionId: String
    outboundTransactionId: String
    inboundLabelUrl: String
    outboundLabelUrl: String
    inboundRateId: String
    outboundRateId: String
    inboundTracking: TrackingDetailsInput
    outboundTracking: TrackingDetailsInput
    unboxingPhotos: [String]
    completionPhotos: [String]
    afterFormNotes: String
    timeline: [TimelineDetailsInput]
    shippingCarrier: String
    paymentStatus: String
  }

  input TrackingDetailsInput {
    carrier: String
    trackingNumber: String
  }

  input UpdateShippingInput {
    shippingPreset: String
    shippingSpeed: String
    insuranceDeclined: Boolean
    signatureRequired: Boolean
    inboundRateId: String
    outboundRateId: String
  }

  input CreateContractCheckoutInput {
    contractId: ID!
    shippingPreset: String
    shippingSpeed: String
    insuranceDeclined: Boolean
    signatureRequired: Boolean
    inboundRateId: String
    outboundRateId: String
  }

  input ShippingRateOptionsInput {
    preset: String
    withInsurance: Boolean
  }

  type ShippingRateOption {
    carrier: String!
    service: String!
    serviceToken: String!
    etaDays: Int
    inboundRateId: String!
    inboundAmount: Float!
    outboundRateId: String!
    outboundAmount: Float!
    roundTripTotal: Float!
    insuranceTotal: Float!
  }

  type ShippingRateQuote {
    withInsurance: Boolean!
    options: [ShippingRateOption!]!
  }

  input TimelineDetailsInput {
    event: String
    date: String
    reason: String
    actor: String
    refundCents: Int
  }

  type ContractListItem {
    id: ID!
    orderRef: String
    name: String!
    status: StageType!
    createdAt: String!
  }

  type ContractPnL {
    grossCollected: Float!
    servicePrice: Float!
    shippingFee: Float!
    insuranceFee: Float!
    taxFee: Float!
    payoutAmount: Float!
    platformFee: Float!
    refundedAmount: Float!
    actualLabelCost: Float!
    actualInsurancePremium: Float!
    estimatedStripeFee: Float!
    salesTaxRemittance: Float!
    totalOutflows: Float!
    netPlatformProfit: Float!
    netPlatformMarginPercent: Float!
    shippingSpread: Float!
    insuranceSpread: Float!
  }

  type DisputeQueueItem {
    id: ID!
    orderRef: String!
    status: StageType!
    clientName: String!
    clientId: ID!
    memberName: String!
    memberId: ID!
    servicePrice: Float
    declaredMarketValue: Float
    disputeOpenedAt: String
    disputeOpenedBy: String
    disputeOpenReason: String
    clientPriorDisputes: Int
    memberPriorDisputes: Int
    createdAt: String!
    severityScore: Float
    returnDeliveredAt: String
  }

  type DisputeQueueResponse {
    items: [DisputeQueueItem!]!
    total: Int!
  }

  type MemberLedgerEntry {
    id: ID!
    memberId: ID!
    contractId: ID!
    orderRef: String
    type: String!
    amountCents: Int!
    settledCents: Int!
    reason: String
    createdBy: String
    status: String!
    createdAt: String
  }

  type DisputeDetail {
    contract: Contract!
    chatMessages: [Message!]!
    pnl: ContractPnL!
    changeOrders: [ChangeOrder!]
    supplementalServiceTotal: Float
    baseCapturedCents: Int
    baseRefundedCents: Int
  }

  type AdminContractsMetrics {
    totalVolume: Float!
    totalPayouts: Float!
    totalNetProfit: Float!
    avgMarginPercent: Float!
    completedCount: Int!
    inFlightCount: Int!
    disputeCount: Int!
  }

  type AdminContractsResponse {
    items: [Contract!]!
    total: Int!
    metrics: AdminContractsMetrics!
  }

  type MemberDebtStatus {
    outstandingCents: Int!
    capCents: Int!
    capOverrideCents: Int
    isOverCap: Boolean!
  }

  type UserDisputeSummary {
    id: ID!
    orderRef: String
    status: String!
    shoeBrand: String
    shoeModel: String
    servicePrice: Float
    declaredMarketValue: Float
    resolutionOutcome: String
    updatedAt: String
  }

  type WindDownContractSummary {
    id: ID!
    orderRef: String
    status: String!
    payoutStatus: String
    shoeBrand: String
    shoeModel: String
    servicePrice: Float
    declaredMarketValue: Float
    counterpartyDisplayName: String
    inboundTracking: TrackingDetails
    outboundTracking: TrackingDetails
    outboundLabelUrl: String
    outboundLabelStatus: String
    returnPackagingPhotos: [String!]!
    chatId: ID
    canReturnShip: Boolean!
    returnMarkedShipped: Boolean!
    updatedAt: String
  }

  type WindDownChatMessageMetadata {
    price: Float
    status: String
    title: String
    changeOrderType: String
  }

  type WindDownChatMessage {
    id: ID!
    senderId: String!
    senderType: String!
    content: String!
    type: String
    createdAt: String
    metadata: WindDownChatMessageMetadata
  }

  type WindDownContractDetail {
    id: ID!
    orderRef: String
    status: String!
    payoutStatus: String
    shoeBrand: String
    shoeModel: String
    servicePrice: Float
    declaredMarketValue: Float
    counterpartyDisplayName: String
    inboundTracking: TrackingDetails
    outboundTracking: TrackingDetails
    outboundLabelUrl: String
    outboundLabelStatus: String
    returnPackagingPhotos: [String!]!
    chatId: ID
    chatMessages: [WindDownChatMessage!]!
    canReturnShip: Boolean!
    canRetryOutboundLabel: Boolean!
    canUploadReturnPhotos: Boolean!
    returnMarkedShipped: Boolean!
    resolutionOutcome: String
    timeline: [UserDisputeTimelineItem!]!
    createdAt: String
    updatedAt: String
  }

  type AccountStatus {
    isBanned: Boolean!
    role: String!
    suspendedAt: String
    banReason: String
    disputes: [UserDisputeSummary!]!
    inFlightContracts: [WindDownContractSummary!]!
  }

  type UserDisputeTimelineItem {
    event: String!
    date: String
    publicNote: String
  }

  type UserDisputeDetail {
    id: ID!
    orderRef: String
    status: String!
    payoutStatus: String
    shoeBrand: String
    shoeModel: String
    servicePrice: Float
    declaredMarketValue: Float
    counterpartyDisplayName: String
    inboundTracking: TrackingDetails
    outboundTracking: TrackingDetails
    resolutionOutcome: String
    timeline: [UserDisputeTimelineItem!]!
    createdAt: String
    updatedAt: String
  }

  type Query {
    contracts: [Contract!]!
    contractById(id: ID): Contract!
    contractByOrderRef(orderRef: String!): Contract!
    shippingRateOptions(orderRef: String!, preset: String, withInsurance: Boolean, withSignature: Boolean): ShippingRateQuote!
    memberContractStatus: MemberContractStatus!
    getContractList: [ContractListItem!]!
    adminDisputeQueue(limit: Int, offset: Int): DisputeQueueResponse!
    adminDisputeDetail(orderRef: String!): DisputeDetail!
    adminContracts(status: String, search: String, timeframe: String, limit: Int, offset: Int): AdminContractsResponse!
    memberOutstandingDebt(memberId: ID!): Float!
    memberLedgerEntries(memberId: ID!): [MemberLedgerEntry!]!
    memberDebtStatus(memberId: ID!): MemberDebtStatus!
    myAccountStatus: AccountStatus!
    myDisputeView(orderRef: String!): UserDisputeDetail
    myWindDownContract(orderRef: String!): WindDownContractDetail
  }

  type Mutation {
    createContract(data: CreateContractInput!): Contract!
    createContractPrice(data: CreateContractPriceInput): String!
    updateContract(id: ID!, data: UpdateContractInput!): Boolean!
    updateShipping(id: ID!, data: UpdateShippingInput!): Boolean!
    createContractCheckout(data: CreateContractCheckoutInput!): String!
    releasePayout(contractId: ID!): Boolean!
    initiateContractChat(contractId: ID!): Chat!
    cancelContract(contractId: ID!, reason: String): Boolean!
    startWork(contractId: ID!): Boolean!
    markWorkComplete(contractId: ID!): Boolean!
    markReturnShipped(contractId: ID!): Boolean!
    retryOutboundLabel(contractId: ID!): Boolean!
    updateContractReturnAddress(contractId: ID!, data: ReturnShipToInput!): Boolean!
    uploadUnboxingPhotos(contractId: ID!, keys: [String!]!): Boolean!
    uploadPackagingPhotos(contractId: ID!, keys: [String!]!): Boolean!
    uploadReturnPackagingPhotos(contractId: ID!, keys: [String!]!): Boolean!
    flagContract(contractId: ID!, reason: String): Boolean!
    confirmReceipt(contractId: ID!): Boolean!
    resolveDisputeForUser(contractId: ID!, banMember: Boolean, banUser: Boolean, reason: String): Boolean!
    resolveDisputeForMember(contractId: ID!, banUser: Boolean, banMember: Boolean, reason: String): Boolean!
    resolveDisputeInconclusive(contractId: ID!, refundCents: Int!, payoutCents: Int!, banBoth: Boolean, banUser: Boolean, banMember: Boolean, reason: String): Boolean!
    chargeMemberDebt(memberId: ID!, contractId: ID!, type: String, amountCents: Int!, reason: String): ID!
    writeOffMemberDebt(entryId: ID!, reason: String): Boolean!
    dismissDispute(contractId: ID!, resumeStatus: String, banUser: Boolean, banMember: Boolean, reason: String): Boolean!
    approveReturnForRefund(contractId: ID!, refundCents: Int!, payoutCents: Int, banUser: Boolean, banMember: Boolean, reason: String): Boolean!
    completeReturnForRefund(contractId: ID!): Boolean!
    setMemberDebtCapOverride(memberId: ID!, capCents: Int): Boolean!
    adminUnbanAccount(partyId: ID!, partyRole: String!, reason: String): Boolean!
    proposeChangeOrder(input: ProposeChangeOrderInput!): ChangeOrder!
    declineChangeOrder(contractId: ID!, changeOrderId: ID!, reason: String): Boolean!
    cancelChangeOrder(contractId: ID!, changeOrderId: ID!): Boolean!
    accessInboundLabel(contractId: ID!): String!
  }
`;

export default contractTypeDefs;
