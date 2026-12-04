import { contractService } from "../contract.service.js";
import { contractRepository } from "../contract.repository.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import { chatRepository } from "../../chat/chat.repository.js";
import { memberLedgerRepository } from "../../member-ledger/member-ledger.repository.js";
import { ledgerErrors } from "../../member-ledger/member-ledger.constants.js";
import * as stripeService from "../../stripe/stripe.service.js";
import {
  contractStatus,
  contractEvent,
  contractErrors,
  payoutStatus,
} from "../contract.constants.js";

jest.mock("../contract.repository.js");
jest.mock("../../models/Contract.model.js", () => ({
  __esModule: true,
  default: { find: jest.fn(), findById: jest.fn(), findByIdAndUpdate: jest.fn(), aggregate: jest.fn() },
}));
jest.mock("../../members/member.repository.js");
jest.mock("../../users/user.repository.js", () => ({
  userRepository: {
    findById: jest.fn(),
    updateUserById: jest.fn(),
    pushContractToUser: jest.fn(),
  },
}));
jest.mock("../../chat/chat.repository.js", () => ({
  chatRepository: {
    findPendingProposals: jest.fn(),
    saveMessage: jest.fn(),
    createChat: jest.fn(),
    findMessagesByChatId: jest.fn(),
  },
}));
jest.mock("../../member-ledger/member-ledger.repository.js");
jest.mock("../../stripe/stripe.service.js", () => ({
  createPaymentIntent: jest.fn(),
  expireCheckoutSession: jest.fn(),
  releasePayoutToMember: jest.fn(),
  refundContractPayment: jest.fn(),
  getPaymentIntentDetails: jest.fn(),
}));
jest.mock("../../shipping/shipping.service.js", () => ({
  shippingService: {
    normalizeTrackingStatus: jest.fn(),
    verifyShippoEvent: jest.fn(),
    quoteRoundTrip: jest.fn(),
  },
}));

const OBJECT_ID = "507f1f77bcf86cd799439011";

const disputed = (overrides = {}) => ({
  _id: "c1",
  clientId: "u1",
  memberId: "m1",
  orderRef: "SS-DISP01",
  status: contractStatus.underManualReview,
  payoutStatus: payoutStatus.frozen,
  stripePaymentIntentId: "pi_1",
  price: 100,
  shippingFee: 10,
  insuranceFee: 5,
  taxFee: 5,
  payoutAmount: 85,
  timeline: [],
  ...overrides,
});

const resetMocks = () => {
  jest.clearAllMocks();
  // clearAllMocks keeps queued mockResolvedValueOnce values; reset the ones we script per-test
  contractRepository.findById.mockReset();
  contractRepository.findByIdForParty.mockReset();
  contractRepository.findByOrderRef.mockReset();
  contractRepository.findByOrderRefForParty.mockReset();
  contractRepository.updateIfStatus.mockReset();
  contractRepository.claimForResolution.mockReset();
  contractRepository.releaseResolutionClaim.mockReset();
  contractRepository.updateById.mockReset();
  contractRepository.claimForResolution.mockResolvedValue({ _id: "c1" });
  contractRepository.releaseResolutionClaim.mockResolvedValue({ _id: "c1" });
  memberRepository.findById.mockReset();
  memberLedgerRepository.findOutstandingByMember.mockReset();
  memberLedgerRepository.settleIfExpected.mockReset();
  memberLedgerRepository.partialIfExpected.mockReset();
  memberLedgerRepository.findById.mockReset();
  memberLedgerRepository.writeOff.mockReset();
  userRepository.findById.mockReset();
  stripeService.releasePayoutToMember.mockReset();
  stripeService.refundContractPayment.mockReset();
  memberLedgerRepository.findOutstandingByMember.mockResolvedValue([]);
  memberRepository.findById.mockResolvedValue({ _id: "m1", stripeConnectAccountId: "acct_1" });
};

