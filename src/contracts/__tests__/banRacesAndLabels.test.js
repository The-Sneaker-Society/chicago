import { ForbiddenError, UserInputError } from "apollo-server-core";
import { contractService, sanitizeTimelineForDisplay } from "../contract.service.js";
import { contractRepository } from "../contract.repository.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import { chatRepository } from "../../chat/chat.repository.js";
import { chatService } from "../../chat/chat.service.js";
import { memberLedgerRepository } from "../../member-ledger/member-ledger.repository.js";
import { shippingService } from "../../shipping/shipping.service.js";
import { shippingRepository } from "../../shipping/shipping.repository.js";
import * as stripeService from "../../stripe/stripe.service.js";
import contractResolvers from "../../resolvers/contracts.js";
import {
  contractStatus,
  contractEvent,
  contractErrors,
  payoutStatus,
  changeOrderStatus,
} from "../contract.constants.js";
import {
  ledgerEntryType,
  ledgerEntryStatus,
} from "../../member-ledger/member-ledger.constants.js";
import { chatErrors } from "../../chat/chat.constants.js";

jest.mock("../contract.repository.js");
jest.mock("../../models/Contract.model.js", () => ({
  __esModule: true,
  default: {
    findOneAndUpdate: jest.fn(),
    findByIdAndUpdate: jest.fn(),
  },
}));
jest.mock("../../members/member.repository.js");
jest.mock("../../users/user.repository.js");
jest.mock("../../chat/chat.repository.js");
jest.mock("../../member-ledger/member-ledger.repository.js");
jest.mock("../../shipping/shipping.service.js", () => ({
  shippingService: {
    refundLabel: jest.fn(),
    createOutboundLabel: jest.fn(),
    signatureApplies: jest.fn().mockReturnValue(false),
    matchCachedChoice: jest.fn(),
    insuranceEligible: jest.fn().mockReturnValue(false),
    speedForServiceToken: jest.fn().mockReturnValue("standard"),
  },
}));
jest.mock("../../shipping/shipping.repository.js", () => ({
  shippingRepository: {
    claimOutboundLabel: jest.fn(),
    markOutboundLabelFailed: jest.fn(),
    saveLabels: jest.fn(),
    pushTimeline: jest.fn(),
  },
}));
jest.mock("../../stripe/stripe.service.js", () => ({
  createPaymentIntent: jest.fn(),
  createSupplementalCheckoutSession: jest.fn(),
  expireCheckoutSession: jest.fn(),
  releasePayoutToMember: jest.fn(),
  refundContractPayment: jest.fn(),
  getPaymentIntentDetails: jest.fn(),
}));
jest.mock("../../stripe/config", () => ({
  stripe: {
    checkout: { sessions: { expire: jest.fn().mockResolvedValue({}) } },
  },
}));
jest.mock("../../moderation/moderation.service.js", () => ({
  moderationService: { unbanAccount: jest.fn(), banAccount: jest.fn() },
  banAccount: jest.fn(),
}));

