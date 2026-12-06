import contractResolvers from "../contracts.js";
import { contractService } from "../../contracts/contract.service.js";
import { contractErrors } from "../../contracts/contract.constants.js";
import { ForbiddenError, UserInputError } from "apollo-server-core";
import contractTypeDefs from "../../models/schema/types/contract.js";
import { parse } from "graphql";

jest.mock("../../contracts/contract.service.js");

describe("Admin Dispute Dashboard & P&L (Feature 11)", () => {
  const adminCtx = { role: "admin", userId: "admin_clerk_123" };
  const memberCtx = { role: "member", userId: "mem_clerk_456", dbUser: { _id: "mem_1" } };
  const clientCtx = { role: "client", userId: "user_clerk_789", dbUser: { _id: "cli_1" } };
  const unauthCtx = {};

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("Access Control & Authorization Guards", () => {
    test("adminDisputeQueue: allows admin caller", async () => {
      contractService.getDisputeQueue.mockResolvedValue({ items: [], total: 0 });
      const result = await contractResolvers.Query.adminDisputeQueue(
        null,
        { limit: 10, offset: 0 },
        adminCtx
      );
      expect(result).toEqual({ items: [], total: 0 });
      expect(contractService.getDisputeQueue).toHaveBeenCalledWith({ limit: 10, offset: 0 });
    });

    test("adminDisputeQueue: rejects non-admin caller with ForbiddenError", async () => {
      await expect(
        contractResolvers.Query.adminDisputeQueue(null, {}, memberCtx)
      ).rejects.toThrow(ForbiddenError);

      await expect(
        contractResolvers.Query.adminDisputeQueue(null, {}, clientCtx)
      ).rejects.toThrow(ForbiddenError);

      await expect(
        contractResolvers.Query.adminDisputeQueue(null, {}, unauthCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("adminDisputeDetail: allows admin caller", async () => {
      const mockDetail = {
        contract: { id: "c1", orderRef: "SS-ABC123" },
        chatMessages: [],
        pnl: { grossCollected: 150 },
      };
      contractService.getDisputeDetail.mockResolvedValue(mockDetail);

      const result = await contractResolvers.Query.adminDisputeDetail(
        null,
        { orderRef: "SS-ABC123" },
        adminCtx
      );
      expect(result).toEqual(mockDetail);
      expect(contractService.getDisputeDetail).toHaveBeenCalledWith("SS-ABC123");
    });

    test("adminDisputeDetail: rejects non-admin caller", async () => {
      await expect(
        contractResolvers.Query.adminDisputeDetail(null, { orderRef: "SS-ABC123" }, memberCtx)
      ).rejects.toThrow(ForbiddenError);

      await expect(
        contractResolvers.Query.adminDisputeDetail(null, { orderRef: "SS-ABC123" }, clientCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("resolveDisputeForUser: requires admin", async () => {
      contractService.resolveDisputeForUser.mockResolvedValue(true);
      const result = await contractResolvers.Mutation.resolveDisputeForUser(
        null,
        { contractId: "c1", banMember: true, reason: "Fraud" },
        adminCtx
      );
      expect(result).toBe(true);
      expect(contractService.resolveDisputeForUser).toHaveBeenCalledWith("c1", {
        banMember: true,
        banUser: undefined,
        reason: "Fraud",
        adminActor: "admin:admin_clerk_123",
        publish: expect.any(Function),
      });

      await expect(
        contractResolvers.Mutation.resolveDisputeForUser(null, { contractId: "c1" }, memberCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("resolveDisputeForMember: requires admin", async () => {
      contractService.resolveDisputeForMember.mockResolvedValue(true);
      const result = await contractResolvers.Mutation.resolveDisputeForMember(
        null,
        { contractId: "c1", banUser: false, reason: "Customer damage" },
        adminCtx
      );
      expect(result).toBe(true);
      expect(contractService.resolveDisputeForMember).toHaveBeenCalledWith("c1", {
        banUser: false,
        banMember: undefined,
        reason: "Customer damage",
        adminActor: "admin:admin_clerk_123",
        publish: expect.any(Function),
      });

      await expect(
        contractResolvers.Mutation.resolveDisputeForMember(null, { contractId: "c1" }, clientCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("resolveDisputeInconclusive: requires admin", async () => {
      contractService.resolveDisputeInconclusive.mockResolvedValue(true);
      const result = await contractResolvers.Mutation.resolveDisputeInconclusive(
        null,
        { contractId: "c1", refundCents: 5000, payoutCents: 5000, banBoth: false, reason: "Lost in transit" },
        adminCtx
      );
      expect(result).toBe(true);
      expect(contractService.resolveDisputeInconclusive).toHaveBeenCalledWith("c1", {
        refundCents: 5000,
        payoutCents: 5000,
        banBoth: false,
        banUser: undefined,
        banMember: undefined,
        reason: "Lost in transit",
        adminActor: "admin:admin_clerk_123",
        publish: expect.any(Function),
      });

      await expect(
        contractResolvers.Mutation.resolveDisputeInconclusive(
          null,
          { contractId: "c1", refundCents: 5000, payoutCents: 5000 },
          memberCtx
        )
      ).rejects.toThrow(ForbiddenError);
    });

    test("chargeMemberDebt: requires admin and passes actor through", async () => {
      contractService.chargeMemberDebt.mockResolvedValue("entry1");
      const result = await contractResolvers.Mutation.chargeMemberDebt(
        null,
        { memberId: "m1", contractId: "c1", type: "RETURN_LABEL", amountCents: 5400, reason: "Return label" },
        adminCtx
      );
      expect(result).toBe("entry1");
      expect(contractService.chargeMemberDebt).toHaveBeenCalledWith({
        memberId: "m1",
        contractId: "c1",
        type: "RETURN_LABEL",
        amountCents: 5400,
        reason: "Return label",
        adminActor: "admin:admin_clerk_123",
      });

      await expect(
        contractResolvers.Mutation.chargeMemberDebt(
          null,
          { memberId: "m1", contractId: "c1", amountCents: 100 },
          memberCtx
        )
      ).rejects.toThrow(ForbiddenError);
    });

    test("writeOffMemberDebt: requires admin", async () => {
      contractService.writeOffMemberDebt.mockResolvedValue(true);
      const result = await contractResolvers.Mutation.writeOffMemberDebt(
        null,
        { entryId: "e1", reason: "Uncollectible" },
        adminCtx
      );
      expect(result).toBe(true);
      expect(contractService.writeOffMemberDebt).toHaveBeenCalledWith("e1", {
        reason: "Uncollectible",
        adminActor: "admin:admin_clerk_123",
      });

      await expect(
        contractResolvers.Mutation.writeOffMemberDebt(null, { entryId: "e1" }, clientCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("dismissDispute: requires admin and passes resume through", async () => {
      contractService.dismissDispute.mockResolvedValue(true);
      const result = await contractResolvers.Mutation.dismissDispute(
        null,
        { contractId: "c1", resumeStatus: "INBOUND_SHIPPED", reason: "No need" },
        adminCtx
      );
      expect(result).toBe(true);
      expect(contractService.dismissDispute).toHaveBeenCalledWith("c1", {
        resumeStatus: "INBOUND_SHIPPED",
        banUser: undefined,
        banMember: undefined,
        reason: "No need",
        adminActor: "admin:admin_clerk_123",
        publish: expect.any(Function),
      });

      await expect(
        contractResolvers.Mutation.dismissDispute(null, { contractId: "c1" }, memberCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("memberOutstandingDebt: requires admin and returns dollars", async () => {      contractService.memberOutstandingDebt.mockResolvedValue(5400);
      const result = await contractResolvers.Query.memberOutstandingDebt(
        null,
        { memberId: "m1" },
        adminCtx
      );
      expect(result).toBe(54);
      expect(contractService.memberOutstandingDebt).toHaveBeenCalledWith("m1");

      await expect(
        contractResolvers.Query.memberOutstandingDebt(null, { memberId: "m1" }, memberCtx)
      ).rejects.toThrow(ForbiddenError);
    });
  });

  describe("Contract Unit Economics & P&L Calculations", () => {
    test("Contract.pnl field resolver calls computeContractPnL for admins", () => {
      const mockContract = { id: "c1", price: 100 };
      const mockPnL = { grossCollected: 144.25, netPlatformProfit: 18.82 };
      contractService.computeContractPnL.mockReturnValue(mockPnL);

      const result = contractResolvers.Contract.pnl(mockContract, null, adminCtx);
      expect(result).toEqual(mockPnL);
      expect(contractService.computeContractPnL).toHaveBeenCalledWith(mockContract);
    });

    test("Contract.pnl returns null for non-admin callers (platform P&L is admin-only)", () => {
      const mockContract = { id: "c1", price: 100 };
      contractService.computeContractPnL.mockReturnValue({ grossCollected: 1 });

      expect(contractResolvers.Contract.pnl(mockContract, null, memberCtx)).toBeNull();
      expect(contractResolvers.Contract.pnl(mockContract, null, clientCtx)).toBeNull();
      expect(contractResolvers.Contract.pnl(mockContract, null, unauthCtx)).toBeNull();
      expect(contractResolvers.Contract.pnl(mockContract, null, undefined)).toBeNull();
      expect(contractService.computeContractPnL).not.toHaveBeenCalled();
    });

    test("Contract.pendingResolution is admin-only and formats ISO dates", () => {
      const pr = {
        refundCents: 10000,
        payoutCents: 0,
        banUser: false,
        banMember: true,
        reason: "Admin secret",
        approvedBy: "admin:1",
        approvedAt: new Date("2026-10-10T00:00:00.000Z"),
        returnDeliveredAt: new Date("2026-10-12T00:00:00.000Z"),
      };
      const parent = { pendingResolution: pr };
      expect(contractResolvers.Contract.pendingResolution(parent, null, adminCtx)).toEqual({
        ...pr,
        approvedAt: "2026-10-10T00:00:00.000Z",
        returnDeliveredAt: "2026-10-12T00:00:00.000Z",
      });
      expect(contractResolvers.Contract.pendingResolution(parent, null, memberCtx)).toBeNull();
      expect(contractResolvers.Contract.pendingResolution(parent, null, clientCtx)).toBeNull();
    });
  });

  describe("Phase 2 Dispute Hardening Resolvers", () => {
    const bannedClientCtx = {
      role: "client",
      userId: "banned_clerk",
      isBanned: true,
      dbUser: { _id: "cli_banned", isActive: false },
    };

    test("GraphQL SDL contractTypeDefs parses cleanly", () => {
      expect(contractTypeDefs).toBeDefined();
      expect(contractTypeDefs.kind).toBe("Document");
      const raw = contractTypeDefs.loc?.source?.body;
      expect(() => parse(raw)).not.toThrow();
    });

    test("approveReturnForRefund and completeReturnForRefund require admin", async () => {
      contractService.approveReturnForRefund.mockResolvedValue(true);
      await expect(
        contractResolvers.Mutation.approveReturnForRefund(
          null,
          { contractId: "c1", refundCents: 5000, payoutCents: 1000, banMember: true, reason: "Return" },
          adminCtx
        )
      ).resolves.toBe(true);
      expect(contractService.approveReturnForRefund).toHaveBeenCalledWith("c1", {
        refundCents: 5000,
        payoutCents: 1000,
        banUser: undefined,
        banMember: true,
        reason: "Return",
        adminActor: "admin:admin_clerk_123",
        publish: expect.any(Function),
      });
      await expect(
        contractResolvers.Mutation.approveReturnForRefund(null, { contractId: "c1", refundCents: 5000 }, memberCtx)
      ).rejects.toThrow(ForbiddenError);

      contractService.completeReturnForRefund.mockResolvedValue(true);
      await expect(
        contractResolvers.Mutation.completeReturnForRefund(null, { contractId: "c1" }, adminCtx)
      ).resolves.toBe(true);
      await expect(
        contractResolvers.Mutation.completeReturnForRefund(null, { contractId: "c1" }, clientCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("memberDebtStatus and setMemberDebtCapOverride require admin", async () => {
      contractService.getMemberDebtStatus.mockResolvedValue({
        outstandingCents: 2000,
        capCents: 5000,
        capOverrideCents: null,
        isOverCap: false,
      });
      await expect(
        contractResolvers.Query.memberDebtStatus(null, { memberId: "m1" }, adminCtx)
      ).resolves.toEqual({
        outstandingCents: 2000,
        capCents: 5000,
        capOverrideCents: null,
        isOverCap: false,
      });
      await expect(
        contractResolvers.Query.memberDebtStatus(null, { memberId: "m1" }, memberCtx)
      ).rejects.toThrow(ForbiddenError);

      contractService.setMemberDebtCapOverride.mockResolvedValue(true);
      await expect(
        contractResolvers.Mutation.setMemberDebtCapOverride(
          null,
          { memberId: "m1", capCents: 15000 },
          adminCtx
        )
      ).resolves.toBe(true);
      await expect(
        contractResolvers.Mutation.setMemberDebtCapOverride(
          null,
          { memberId: "m1", capCents: 15000 },
          clientCtx
        )
      ).rejects.toThrow(ForbiddenError);
    });

    test("myAccountStatus and myDisputeView allow banned users via requireAuthAllowBanned and reject unauthenticated", async () => {
      contractService.getMyAccountStatus.mockResolvedValue({
        isBanned: true,
        role: "client",
        suspendedAt: "2026-11-01T00:00:00.000Z",
        banReason: "Suspended",
        disputes: [],
      });
      const acct = await contractResolvers.Query.myAccountStatus(null, {}, bannedClientCtx);
      expect(acct.isBanned).toBe(true);
      await expect(
        contractResolvers.Query.myAccountStatus(null, {}, unauthCtx)
      ).rejects.toThrow(ForbiddenError);

      contractService.getMyDisputeView.mockResolvedValue({
        id: "c1",
        orderRef: "SS-1",
        status: "UNDER_MANUAL_REVIEW",
        timeline: [],
      });
      const view = await contractResolvers.Query.myDisputeView(
        null,
        { orderRef: "SS-1" },
        bannedClientCtx
      );
      expect(view.orderRef).toBe("SS-1");
      await expect(
        contractResolvers.Query.myDisputeView(null, { orderRef: "SS-1" }, unauthCtx)
      ).rejects.toThrow(ForbiddenError);
    });

    test("createContract maps HIGH_VALUE_PHOTOS_REQUIRED and MEMBER_DEBT_CAP_EXCEEDED to UserInputError", async () => {
      contractService.createContract.mockRejectedValueOnce(
        new Error(contractErrors.HIGH_VALUE_PHOTOS_REQUIRED)
      );
      await expect(
        contractResolvers.Mutation.createContract(null, { data: {} }, clientCtx)
      ).rejects.toThrow(UserInputError);

      contractService.createContract.mockRejectedValueOnce(
        new Error(contractErrors.MEMBER_DEBT_CAP_EXCEEDED)
      );
      await expect(
        contractResolvers.Mutation.createContract(null, { data: {} }, clientCtx)
      ).rejects.toThrow(UserInputError);
    });
  });
});

describe("computeContractPnL math logic", () => {
  const { computeContractPnL } = jest.requireActual("../../contracts/contract.service.js");

  test("calculates exact inflows, outflows, spreads, and margins", () => {
    const contract = {
      price: 100,
      shippingFee: 30,
      insuranceFee: 6,
      taxFee: 8.25,
      platformFee: 15,
      payoutAmount: 85,
      labelCostActual: 24.50,
      insurancePremiumActual: 3.20,
    };

    const pnl = computeContractPnL(contract);

    expect(pnl.grossCollected).toBe(144.25);
    expect(pnl.servicePrice).toBe(100);
    expect(pnl.shippingFee).toBe(30);
    expect(pnl.insuranceFee).toBe(6);
    expect(pnl.taxFee).toBe(8.25);
    expect(pnl.payoutAmount).toBe(85);
    expect(pnl.platformFee).toBe(15);
    expect(pnl.actualLabelCost).toBe(24.50);
    expect(pnl.actualInsurancePremium).toBe(3.20);
    // Stripe fee: 144.25 * 0.029 + 0.30 = 4.18325 + 0.30 = 4.48325 -> 4.48
    expect(pnl.estimatedStripeFee).toBe(4.48);
    expect(pnl.salesTaxRemittance).toBe(8.25);
    // Total outflows: 85 + 24.50 + 3.20 + 4.48 + 8.25 = 125.43
    expect(pnl.totalOutflows).toBe(125.43);
    // Net profit: 144.25 - 125.43 = 18.82
    expect(pnl.netPlatformProfit).toBe(18.82);
    // Net margin %: 18.82 / 144.25 = 13.046... -> 13.0%
    expect(pnl.netPlatformMarginPercent).toBe(13.0);
    // Spreads
    expect(pnl.shippingSpread).toBe(5.50);
    expect(pnl.insuranceSpread).toBe(2.80);
  });

  test("gracefully handles null or zero values", () => {
    const pnl = computeContractPnL({});
    expect(pnl.grossCollected).toBe(0);
    expect(pnl.netPlatformProfit).toBe(0);
    expect(pnl.netPlatformMarginPercent).toBe(0);
  });

  test("falls back to pass-through costs when labels exist or insurance was purchased without explicit actual costs", () => {
    const contract = {
      price: 189,
      shippingFee: 22.28,
      insuranceFee: 26.39,
      taxFee: 0,
      platformFee: 28.35,
      payoutAmount: 160.65,
      inboundLabelUrl: "https://deliver.goshippo.com/test.pdf",
    };

    const pnl = computeContractPnL(contract);

    expect(pnl.grossCollected).toBe(237.67);
    expect(pnl.actualLabelCost).toBe(22.28);
    expect(pnl.actualInsurancePremium).toBe(26.39);
    expect(pnl.shippingSpread).toBe(0);
    expect(pnl.insuranceSpread).toBe(0);
    // Outflows: 160.65 + 22.28 + 26.39 + 7.19 + 0 = 216.51
    expect(pnl.totalOutflows).toBe(216.51);
    // Net profit: 237.67 - 216.51 = 21.16
    expect(pnl.netPlatformProfit).toBe(21.16);
    expect(pnl.netPlatformMarginPercent).toBe(8.9);
  });

  test("reflects realized negative P&L after a split / return-for-refund dispute resolution", () => {
    const contract = {
      proposedPrice: 175,
      price: null,
      status: "CANCELED",
      payoutStatus: "paid",
      shippingFee: 24.5,
      insuranceFee: 16.5,
      taxFee: 14.0,
      labelCostActual: 22.8,
      payoutAmount: 25.0,
      platformFee: 0,
      refundedAmount: 165.7,
    };

    const pnl = computeContractPnL(contract);

    expect(pnl.grossCollected).toBe(230.0);
    expect(pnl.refundedAmount).toBe(165.7);
    expect(pnl.payoutAmount).toBe(25.0);
    expect(pnl.salesTaxRemittance).toBe(0);
    expect(pnl.estimatedStripeFee).toBe(6.97);
    // Outflows: 25.00 + 165.70 + 22.80 + 16.50 + 6.97 + 0 = 236.97
    expect(pnl.totalOutflows).toBe(236.97);
    expect(pnl.netPlatformProfit).toBe(-6.97);
    expect(pnl.netPlatformMarginPercent).toBe(-3.0);
  });

  test("derives full customer refund and zero payout on ADMIN_RULED_FOR_USER", () => {
    const contract = {
      proposedPrice: 100,
      status: "CANCELED",
      payoutStatus: "canceled",
      shippingFee: 20,
      insuranceFee: 0,
      taxFee: 8,
      labelCostActual: 18,
      payoutAmount: 85,
      timeline: [{ event: "ADMIN_RULED_FOR_USER", date: new Date() }],
    };

    const pnl = computeContractPnL(contract);

    expect(pnl.grossCollected).toBe(128);
    expect(pnl.refundedAmount).toBe(128);
    expect(pnl.payoutAmount).toBe(0);
    expect(pnl.salesTaxRemittance).toBe(0);
    // Sunk labels ($18) + Stripe fee ($4.01) = -$22.01 loss
    expect(pnl.estimatedStripeFee).toBe(4.01);
    expect(pnl.netPlatformProfit).toBe(-22.01);
  });
});