describe("resolveDisputeForUser", () => {
  beforeEach(resetMocks);

  test("refunds with a valid Stripe reason and puts the dispute outcome in metadata", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });

    await contractService.resolveDisputeForUser("c1", { reason: "Shoes ruined", adminActor: "admin:1" });

    expect(stripeService.refundContractPayment).toHaveBeenCalledWith({
      paymentIntentId: "pi_1",
      reason: "requested_by_customer",
      metadata: { disputeOutcome: "dispute_resolved_customer", adminReason: "Shoes ruined" },
      contractId: "c1",
      idempotencyKey: "dispute_refund_user_c1_base_pi_1",
    });
  });

  test("truncates adminReason to 500 chars and omits it when no reason is given", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });

    await contractService.resolveDisputeForUser("c1", { reason: "y".repeat(800) });
    expect(stripeService.refundContractPayment.mock.calls[0][0].metadata.adminReason).toHaveLength(500);

    await contractService.resolveDisputeForUser("c1", {});
    expect(stripeService.refundContractPayment.mock.calls[1][0].metadata).toEqual({
      disputeOutcome: "dispute_resolved_customer",
    });
  });

  test("writes the resolution through an atomic compare-and-set on UNDER_MANUAL_REVIEW", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });

    await contractService.resolveDisputeForUser("c1", { adminActor: "admin:1" });

    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c1",
      contractStatus.underManualReview,
      expect.objectContaining({
        status: contractStatus.canceled,
        payoutStatus: payoutStatus.canceled,
        preDisputeStatus: null,
        preDisputePayoutStatus: null,
      })
    );
    expect(contractRepository.updateById).not.toHaveBeenCalled();
    const events = contractRepository.updateIfStatus.mock.calls[0][2].$push.timeline.$each.map((e) => e.event);
    expect(events).toEqual([contractEvent.adminRuledForUser, contractEvent.disputeResolved]);
  });

  test("concurrent resolution: lost pre-Stripe claim blocks refund and applies no bans", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.claimForResolution.mockResolvedValue(null);

    await expect(
      contractService.resolveDisputeForUser("c1", { banMember: true, banUser: true })
    ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
    expect(memberRepository.updateById).not.toHaveBeenCalled();
    expect(userRepository.updateUserById).not.toHaveBeenCalled();
  });

  test("concurrent resolution: lost compare-and-set throws DISPUTE_NOT_OPEN, logs settlement, and applies no bans", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    stripeService.refundContractPayment.mockResolvedValue({ id: "re_1" });
    contractRepository.updateIfStatus.mockResolvedValue(null);
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      contractService.resolveDisputeForUser("c1", { banMember: true, banUser: true })
    ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[DISPUTE_SETTLEMENT]"),
      expect.anything()
    );
    expect(contractRepository.releaseResolutionClaim).not.toHaveBeenCalled();
    expect(memberRepository.updateById).not.toHaveBeenCalled();
    expect(userRepository.updateUserById).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  test("still rejects non-open and missing contracts up front", async () => {
    contractRepository.findById.mockResolvedValueOnce(null);
    await expect(contractService.resolveDisputeForUser("x")).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
    contractRepository.findById.mockResolvedValueOnce(disputed({ status: contractStatus.completed }));
    await expect(contractService.resolveDisputeForUser("c1")).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
  });
});

describe("resolveDisputeForMember", () => {
  beforeEach(resetMocks);

  test("uses atomic conditional status update and nets member debt against the payout", async () => {
    contractRepository.findById.mockResolvedValue(disputed({ payoutAmount: 100 }));
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([
      { _id: "e1", orderRef: "SS-OLD", amountCents: 3000, settledCents: 0 },
    ]);
    memberLedgerRepository.settleIfExpected.mockResolvedValue({ _id: "e1" });
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });

    await contractService.resolveDisputeForMember("c1", { reason: "Work was fine", adminActor: "admin:1" });

    expect(stripeService.releasePayoutToMember).toHaveBeenCalledWith("acct_1", 7000, "c1");
    expect(memberLedgerRepository.settleIfExpected).toHaveBeenCalledWith("e1", 0, 3000);
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c1",
      contractStatus.underManualReview,
      expect.objectContaining({
        status: contractStatus.completed,
        payoutStatus: payoutStatus.paid,
        stripeTransferId: "tr_1",
      })
    );
    const events = contractRepository.updateIfStatus.mock.calls[0][2].$push.timeline.$each.map((e) => e.event);
    expect(events).toContain(contractEvent.payoutWithheldForDebt);
  });

  test("lost pre-Stripe claim aborts before transfer and leaves ledger untouched", async () => {
    contractRepository.findById.mockResolvedValue(disputed({ payoutAmount: 100 }));
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([
      { _id: "e1", orderRef: "SS-OLD", amountCents: 3000, settledCents: 0 },
    ]);
    contractRepository.claimForResolution.mockResolvedValue(null);

    await expect(
      contractService.resolveDisputeForMember("c1", { banUser: true, banMember: true })
    ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
    expect(memberLedgerRepository.settleIfExpected).not.toHaveBeenCalled();
    expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
  });

  test("lost compare-and-set with outstanding debt surfaces DISPUTE_NOT_OPEN and never mutates ledger", async () => {
    contractRepository.findById.mockResolvedValue(disputed({ payoutAmount: 100 }));
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([
      { _id: "e1", orderRef: "SS-OLD", amountCents: 3000, settledCents: 0 },
    ]);
    contractRepository.updateIfStatus.mockResolvedValue(null);
    stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    const err = await contractService
      .resolveDisputeForMember("c1", { banUser: true, banMember: true })
      .catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe(contractErrors.DISPUTE_NOT_OPEN);
    expect(err.message).not.toContain(contractErrors.PAYOUT_SETTLEMENT_FAILED);
    expect(memberLedgerRepository.settleIfExpected).not.toHaveBeenCalled();
    expect(memberLedgerRepository.partialIfExpected).not.toHaveBeenCalled();
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[PAYOUT_SETTLEMENT]"),
      expect.anything()
    );
    expect(contractRepository.updateById).not.toHaveBeenCalled();
    expect(memberRepository.updateById).not.toHaveBeenCalled();
    expect(userRepository.updateUserById).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });

  test("a ledger concurrent-modification still aborts with its own error and logs transfer", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([
      { _id: "e1", orderRef: "SS-OLD", amountCents: 1000, settledCents: 0 },
    ]);
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    memberLedgerRepository.settleIfExpected.mockResolvedValue(null);
    stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(contractService.resolveDisputeForMember("c1", {})).rejects.toThrow(
      contractErrors.LEDGER_CONCURRENT_MODIFICATION
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[PAYOUT_SETTLEMENT]"),
      expect.anything()
    );
    errSpy.mockRestore();
  });
});

