import { contractService } from "../contract.service.js";
import { contractRepository } from "../contract.repository.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import { chatRepository } from "../../chat/chat.repository.js";
import { memberLedgerRepository } from "../../member-ledger/member-ledger.repository.js";
import {
  DEFAULT_MEMBER_DEBT_SOFT_CAP_CENTS,
  getMemberDebtCapCents,
  ledgerErrors,
} from "../../member-ledger/member-ledger.constants.js";
import * as stripeService from "../../stripe/stripe.service.js";
import { assertTransition } from "../contract.transitions.js";
import {
  contractStatus,
  contractEvent,
  contractErrors,
  payoutStatus,
  HIGH_VALUE_PHOTO_THRESHOLD,
  PUBLIC_SUSPENSION_REASON,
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
  cancelMemberSubscriptionImmediately: jest.fn(),
}));
jest.mock("../../shipping/shipping.service.js", () => ({
  shippingService: {
    normalizeTrackingStatus: jest.fn(),
    verifyShippoEvent: jest.fn(),
    quoteRoundTrip: jest.fn(),
  },
}));

const OBJECT_ID = "507f1f77bcf86cd799439011";
const OTHER_OBJECT_ID = "507f1f77bcf86cd799439022";

const disputed = (overrides = {}) => ({
  _id: "c1",
  clientId: "u1",
  memberId: "m1",
  orderRef: "SS-HARD01",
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
  contractRepository.findById.mockReset();
  contractRepository.findByIdForParty.mockReset();
  contractRepository.findByOrderRef.mockReset();
  contractRepository.findByOrderRefForParty.mockReset();
  contractRepository.findForParty.mockReset();
  contractRepository.findFlagged.mockReset();
  contractRepository.updateIfStatus.mockReset();
  contractRepository.claimForResolution.mockReset();
  contractRepository.releaseResolutionClaim.mockReset();
  contractRepository.updateById.mockReset();
  contractRepository.create.mockReset();
  contractRepository.save.mockReset();
  contractRepository.countDisputedByClients.mockReset();
  contractRepository.countDisputedByMembers.mockReset();

  contractRepository.claimForResolution.mockResolvedValue({ _id: "c1" });
  contractRepository.releaseResolutionClaim.mockResolvedValue({ _id: "c1" });

  memberRepository.findById.mockReset();
  memberRepository.updateById.mockReset();
  memberRepository.pushContractToMember.mockReset();

  userRepository.findById.mockReset();
  userRepository.updateUserById.mockReset();
  userRepository.pushContractToUser.mockReset();

  memberLedgerRepository.outstandingBalanceCents.mockReset();
  memberLedgerRepository.findOutstandingByMember.mockReset();
  memberLedgerRepository.settleIfExpected.mockReset();
  memberLedgerRepository.partialIfExpected.mockReset();

  memberLedgerRepository.outstandingBalanceCents.mockResolvedValue(0);
  memberLedgerRepository.findOutstandingByMember.mockResolvedValue([]);
  memberRepository.findById.mockResolvedValue({ _id: "m1", stripeConnectAccountId: "acct_1" });

  stripeService.releasePayoutToMember.mockReset();
  stripeService.refundContractPayment.mockReset();
  stripeService.cancelMemberSubscriptionImmediately.mockReset();
  stripeService.cancelMemberSubscriptionImmediately.mockResolvedValue({});
};

describe("Phase 2 — AWAITING_RETURN_FOR_REFUND state & transitions", () => {
  test("state machine allows UNDER_MANUAL_REVIEW -> AWAITING_RETURN_FOR_REFUND -> CANCELED / UNDER_MANUAL_REVIEW", () => {
    expect(() =>
      assertTransition(contractStatus.underManualReview, contractStatus.awaitingReturnForRefund)
    ).not.toThrow();
    expect(() =>
      assertTransition(contractStatus.awaitingReturnForRefund, contractStatus.canceled)
    ).not.toThrow();
    expect(() =>
      assertTransition(contractStatus.awaitingReturnForRefund, contractStatus.underManualReview)
    ).not.toThrow();
    expect(() =>
      assertTransition(contractStatus.awaitingReturnForRefund, contractStatus.completed)
    ).toThrow();
  });

  test("updateContract denylists pendingResolution", async () => {
    const doc = {
      _id: "c1",
      memberId: "m1",
      pendingResolution: { refundCents: 10000 },
      repairDetails: {},
      shoeDetails: {},
      inboundTracking: {},
      outboundTracking: {},
    };
    contractRepository.findById.mockResolvedValue(doc);
    contractRepository.save.mockResolvedValue(doc);

    await contractService.updateContract("m1", "c1", {
      pendingResolution: { refundCents: 0 },
      afterFormNotes: "updated",
    });

    expect(doc.pendingResolution).toEqual({ refundCents: 10000 });
    expect(doc.afterFormNotes).toBe("updated");
  });
});

describe("approveReturnForRefund", () => {
  beforeEach(resetMocks);

  test("moves UNDER_MANUAL_REVIEW to AWAITING_RETURN_FOR_REFUND with pendingResolution and audit timeline", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });

    const ok = await contractService.approveReturnForRefund("c1", {
      refundCents: 10000,
      payoutCents: 1500,
      banUser: false,
      banMember: true,
      reason: "Return shoes first",
      adminActor: "admin:42",
    });

    expect(ok).toBe(true);
    expect(contractRepository.claimForResolution).toHaveBeenCalledWith(
      "c1",
      contractStatus.underManualReview
    );
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c1",
      contractStatus.underManualReview,
      expect.objectContaining({
        status: contractStatus.awaitingReturnForRefund,
        payoutStatus: payoutStatus.frozen,
        disputeResolutionInProgress: false,
        pendingResolution: expect.objectContaining({
          refundCents: 10000,
          payoutCents: 1500,
          banUser: false,
          banMember: true,
          reason: "Return shoes first",
          approvedBy: "admin:42",
          approvedAt: expect.any(Date),
          returnDeliveredAt: null,
        }),
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.returnForRefundApproved,
            actor: "admin:42",
            refundCents: 10000,
          }),
        },
      })
    );
    // No Stripe money moved at approval time
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
  });

  test("validates amounts, Connect account when payoutCents > 0, and status", async () => {
    contractRepository.findById.mockResolvedValueOnce(null);
    await expect(
      contractService.approveReturnForRefund("missing", { refundCents: 100 })
    ).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);

    contractRepository.findById.mockResolvedValueOnce(
      disputed({ status: contractStatus.workInProgress })
    );
    await expect(
      contractService.approveReturnForRefund("c1", { refundCents: 100 })
    ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);

    // Total captured = 12000; 12001 exceeds cap
    contractRepository.findById.mockResolvedValue(disputed());
    await expect(
      contractService.approveReturnForRefund("c1", { refundCents: 12001 })
    ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);

    await expect(
      contractService.approveReturnForRefund("c1", { refundCents: -1 })
    ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);

    memberRepository.findById.mockResolvedValue({ _id: "m1", stripeConnectAccountId: "" });
    await expect(
      contractService.approveReturnForRefund("c1", { refundCents: 5000, payoutCents: 2000 })
    ).rejects.toThrow(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
  });

  test("releases claim when atomic update fails", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue(null);

    await expect(
      contractService.approveReturnForRefund("c1", { refundCents: 5000 })
    ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
    expect(contractRepository.releaseResolutionClaim).toHaveBeenCalledWith("c1");
  });

  describe("immediate containment (no deferred ban hole)", () => {
    test("bans both parties at approval time, cancels the member subscription, and still stores the pending flags", async () => {
      contractRepository.findById.mockResolvedValue(disputed());
      contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
      memberRepository.findById.mockResolvedValue({
        _id: "m1",
        isActive: true,
        stripeCustomerId: "cus_m1",
        stripeConnectAccountId: "acct_1",
      });
      userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });

      await contractService.approveReturnForRefund("c1", {
        refundCents: 10000,
        banMember: true,
        banUser: true,
        reason: "INTERNAL MEMO",
        adminActor: "admin:42",
      });

      expect(memberRepository.updateById).toHaveBeenCalledWith(
        "m1",
        expect.objectContaining({
          isActive: false,
          suspendedAt: expect.any(Date),
          bannedBy: "admin:42",
          banReason: PUBLIC_SUSPENSION_REASON,
        })
      );
      expect(userRepository.updateUserById).toHaveBeenCalledWith(
        "u1",
        expect.objectContaining({ isActive: false, suspendedAt: expect.any(Date) })
      );
      expect(stripeService.cancelMemberSubscriptionImmediately).toHaveBeenCalledWith("cus_m1");
      // Applied-ban timestamps recorded so interim unbans stay lifted.
      expect(contractRepository.updateById).toHaveBeenCalledWith("c1", {
        $set: {
          "pendingResolution.memberBanAppliedAt": expect.any(Date),
          "pendingResolution.userBanAppliedAt": expect.any(Date),
        },
      });
      // Deferred flags are still persisted for the audit trail.
      expect(contractRepository.updateIfStatus.mock.calls[0][2].pendingResolution).toEqual(
        expect.objectContaining({ banMember: true, banUser: true })
      );
    });

    test("does not ban when no ban flag is passed", async () => {
      contractRepository.findById.mockResolvedValue(disputed());
      contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
      await contractService.approveReturnForRefund("c1", { refundCents: 10000 });
      expect(memberRepository.updateById).not.toHaveBeenCalled();
      expect(userRepository.updateUserById).not.toHaveBeenCalled();
    });

    test("does not ban when the approval itself loses the race", async () => {
      contractRepository.findById.mockResolvedValue(disputed());
      contractRepository.updateIfStatus.mockResolvedValue(null);
      await expect(
        contractService.approveReturnForRefund("c1", { refundCents: 5000, banMember: true })
      ).rejects.toThrow(contractErrors.DISPUTE_NOT_OPEN);
      expect(memberRepository.updateById).not.toHaveBeenCalled();
    });

    test("a ban failure never undoes the persisted ruling (completeReturnForRefund re-applies it)", async () => {
      const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      contractRepository.findById.mockResolvedValue(disputed());
      contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
      memberRepository.findById.mockResolvedValue({ _id: "m1", isActive: true });
      memberRepository.updateById.mockRejectedValue(new Error("mongo blip"));

      await expect(
        contractService.approveReturnForRefund("c1", { refundCents: 5000, banMember: true })
      ).resolves.toBe(true);
      expect(errSpy).toHaveBeenCalledWith(
        expect.stringContaining("member ban failed"),
        "mongo blip"
      );
      errSpy.mockRestore();
    });
  });

  test("getDisputeQueue includes returnDeliveredAt ISO string for AWAITING_RETURN_FOR_REFUND items", async () => {
    const deliveredAt = new Date("2026-10-15T12:00:00.000Z");
    contractRepository.findFlagged.mockResolvedValue([
      disputed({
        _id: { toString: () => "c1" },
        status: contractStatus.awaitingReturnForRefund,
        pendingResolution: { returnDeliveredAt: deliveredAt },
        createdAt: new Date("2026-10-01T00:00:00.000Z"),
      }),
    ]);
    contractRepository.countDisputedByClients.mockResolvedValue({ u1: 1 });
    contractRepository.countDisputedByMembers.mockResolvedValue({ m1: 1 });
    userRepository.findById.mockResolvedValue({ _id: "u1", firstName: "Jane" });
    memberRepository.findById.mockResolvedValue({ _id: "m1", businessName: "Shop" });

    const { items } = await contractService.getDisputeQueue({});
    expect(items[0].status).toBe(contractStatus.awaitingReturnForRefund);
    expect(items[0].returnDeliveredAt).toBe(deliveredAt.toISOString());
  });
});