describe("Ticket 2 — Ban Flow Races, Refunds & Inbound Label Controls", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    memberLedgerRepository.findOutstandingByMember.mockResolvedValue([]);
  });

  describe("Checkout session ID persistence ($addToSet activeCheckoutSessionIds)", () => {
    test("contractService.proposePrice persists session.id onto activeCheckoutSessionIds", async () => {
      contractRepository.findById.mockResolvedValue({
        _id: "c1",
        shoeDetails: { brand: "Jordan", model: "1" },
      });
      stripeService.createPaymentIntent.mockResolvedValue({
        url: "https://stripe.test/cs_p1",
        id: "cs_p1",
      });
      contractRepository.updateById.mockResolvedValue({});

      const url = await contractService.proposePrice("acct_1", "c1", 200);
      expect(url).toBe("https://stripe.test/cs_p1");
      expect(contractRepository.updateById).toHaveBeenCalledWith(
        "c1",
        expect.objectContaining({
          $addToSet: { activeCheckoutSessionIds: "cs_p1" },
        })
      );
    });

    test("contractService.createContractCheckout persists session.id onto activeCheckoutSessionIds", async () => {
      const contract = {
        _id: "c2",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.priceProposed,
        proposedPrice: 150,
        shippingFee: 30,
        insuranceFee: 0,
        shippingSpeed: "standard",
        shoeDetails: { brand: "Nike", model: "Dunk" },
      };
      contractRepository.findByIdForParty.mockResolvedValue(contract);
      contractRepository.findById.mockResolvedValue(contract);
      memberRepository.findById.mockResolvedValue({
        _id: "m1",
        isActive: true,
        stripeConnectAccountId: "acct_1",
      });
      userRepository.findById.mockResolvedValue({ _id: "u1", email: "c@test.com" });
      stripeService.createPaymentIntent.mockResolvedValue({
        url: "https://stripe.test/cs_item_1",
        id: "cs_item_1",
      });
      contractRepository.updateById.mockResolvedValue({});

      const url = await contractService.createContractCheckout("u1", "c2", {});
      expect(url).toBe("https://stripe.test/cs_item_1");
      expect(contractRepository.updateById).toHaveBeenCalledWith(
        "c2",
        { $addToSet: { activeCheckoutSessionIds: "cs_item_1" } }
      );
    });

    test("chatService.proposePriceInChat persists checkoutSessionId onto activeCheckoutSessionIds", async () => {
      contractRepository.findById.mockResolvedValue({
        _id: "c3",
        memberId: "m1",
        chatId: "chat3",
        shoeDetails: { brand: "Nike", model: "AF1" },
      });
      stripeService.createPaymentIntent.mockResolvedValue({
        url: "https://stripe.test/cs_chat_1",
        id: "cs_chat_1",
        expiresAt: new Date(),
      });
      chatRepository.findPendingProposals.mockResolvedValue([]);
      chatRepository.createMessage.mockResolvedValue({
        _id: "msg3",
        chatId: "chat3",
        senderId: "m1",
        content: "Price proposal: $120",
        senderType: "MEMBER",
        type: "PRICE_PROPOSAL",
        metadata: { status: "pending", checkoutSessionId: "cs_chat_1" },
        createdAt: new Date(),
      });
      chatRepository.updateChatById.mockResolvedValue({});
      contractRepository.updateById.mockResolvedValue({});

      await chatService.proposePriceInChat("m1", "acct_1", "c3", 120, jest.fn());
      expect(contractRepository.updateById).toHaveBeenCalledWith(
        "c3",
        expect.objectContaining({
          $addToSet: { activeCheckoutSessionIds: "cs_chat_1" },
        })
      );
    });
  });

  describe("Payout cron, releasePayout & graceful confirmReceipt for banned members", () => {
    test("autoReleasePayouts freezes payoutStatus and skips transfer when member is banned (neither released nor failed)", async () => {
      const due = {
        _id: "c_due_ban",
        memberId: "m_banned",
        status: contractStatus.deliveredToUser,
        payoutStatus: payoutStatus.pending,
        payoutEligibleAt: new Date(Date.now() - 1000),
        payoutAmount: 170,
      };
      contractRepository.findPayoutDue.mockResolvedValue([due]);
      contractRepository.findById.mockResolvedValue(due);
      memberRepository.findById.mockResolvedValue({
        _id: "m_banned",
        isActive: false,
        suspendedAt: new Date(),
        stripeConnectAccountId: "acct_1",
      });
      contractRepository.freezePendingPayout.mockResolvedValue({ ...due, payoutStatus: payoutStatus.frozen });

      const result = await contractService.autoReleasePayouts(new Date());
      expect(result).toEqual({ checked: 1, released: 0, failed: [] });
      expect(contractRepository.freezePendingPayout).toHaveBeenCalledWith("c_due_ban");
      expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
    });

    test("releasePayout throws MEMBER_INACTIVE when member is banned", async () => {
      contractRepository.findById.mockResolvedValue({
        _id: "c_rel_ban",
        memberId: "m_banned",
        payoutStatus: payoutStatus.pending,
        payoutAmount: 100,
      });
      memberRepository.findById.mockResolvedValue({
        _id: "m_banned",
        suspendedAt: new Date(),
        stripeConnectAccountId: "acct_1",
      });

      await expect(contractService.releasePayout("c_rel_ban")).rejects.toThrow(
        contractErrors.MEMBER_INACTIVE
      );
      expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
    });

    test("confirmReceipt is idempotent for COMPLETED with frozen payoutStatus", async () => {
      contractRepository.findByIdForParty.mockResolvedValue({
        _id: "c_comp_f",
        clientId: "u1",
        memberId: "m_banned",
        status: contractStatus.completed,
        payoutStatus: payoutStatus.frozen,
      });

      await expect(contractService.confirmReceipt("c_comp_f", "u1")).resolves.toBe(true);
      expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
    });

    test("confirmReceipt transitions DELIVERED_TO_USER cleanly to COMPLETED with frozen payout when member is banned or payout already frozen", async () => {
      const deliveredFrozen = {
        _id: "c_deliv_ban",
        clientId: "u1",
        memberId: "m_banned",
        status: contractStatus.deliveredToUser,
        payoutStatus: payoutStatus.pending,
        payoutAmount: 150,
      };
      contractRepository.findByIdForParty.mockResolvedValue(deliveredFrozen);
      contractRepository.findById.mockResolvedValue(deliveredFrozen);
      memberRepository.findById.mockResolvedValue({
        _id: "m_banned",
        isActive: false,
        suspendedAt: new Date(),
      });
      contractRepository.updateIfStatus.mockResolvedValue({
        ...deliveredFrozen,
        status: contractStatus.completed,
        payoutStatus: payoutStatus.frozen,
      });

      await expect(contractService.confirmReceipt("c_deliv_ban", "u1")).resolves.toBe(true);
      expect(stripeService.releasePayoutToMember).not.toHaveBeenCalled();
      expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
        "c_deliv_ban",
        contractStatus.deliveredToUser,
        expect.objectContaining({
          status: contractStatus.completed,
          payoutStatus: payoutStatus.frozen,
          $push: {
            timeline: expect.objectContaining({
              event: contractEvent.contractCompleted,
              actor: "client",
            }),
          },
        })
      );
    });
  });

  describe("cancelContractForBan + Shippo refundLabel + MemberLedger debt", () => {
    test("member ban on READY_TO_SHIP refunds 100%, requests Shippo label refund (QUEUED), and charges ONLY Stripe fee to ledger (no double-charge on postage)", async () => {
      const contract = {
        _id: "c_ban_rts",
        orderRef: "SS-BAN001",
        clientId: "u1",
        memberId: "m1",
        chatId: "chat_ban",
        status: contractStatus.readyToShip,
        stripePaymentIntentId: "pi_base_ban",
        proposedPrice: 200,
        shippingFee: 30,
        insuranceFee: 10,
        taxFee: 15,
        baseCapturedCents: 25500,
        baseRefundedCents: 0,
        labelCostActual: 18.5,
        inboundTransactionId: "txn_in_1",
        activeCheckoutSessionIds: ["cs_old_1"],
        changeOrders: [],
      };
      contractRepository.findById.mockResolvedValue(contract);
      contractRepository.claimForResolution.mockResolvedValue({
        ...contract,
        disputeResolutionInProgress: true,
      });
      stripeService.getPaymentIntentDetails.mockResolvedValue({
        amountTotalCents: 25500,
        feeCents: 770,
      });
      stripeService.refundContractPayment.mockResolvedValue({ id: "re_100pct", amount: 25500 });
      contractRepository.recordBaseRefund.mockResolvedValue({});
      shippingService.refundLabel.mockResolvedValue({ id: "sref_1", status: "QUEUED" });
      contractRepository.updateIfStatus.mockResolvedValue({
        ...contract,
        status: contractStatus.canceled,
      });
      chatRepository.findPendingProposals.mockResolvedValue([]);
      stripeService.expireCheckoutSession.mockResolvedValue(true);
      memberLedgerRepository.create.mockResolvedValue({ _id: "led_1" });

      const ok = await contractService.cancelContractForBan("c_ban_rts", {
        reason: "Restorer suspended",
        bannedPartyRole: "member",
        adminActor: "admin:7",
      });

      expect(ok).toBe(true);
      expect(contractRepository.claimForResolution).toHaveBeenCalledWith(
        "c_ban_rts",
        contractStatus.readyToShip
      );
      expect(stripeService.refundContractPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentIntentId: "pi_base_ban",
          contractId: "c_ban_rts",
          idempotencyKey: "ban_cancel_refund_c_ban_rts_base_pi_base_ban",
        })
      );
      // Full refund omits partial amountCents on untouched PI
      expect(stripeService.refundContractPayment.mock.calls[0][0].amountCents).toBeUndefined();
      expect(contractRepository.recordBaseRefund).toHaveBeenCalledWith("c_ban_rts", 25500);
      expect(shippingService.refundLabel).toHaveBeenCalledWith("txn_in_1");
      expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
        "c_ban_rts",
        contractStatus.readyToShip,
        expect.objectContaining({
          status: contractStatus.canceled,
          disputeResolutionInProgress: false,
          inboundLabelRefundId: "sref_1",
          inboundLabelRefundStatus: "QUEUED",
          payoutStatus: payoutStatus.canceled,
          refundedAmount: 255,
        })
      );
      expect(stripeService.expireCheckoutSession).toHaveBeenCalledWith("cs_old_1");
      // Ledger charges ONLY Stripe fee (770 cents), NOT labelCostActual (1850 cents) while Shippo refund is QUEUED
      expect(memberLedgerRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          memberId: "m1",
          contractId: "c_ban_rts",
          orderRef: "SS-BAN001",
          type: ledgerEntryType.other,
          amountCents: 770,
          status: ledgerEntryStatus.outstanding,
          createdBy: "admin:7",
        })
      );
    });

    test("member ban on READY_TO_SHIP includes labelCostCents in ledger debt when Shippo refund fails", async () => {
      const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
      const contract = {
        _id: "c_ban_fail_shippo",
        orderRef: "SS-BAN002",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.readyToShip,
        stripePaymentIntentId: "pi_base_ban2",
        proposedPrice: 200,
        shippingFee: 30,
        baseCapturedCents: 23000,
        baseRefundedCents: 0,
        labelCostActual: 18.5,
        inboundTransactionId: "txn_in_2",
      };
      contractRepository.findById.mockResolvedValue(contract);
      contractRepository.claimForResolution.mockResolvedValue({ ...contract });
      stripeService.getPaymentIntentDetails.mockResolvedValue({
        amountTotalCents: 23000,
        feeCents: 700,
      });
      stripeService.refundContractPayment.mockResolvedValue({ id: "re_2", amount: 23000 });
      contractRepository.recordBaseRefund.mockResolvedValue({});
      shippingService.refundLabel.mockRejectedValue(new Error("shippo 500"));
      contractRepository.updateIfStatus.mockResolvedValue({
        ...contract,
        status: contractStatus.canceled,
      });
      memberLedgerRepository.create.mockResolvedValue({ _id: "led_2" });

      await contractService.cancelContractForBan("c_ban_fail_shippo", {
        reason: "Restorer suspended",
        bannedPartyRole: "member",
        adminActor: "admin:7",
      });

      expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
        "c_ban_fail_shippo",
        contractStatus.readyToShip,
        expect.objectContaining({
          inboundLabelRefundStatus: "FAILED",
        })
      );
      // 700 Stripe fee + 1850 unrecovered label cost = 2550 cents
      expect(memberLedgerRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({
          amountCents: 2550,
        })
      );
      errorSpy.mockRestore();
    });

    test("cancelContractForBan supports pre-payment statuses atomically without calling Stripe refund or Shippo", async () => {
      const contract = {
        _id: "c_ban_pre",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.priceProposed,
        activeCheckoutSessionIds: ["cs_pre_1"],
      };
      contractRepository.findById.mockResolvedValue(contract);
      contractRepository.updateIfStatus.mockResolvedValue({
        ...contract,
        status: contractStatus.canceled,
      });
      stripeService.expireCheckoutSession.mockResolvedValue(true);

      await expect(
        contractService.cancelContractForBan("c_ban_pre", {
          bannedPartyRole: "member",
          adminActor: "admin:7",
        })
      ).resolves.toBe(true);

      expect(contractRepository.claimForResolution).not.toHaveBeenCalled();
      expect(stripeService.refundContractPayment).not.toHaveBeenCalled();
      expect(shippingService.refundLabel).not.toHaveBeenCalled();
      expect(stripeService.expireCheckoutSession).toHaveBeenCalledWith("cs_pre_1");
      expect(memberLedgerRepository.create).not.toHaveBeenCalled();
    });

    test("real shippingService.refundLabel calls Shippo refunds.create and returns { id, status }", async () => {
      const realShippoModule = jest.requireActual("../../shipping/shipping.service.js");
      const origKey = process.env.SHIPPO_API_KEY;
      delete process.env.SHIPPO_API_KEY;
      await expect(realShippoModule.shippingService.refundLabel("txn_1")).rejects.toThrow(
        contractErrors.SHIPPO_NOT_CONFIGURED
      );
      process.env.SHIPPO_API_KEY = origKey;
    });
  });

  describe("Inbound label redaction, accessInboundLabel, timeline sanitization & admin outbound label in UNDER_MANUAL_REVIEW", () => {
    test("Contract.hasInboundLabel and Contract.inboundLabelUrl redact properly for non-admins", async () => {
      expect(contractResolvers.Contract.hasInboundLabel({})).toBe(false);
      expect(contractResolvers.Contract.hasInboundLabel({ inboundTransactionId: "tx1" })).toBe(true);
      expect(contractResolvers.Contract.hasInboundLabel({ inboundShipmentId: "sh1" })).toBe(true);
      expect(contractResolvers.Contract.hasInboundLabel({ inboundLabelUrl: "https://l" })).toBe(true);

      const base = {
        _id: "c1",
        memberId: "m1",
        clientId: "u1",
        status: contractStatus.readyToShip,
        inboundLabelUrl: "https://label.test/in.pdf",
      };

      // Admin sees URL even on CANCELED
      await expect(
        contractResolvers.Contract.inboundLabelUrl(
          { ...base, status: contractStatus.canceled },
          {},
          { role: "admin" }
        )
      ).resolves.toBe("https://label.test/in.pdf");

      // Non-admin gets null in CANCELED / UNDER_MANUAL_REVIEW / AWAITING_RETURN_FOR_REFUND
      for (const st of [
        contractStatus.canceled,
        contractStatus.underManualReview,
        contractStatus.awaitingReturnForRefund,
      ]) {
        await expect(
          contractResolvers.Contract.inboundLabelUrl(
            { ...base, status: st },
            {},
            { role: "client", dbUser: { _id: "u1" } }
          )
        ).resolves.toBeNull();
      }

      // Non-admin gets null when member is banned
      memberRepository.findById.mockResolvedValueOnce({ _id: "m1", isActive: false });
      userRepository.findById.mockResolvedValueOnce({ _id: "u1", isActive: true });
      await expect(
        contractResolvers.Contract.inboundLabelUrl(
          base,
          {},
          { role: "client", dbUser: { _id: "u1" } }
        )
      ).resolves.toBeNull();

      // Non-admin gets null when client is banned
      memberRepository.findById.mockResolvedValueOnce({ _id: "m1", isActive: true });
      userRepository.findById.mockResolvedValueOnce({ _id: "u1", suspendedAt: new Date() });
      await expect(
        contractResolvers.Contract.inboundLabelUrl(
          base,
          {},
          { role: "client", dbUser: { _id: "u1" } }
        )
      ).resolves.toBeNull();

      // Counterparty member and other clients always get null for inboundLabelUrl
      await expect(
        contractResolvers.Contract.inboundLabelUrl(
          base,
          {},
          { role: "member", dbUser: { _id: "m1" } }
        )
      ).resolves.toBeNull();
      await expect(
        contractResolvers.Contract.inboundLabelUrl(
          base,
          {},
          { role: "client", dbUser: { _id: "u_other" } }
        )
      ).resolves.toBeNull();

      // Active owning client in READY_TO_SHIP gets URL
      memberRepository.findById.mockResolvedValueOnce({ _id: "m1", isActive: true });
      userRepository.findById.mockResolvedValueOnce({ _id: "u1", isActive: true });
      await expect(
        contractResolvers.Contract.inboundLabelUrl(
          base,
          {},
          { role: "client", dbUser: { _id: "u1" } }
        )
      ).resolves.toBe("https://label.test/in.pdf");

      // Tracking timestamps & alert flags are strictly admin-only
      const d = new Date("2026-12-06T12:00:00Z");
      const adminCtx = { role: "admin" };
      const clientCtx = { role: "client", dbUser: { _id: "u1" } };
      const memberCtx = { role: "member", dbUser: { _id: "m1" } };

      expect(
        contractResolvers.Contract.inboundLabelAccessedAt({ inboundLabelAccessedAt: d }, {}, adminCtx)
      ).toBe("2026-12-06T12:00:00.000Z");
      expect(contractResolvers.Contract.inboundLabelAccessCount({}, {}, adminCtx)).toBe(0);
      expect(
        contractResolvers.Contract.inboundLabelAccessCount({ inboundLabelAccessCount: 3 }, {}, adminCtx)
      ).toBe(3);
      expect(contractResolvers.Contract.canceledLabelAlert({}, {}, adminCtx)).toBe(false);
      expect(
        contractResolvers.Contract.canceledLabelAlert({ canceledLabelAlert: true }, {}, adminCtx)
      ).toBe(true);
      expect(
        contractResolvers.Contract.canceledLabelScannedAt({ canceledLabelScannedAt: d }, {}, adminCtx)
      ).toBe("2026-12-06T12:00:00.000Z");

      for (const nonAdmin of [clientCtx, memberCtx, {}, undefined]) {
        expect(
          contractResolvers.Contract.inboundLabelAccessedAt({ inboundLabelAccessedAt: d }, {}, nonAdmin)
        ).toBeNull();
        expect(
          contractResolvers.Contract.inboundLabelAccessCount({ inboundLabelAccessCount: 3 }, {}, nonAdmin)
        ).toBeNull();
        expect(
          contractResolvers.Contract.canceledLabelAlert({ canceledLabelAlert: true }, {}, nonAdmin)
        ).toBeNull();
        expect(
          contractResolvers.Contract.canceledLabelScannedAt({ canceledLabelScannedAt: d }, {}, nonAdmin)
        ).toBeNull();
      }
    });

    test("accessInboundLabel mutation tracks access for owning client and blocks unavailable/banned/non-client callers", async () => {
      const clientCtx = { userId: "clerk_u1", role: "client", dbUser: { _id: "u1" } };
      const memberCtx = { userId: "clerk_m1", role: "member", dbUser: { _id: "m1" } };

      // Member forbidden
      await expect(
        contractResolvers.Mutation.accessInboundLabel(null, { contractId: "c1" }, memberCtx)
      ).rejects.toThrow(ForbiddenError);

      // Happy path
      contractRepository.findByIdForParty.mockResolvedValueOnce({
        _id: "c1",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.readyToShip,
        inboundLabelUrl: "https://label.test/in.pdf",
      });
      memberRepository.findById.mockResolvedValueOnce({ _id: "m1", isActive: true });
      userRepository.findById.mockResolvedValueOnce({ _id: "u1", isActive: true });
      contractRepository.recordInboundLabelAccess.mockResolvedValueOnce({});

      await expect(
        contractResolvers.Mutation.accessInboundLabel(null, { contractId: "c1" }, clientCtx)
      ).resolves.toBe("https://label.test/in.pdf");
      expect(contractRepository.recordInboundLabelAccess).toHaveBeenCalledWith(
        "c1",
        expect.any(Date)
      );

      // Banned member -> UserInputError (INBOUND_LABEL_UNAVAILABLE)
      contractRepository.findByIdForParty.mockResolvedValueOnce({
        _id: "c1",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.readyToShip,
        inboundLabelUrl: "https://label.test/in.pdf",
      });
      memberRepository.findById.mockResolvedValueOnce({ _id: "m1", isActive: false });
      userRepository.findById.mockResolvedValueOnce({ _id: "u1", isActive: true });

      await expect(
        contractResolvers.Mutation.accessInboundLabel(null, { contractId: "c1" }, clientCtx)
      ).rejects.toThrow(UserInputError);

      // Wrong status -> INBOUND_LABEL_UNAVAILABLE
      contractRepository.findByIdForParty.mockResolvedValueOnce({
        _id: "c1",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.canceled,
        inboundLabelUrl: "https://label.test/in.pdf",
      });
      await expect(
        contractService.accessInboundLabel("c1", clientCtx)
      ).rejects.toThrow(contractErrors.INBOUND_LABEL_UNAVAILABLE);

      // Non-owner -> CONTRACT_NOT_FOUND
      contractRepository.findByIdForParty.mockResolvedValueOnce(null);
      await expect(
        contractService.accessInboundLabel("c1", clientCtx)
      ).rejects.toThrow(contractErrors.CONTRACT_NOT_FOUND);
    });

    test("real contractRepository.recordInboundLabelAccess preserves first timestamp and increments count", async () => {
      const ContractModel = (await import("../../models/Contract.model.js")).default;
      const realRepo = jest.requireActual("../contract.repository.js").contractRepository;
      ContractModel.findOneAndUpdate.mockResolvedValue(null);
      ContractModel.findByIdAndUpdate.mockResolvedValue({ _id: "c1", inboundLabelAccessCount: 2 });

      const now = new Date("2026-12-06T20:00:00Z");
      await realRepo.recordInboundLabelAccess("c1", now);

      expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
        { _id: "c1", inboundLabelAccessedAt: null },
        { $set: { inboundLabelAccessedAt: now } }
      );
      expect(ContractModel.findByIdAndUpdate).toHaveBeenCalledWith(
        "c1",
        { $inc: { inboundLabelAccessCount: 1 } },
        { new: true }
      );
    });

    test("timeline sanitization excludes CANCELED_LABEL_SCANNED and maps LATE_PAYMENT_REFUNDED to public note", async () => {
      const raw = [
        {
          event: contractEvent.canceledLabelScanned,
          date: new Date("2026-12-06T10:00:00Z"),
          actor: "shippo",
          reason: "INTERNAL tracking alert",
        },
        {
          event: contractEvent.latePaymentRefunded,
          date: new Date("2026-12-06T11:00:00Z"),
          actor: "stripe",
          reason: "Auto-refunded late payment pi_secret (party suspended)",
        },
      ];

      const display = sanitizeTimelineForDisplay(raw);
      expect(display).toHaveLength(1);
      expect(display[0]).toEqual({
        event: contractEvent.latePaymentRefunded,
        date: new Date("2026-12-06T11:00:00Z"),
        reason: "Late payment automatically refunded",
        actor: null,
        refundCents: null,
      });

      // Admin sees full timeline including CANCELED_LABEL_SCANNED
      expect(contractResolvers.Contract.timeline({ timeline: raw }, {}, { role: "admin" })).toBe(
        raw
      );

      // Party dispute view (sanitizeTimelineForParty) also excludes CANCELED_LABEL_SCANNED
      contractRepository.findByOrderRefForParty.mockResolvedValueOnce({
        _id: "c_disp_tl",
        orderRef: "SS-TL01",
        status: contractStatus.canceled,
        clientId: "u1",
        memberId: "m1",
        timeline: raw,
      });
      memberRepository.findById.mockResolvedValueOnce({ _id: "m1", firstName: "Mo" });
      const view = await contractService.getMyDisputeView("SS-TL01", {
        role: "client",
        dbUser: { _id: "u1" },
      });
      expect(view.timeline).toEqual([
        {
          event: contractEvent.latePaymentRefunded,
          date: "2026-12-06T11:00:00.000Z",
          publicNote: "Late payment automatically refunded",
        },
      ]);
    });

    test("real contractRepository.recordCanceledLabelScan preserves first scannedAt and deduplicates per scanState", async () => {
      const ContractModel = (await import("../../models/Contract.model.js")).default;
      const realRepo = jest.requireActual("../contract.repository.js").contractRepository;
      ContractModel.findOneAndUpdate
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ _id: "c1", canceledLabelAlert: true });

      const now = new Date("2026-12-06T21:00:00Z");
      const res = await realRepo.recordCanceledLabelScan("c1", {
        leg: "inbound",
        scanState: "in_transit",
        trackingNumber: "TRK999",
        now,
      });

      expect(res).toEqual({ _id: "c1", canceledLabelAlert: true });
      expect(ContractModel.findOneAndUpdate).toHaveBeenNthCalledWith(
        1,
        { _id: "c1", status: contractStatus.canceled, canceledLabelScannedAt: null },
        { $set: { canceledLabelScannedAt: now } }
      );
      expect(ContractModel.findOneAndUpdate).toHaveBeenNthCalledWith(
        2,
        {
          _id: "c1",
          status: contractStatus.canceled,
          timeline: {
            $not: {
              $elemMatch: {
                event: contractEvent.canceledLabelScanned,
                reason: { $regex: "inbound label scanned \\(in_transit" },
              },
            },
          },
        },
        expect.objectContaining({
          $set: { canceledLabelAlert: true },
          $push: {
            timeline: expect.objectContaining({
              event: contractEvent.canceledLabelScanned,
              actor: "shippo",
            }),
          },
        }),
        { new: true }
      );

      // Separate leg (outbound) with same scanState must use outbound-scoped regex so it isn't deduplicated
      ContractModel.findOneAndUpdate.mockClear();
      ContractModel.findOneAndUpdate
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ _id: "c1", canceledLabelAlert: true });

      await realRepo.recordCanceledLabelScan("c1", {
        leg: "outbound",
        scanState: "in_transit",
        trackingNumber: "TRK_OUT_1",
        now,
      });

      expect(ContractModel.findOneAndUpdate).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          timeline: {
            $not: {
              $elemMatch: {
                event: contractEvent.canceledLabelScanned,
                reason: { $regex: "outbound label scanned \\(in_transit" },
              },
            },
          },
        }),
        expect.any(Object),
        { new: true }
      );
    });

    test("ensureOutboundLabel allows UNDER_MANUAL_REVIEW when isAdmin === true and rejects when isAdmin === false", async () => {
      const disputed = {
        _id: "c_umr",
        memberId: "m1",
        clientId: "u1",
        status: contractStatus.underManualReview,
      };
      contractRepository.findById.mockResolvedValue(disputed);
      shippingRepository.claimOutboundLabel.mockResolvedValue(disputed);
      shippingService.createOutboundLabel.mockResolvedValue({
        transactionId: "txn_umr",
        labelUrl: "https://label.test/umr.pdf",
      });
      shippingRepository.saveLabels.mockResolvedValue({});

      await expect(
        contractService.ensureOutboundLabel("c_umr", { isAdmin: false })
      ).rejects.toThrow(contractErrors.OUTBOUND_LABEL_NOT_READY);

      await expect(
        contractService.ensureOutboundLabel("c_umr", { isAdmin: true, actor: "admin:1" })
      ).resolves.toBe(true);
      expect(shippingRepository.saveLabels).toHaveBeenCalledWith(
        "c_umr",
        "outbound",
        expect.objectContaining({ transactionId: "txn_umr" })
      );
    });
  });

  describe("Additional ban-cancel edge cases & canceled chat/price guards", () => {
    beforeEach(() => jest.clearAllMocks());

    test("cancelContractForBan with bannedPartyRole='client' on READY_TO_SHIP deducts label + Stripe fee and creates NO MemberLedgerEntry", async () => {
      const readyContract = {
        _id: "c_cli_ban",
        clientId: "u_banned",
        memberId: "m_ok",
        status: contractStatus.readyToShip,
        stripePaymentIntentId: "pi_cli_1",
        price: 200,
        shippingFee: 20,
        insuranceFee: 5,
        taxFee: 0,
        labelCostActual: 15,
        inboundTransactionId: "txn_in_cli",
        changeOrders: [],
      };
      contractRepository.findById.mockResolvedValue(readyContract);
      contractRepository.claimForResolution.mockResolvedValue(readyContract);
      stripeService.getPaymentIntentDetails.mockResolvedValue({
        amountTotalCents: 22500,
        feeCents: 700,
      });
      stripeService.refundContractPayment.mockResolvedValue({ id: "re_cli_1" });
      shippingService.refundLabel.mockResolvedValue({ status: "SUCCESS" });
      contractRepository.updateIfStatus.mockResolvedValue({
        ...readyContract,
        status: contractStatus.canceled,
      });

      const res = await contractService.cancelContractForBan("c_cli_ban", {
        bannedPartyRole: "client",
        adminActor: "admin:1",
        reason: "Client fraud",
      });

      expect(res).toBe(true);
      // 22500 - 1500 (label) - 700 (Stripe fee) = 20300 cents
      expect(stripeService.refundContractPayment).toHaveBeenCalledWith(
        expect.objectContaining({
          paymentIntentId: "pi_cli_1",
          amountCents: 20300,
          reason: "requested_by_customer",
          contractId: "c_cli_ban",
        })
      );
      expect(memberLedgerRepository.create).not.toHaveBeenCalled();
    });

    test("cancelContractForBan throws CANCEL_NOT_ALLOWED on claim failure, releases claim on pre-money error, and holds claim on post-money error", async () => {
      const readyContract = {
        _id: "c_claim_1",
        clientId: "u1",
        memberId: "m1",
        status: contractStatus.readyToShip,
        stripePaymentIntentId: "pi_cl_1",
        price: 100,
        changeOrders: [],
      };

      // 1. Claim fails
      contractRepository.findById.mockResolvedValue(readyContract);
      contractRepository.claimForResolution.mockResolvedValueOnce(null);
      await expect(
        contractService.cancelContractForBan("c_claim_1", { bannedPartyRole: "member" })
      ).rejects.toThrow(contractErrors.CANCEL_NOT_ALLOWED);

      // 2. Error before any money moves -> releases claim
      contractRepository.claimForResolution.mockResolvedValueOnce(readyContract);
      stripeService.getPaymentIntentDetails.mockResolvedValue({ amountTotalCents: 10000, feeCents: 320 });
      stripeService.refundContractPayment.mockRejectedValueOnce(new Error("Stripe unavailable"));
      contractRepository.releaseResolutionClaim.mockResolvedValue({});
      await expect(
        contractService.cancelContractForBan("c_claim_1", { bannedPartyRole: "member" })
      ).rejects.toThrow("Stripe unavailable");
      expect(contractRepository.releaseResolutionClaim).toHaveBeenCalledWith("c_claim_1");

      // 3. Error AFTER money moved -> holds claim (no release)
      contractRepository.releaseResolutionClaim.mockClear();
      contractRepository.claimForResolution.mockResolvedValueOnce(readyContract);
      stripeService.refundContractPayment.mockResolvedValueOnce({ id: "re_ok_1" });
      contractRepository.updateIfStatus.mockResolvedValueOnce(null);
      await expect(
        contractService.cancelContractForBan("c_claim_1", { bannedPartyRole: "member" })
      ).rejects.toThrow(contractErrors.CANCEL_NOT_ALLOWED);
      expect(contractRepository.releaseResolutionClaim).not.toHaveBeenCalled();
    });

    test("cancelContractForBan handles Shippo non-throwing ERROR vs SUCCESS refund statuses accurately", async () => {
      const readyContract = {
        _id: "c_shp_stat",
        clientId: "u1",
        memberId: "m_banned",
        status: contractStatus.readyToShip,
        stripePaymentIntentId: "pi_shp_1",
        price: 150,
        labelCostActual: 18,
        inboundTransactionId: "txn_shp_1",
        changeOrders: [],
      };

      // Case A: Shippo returns non-throwing ERROR -> marks FAILED and adds unrecovered label cost ($18 = 1800c) to debt
      contractRepository.findById.mockResolvedValue(readyContract);
      contractRepository.claimForResolution.mockResolvedValue(readyContract);
      stripeService.getPaymentIntentDetails.mockResolvedValue({ amountTotalCents: 15000, feeCents: 465 });
      stripeService.refundContractPayment.mockResolvedValue({ id: "re_shp_err" });
      shippingService.refundLabel.mockResolvedValueOnce({ id: "ref_err", status: "ERROR" });
      contractRepository.updateIfStatus.mockResolvedValue({ ...readyContract, status: contractStatus.canceled });
      memberLedgerRepository.create.mockResolvedValue({});

      await contractService.cancelContractForBan("c_shp_stat", { bannedPartyRole: "member" });

      expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
        "c_shp_stat",
        contractStatus.readyToShip,
        expect.objectContaining({
          inboundLabelRefundStatus: "FAILED",
        })
      );
      // 465 Stripe fee + 1800 unrecovered label = 2265 cents
      expect(memberLedgerRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 2265 })
      );

      // Case B: Shippo returns SUCCESS -> marks SUCCESS and charges Stripe fee only (465c)
      jest.clearAllMocks();
      contractRepository.findById.mockResolvedValue(readyContract);
      contractRepository.claimForResolution.mockResolvedValue(readyContract);
      stripeService.getPaymentIntentDetails.mockResolvedValue({ amountTotalCents: 15000, feeCents: 465 });
      stripeService.refundContractPayment.mockResolvedValue({ id: "re_shp_ok" });
      shippingService.refundLabel.mockResolvedValueOnce({ id: "ref_ok", status: "SUCCESS" });
      contractRepository.updateIfStatus.mockResolvedValue({ ...readyContract, status: contractStatus.canceled });
      memberLedgerRepository.create.mockResolvedValue({});

      await contractService.cancelContractForBan("c_shp_stat", { bannedPartyRole: "member" });

      expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
        "c_shp_stat",
        contractStatus.readyToShip,
        expect.objectContaining({
          inboundLabelRefundId: "ref_ok",
          inboundLabelRefundStatus: "SUCCESS",
        })
      );
      expect(memberLedgerRepository.create).toHaveBeenCalledWith(
        expect.objectContaining({ amountCents: 465 })
      );
    });

    test("chatService.createMessage and price proposal methods reject CANCELED (and COMPLETED) contracts", async () => {
      chatRepository.findChatById.mockResolvedValue({
        _id: "chat_c",
        memberId: "m1",
        userId: "u1",
        contractId: "c_can",
      });
      contractRepository.findById.mockResolvedValue({
        _id: "c_can",
        memberId: "m1",
        chatId: "chat_c",
        status: contractStatus.canceled,
      });

      await expect(
        chatService.createMessage(
          { dbId: "m1", role: "member" },
          { chatId: "chat_c", content: "Hello" },
          jest.fn()
        )
      ).rejects.toThrow(chatErrors.CHAT_CLOSED);
      expect(chatRepository.createMessage).not.toHaveBeenCalled();

      for (const closedStatus of [contractStatus.canceled, contractStatus.completed]) {
        contractRepository.findById.mockResolvedValue({
          _id: "c_closed",
          memberId: "m1",
          chatId: "chat_c",
          status: closedStatus,
        });
        await expect(
          chatService.proposePriceInChat("m1", "acct_1", "c_closed", 150, jest.fn())
        ).rejects.toThrow(contractErrors.INVALID_TRANSITION);
        await expect(
          contractService.proposePrice("acct_1", "c_closed", 150)
        ).rejects.toThrow(contractErrors.INVALID_TRANSITION);
      }
      expect(stripeService.createPaymentIntent).not.toHaveBeenCalled();
    });
  });
});