describe("resolveDisputeInconclusive", () => {
  beforeEach(resetMocks);

  test("falls back to proposedPrice when price is null (total = 100 + 10 + 5 + 5)", async () => {
    contractRepository.findById.mockResolvedValue(
      disputed({ price: null, proposedPrice: 100 })
    );
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });

    // 12000 is exactly price(proposed)+fees; 12001 must exceed it
    await contractService.resolveDisputeInconclusive("c1", { refundCents: 12000 });
    expect(stripeService.refundContractPayment).toHaveBeenCalledTimes(1);

    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 12001 })
    ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);
  });

  test("treats price 0 as a real price (?? not ||) and missing price+proposedPrice as 0", async () => {
    contractRepository.findById.mockResolvedValue(
      disputed({ price: 0, proposedPrice: 100, shippingFee: 0, insuranceFee: 0, taxFee: 0 })
    );
    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 1 })
    ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);

    contractRepository.findById.mockResolvedValue(
      disputed({ price: undefined, proposedPrice: undefined, shippingFee: 0, insuranceFee: 0, taxFee: 0 })
    );
    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 1 })
    ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);
  });

  test.each([
    ["NaN refund", { refundCents: NaN }],
    ["NaN payout", { payoutCents: NaN }],
    ["float refund", { refundCents: 10.5 }],
    ["float payout", { payoutCents: 99.9 }],
    ["negative refund", { refundCents: -1 }],
    ["negative payout", { payoutCents: -1 }],
    ["Infinity", { refundCents: Infinity }],
    ["string amount", { refundCents: "100" }],
    ["split over total captured", { refundCents: 10000, payoutCents: 2001 }],
  ])("rejects %s with INVALID_SPLIT_AMOUNT before any money moves", async (_label, args) => {
    contractRepository.findById.mockResolvedValue(disputed());
    await expect(contractService.resolveDisputeInconclusive("c1", args)).rejects.toThrow(
      contractErrors.INVALID_SPLIT_AMOUNT
    );
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
    expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
  });

  test("rejects a non-numeric captured total (corrupt price) instead of passing NaN comparisons", async () => {
    contractRepository.findById.mockResolvedValue(disputed({ price: "abc" }));
    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 100 })
    ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
  });

  test("pre-refund validation: member without Stripe Connect blocks BEFORE the refund (no orphaned refund)", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    memberRepository.findById.mockResolvedValue({ _id: "m1", stripeConnectAccountId: null });

    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 5000, payoutCents: 5000 })
    ).rejects.toThrow(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
  });

  test("pre-refund validation: debt-netting plan failure also blocks the refund", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    memberLedgerRepository.findOutstandingByMember.mockRejectedValue(new Error("db down"));

    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 5000, payoutCents: 5000 })
    ).rejects.toThrow("db down");
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
  });

  test("refund-only resolution does not require a Connect account or touch the ledger", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    memberRepository.findById.mockResolvedValue({ _id: "m1", stripeConnectAccountId: null });
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });

    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 5000 })
    ).resolves.toBe(true);
    expect(memberLedgerRepository.findOutstandingByMember).not.toHaveBeenCalled();
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
  });

  test("refund uses Stripe-valid reason with dispute outcome + admin reason in metadata", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });

    await contractService.resolveDisputeInconclusive("c1", {
      refundCents: 4000,
      payoutCents: 6000,
      reason: "Split the difference",
    });

    expect(stripeService.refundContractPayment).toHaveBeenCalledWith({
      paymentIntentId: "pi_1",
      amountCents: 4000,
      reason: "requested_by_customer",
      metadata: { disputeOutcome: "dispute_inconclusive", adminReason: "Split the difference" },
      contractId: "c1",
      idempotencyKey: "dispute_refund_split_c1_4000_base_pi_1",
    });
    expect(stripeService.releasePayoutToMember).toHaveBeenCalledWith("acct_1", 6000, "c1");
  });

  test("omits adminReason metadata when no reason is given", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    await contractService.resolveDisputeInconclusive("c1", { refundCents: 100 });
    expect(stripeService.refundContractPayment.mock.calls[0][0].metadata).toEqual({
      disputeOutcome: "dispute_inconclusive",
    });
  });

  test("concurrent resolution: lost pre-Stripe claim blocks refund and transfer", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.claimForResolution.mockResolvedValue(null);

    await expect(
      contractService.resolveDisputeInconclusive("c1", {
        refundCents: 4000,
        payoutCents: 6000,
        banBoth: true,
      })
    ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
    expect(memberRepository.updateById).not.toHaveBeenCalled();
  });

  test("concurrent resolution: lost compare-and-set throws DISPUTE_NOT_OPEN (not PAYOUT_SETTLEMENT_FAILED)", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue(null);
    stripeService.refundContractPayment.mockResolvedValue({ id: "re_1" });
    stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    await expect(
      contractService.resolveDisputeInconclusive("c1", {
        refundCents: 4000,
        payoutCents: 6000,
        banBoth: true,
      })
    ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c1",
      contractStatus.underManualReview,
      expect.objectContaining({ status: contractStatus.canceled })
    );
    expect(errSpy).toHaveBeenCalledWith(
      expect.stringContaining("[DISPUTE_SETTLEMENT]"),
      expect.anything()
    );
    expect(contractRepository.updateById).not.toHaveBeenCalled();
    expect(memberRepository.updateById).not.toHaveBeenCalled();
    expect(userRepository.updateUserById).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("getAdminContracts", () => {
  beforeEach(resetMocks);

  const make = (status, extra = {}) => ({
    _id: status,
    status,
    price: 100,
    createdAt: new Date("2026-01-01"),
    ...extra,
  });
  const all = () => [
    make(contractStatus.completed),
    make(contractStatus.readyToShip),
    make(contractStatus.underManualReview),
    make(contractStatus.pendingReview),
    make(contractStatus.priceProposed),
    make(contractStatus.awaitingPayment),
    make(contractStatus.canceled),
  ];

  test("realized volume/payout/profit exclude unpaid and canceled contracts; counts do not", async () => {
    contractRepository.findAll.mockResolvedValue(all());
    const { metrics } = await contractService.getAdminContracts({});

    // price 100 → gross 100, payout 85 each; only COMPLETED, READY_TO_SHIP, UNDER_MANUAL_REVIEW are realized
    expect(metrics.totalVolume).toBe(300);
    expect(metrics.totalPayouts).toBe(255);
    expect(metrics.totalNetProfit).toBe(
      Math.round(3 * (100 - 85 - (100 * 0.029 + 0.3)) * 100) / 100
    );
    expect(metrics.completedCount).toBe(1);
    expect(metrics.disputeCount).toBe(1);
    // READY_TO_SHIP + 3 unpaid negotiation-stage contracts (canceled excluded)
    expect(metrics.inFlightCount).toBe(4);
  });

  test("a portfolio with only unpaid/canceled contracts has zero realized metrics and 0 margin", async () => {
    contractRepository.findAll.mockResolvedValue([
      make(contractStatus.pendingReview),
      make(contractStatus.priceProposed),
      make(contractStatus.awaitingPayment),
      make(contractStatus.canceled),
    ]);
    const { metrics } = await contractService.getAdminContracts({});
    expect(metrics.totalVolume).toBe(0);
    expect(metrics.totalPayouts).toBe(0);
    expect(metrics.totalNetProfit).toBe(0);
    expect(metrics.avgMarginPercent).toBe(0);
  });

  test('status "IN_FLIGHT" matches metrics.inFlightCount (excludes COMPLETED / UNDER_MANUAL_REVIEW / CANCELED)', async () => {
    contractRepository.findAll.mockResolvedValue(all());
    const { items, total, metrics } = await contractService.getAdminContracts({ status: "IN_FLIGHT" });

    expect(total).toBe(metrics.inFlightCount);
    expect(items.map((c) => c.status).sort()).toEqual(
      [
        contractStatus.readyToShip,
        contractStatus.pendingReview,
        contractStatus.priceProposed,
        contractStatus.awaitingPayment,
      ].sort()
    );
  });

  test("exact status filters and ALL still behave as before; metrics ignore the filter", async () => {
    contractRepository.findAll.mockResolvedValue(all());
    const exact = await contractService.getAdminContracts({ status: contractStatus.completed });
    expect(exact.items.map((c) => c.status)).toEqual([contractStatus.completed]);
    expect(exact.metrics.totalVolume).toBe(300);

    contractRepository.findAll.mockResolvedValue(all());
    const everything = await contractService.getAdminContracts({ status: "ALL" });
    expect(everything.total).toBe(7);
  });

  test("paid canceled contracts add net GMV/payout/profit; unpaid pre-payment cancels stay excluded", async () => {
    const unpaidCanceled = make(contractStatus.canceled);
    // Split/return-for-refund resolution: $230 gross, $165.70 refunded,
    // $25 payout, -$6.97 realized net profit.
    const paidCanceled = {
      _id: "paid-cancel",
      status: contractStatus.canceled,
      payoutStatus: payoutStatus.paid,
      proposedPrice: 175,
      price: null,
      shippingFee: 24.5,
      insuranceFee: 16.5,
      taxFee: 14.0,
      labelCostActual: 22.8,
      payoutAmount: 25.0,
      platformFee: 0,
      refundedAmount: 165.7,
      createdAt: new Date("2026-01-01"),
    };

    contractRepository.findAll.mockResolvedValue([unpaidCanceled]);
    const unpaidOnly = await contractService.getAdminContracts({});
    expect(unpaidOnly.metrics.totalVolume).toBe(0);
    expect(unpaidOnly.metrics.totalPayouts).toBe(0);
    expect(unpaidOnly.metrics.totalNetProfit).toBe(0);

    contractRepository.findAll.mockResolvedValue([unpaidCanceled, paidCanceled]);
    const { metrics } = await contractService.getAdminContracts({});
    // Net GMV after refunds: 230.00 - 165.70 = 64.30
    expect(metrics.totalVolume).toBe(64.3);
    expect(metrics.totalPayouts).toBe(25.0);
    expect(metrics.totalNetProfit).toBe(-6.97);
    expect(metrics.inFlightCount).toBe(0);
  });
});

describe("writeOffMemberDebt & memberLedgerEntries", () => {
  beforeEach(resetMocks);

  const entry = (overrides = {}) => ({
    _id: "e1",
    memberId: "m1",
    contractId: "c0",
    orderRef: "SS-OLD01",
    amountCents: 5000,
    settledCents: 0,
    status: "OUTSTANDING",
    ...overrides,
  });

  test("rejects unknown entries", async () => {
    memberLedgerRepository.findById.mockResolvedValue(null);
    await expect(contractService.writeOffMemberDebt("nope")).rejects.toThrow(ledgerErrors.ENTRY_NOT_FOUND);
    await expect(contractService.writeOffMemberDebt(undefined)).rejects.toThrow(ledgerErrors.ENTRY_NOT_FOUND);
  });

  test.each(["SETTLED", "WRITTEN_OFF"])("rejects a %s entry without writing", async (status) => {
    memberLedgerRepository.findById.mockResolvedValue(entry({ status }));
    await expect(contractService.writeOffMemberDebt("e1")).rejects.toThrow(
      ledgerErrors.ENTRY_NOT_OUTSTANDING
    );
    expect(memberLedgerRepository.writeOff).not.toHaveBeenCalled();
    expect(contractRepository.updateById).not.toHaveBeenCalled();
  });

  test("a lost race (conditional write returns null) throws ENTRY_NOT_OUTSTANDING and writes no timeline event", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry());
    memberLedgerRepository.writeOff.mockResolvedValue(null);
    await expect(contractService.writeOffMemberDebt("e1")).rejects.toThrow(
      ledgerErrors.ENTRY_NOT_OUTSTANDING
    );
    expect(contractRepository.updateById).not.toHaveBeenCalled();
  });

  test("logs a DEBT_WRITTEN_OFF event for the REMAINING (unsettled) amount on the origin contract", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry({ amountCents: 5000, settledCents: 1500 }));
    memberLedgerRepository.writeOff.mockResolvedValue({ _id: "e1" });
    contractRepository.findById.mockResolvedValue({ _id: "c0" });

    await expect(
      contractService.writeOffMemberDebt("e1", { reason: "Goodwill", adminActor: "admin:9" })
    ).resolves.toBe(true);

    expect(contractRepository.updateById).toHaveBeenCalledWith("c0", {
      $push: {
        timeline: {
          event: contractEvent.debtWrittenOff,
          date: expect.any(Date),
          reason: "Member debt written off: $35.00 (Goodwill)",
          actor: "admin:9",
        },
      },
    });
    expect(contractEvent.debtWrittenOff).toBe("DEBT_WRITTEN_OFF");
  });

  test("uses post-write settledCents when a concurrent partial settlement happened before writeOff", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry({ amountCents: 5000, settledCents: 1000 }));
    memberLedgerRepository.writeOff.mockResolvedValue({ _id: "e1", amountCents: 5000, settledCents: 3500 });
    contractRepository.findById.mockResolvedValue({ _id: "c0" });

    await contractService.writeOffMemberDebt("e1", { reason: "Concurrent settle" });
    const t = contractRepository.updateById.mock.calls[0][1].$push.timeline;
    expect(t.reason).toBe("Member debt written off: $15.00 (Concurrent settle)");
  });

  test("uses a default reason and clamps over-settled entries to $0.00 remaining", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry({ amountCents: 1000, settledCents: 2000 }));
    memberLedgerRepository.writeOff.mockResolvedValue({ _id: "e1" });
    contractRepository.findById.mockResolvedValue({ _id: "c0" });

    await contractService.writeOffMemberDebt("e1");
    const t = contractRepository.updateById.mock.calls[0][1].$push.timeline;
    expect(t.reason).toBe("Member debt written off: $0.00 (no reason given)");
    expect(t.actor).toBe("admin");
  });

  test("looks the origin up by contractId first (no orderRef lookup needed)", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry());
    memberLedgerRepository.writeOff.mockResolvedValue({ _id: "e1" });
    contractRepository.findById.mockResolvedValue({ _id: "c0" });

    await contractService.writeOffMemberDebt("e1");
    expect(contractRepository.findById).toHaveBeenCalledWith("c0");
    expect(contractRepository.findByOrderRef).not.toHaveBeenCalled();
  });

  test("falls back to orderRef when the contractId lookup finds nothing", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry());
    memberLedgerRepository.writeOff.mockResolvedValue({ _id: "e1" });
    contractRepository.findById.mockResolvedValue(null);
    contractRepository.findByOrderRef.mockResolvedValue({ _id: "c-by-ref" });

    await contractService.writeOffMemberDebt("e1");
    expect(contractRepository.findByOrderRef).toHaveBeenCalledWith("SS-OLD01");
    expect(contractRepository.updateById).toHaveBeenCalledWith("c-by-ref", expect.anything());
  });

  test("falls back to orderRef for legacy entries with no contractId", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry({ contractId: undefined }));
    memberLedgerRepository.writeOff.mockResolvedValue({ _id: "e1" });
    contractRepository.findByOrderRef.mockResolvedValue({ _id: "c-by-ref" });

    await contractService.writeOffMemberDebt("e1");
    expect(contractRepository.findById).not.toHaveBeenCalled();
    expect(contractRepository.updateById).toHaveBeenCalledWith("c-by-ref", expect.anything());
  });

  test("a failing origin note never fails the write-off", async () => {
    memberLedgerRepository.findById.mockResolvedValue(entry());
    memberLedgerRepository.writeOff.mockResolvedValue({ _id: "e1" });
    contractRepository.findById.mockRejectedValue(new Error("boom"));
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(contractService.writeOffMemberDebt("e1")).resolves.toBe(true);
    errSpy.mockRestore();
  });

  test("memberLedgerEntries maps status, amounts and ids for the admin UI", async () => {
    memberLedgerRepository.findAllByMember.mockResolvedValue([
      {
        _id: { toString: () => "e1" },
        memberId: { toString: () => "m1" },
        contractId: { toString: () => "c0" },
        orderRef: "SS-OLD01",
        type: "RETURN_LABEL",
        amountCents: 5000,
        settledCents: 1500,
        status: "WRITTEN_OFF",
        createdAt: "2026-02-01T00:00:00.000Z",
      },
      { _id: { toString: () => "e2" }, amountCents: 100, status: "OUTSTANDING" },
    ]);
    const rows = await contractService.memberLedgerEntries("m1");
    expect(rows[0]).toEqual(
      expect.objectContaining({
        id: "e1",
        memberId: "m1",
        contractId: "c0",
        settledCents: 1500,
        status: "WRITTEN_OFF",
        createdAt: "2026-02-01T00:00:00.000Z",
      })
    );
    expect(rows[1]).toEqual(
      expect.objectContaining({ id: "e2", memberId: "", contractId: "", settledCents: 0, createdAt: null })
    );
    await expect(contractService.memberLedgerEntries(null)).resolves.toEqual([]);
  });
});