describe("completeReturnForRefund", () => {
  beforeEach(resetMocks);

  const awaiting = (prOverrides = {}, overrides = {}) =>
    disputed({
      status: contractStatus.awaitingReturnForRefund,
      pendingResolution: {
        refundCents: 8000,
        payoutCents: 3000,
        banUser: false,
        banMember: true,
        reason: "Delivered back to customer",
        approvedBy: "admin:1",
        approvedAt: new Date("2026-10-10T00:00:00Z"),
        returnDeliveredAt: new Date("2026-10-12T00:00:00Z"),
        ...prOverrides,
      },
      ...overrides,
    });

  test("issues refund + debt-netted payout, clears pendingResolution, logs timeline, and applies bans with PUBLIC_SUSPENSION_REASON", async () => {
    contractRepository.findById.mockResolvedValue(awaiting());
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([
      { _id: "e1", orderRef: "SS-OLD", amountCents: 1000, settledCents: 0 },
    ]);
    memberLedgerRepository.settleIfExpected.mockResolvedValue({ _id: "e1" });
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    stripeService.refundContractPayment.mockResolvedValue({ id: "re_1" });
    stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });

    const ok = await contractService.completeReturnForRefund("c1", { adminActor: "admin:9" });
    expect(ok).toBe(true);

    expect(contractRepository.claimForResolution).toHaveBeenCalledWith(
      "c1",
      contractStatus.awaitingReturnForRefund
    );
    expect(stripeService.refundContractPayment).toHaveBeenCalledWith({
      paymentIntentId: "pi_1",
      amountCents: 8000,
      reason: "requested_by_customer",
      metadata: {
        disputeOutcome: "return_for_refund_completed",
        adminReason: "Delivered back to customer",
      },
      contractId: "c1",
      idempotencyKey: "return_refund_c1_8000_base_pi_1",
    });
    // 3000 gross payout - 1000 debt = 2000 transfer
    expect(stripeService.releasePayoutToMember).toHaveBeenCalledWith("acct_1", 2000, "c1");
    expect(memberLedgerRepository.settleIfExpected).toHaveBeenCalledWith("e1", 0, 1000);
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c1",
      contractStatus.awaitingReturnForRefund,
      expect.objectContaining({
        status: contractStatus.canceled,
        payoutStatus: payoutStatus.paid,
        pendingResolution: null,
        preDisputeStatus: null,
        preDisputePayoutStatus: null,
        disputeResolutionInProgress: false,
        stripeTransferId: "tr_1",
      })
    );
    const events = contractRepository.updateIfStatus.mock.calls[0][2].$push.timeline.$each.map(
      (e) => e.event
    );
    expect(events).toEqual([
      contractEvent.returnForRefundCompleted,
      contractEvent.disputeResolved,
      contractEvent.payoutWithheldForDebt,
    ]);
    expect(memberRepository.updateById).toHaveBeenCalledWith(
      "m1",
      expect.objectContaining({
        isActive: false,
        suspendedAt: expect.any(Date),
        banReason: PUBLIC_SUSPENSION_REASON,
      })
    );
    // deletedAt is reserved for self-deletion — bans must never write it.
    expect(memberRepository.updateById.mock.calls[0][1]).not.toHaveProperty("deletedAt");
    expect(userRepository.updateUserById).not.toHaveBeenCalled();
  });

  test("pre-refund Connect validation blocks refund when payoutCents > 0 and member has no Connect account", async () => {
    contractRepository.findById.mockResolvedValue(awaiting({ refundCents: 5000, payoutCents: 2000 }));
    memberRepository.findById.mockResolvedValue({ _id: "m1", stripeConnectAccountId: null });

    await expect(
      contractService.completeReturnForRefund("c1", { adminActor: "admin:1" })
    ).rejects.toThrow(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);

    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
    expect(contractRepository.claimForResolution).not.toHaveBeenCalled();
  });

  test("rejects wrong status or missing pendingResolution with RETURN_NOT_AWAITING", async () => {
    contractRepository.findById.mockResolvedValueOnce(
      disputed({ status: contractStatus.underManualReview })
    );
    await expect(contractService.completeReturnForRefund("c1")).rejects.toThrow(
      contractErrors.RETURN_NOT_AWAITING
    );

    contractRepository.findById.mockResolvedValueOnce(
      disputed({ status: contractStatus.awaitingReturnForRefund, pendingResolution: null })
    );
    await expect(contractService.completeReturnForRefund("c1")).rejects.toThrow(
      contractErrors.RETURN_NOT_AWAITING
    );
  });

  test("concurrent completion: lost claim blocks refund and transfer", async () => {
    contractRepository.findById.mockResolvedValue(awaiting());
    contractRepository.claimForResolution.mockResolvedValue(null);

    await expect(contractService.completeReturnForRefund("c1")).rejects.toThrow(
      contractErrors.RETURN_NOT_AWAITING
    );
    expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
  });

  test("completeReturnForRefund stays idempotent when approveReturnForRefund already suspended the party", async () => {
    contractRepository.findById.mockResolvedValue(awaiting());
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([]);
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    stripeService.refundContractPayment.mockResolvedValue({ id: "re_1" });
    stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });
    // Already contained at approval time.
    memberRepository.findById.mockResolvedValue({
      _id: "m1",
      stripeConnectAccountId: "acct_1",
      isActive: false,
      suspendedAt: new Date("2026-10-10T00:00:00Z"),
    });

    await expect(contractService.completeReturnForRefund("c1", { adminActor: "admin:9" })).resolves.toBe(true);
    expect(memberRepository.updateById).not.toHaveBeenCalled();
  });

  test("completeReturnForRefund does NOT re-ban a party that was banned at approval time and unbanned in the interim", async () => {
    contractRepository.findById.mockResolvedValue(
      awaiting({
        banMember: true,
        memberBanAppliedAt: new Date("2026-10-10T00:00:00Z"),
      })
    );
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([]);
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    stripeService.refundContractPayment.mockResolvedValue({ id: "re_1" });
    stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });
    // Explicitly unbanned during the return window:
    memberRepository.findById.mockResolvedValue({
      _id: "m1",
      stripeConnectAccountId: "acct_1",
      isActive: true,
      suspendedAt: null,
    });

    await expect(contractService.completeReturnForRefund("c1", { adminActor: "admin:9" })).resolves.toBe(true);
    expect(memberRepository.updateById).not.toHaveBeenCalled();
    expect(stripeService.cancelMemberSubscriptionImmediately).not.toHaveBeenCalled();
  });

  test("resolveDisputeForUser sets public-safe banReason on banned accounts", async () => {
    contractRepository.findById.mockResolvedValue(disputed());
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    stripeService.refundContractPayment.mockResolvedValue({ id: "re_u" });
    memberRepository.findById.mockResolvedValueOnce({ _id: "m1", isActive: true });
    userRepository.findById.mockResolvedValueOnce({ _id: "u1", isActive: true });

    await contractService.resolveDisputeForUser("c1", {
      banMember: true,
      banUser: true,
      reason: "SECRET INTERNAL ADMIN NOTE",
    });

    expect(memberRepository.updateById).toHaveBeenCalledWith(
      "m1",
      expect.objectContaining({ banReason: PUBLIC_SUSPENSION_REASON })
    );
    expect(userRepository.updateUserById).toHaveBeenCalledWith(
      "u1",
      expect.objectContaining({ banReason: PUBLIC_SUSPENSION_REASON })
    );
    // The admin memo stays in moderationHistory.internalReason only.
    const memberUpdate = memberRepository.updateById.mock.calls[0][1];
    expect(memberUpdate.banReason).not.toContain("SECRET");
    expect(memberUpdate.$push.moderationHistory).toEqual(
      expect.objectContaining({ action: "BAN", internalReason: "SECRET INTERNAL ADMIN NOTE" })
    );
  });
});