describe("getDisputeQueue / getDisputeDetail", () => {
  beforeEach(() => {
    resetMocks();
    contractRepository.countDisputedByClients.mockResolvedValue({});
    contractRepository.countDisputedByMembers.mockResolvedValue({});
    memberRepository.findById.mockResolvedValue({ _id: "m1", firstName: "Mo" });
    userRepository.findById.mockResolvedValue({ _id: "u1", firstName: "Cli" });
  });

  const idObj = (s) => ({ toString: () => s });

  test("re-flagged contracts show the LATEST DISPUTE_OPENED (date, actor, reason)", async () => {
    contractRepository.findFlagged.mockResolvedValue([
      {
        _id: idObj("c1"),
        orderRef: "SS-A",
        status: contractStatus.underManualReview,
        price: 100,
        declaredMarketValue: 200,
        createdAt: new Date("2026-01-01"),
        timeline: [
          { event: contractEvent.disputeOpened, date: new Date("2026-02-01"), actor: "client", reason: "old" },
          { event: contractEvent.disputeDismissed, date: new Date("2026-02-02") },
          { event: contractEvent.disputeOpened, date: new Date("2026-03-01"), actor: "member", reason: "new" },
        ],
      },
    ]);
    const { items } = await contractService.getDisputeQueue({});
    expect(items[0].disputeOpenedAt).toBe(new Date("2026-03-01").toISOString());
    expect(items[0].disputeOpenedBy).toBe("member");
    expect(items[0].disputeOpenReason).toBe("new");
  });

  test("picks the latest by date even when array order disagrees; ties go to the later index", async () => {
    const same = new Date("2026-03-01");
    contractRepository.findFlagged.mockResolvedValue([
      {
        _id: idObj("c1"),
        status: contractStatus.underManualReview,
        price: 1,
        createdAt: new Date("2026-01-01"),
        timeline: [
          { event: contractEvent.disputeOpened, date: new Date("2026-05-01"), reason: "latest-by-date" },
          { event: contractEvent.disputeOpened, date: new Date("2026-04-01"), reason: "earlier" },
        ],
      },
      {
        _id: idObj("c2"),
        status: contractStatus.underManualReview,
        price: 1,
        createdAt: new Date("2026-01-02"),
        timeline: [
          { event: contractEvent.disputeOpened, date: same, reason: "first" },
          { event: contractEvent.disputeOpened, date: same, reason: "second" },
          { event: contractEvent.disputeOpened, date: "not-a-date", reason: "invalid" },
        ],
      },
    ]);
    const { items } = await contractService.getDisputeQueue({});
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId.c1.disputeOpenReason).toBe("latest-by-date");
    expect(byId.c2.disputeOpenReason).toBe("second");
  });

  test("contracts without any DISPUTE_OPENED entry yield null fields", async () => {
    contractRepository.findFlagged.mockResolvedValue([
      { _id: idObj("c1"), status: contractStatus.underManualReview, price: 1, timeline: [] },
    ]);
    const { items } = await contractService.getDisputeQueue({});
    expect(items[0].disputeOpenedAt).toBeNull();
    expect(items[0].disputeOpenedBy).toBeNull();
    expect(items[0].disputeOpenReason).toBeNull();
  });

  test("servicePrice falls back to proposedPrice (and keeps a real 0 price)", async () => {
    contractRepository.findFlagged.mockResolvedValue([
      { _id: idObj("c1"), status: contractStatus.underManualReview, price: null, proposedPrice: 75, timeline: [] },
      { _id: idObj("c2"), status: contractStatus.underManualReview, price: 0, proposedPrice: 75, timeline: [] },
      { _id: idObj("c3"), status: contractStatus.underManualReview, timeline: [] },
    ]);
    const { items } = await contractService.getDisputeQueue({});
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId.c1.servicePrice).toBe(75);
    expect(byId.c2.servicePrice).toBe(0);
    expect(byId.c3.servicePrice).toBe(0);
  });

  test("getDisputeDetail finds by orderRef first", async () => {
    contractRepository.findByOrderRef.mockResolvedValue({ _id: "c1", price: 100, chatId: null });
    const detail = await contractService.getDisputeDetail("SS-A");
    expect(detail.contract._id).toBe("c1");
    expect(contractRepository.findById).not.toHaveBeenCalled();
  });

  test("getDisputeDetail falls back to _id when no orderRef matches and the value is a valid ObjectId", async () => {
    contractRepository.findByOrderRef.mockResolvedValue(null);
    contractRepository.findById.mockResolvedValue({ _id: OBJECT_ID, price: 100, chatId: null });
    const detail = await contractService.getDisputeDetail(OBJECT_ID);
    expect(contractRepository.findById).toHaveBeenCalledWith(OBJECT_ID);
    expect(detail.contract._id).toBe(OBJECT_ID);
    expect(detail.pnl.servicePrice).toBe(100);
  });

  test("getDisputeDetail does not hit findById for non-ObjectId refs and throws CONTRACT_NOT_FOUND", async () => {
    contractRepository.findByOrderRef.mockResolvedValue(null);
    await expect(contractService.getDisputeDetail("SS-NOPE")).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
    expect(contractRepository.findById).not.toHaveBeenCalled();

    contractRepository.findById.mockResolvedValue(null);
    await expect(contractService.getDisputeDetail(OBJECT_ID)).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
    await expect(contractService.getDisputeDetail("")).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
  });
});