describe("High-value photo gate ($300+)", () => {
  beforeEach(() => {
    resetMocks();
    memberRepository.findById.mockResolvedValue({ _id: OBJECT_ID, isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });
    contractRepository.findByOrderRef.mockResolvedValue(null);
    contractRepository.create.mockImplementation(async (d) => ({
      _id: "newc",
      ...d,
      timeline: [...d.timeline],
    }));
    contractRepository.save.mockResolvedValue({});
    chatRepository.createChat.mockResolvedValue({ _id: "chat1" });
  });

  const requester = { dbId: "u1", role: "client" };
  const photo = [{ url: "https://cdn/photo.jpg", key: "k1" }];

  test("threshold constant is 300", () => {
    expect(HIGH_VALUE_PHOTO_THRESHOLD).toBe(300);
  });

  test("allows orders below $300 without sizeTag or boxLabel", async () => {
    const res = await contractService.createContract(requester, {
      memberId: OBJECT_ID,
      declaredMarketValue: 299.99,
      boxIncluded: true,
      shoeDetails: { brand: "Nike", model: "AJ1", photos: {} },
      repairDetails: {},
    });
    expect(res._id).toBe("newc");
  });

  test("blocks orders >= $300 when sizeTag photo is missing", async () => {
    await expect(
      contractService.createContract(requester, {
        memberId: OBJECT_ID,
        declaredMarketValue: 300,
        boxIncluded: false,
        shoeDetails: { brand: "Nike", model: "AJ1", photos: { leftSide: photo } },
        repairDetails: {},
      })
    ).rejects.toThrow(contractErrors.HIGH_VALUE_PHOTOS_REQUIRED);
    expect(contractRepository.create).not.toHaveBeenCalled();
  });

  test("allows orders >= $300 with sizeTag when boxIncluded is false", async () => {
    const res = await contractService.createContract(requester, {
      memberId: OBJECT_ID,
      declaredMarketValue: 450,
      boxIncluded: false,
      shoeDetails: { brand: "Nike", model: "AJ1", photos: { sizeTag: photo } },
      repairDetails: {},
    });
    expect(res._id).toBe("newc");
  });

  test("blocks orders >= $300 with boxIncluded: true when boxLabel is missing", async () => {
    await expect(
      contractService.createContract(requester, {
        memberId: OBJECT_ID,
        declaredMarketValue: 300,
        boxIncluded: true,
        shoeDetails: { brand: "Nike", model: "AJ1", photos: { sizeTag: photo } },
        repairDetails: {},
      })
    ).rejects.toThrow(contractErrors.HIGH_VALUE_PHOTOS_REQUIRED);
  });

  test("allows orders >= $300 with boxIncluded: true when both sizeTag and boxLabel are provided", async () => {
    const res = await contractService.createContract(requester, {
      memberId: OBJECT_ID,
      declaredMarketValue: 500,
      boxIncluded: true,
      shoeDetails: {
        brand: "Nike",
        model: "AJ1",
        photos: { sizeTag: photo, boxLabel: photo },
      },
      repairDetails: {},
    });
    expect(res._id).toBe("newc");
  });
});

describe("Configurable soft member debt cap", () => {
  const originalEnvCap = process.env.MEMBER_DEBT_SOFT_CAP_CENTS;

  beforeEach(() => {
    resetMocks();
    delete process.env.MEMBER_DEBT_SOFT_CAP_CENTS;
    memberRepository.findById.mockResolvedValue({ _id: OBJECT_ID, isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });
    contractRepository.findByOrderRef.mockResolvedValue(null);
    contractRepository.create.mockImplementation(async (d) => ({
      _id: "newc",
      ...d,
      timeline: [...d.timeline],
    }));
    contractRepository.save.mockResolvedValue({});
    chatRepository.createChat.mockResolvedValue({ _id: "chat1" });
  });

  afterAll(() => {
    if (originalEnvCap === undefined) {
      delete process.env.MEMBER_DEBT_SOFT_CAP_CENTS;
    } else {
      process.env.MEMBER_DEBT_SOFT_CAP_CENTS = originalEnvCap;
    }
  });

  const requester = { dbId: "u1", role: "client" };
  const baseInput = {
    memberId: OBJECT_ID,
    declaredMarketValue: 150,
    shoeDetails: { brand: "Nike", model: "Dunk" },
    repairDetails: {},
  };

  test("getMemberDebtCapCents priority: member override > env > default ($50)", () => {
    expect(DEFAULT_MEMBER_DEBT_SOFT_CAP_CENTS).toBe(5000);
    expect(getMemberDebtCapCents({})).toBe(5000);

    process.env.MEMBER_DEBT_SOFT_CAP_CENTS = "10000";
    expect(getMemberDebtCapCents({})).toBe(10000);
    expect(getMemberDebtCapCents({ debtCapOverrideCents: 25000 })).toBe(25000);
    expect(getMemberDebtCapCents({ debtCapOverrideCents: 0 })).toBe(0);
  });

  test("createContract blocks at default $50 cap and allows below $50", async () => {
    memberLedgerRepository.outstandingBalanceCents.mockResolvedValueOnce(5000);
    await expect(contractService.createContract(requester, baseInput)).rejects.toThrow(
      contractErrors.MEMBER_DEBT_CAP_EXCEEDED
    );

    memberLedgerRepository.outstandingBalanceCents.mockResolvedValueOnce(4999);
    await expect(contractService.createContract(requester, baseInput)).resolves.toBeDefined();
  });

  test("createContract respects env override and per-member override (raising or disabling at 0)", async () => {
    process.env.MEMBER_DEBT_SOFT_CAP_CENTS = "10000";
    memberLedgerRepository.outstandingBalanceCents.mockResolvedValue(7500);
    await expect(contractService.createContract(requester, baseInput)).resolves.toBeDefined();

    // Per-member override raises cap above $120 debt
    memberLedgerRepository.outstandingBalanceCents.mockResolvedValue(12000);
    memberRepository.findById.mockResolvedValue({
      _id: OBJECT_ID,
      isActive: true,
      debtCapOverrideCents: 15000,
    });
    await expect(contractService.createContract(requester, baseInput)).resolves.toBeDefined();

    // Per-member override 0 disables cap enforcement
    memberRepository.findById.mockResolvedValue({
      _id: OBJECT_ID,
      isActive: true,
      debtCapOverrideCents: 0,
    });
    await expect(contractService.createContract(requester, baseInput)).resolves.toBeDefined();
  });

  test("getMemberDebtStatus returns outstanding, cap, override, and isOverCap", async () => {
    memberRepository.findById.mockResolvedValue({
      _id: "m1",
      debtCapOverrideCents: 7500,
    });
    memberLedgerRepository.outstandingBalanceCents.mockResolvedValue(8000);

    const status = await contractService.getMemberDebtStatus("m1");
    expect(status).toEqual({
      outstandingCents: 8000,
      capCents: 7500,
      capOverrideCents: 7500,
      isOverCap: true,
    });
  });

  test("setMemberDebtCapOverride sets integer cap, clears with null, and rejects invalid values", async () => {
    memberRepository.findById.mockResolvedValue({ _id: "m1" });
    memberRepository.updateById.mockResolvedValue({});

    await expect(contractService.setMemberDebtCapOverride("m1", 20000)).resolves.toBe(true);
    expect(memberRepository.updateById).toHaveBeenCalledWith("m1", {
      debtCapOverrideCents: 20000,
    });

    await expect(contractService.setMemberDebtCapOverride("m1", null)).resolves.toBe(true);
    expect(memberRepository.updateById).toHaveBeenCalledWith("m1", {
      debtCapOverrideCents: null,
    });

    for (const bad of [-1, 12.5, NaN, "5000"]) {
      await expect(contractService.setMemberDebtCapOverride("m1", bad)).rejects.toThrow(
        ledgerErrors.INVALID_AMOUNT
      );
    }

    memberRepository.findById.mockResolvedValueOnce(null);
    await expect(contractService.setMemberDebtCapOverride("missing", 1000)).rejects.toThrow(
      contractErrors.MEMBER_NOT_FOUND
    );
  });
});