describe("createContract ban enforcement", () => {
  beforeEach(() => {
    resetMocks();
    contractRepository.findByOrderRef.mockResolvedValue(null);
    contractRepository.create.mockImplementation(async (d) => ({ _id: "newc", ...d, timeline: [...d.timeline] }));
    contractRepository.save.mockResolvedValue({});
    chatRepository.createChat.mockResolvedValue({ _id: "chat1" });
  });

  const requester = { dbId: "u1", role: "client" };
  const input = { memberId: OBJECT_ID, shoeDetails: { brand: "Nike", model: "AJ1" }, repairDetails: {} };

  test("rejects an inactive member (isActive === false) with MEMBER_INACTIVE", async () => {
    memberRepository.findById.mockResolvedValue({ _id: OBJECT_ID, isActive: false });
    await expect(contractService.createContract(requester, input)).rejects.toThrow(
      contractErrors.MEMBER_INACTIVE
    );
    expect(contractRepository.create).not.toHaveBeenCalled();
  });

  test("rejects a soft-deleted member (deletedAt set)", async () => {
    memberRepository.findById.mockResolvedValue({ _id: OBJECT_ID, deletedAt: new Date() });
    await expect(contractService.createContract(requester, input)).rejects.toThrow(
      contractErrors.MEMBER_INACTIVE
    );
  });

  test.each([
    ["isActive === false", { _id: "u1", isActive: false }],
    ["deletedAt set", { _id: "u1", deletedAt: new Date() }],
  ])("rejects a banned client (%s) with ACCOUNT_SUSPENDED", async (_label, client) => {
    memberRepository.findById.mockResolvedValue({ _id: OBJECT_ID });
    userRepository.findById.mockResolvedValue(client);
    await expect(contractService.createContract(requester, input)).rejects.toThrow(
      contractErrors.ACCOUNT_SUSPENDED
    );
    expect(userRepository.findById).toHaveBeenCalledWith("u1");
    expect(contractRepository.create).not.toHaveBeenCalled();
  });

  test("minimal member mock ({ _id }) and unknown/active client still succeed", async () => {
    memberRepository.findById.mockResolvedValue({ _id: OBJECT_ID });
    userRepository.findById.mockResolvedValue(undefined);
    await expect(contractService.createContract(requester, input)).resolves.toEqual(
      expect.objectContaining({ _id: "newc" })
    );

    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });
    await expect(contractService.createContract(requester, input)).resolves.toBeDefined();
  });

  test("constants exist", () => {
    expect(contractErrors.ACCOUNT_SUSPENDED).toBe("ACCOUNT_SUSPENDED");
    expect(contractErrors.MEMBER_INACTIVE).toBe("MEMBER_INACTIVE");
  });
});