describe("Suspended account & read-only user dispute views", () => {
  beforeEach(resetMocks);

  test("getMyAccountStatus returns suspension metadata and only disputed contracts sorted newest first", async () => {
    const deletedAt = new Date("2026-11-01T10:00:00Z");
    const bannedClientCtx = {
      userId: "clerk_u1",
      role: "client",
      isBanned: true,
      dbUser: { _id: "u1", isActive: false, deletedAt, banReason: null },
    };

    contractRepository.findForParty.mockResolvedValue([
      {
        _id: "c_normal",
        orderRef: "SS-OK1",
        status: contractStatus.completed,
        shoeDetails: { brand: "Nike", model: "AF1" },
        price: 100,
        timeline: [{ event: contractEvent.contractCompleted }],
        updatedAt: new Date("2026-11-03T00:00:00Z"),
      },
      {
        _id: "c_old_disp",
        orderRef: "SS-OLD1",
        status: contractStatus.canceled,
        shoeDetails: { brand: "Jordan", model: "AJ4" },
        price: 200,
        declaredMarketValue: 500,
        timeline: [
          { event: contractEvent.disputeOpened, date: new Date("2026-10-01"), reason: "SECRET" },
          { event: contractEvent.adminRuledForUser, date: new Date("2026-10-05"), reason: "INTERNAL MEMO" },
        ],
        updatedAt: new Date("2026-10-05T00:00:00Z"),
      },
      {
        _id: "c_open_ret",
        orderRef: "SS-RET1",
        status: contractStatus.awaitingReturnForRefund,
        shoeDetails: { brand: "Adidas", model: "Yeezy" },
        proposedPrice: 150,
        declaredMarketValue: 350,
        timeline: [],
        updatedAt: new Date("2026-11-02T00:00:00Z"),
      },
    ]);

    const res = await contractService.getMyAccountStatus(bannedClientCtx);
    expect(res.isBanned).toBe(true);
    expect(res.role).toBe("client");
    expect(res.suspendedAt).toBe(deletedAt.toISOString());
    expect(res.banReason).toBe(PUBLIC_SUSPENSION_REASON);
    expect(res.disputes).toHaveLength(2);
    expect(res.disputes[0]).toEqual({
      id: "c_open_ret",
      orderRef: "SS-RET1",
      status: contractStatus.awaitingReturnForRefund,
      shoeBrand: "Adidas",
      shoeModel: "Yeezy",
      servicePrice: 150,
      declaredMarketValue: 350,
      resolutionOutcome: "Return approved — awaiting return delivery",
      updatedAt: "2026-11-02T00:00:00.000Z",
    });
    expect(res.disputes[1].orderRef).toBe("SS-OLD1");
    expect(res.disputes[1].resolutionOutcome).toBe("Resolved in favor of customer");
    expect(JSON.stringify(res)).not.toContain("INTERNAL MEMO");
    expect(JSON.stringify(res)).not.toContain("SECRET");
  });

  test("getMyAccountStatus reports suspendedAt (preferred over legacy deletedAt) for suspended accounts", async () => {
    const suspendedAt = new Date("2026-11-05T10:00:00Z");
    contractRepository.findForParty.mockResolvedValue([]);
    const res = await contractService.getMyAccountStatus({
      userId: "clerk_m1",
      role: "member",
      isBanned: true,
      dbUser: {
        _id: "m1",
        isActive: false,
        suspendedAt,
        deletedAt: new Date("2026-01-01T00:00:00Z"),
      },
    });
    expect(res.isBanned).toBe(true);
    expect(res.suspendedAt).toBe(suspendedAt.toISOString());

    const viaSuspendedOnly = await contractService.getMyAccountStatus({
      userId: "clerk_m1",
      role: "member",
      dbUser: { _id: "m1", suspendedAt },
    });
    expect(viaSuspendedOnly.isBanned).toBe(true);
  });

  test("getMyAccountStatus returns non-banned empty list for admin", async () => {
    const res = await contractService.getMyAccountStatus({
      userId: "admin_1",
      role: "admin",
      dbUser: null,
      isBanned: false,
    });
    expect(res).toEqual({
      isBanned: false,
      role: "admin",
      suspendedAt: null,
      banReason: null,
      disputes: [],
      inFlightContracts: [],
    });
  });

  test("getMyDisputeView enforces party scoping, redacts counterparty PII, and redacts admin/debt timeline memos", async () => {
    const clientCtx = {
      userId: "clerk_u1",
      role: "client",
      isBanned: true,
      dbUser: { _id: "u1", isActive: false },
    };

    const contract = disputed({
      _id: OBJECT_ID,
      orderRef: "SS-VIEW1",
      clientId: "u1",
      memberId: "m1",
      shoeDetails: { brand: "Nike", model: "AJ1 Bred" },
      declaredMarketValue: 400,
      inboundTracking: { carrier: "UPS", trackingNumber: "1Z999" },
      outboundTracking: { carrier: "USPS", trackingNumber: "9400" },
      timeline: [
        { event: contractEvent.contractCreated, date: new Date("2026-10-01T00:00:00Z") },
        {
          event: contractEvent.disputeOpened,
          date: new Date("2026-10-02T00:00:00Z"),
          reason: "Raw dispute claim text",
          actor: "client",
        },
        {
          event: contractEvent.returnShipmentChargedToMember,
          date: new Date("2026-10-03T00:00:00Z"),
          reason: "Charged $25 internal debt",
        },
        {
          event: contractEvent.payoutWithheldForDebt,
          date: new Date("2026-10-03T01:00:00Z"),
          reason: "Withheld $25 against debt",
        },
        {
          event: contractEvent.debtWrittenOff,
          date: new Date("2026-10-03T02:00:00Z"),
          reason: "Written off internal debt",
        },
        {
          event: contractEvent.adminRuledForUser,
          date: new Date("2026-10-04T00:00:00Z"),
          reason: "CONFIDENTIAL ADMIN MEMO: repeat offender",
          actor: "admin:1",
        },
        {
          event: contractEvent.chargebackOpened,
          date: new Date("2026-10-05T00:00:00Z"),
          reason: "Stripe chargeback dp_secret (fraudulent)",
          actor: "stripe",
        },
      ],
      createdAt: new Date("2026-10-01T00:00:00Z"),
      updatedAt: new Date("2026-10-05T00:00:00Z"),
    });

    contractRepository.findByOrderRefForParty.mockResolvedValue(contract);
    memberRepository.findById.mockResolvedValue({
      _id: "m1",
      businessName: "SoleCraft Studio",
      firstName: "Marcus",
      lastName: "SecretLast",
      email: "marcus@private.com",
      phoneNumber: "555-0199",
      addressLineOne: "123 Private St",
      stripeConnectAccountId: "acct_secret",
    });

    const view = await contractService.getMyDisputeView("SS-VIEW1", clientCtx);
    expect(view.counterpartyDisplayName).toBe("SoleCraft Studio");
    expect(view.shoeBrand).toBe("Nike");
    expect(view.shoeModel).toBe("AJ1 Bred");
    expect(view.inboundTracking).toEqual({ carrier: "UPS", trackingNumber: "1Z999" });
    expect(view.outboundTracking).toEqual({ carrier: "USPS", trackingNumber: "9400" });

    // Internal debt events excluded completely
    const events = view.timeline.map((t) => t.event);
    expect(events).toEqual([
      contractEvent.contractCreated,
      contractEvent.disputeOpened,
      contractEvent.adminRuledForUser,
      contractEvent.chargebackOpened,
    ]);

    // Zero raw admin/dispute/debt memos or counterparty PII anywhere in output
    const serialized = JSON.stringify(view);
    expect(serialized).not.toContain("CONFIDENTIAL ADMIN MEMO");
    expect(serialized).not.toContain("Raw dispute claim text");
    expect(serialized).not.toContain("dp_secret");
    expect(serialized).not.toContain("marcus@private.com");
    expect(serialized).not.toContain("555-0199");
    expect(serialized).not.toContain("123 Private St");
    expect(serialized).not.toContain("acct_secret");
    expect(serialized).not.toContain("SecretLast");
  });

  test("getMyDisputeView shows client firstName only to member, supports ObjectId fallback, and rejects non-parties", async () => {
    const memberCtx = {
      userId: "clerk_m1",
      role: "member",
      isBanned: true,
      dbUser: { _id: "m1", isActive: false },
    };

    contractRepository.findByOrderRefForParty.mockResolvedValue(null);
    contractRepository.findByIdForParty.mockResolvedValue(
      disputed({ _id: OTHER_OBJECT_ID, clientId: "u1", memberId: "m1" })
    );
    userRepository.findById.mockResolvedValue({
      _id: "u1",
      firstName: "Alicia",
      lastName: "PrivateLast",
      email: "alicia@private.com",
      phoneNumber: "555-9999",
    });

    const view = await contractService.getMyDisputeView(OTHER_OBJECT_ID, memberCtx);
    expect(view.counterpartyDisplayName).toBe("Alicia");
    expect(JSON.stringify(view)).not.toContain("PrivateLast");
    expect(JSON.stringify(view)).not.toContain("alicia@private.com");

    // Non-party gets CONTRACT_NOT_FOUND
    contractRepository.findByOrderRefForParty.mockResolvedValue(null);
    contractRepository.findByIdForParty.mockResolvedValue(null);
    await expect(
      contractService.getMyDisputeView("SS-VIEW1", {
        userId: "clerk_stranger",
        role: "client",
        dbUser: { _id: "stranger" },
      })
    ).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
  });
});

describe("Phase 2 Review Hardening regressions", () => {
  const ORIGINAL_CAP_ENV = process.env.MEMBER_DEBT_SOFT_CAP_CENTS;

  beforeEach(resetMocks);

  afterEach(() => {
    if (ORIGINAL_CAP_ENV === undefined) {
      delete process.env.MEMBER_DEBT_SOFT_CAP_CENTS;
    } else {
      process.env.MEMBER_DEBT_SOFT_CAP_CENTS = ORIGINAL_CAP_ENV;
    }
  });

  test("getMemberDebtCapCents rejects whitespace, negative, float, and trailing non-numeric env values", () => {
    for (const bad of ["", "   ", "-100", "12.5", "50abc", "NaN", "Infinity"]) {
      process.env.MEMBER_DEBT_SOFT_CAP_CENTS = bad;
      expect(getMemberDebtCapCents()).toBe(DEFAULT_MEMBER_DEBT_SOFT_CAP_CENTS);
    }

    process.env.MEMBER_DEBT_SOFT_CAP_CENTS = "0";
    expect(getMemberDebtCapCents()).toBe(0);

    process.env.MEMBER_DEBT_SOFT_CAP_CENTS = "7500";
    expect(getMemberDebtCapCents()).toBe(7500);
  });

  test("getAdminContracts DISPUTES filter returns both UNDER_MANUAL_REVIEW and AWAITING_RETURN_FOR_REFUND", async () => {
    contractRepository.findAll.mockResolvedValue([
      { _id: "c_rev", status: contractStatus.underManualReview, orderRef: "SS-1" },
      { _id: "c_ret", status: contractStatus.awaitingReturnForRefund, orderRef: "SS-2" },
      { _id: "c_wip", status: contractStatus.workInProgress, orderRef: "SS-3" },
      { _id: "c_cmp", status: contractStatus.completed, orderRef: "SS-4", payoutStatus: payoutStatus.paid },
    ]);

    const res = await contractService.getAdminContracts({ status: "DISPUTES" });
    expect(res.items.map((c) => c._id)).toEqual(["c_rev", "c_ret"]);
    expect(res.total).toBe(2);
    expect(res.metrics.disputeCount).toBe(2);
  });

  test("getDisputeQueue matches latest DISPUTE_OPENED or CHARGEBACK_OPENED timeline entry", async () => {
    contractRepository.findFlagged.mockResolvedValue([
      {
        _id: "c_cb",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.underManualReview,
        timeline: [
          {
            event: contractEvent.chargebackOpened,
            date: new Date("2026-10-08T12:00:00Z"),
            reason: "Stripe chargeback dp_queue (fraudulent)",
          },
        ],
      },
    ]);
    contractRepository.countDisputedByClients.mockResolvedValue({ u1: 1 });
    contractRepository.countDisputedByMembers.mockResolvedValue({ m1: 1 });

    const queue = await contractService.getDisputeQueue();
    expect(queue.items).toHaveLength(1);
    expect(queue.items[0].disputeOpenedAt).toBe("2026-10-08T12:00:00.000Z");
    expect(queue.items[0].disputeOpenReason).toBe("Stripe chargeback dp_queue (fraudulent)");
  });

  test("getMyDisputeView redacts reason from admin-authored CONTRACT_CANCELED events while keeping client cancellation reason", async () => {
    const clientCtx = {
      userId: "clerk_u1",
      role: "client",
      isBanned: false,
      dbUser: { _id: "u1", isActive: true },
    };
    const contract = disputed({
      _id: OBJECT_ID,
      orderRef: "SS-REDACT1",
      status: contractStatus.canceled,
      timeline: [
        {
          event: contractEvent.contractCanceled,
          date: new Date("2026-10-02T00:00:00Z"),
          reason: "Client requested cancellation",
          actor: "client:u1",
        },
        {
          event: contractEvent.contractCanceled,
          date: new Date("2026-10-03T00:00:00Z"),
          reason: "INTERNAL ADMIN REASON: suspected fraud ring",
          actor: "admin:clerk_a1",
        },
      ],
    });
    contractRepository.findByOrderRefForParty.mockResolvedValue(contract);
    memberRepository.findById.mockResolvedValue({ _id: "m1", businessName: "Shop" });

    const view = await contractService.getMyDisputeView("SS-REDACT1", clientCtx);
    expect(view.timeline[0].publicNote).toBe("Client requested cancellation");
    expect(view.timeline[1].publicNote).toBeNull();
    expect(JSON.stringify(view)).not.toContain("suspected fraud ring");
    expect(JSON.stringify(view)).not.toContain("INTERNAL ADMIN REASON");
  });

  test("High-value photo gate ($300+) rejects blank or missing photo URLs", async () => {
    memberRepository.findById.mockResolvedValue({ _id: OBJECT_ID, isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });
    contractRepository.findByOrderRef.mockResolvedValue(null);

    await expect(
      contractService.createContract(
        { dbId: "u1", role: "client" },
        {
          memberId: OBJECT_ID,
          declaredMarketValue: 350,
          boxIncluded: false,
          shoeDetails: {
            brand: "Nike",
            model: "AJ1",
            photos: { sizeTag: [{ url: "   ", key: "k1" }] },
          },
          repairDetails: {},
        }
      )
    ).rejects.toThrow(contractErrors.HIGH_VALUE_PHOTOS_REQUIRED);

    await expect(
      contractService.createContract(
        { dbId: "u1", role: "client" },
        {
          memberId: OBJECT_ID,
          declaredMarketValue: 350,
          boxIncluded: true,
          shoeDetails: {
            brand: "Nike",
            model: "AJ1",
            photos: {
              sizeTag: [{ url: "https://cdn/tag.jpg", key: "k1" }],
              boxLabel: [{ url: "", key: "k2" }],
            },
          },
          repairDetails: {},
        }
      )
    ).rejects.toThrow(contractErrors.HIGH_VALUE_PHOTOS_REQUIRED);
  });

  test("NO_PENDING_PAYOUT blocks duplicate member payouts without blocking zero-payout or buyer-refund resolutions", async () => {
    const paidDispute = disputed({
      payoutStatus: payoutStatus.paid,
      stripeTransferId: "tr_existing",
      paidAt: new Date("2026-10-01T00:00:00Z"),
    });

    contractRepository.findById.mockResolvedValue(paidDispute);
    await expect(contractService.resolveDisputeForMember("c1")).rejects.toThrow(
      contractErrors.NO_PENDING_PAYOUT
    );

    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 1000, payoutCents: 2000 })
    ).rejects.toThrow(contractErrors.NO_PENDING_PAYOUT);

    contractRepository.findById.mockResolvedValue({
      ...paidDispute,
      status: contractStatus.awaitingReturnForRefund,
      pendingResolution: { refundCents: 1000, payoutCents: 2000 },
    });
    await expect(contractService.completeReturnForRefund("c1")).rejects.toThrow(
      contractErrors.NO_PENDING_PAYOUT
    );

    // Buyer refund with no member transfer succeeds on already-paid chargeback dispute
    contractRepository.findById.mockResolvedValue(paidDispute);
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c1" });
    stripeService.refundContractPayment.mockResolvedValue({ id: "re_after_paid" });
    await expect(
      contractService.resolveDisputeForUser("c1", { reason: "Chargeback lost after payout" })
    ).resolves.toBe(true);
    expect(stripeService.refundContractPayment).toHaveBeenCalledTimes(1);

    // Inconclusive refund-only (payoutCents: 0) also succeeds without NO_PENDING_PAYOUT
    stripeService.refundContractPayment.mockClear();
    await expect(
      contractService.resolveDisputeInconclusive("c1", { refundCents: 1000, payoutCents: 0 })
    ).resolves.toBe(true);
    expect(stripeService.refundContractPayment).toHaveBeenCalledTimes(1);
    expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();

    // Dismissing an unpaid return approval works too
    contractRepository.findById.mockResolvedValue(disputed({ payoutStatus: payoutStatus.paid }));
    await expect(
      contractService.approveReturnForRefund("c1", { refundCents: 2000, payoutCents: 0 })
    ).resolves.toBe(true);
  });
});