describe("transitionTo with expectedStatus", () => {
  beforeEach(resetMocks);

  test("without expectedStatus keeps the plain updateById path", async () => {
    contractRepository.findById.mockResolvedValue({ _id: "c1", status: contractStatus.readyToShip });
    contractRepository.updateById.mockResolvedValue({ _id: "c1" });
    await contractService.transitionTo("c1", contractStatus.canceled, { isAdmin: true });
    expect(contractRepository.updateById).toHaveBeenCalledWith(
      "c1",
      expect.objectContaining({ status: contractStatus.canceled }),
      { new: true }
    );
    expect(contractRepository.updateIfStatus).not.toHaveBeenCalled();
  });

  test("respects custom conflictError when expectedStatus fails", async () => {
    contractRepository.findById.mockResolvedValue({ _id: "c1", status: contractStatus.readyToShip });
    contractRepository.updateIfStatus.mockResolvedValue(null);
    await expect(
      contractService.transitionTo("c1", contractStatus.inboundShipped, {
        expectedStatus: contractStatus.readyToShip,
      })
    ).rejects.toThrow(contractErrors.BAD_TRANSITION);
  });
});

describe("getAdminContracts timeframe filtering", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    contractRepository.findAll.mockReset();
  });

  const mk = (overrides = {}) => ({
    _id: overrides._id || Math.random().toString(36).slice(2),
    orderRef: overrides.orderRef || "SS-1",
    status: overrides.status || contractStatus.completed,
    createdAt: overrides.createdAt,
    paymentStatus: overrides.paymentStatus || "paid",
    stripePaymentIntentId: overrides.stripePaymentIntentId || "pi_x",
    price: overrides.price ?? 100,
    shippingFee: overrides.shippingFee ?? 10,
    insuranceFee: overrides.insuranceFee ?? 5,
    taxFee: overrides.taxFee ?? 0,
    payoutAmount: overrides.payoutAmount ?? 85,
    platformFee: overrides.platformFee ?? 15,
    refundedAmount: overrides.refundedAmount ?? 0,
    shoeDetails: overrides.shoeDetails || { brand: "Nike", model: "Dunk" },
  });

  test("filters metrics and items by timeframe (30D, MTD, YTD, 1Y, ALL)", async () => {
    const now = new Date("2026-06-15T12:00:00Z");
    jest.useFakeTimers().setSystemTime(now);

    const in30d = mk({ _id: "a", createdAt: "2026-06-01T00:00:00Z", orderRef: "SS-30D" });
    const inMtdOnly = mk({ _id: "b", createdAt: "2026-06-02T00:00:00Z", orderRef: "SS-MTD" }); // also in 30d
    const inYtdOnly = mk({ _id: "c", createdAt: "2026-02-01T00:00:00Z", orderRef: "SS-YTD" });
    const lastYear = mk({ _id: "d", createdAt: "2025-12-01T00:00:00Z", orderRef: "SS-1Y" });
    const old = mk({ _id: "e", createdAt: "2024-01-01T00:00:00Z", orderRef: "SS-OLD" });
    contractRepository.findAll.mockResolvedValue([in30d, inMtdOnly, inYtdOnly, lastYear, old]);

    const r30 = await contractService.getAdminContracts({ timeframe: "30D" });
    expect(r30.items.map((i) => i.orderRef).sort()).toEqual(["SS-30D", "SS-MTD"]);
    expect(r30.total).toBe(2);
    expect(r30.metrics.completedCount).toBe(2);

    const rMtd = await contractService.getAdminContracts({ timeframe: "MTD" });
    expect(rMtd.items.map((i) => i.orderRef).sort()).toEqual(["SS-30D", "SS-MTD"]);
    expect(rMtd.total).toBe(2);

    const rYtd = await contractService.getAdminContracts({ timeframe: "YTD" });
    expect(rYtd.items.map((i) => i.orderRef).sort()).toEqual(["SS-30D", "SS-MTD", "SS-YTD"]);
    expect(rYtd.total).toBe(3);
    expect(rYtd.metrics.completedCount).toBe(3);

    const r1y = await contractService.getAdminContracts({ timeframe: "1Y" });
    expect(r1y.items.map((i) => i.orderRef).sort()).toEqual(["SS-1Y", "SS-30D", "SS-MTD", "SS-YTD"]);
    expect(r1y.total).toBe(4);

    const rAll = await contractService.getAdminContracts({ timeframe: "ALL" });
    expect(rAll.total).toBe(5);
    expect(rAll.metrics.completedCount).toBe(5);

    const rDefault = await contractService.getAdminContracts({});
    expect(rDefault.total).toBe(5);

    jest.useRealTimers();
  });

  test("timeframe is case-insensitive and unknown falls back to ALL", async () => {
    const now = new Date("2026-06-15T12:00:00Z");
    jest.useFakeTimers().setSystemTime(now);
    contractRepository.findAll.mockResolvedValue([
      mk({ _id: "a", createdAt: "2026-06-01T00:00:00Z" }),
      mk({ _id: "b", createdAt: "2024-01-01T00:00:00Z" }),
    ]);

    const lower = await contractService.getAdminContracts({ timeframe: "30d" });
    expect(lower.total).toBe(1);
    const unknown = await contractService.getAdminContracts({ timeframe: "BOGUS" });
    expect(unknown.total).toBe(2);
    jest.useRealTimers();
  });
});

describe("getContractByOrderRef ObjectId fallback & createContractCheckout ban guard", () => {
  beforeEach(resetMocks);

  test("getContractByOrderRef falls back to findById for admins and findByIdForParty for parties", async () => {
    contractRepository.findByOrderRef.mockResolvedValue(null);
    contractRepository.findById.mockResolvedValue({ _id: OBJECT_ID });
    await expect(contractService.getContractByOrderRef(OBJECT_ID, null, true)).resolves.toEqual({
      _id: OBJECT_ID,
    });

    contractRepository.findByOrderRefForParty.mockResolvedValue(null);
    contractRepository.findByIdForParty.mockResolvedValue({ _id: OBJECT_ID });
    await expect(contractService.getContractByOrderRef(OBJECT_ID, "u1", false)).resolves.toEqual({
      _id: OBJECT_ID,
    });

    contractRepository.findByIdForParty.mockResolvedValue(null);
    await expect(contractService.getContractByOrderRef(OBJECT_ID, "u1", false)).rejects.toThrow(
      contractErrors.CONTRACT_NOT_FOUND
    );
  });

  test("createContractCheckout rejects a banned member with MEMBER_INACTIVE", async () => {
    contractRepository.findByIdForParty.mockResolvedValue({
      _id: "c1",
      clientId: "u1",
      memberId: "m1",
      status: contractStatus.priceProposed,
      price: 100,
    });
    memberRepository.findById.mockResolvedValue({
      _id: "m1",
      isActive: false,
      stripeConnectAccountId: "acct_1",
    });

    await expect(contractService.createContractCheckout("u1", "c1", {})).rejects.toThrow(
      contractErrors.MEMBER_INACTIVE
    );
    expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
  });
});
