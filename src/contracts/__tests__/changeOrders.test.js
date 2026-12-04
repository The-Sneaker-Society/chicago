import mongoose from "mongoose";
import { parse } from "graphql";
import { ForbiddenError, UserInputError } from "apollo-server-core";
import { contractService, computeContractPnL } from "../contract.service.js";
import { contractRepository } from "../contract.repository.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import { chatRepository } from "../../chat/chat.repository.js";
import { memberLedgerRepository } from "../../member-ledger/member-ledger.repository.js";
import * as stripeService from "../../stripe/stripe.service.js";
import contractResolvers from "../../resolvers/contracts.js";
import contractTypeDefs from "../../models/schema/types/contract.js";
import chatTypeDefs from "../../models/schema/types/chat.js";
import {
  contractStatus,
  contractEvent,
  contractErrors,
  payoutStatus,
  changeOrderType,
  changeOrderStatus,
  CHANGE_ORDER_MIN_AMOUNT,
  CHANGE_ORDER_ELIGIBLE_STATUSES,
  UNBOXING_MIN_PHOTOS,
} from "../contract.constants.js";

jest.mock("../contract.repository.js");
jest.mock("../../models/Contract.model.js", () => ({
  __esModule: true,
  default: {
    find: jest.fn(),
    findById: jest.fn(),
    findByIdAndUpdate: jest.fn(),
    findOneAndUpdate: jest.fn(),
    aggregate: jest.fn(),
  },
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
    createMessage: jest.fn(),
    updateChatById: jest.fn(),
    updateMessageStatusById: jest.fn(),
    updateMessageStatusByCheckoutSessionId: jest.fn(),
    findMessagesByChatId: jest.fn(),
  },
}));
jest.mock("../../member-ledger/member-ledger.repository.js");
jest.mock("../../stripe/stripe.service.js", () => ({
  createPaymentIntent: jest.fn(),
  createSupplementalCheckoutSession: jest.fn(),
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

const MEMBER_ID = "507f1f77bcf86cd799439011";
const CLIENT_ID = "507f1f77bcf86cd799439022";
const CHAT_ID = "507f1f77bcf86cd799439033";
const CONTRACT_ID = "507f1f77bcf86cd799439044";
const CO_ID_1 = "507f1f77bcf86cd799439055";
const CO_ID_2 = "507f1f77bcf86cd799439066";
const MSG_ID_1 = "507f1f77bcf86cd799439077";

const makeContract = (overrides = {}) => ({
  _id: CONTRACT_ID,
  clientId: CLIENT_ID,
  memberId: MEMBER_ID,
  chatId: CHAT_ID,
  orderRef: "SS-CO0001",
  status: contractStatus.arrivedAtMember,
  payoutStatus: payoutStatus.pending,
  price: 100,
  proposedPrice: 100,
  shippingFee: 20,
  insuranceFee: 5,
  taxFee: 8,
  platformFee: 15,
  payoutAmount: 85,
  stripePaymentIntentId: "pi_base_1",
  baseCapturedCents: 13300,
  baseRefundedCents: 0,
  supplementalServiceTotal: 0,
  unboxingPhotos: ["u1", "u2", "u3"],
  shoeDetails: { brand: "Nike", model: "AJ1" },
  repairDetails: {},
  inboundTracking: {},
  outboundTracking: {},
  changeOrders: [],
  timeline: [],
  ...overrides,
});

const resetAll = () => {
  jest.clearAllMocks();
  memberRepository.findById.mockResolvedValue({
    _id: MEMBER_ID,
    stripeConnectAccountId: "acct_member_1",
    isActive: true,
  });
  userRepository.findById.mockResolvedValue({
    _id: CLIENT_ID,
    email: "buyer@example.com",
    firstName: "Jane",
    lastName: "Doe",
    addressLineOne: "100 Main St",
    city: "Chicago",
    state: "IL",
    zipcode: "60601",
    country: "US",
  });
  stripeService.createSupplementalCheckoutSession.mockResolvedValue({
    url: "https://checkout.stripe.com/c/pay/cs_co_1",
    id: "cs_co_1",
    expiresAt: new Date(Date.now() + 86400000),
  });
  stripeService.expireCheckoutSession.mockResolvedValue({ id: "cs_co_1", status: "expired" });
  stripeService.refundContractPayment.mockResolvedValue({ id: "re_1" });
  stripeService.releasePayoutToMember.mockResolvedValue({ id: "tr_1" });
  contractRepository.pushPendingChangeOrder.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.setChangeOrderMessageId.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.transitionPendingChangeOrder.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.claimForResolution.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.releaseResolutionClaim.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.updateIfStatus.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.updateById.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.recordBaseRefund.mockResolvedValue({ _id: CONTRACT_ID });
  contractRepository.recordChangeOrderRefund.mockResolvedValue({ _id: CONTRACT_ID });
  memberLedgerRepository.findOutstandingByMember.mockResolvedValue([]);
  chatRepository.createMessage.mockImplementation(async (data) => ({
    _id: MSG_ID_1,
    createdAt: new Date("2026-12-01T00:00:00Z"),
    ...data,
  }));
  chatRepository.updateChatById.mockResolvedValue({ _id: CHAT_ID });
  chatRepository.updateMessageStatusById.mockImplementation(async (id, status) => ({
    _id: id,
    chatId: CHAT_ID,
    senderId: MEMBER_ID,
    content: "Change order proposal",
    senderType: "MEMBER",
    type: "CHANGE_ORDER_PROPOSAL",
    metadata: { status, changeOrderId: CO_ID_1 },
    createdAt: new Date("2026-12-01T00:00:00Z"),
  }));
};

describe("Phase 3 — Supplemental Change Orders & Mid-Contract Upsells", () => {
  beforeEach(resetAll);

  describe("Constants & GraphQL Schema Contract", () => {
    test("exports expected change order constants", () => {
      expect(changeOrderType).toEqual({
        scopeExpansion: "SCOPE_EXPANSION",
        upsell: "UPSELL",
      });
      expect(changeOrderStatus).toEqual({
        pending: "PENDING",
        paid: "PAID",
        declined: "DECLINED",
        expired: "EXPIRED",
        canceled: "CANCELED",
        refunded: "REFUNDED",
      });
      expect(CHANGE_ORDER_MIN_AMOUNT).toBe(5);
      expect(CHANGE_ORDER_ELIGIBLE_STATUSES).toEqual([
        contractStatus.arrivedAtMember,
        contractStatus.workInProgress,
      ]);
      expect(contractEvent.changeOrderProposed).toBe("CHANGE_ORDER_PROPOSED");
      expect(contractEvent.changeOrderPaid).toBe("CHANGE_ORDER_PAID");
      expect(contractEvent.changeOrderDeclined).toBe("CHANGE_ORDER_DECLINED");
      expect(contractEvent.changeOrderCanceled).toBe("CHANGE_ORDER_CANCELED");
      expect(contractEvent.changeOrderExpired).toBe("CHANGE_ORDER_EXPIRED");
      expect(contractEvent.changeOrderLatePaymentRefunded).toBe(
        "CHANGE_ORDER_LATE_PAYMENT_REFUNDED"
      );
    });

    test("contractTypeDefs and chatTypeDefs parse cleanly and contain shared contract symbols", () => {
      const contractSdl = contractTypeDefs.loc.source.body;
      const chatSdl = chatTypeDefs.loc.source.body;
      expect(() => parse(contractSdl)).not.toThrow();
      expect(() => parse(chatSdl)).not.toThrow();

      expect(chatSdl).toContain("CHANGE_ORDER_PROPOSAL");
      expect(chatSdl).toContain("changeOrderId: ID");
      expect(chatSdl).toContain("changeOrderType: String");
      expect(chatSdl).toContain("evidencePhotos: [String!]");

      expect(contractSdl).toContain("enum ChangeOrderType");
      expect(contractSdl).toContain("enum ChangeOrderStatus");
      expect(contractSdl).toContain("type ChangeOrder");
      expect(contractSdl).toContain("input ProposeChangeOrderInput");
      expect(contractSdl).toContain("proposeChangeOrder(input: ProposeChangeOrderInput!): ChangeOrder!");
      expect(contractSdl).toContain(
        "declineChangeOrder(contractId: ID!, changeOrderId: ID!, reason: String): Boolean!"
      );
      expect(contractSdl).toContain(
        "cancelChangeOrder(contractId: ID!, changeOrderId: ID!): Boolean!"
      );
    });
  });

  describe("proposeChangeOrder guardrails & happy paths", () => {
    test("creates SCOPE_EXPANSION in ARRIVED_AT_MEMBER with >=3 unboxing photos, >=1 evidence photo, and description; posts chat card & publishes MESSAGE_CREATED", async () => {
      contractRepository.findById.mockResolvedValue(makeContract());
      const publish = jest.fn();

      const co = await contractService.proposeChangeOrder(
        MEMBER_ID,
        {
          contractId: CONTRACT_ID,
          type: changeOrderType.scopeExpansion,
          title: "Midsole reglue",
          description: "Sole separation found during inspection",
          amount: 40,
          evidencePhotos: ["https://cdn/sole-sep.jpg"],
        },
        publish
      );

      expect(co.type).toBe("SCOPE_EXPANSION");
      expect(co.status).toBe("PENDING");
      expect(co.amount).toBe(40);
      expect(co.platformFee).toBe(6);
      expect(co.payoutAmount).toBe(34);
      expect(co.checkoutUrl).toBe("https://checkout.stripe.com/c/pay/cs_co_1");
      expect(co.stripeCheckoutSessionId).toBe("cs_co_1");
      expect(co.messageId).toBe(MSG_ID_1);
      expect(mongoose.Types.ObjectId.isValid(co.id)).toBe(true);

      expect(stripeService.createSupplementalCheckoutSession).toHaveBeenCalledWith(
        expect.objectContaining({
          connectAccountId: "acct_member_1",
          amount: 40,
          contractId: CONTRACT_ID,
          changeOrderId: co.id,
          title: "Midsole reglue",
          orderRef: "SS-CO0001",
          customerEmail: "buyer@example.com",
        })
      );

      expect(contractRepository.pushPendingChangeOrder).toHaveBeenCalledWith(
        CONTRACT_ID,
        CHANGE_ORDER_ELIGIBLE_STATUSES,
        expect.objectContaining({
          type: "SCOPE_EXPANSION",
          status: "PENDING",
          amount: 40,
          platformFee: 6,
          payoutAmount: 34,
        }),
        expect.objectContaining({
          event: contractEvent.changeOrderProposed,
          actor: "member",
        })
      );

      expect(chatRepository.createMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "CHANGE_ORDER_PROPOSAL",
          chatId: CHAT_ID,
          metadata: expect.objectContaining({
            price: 40,
            status: "pending",
            changeOrderId: co.id,
            changeOrderType: "SCOPE_EXPANSION",
            title: "Midsole reglue",
            description: "Sole separation found during inspection",
            evidencePhotos: ["https://cdn/sole-sep.jpg"],
          }),
        })
      );
      expect(contractRepository.setChangeOrderMessageId).toHaveBeenCalledWith(
        CONTRACT_ID,
        expect.anything(),
        MSG_ID_1
      );
      expect(publish).toHaveBeenCalledWith(
        `MESSAGE_CREATED ${CHAT_ID}`,
        expect.objectContaining({
          subscribeToChat: expect.objectContaining({
            id: MSG_ID_1,
            type: "CHANGE_ORDER_PROPOSAL",
          }),
        })
      );
    });

    test("allows UPSELL in WORK_IN_PROGRESS without evidencePhotos or description", async () => {
      contractRepository.findById.mockResolvedValue(
        makeContract({ status: contractStatus.workInProgress, unboxingPhotos: [] })
      );
      const publish = jest.fn();

      const co = await contractService.proposeChangeOrder(
        MEMBER_ID,
        {
          contractId: CONTRACT_ID,
          type: changeOrderType.upsell,
          title: "Waterproof ceramic coating",
          amount: 15,
        },
        publish
      );

      expect(co.type).toBe("UPSELL");
      expect(co.amount).toBe(15);
      expect(co.platformFee).toBe(2.25);
      expect(co.payoutAmount).toBe(12.75);
      expect(co.evidencePhotos).toEqual([]);
    });

    test("auto-creates and links contract chat when contract.chatId is missing", async () => {
      contractRepository.findById.mockResolvedValue(makeContract({ chatId: null }));
      chatRepository.createChat.mockResolvedValue({ _id: CHAT_ID });

      await contractService.proposeChangeOrder(MEMBER_ID, {
        contractId: CONTRACT_ID,
        type: changeOrderType.upsell,
        title: "Fresh laces",
        amount: 10,
      });

      expect(chatRepository.createChat).toHaveBeenCalledWith(
        expect.objectContaining({
          memberId: MEMBER_ID,
          userId: CLIENT_ID,
          contractId: CONTRACT_ID,
        })
      );
      expect(contractRepository.updateById).toHaveBeenCalledWith(
        CONTRACT_ID,
        expect.objectContaining({ chatId: CHAT_ID })
      );
    });

    test("rejects amounts below $5.00 floor with CHANGE_ORDER_TOO_SMALL", async () => {
      contractRepository.findById.mockResolvedValue(makeContract());
      for (const badAmount of [0, -10, 4.99, NaN, Infinity]) {
        await expect(
          contractService.proposeChangeOrder(MEMBER_ID, {
            contractId: CONTRACT_ID,
            type: changeOrderType.upsell,
            title: "Tiny add-on",
            amount: badAmount,
          })
        ).rejects.toThrow(contractErrors.CHANGE_ORDER_TOO_SMALL);
      }
      expect(stripeService.createSupplementalCheckoutSession).not.toHaveBeenCalled();
    });

    test("rejects SCOPE_EXPANSION missing description or evidencePhotos with CHANGE_ORDER_DETAILS_REQUIRED", async () => {
      contractRepository.findById.mockResolvedValue(makeContract());

      await expect(
        contractService.proposeChangeOrder(MEMBER_ID, {
          contractId: CONTRACT_ID,
          type: changeOrderType.scopeExpansion,
          title: "Heel drag repair",
          description: "   ",
          amount: 30,
          evidencePhotos: ["p1"],
        })
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_DETAILS_REQUIRED);

      await expect(
        contractService.proposeChangeOrder(MEMBER_ID, {
          contractId: CONTRACT_ID,
          type: changeOrderType.scopeExpansion,
          title: "Heel drag repair",
          description: "Needs rubber fill",
          amount: 30,
          evidencePhotos: [],
        })
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_DETAILS_REQUIRED);
    });

    test("rejects SCOPE_EXPANSION in ARRIVED_AT_MEMBER with <3 unboxing photos (CHANGE_ORDER_UNBOXING_REQUIRED)", async () => {
      contractRepository.findById.mockResolvedValue(
        makeContract({
          status: contractStatus.arrivedAtMember,
          unboxingPhotos: ["u1", "u2"],
        })
      );

      await expect(
        contractService.proposeChangeOrder(MEMBER_ID, {
          contractId: CONTRACT_ID,
          type: changeOrderType.scopeExpansion,
          title: "Deep midsole crack",
          description: "Found crack under insole",
          amount: 35,
          evidencePhotos: ["ev1"],
        })
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_UNBOXING_REQUIRED);
      expect(UNBOXING_MIN_PHOTOS).toBe(3);
    });

    test("rejects non-custody statuses with CHANGE_ORDER_INVALID_STATE", async () => {
      for (const badStatus of [
        contractStatus.pendingReview,
        contractStatus.readyToShip,
        contractStatus.inboundShipped,
        contractStatus.readyForReturn,
        contractStatus.returnShipped,
        contractStatus.deliveredToUser,
        contractStatus.completed,
        contractStatus.canceled,
        contractStatus.underManualReview,
      ]) {
        contractRepository.findById.mockResolvedValue(makeContract({ status: badStatus }));
        await expect(
          contractService.proposeChangeOrder(MEMBER_ID, {
            contractId: CONTRACT_ID,
            type: changeOrderType.upsell,
            title: "Laces",
            amount: 10,
          })
        ).rejects.toThrow(contractErrors.CHANGE_ORDER_INVALID_STATE);
      }
    });

    test("enforces max 1 live PENDING change order (CHANGE_ORDER_ALREADY_PENDING)", async () => {
      contractRepository.findById.mockResolvedValue(
        makeContract({
          changeOrders: [
            {
              _id: CO_ID_1,
              status: changeOrderStatus.pending,
              title: "Existing pending",
              expiresAt: new Date(Date.now() + 3600 * 1000),
            },
          ],
        })
      );

      await expect(
        contractService.proposeChangeOrder(MEMBER_ID, {
          contractId: CONTRACT_ID,
          type: changeOrderType.upsell,
          title: "Second add-on",
          amount: 15,
        })
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_ALREADY_PENDING);
      expect(stripeService.createSupplementalCheckoutSession).not.toHaveBeenCalled();
    });

    test("auto-expires a stale PENDING change order and allows creating a new one", async () => {
      const publish = jest.fn();
      contractRepository.findById.mockResolvedValue(
        makeContract({
          changeOrders: [
            {
              _id: CO_ID_1,
              status: changeOrderStatus.pending,
              title: "Stale add-on",
              stripeCheckoutSessionId: "cs_stale_1",
              messageId: MSG_ID_1,
              expiresAt: new Date(Date.now() - 60000),
            },
          ],
        })
      );

      const co = await contractService.proposeChangeOrder(
        MEMBER_ID,
        {
          contractId: CONTRACT_ID,
          type: changeOrderType.upsell,
          title: "Fresh add-on",
          amount: 20,
        },
        publish
      );

      expect(contractRepository.transitionPendingChangeOrder).toHaveBeenCalledWith(
        CONTRACT_ID,
        CO_ID_1,
        changeOrderStatus.expired,
        expect.objectContaining({
          timelineEntry: expect.objectContaining({ event: contractEvent.changeOrderExpired }),
        })
      );
      expect(stripeService.expireCheckoutSession).toHaveBeenCalledWith("cs_stale_1");
      expect(chatRepository.updateMessageStatusById).toHaveBeenCalledWith(MSG_ID_1, "expired");
      expect(co.title).toBe("Fresh add-on");
    });

    test("concurrency race: failed atomic push expires orphaned Stripe session and throws CHANGE_ORDER_ALREADY_PENDING", async () => {
      contractRepository.findById.mockResolvedValue(makeContract());
      contractRepository.pushPendingChangeOrder.mockResolvedValue(null);

      await expect(
        contractService.proposeChangeOrder(MEMBER_ID, {
          contractId: CONTRACT_ID,
          type: changeOrderType.upsell,
          title: "Race add-on",
          amount: 20,
        })
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_ALREADY_PENDING);

      expect(stripeService.expireCheckoutSession).toHaveBeenCalledWith("cs_co_1");
      expect(chatRepository.createMessage).not.toHaveBeenCalled();
    });

    test("rejects non-owning member and unconnected Stripe account", async () => {
      contractRepository.findById.mockResolvedValue(makeContract());
      await expect(
        contractService.proposeChangeOrder("other_member", {
          contractId: CONTRACT_ID,
          type: changeOrderType.upsell,
          title: "Laces",
          amount: 10,
        })
      ).rejects.toThrow(contractErrors.UNAUTHORIZED);

      memberRepository.findById.mockResolvedValue({ _id: MEMBER_ID, stripeConnectAccountId: "" });
      await expect(
        contractService.proposeChangeOrder(MEMBER_ID, {
          contractId: CONTRACT_ID,
          type: changeOrderType.upsell,
          title: "Laces",
          amount: 10,
        })
      ).rejects.toThrow(contractErrors.MEMBER_STRIPE_NOT_CONNECTED);
    });
  });

  describe("declineChangeOrder & cancelChangeOrder", () => {
    const withPendingCo = () =>
      makeContract({
        changeOrders: [
          {
            _id: CO_ID_1,
            type: changeOrderType.upsell,
            title: "Waterproofing",
            amount: 20,
            status: changeOrderStatus.pending,
            stripeCheckoutSessionId: "cs_co_1",
            messageId: MSG_ID_1,
          },
        ],
      });

    test("declineChangeOrder transitions PENDING -> DECLINED, expires Stripe session, and publishes MESSAGE_UPDATED", async () => {
      contractRepository.findById.mockResolvedValue(withPendingCo());
      const publish = jest.fn();

      const ok = await contractService.declineChangeOrder(
        CONTRACT_ID,
        CO_ID_1,
        CLIENT_ID,
        "No thanks",
        publish
      );

      expect(ok).toBe(true);
      expect(contractRepository.transitionPendingChangeOrder).toHaveBeenCalledWith(
        CONTRACT_ID,
        CO_ID_1,
        changeOrderStatus.declined,
        expect.objectContaining({
          declineReason: "No thanks",
          timelineEntry: expect.objectContaining({
            event: contractEvent.changeOrderDeclined,
            actor: "client",
            reason: "No thanks",
          }),
        })
      );
      expect(stripeService.expireCheckoutSession).toHaveBeenCalledWith("cs_co_1");
      expect(chatRepository.updateMessageStatusById).toHaveBeenCalledWith(MSG_ID_1, "declined");
      expect(publish).toHaveBeenCalledWith(
        `MESSAGE_UPDATED ${CHAT_ID}`,
        expect.objectContaining({
          messageUpdated: expect.objectContaining({
            metadata: expect.objectContaining({ status: "declined" }),
          }),
        })
      );
    });

    test("cancelChangeOrder transitions PENDING -> CANCELED, expires Stripe session, and publishes MESSAGE_UPDATED", async () => {
      contractRepository.findById.mockResolvedValue(withPendingCo());
      const publish = jest.fn();

      const ok = await contractService.cancelChangeOrder(CONTRACT_ID, CO_ID_1, MEMBER_ID, publish);

      expect(ok).toBe(true);
      expect(contractRepository.transitionPendingChangeOrder).toHaveBeenCalledWith(
        CONTRACT_ID,
        CO_ID_1,
        changeOrderStatus.canceled,
        expect.objectContaining({
          timelineEntry: expect.objectContaining({
            event: contractEvent.changeOrderCanceled,
            actor: "member",
          }),
        })
      );
      expect(stripeService.expireCheckoutSession).toHaveBeenCalledWith("cs_co_1");
      expect(chatRepository.updateMessageStatusById).toHaveBeenCalledWith(MSG_ID_1, "canceled");
      expect(publish).toHaveBeenCalledWith(
        `MESSAGE_UPDATED ${CHAT_ID}`,
        expect.objectContaining({
          messageUpdated: expect.objectContaining({
            metadata: expect.objectContaining({ status: "canceled" }),
          }),
        })
      );
    });

    test("distinguishes UNAUTHORIZED, CHANGE_ORDER_NOT_FOUND, and CHANGE_ORDER_ALREADY_SETTLED", async () => {
      contractRepository.findById.mockResolvedValue(withPendingCo());

      await expect(
        contractService.declineChangeOrder(CONTRACT_ID, CO_ID_1, MEMBER_ID)
      ).rejects.toThrow(contractErrors.UNAUTHORIZED);
      await expect(
        contractService.cancelChangeOrder(CONTRACT_ID, CO_ID_1, CLIENT_ID)
      ).rejects.toThrow(contractErrors.UNAUTHORIZED);

      await expect(
        contractService.declineChangeOrder(CONTRACT_ID, "nonexistent", CLIENT_ID)
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_NOT_FOUND);
      await expect(
        contractService.cancelChangeOrder(CONTRACT_ID, "nonexistent", MEMBER_ID)
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_NOT_FOUND);

      contractRepository.findById.mockResolvedValue(
        makeContract({
          changeOrders: [{ _id: CO_ID_1, status: changeOrderStatus.paid, title: "Paid" }],
        })
      );
      await expect(
        contractService.declineChangeOrder(CONTRACT_ID, CO_ID_1, CLIENT_ID)
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_ALREADY_SETTLED);
      await expect(
        contractService.cancelChangeOrder(CONTRACT_ID, CO_ID_1, MEMBER_ID)
      ).rejects.toThrow(contractErrors.CHANGE_ORDER_ALREADY_SETTLED);
    });
  });

  describe("markWorkComplete, flagContract, and updateContract DENYLIST", () => {
    test("markWorkComplete blocks while a live PENDING change order exists and unblocks when none / expired", async () => {
      const blocked = makeContract({
        status: contractStatus.workInProgress,
        changeOrders: [
          {
            _id: CO_ID_1,
            status: changeOrderStatus.pending,
            title: "Pending upsell",
            expiresAt: new Date(Date.now() + 3600000),
          },
        ],
      });
      contractRepository.findByIdForParty.mockResolvedValue(blocked);

      await expect(contractService.markWorkComplete(CONTRACT_ID, MEMBER_ID)).rejects.toThrow(
        contractErrors.PENDING_CHANGE_ORDER_BLOCKS_COMPLETION
      );

      // Once expired past expiresAt, markWorkComplete auto-expires it and proceeds
      const stale = makeContract({
        status: contractStatus.workInProgress,
        changeOrders: [
          {
            _id: CO_ID_1,
            status: changeOrderStatus.pending,
            title: "Expired upsell",
            stripeCheckoutSessionId: "cs_stale",
            messageId: MSG_ID_1,
            expiresAt: new Date(Date.now() - 1000),
          },
        ],
      });
      contractRepository.findByIdForParty.mockResolvedValue(stale);
      contractRepository.findById.mockResolvedValue(stale);
      contractRepository.updateById.mockResolvedValue({
        ...stale,
        status: contractStatus.readyForReturn,
      });

      const publish = jest.fn();
      await expect(
        contractService.markWorkComplete(CONTRACT_ID, MEMBER_ID, publish)
      ).resolves.toBe(true);
      expect(contractRepository.transitionPendingChangeOrder).toHaveBeenCalledWith(
        CONTRACT_ID,
        CO_ID_1,
        changeOrderStatus.expired,
        expect.anything()
      );
      expect(publish).toHaveBeenCalledWith(`MESSAGE_UPDATED ${CHAT_ID}`, expect.anything());
    });

    test("flagContract auto-cancels pending change orders, expires Stripe session, and updates chat message", async () => {
      const c = makeContract({
        status: contractStatus.workInProgress,
        changeOrders: [
          {
            _id: CO_ID_1,
            status: changeOrderStatus.pending,
            title: "Pending expansion",
            stripeCheckoutSessionId: "cs_flag_1",
            messageId: MSG_ID_1,
          },
        ],
      });
      contractRepository.findByIdForParty.mockResolvedValue(c);
      contractRepository.findById.mockResolvedValue(c);
      contractRepository.updateById.mockResolvedValue({
        ...c,
        status: contractStatus.underManualReview,
      });
      const publish = jest.fn();

      await expect(
        contractService.flagContract(CONTRACT_ID, CLIENT_ID, "Disputing extra scope", publish)
      ).resolves.toBe(true);

      expect(contractRepository.transitionPendingChangeOrder).toHaveBeenCalledWith(
        CONTRACT_ID,
        CO_ID_1,
        changeOrderStatus.canceled,
        expect.objectContaining({
          timelineEntry: expect.objectContaining({
            event: contractEvent.changeOrderCanceled,
            actor: "client",
          }),
        })
      );
      expect(stripeService.expireCheckoutSession).toHaveBeenCalledWith("cs_flag_1");
      expect(chatRepository.updateMessageStatusById).toHaveBeenCalledWith(MSG_ID_1, "canceled");
      expect(publish).toHaveBeenCalledWith(`MESSAGE_UPDATED ${CHAT_ID}`, expect.anything());
    });

    test("flagContract skips expireCheckoutSession and chat update if concurrent payment won the CO transition race", async () => {
      const c = makeContract({
        status: contractStatus.workInProgress,
        chatId: CHAT_ID,
        changeOrders: [
          {
            _id: CO_ID_1,
            status: changeOrderStatus.pending,
            stripeCheckoutSessionId: "cs_race_1",
            messageId: MSG_ID_1,
          },
        ],
      });
      contractRepository.findByIdForParty.mockResolvedValue(c);
      contractRepository.findById.mockResolvedValue(c);
      contractRepository.transitionPendingChangeOrder.mockResolvedValue(null);
      contractRepository.updateById.mockResolvedValue({
        ...c,
        status: contractStatus.underManualReview,
      });
      const publish = jest.fn();

      await expect(
        contractService.flagContract(CONTRACT_ID, CLIENT_ID, "Disputing during race", publish)
      ).resolves.toBe(true);

      expect(stripeService.expireCheckoutSession).not.toHaveBeenCalled();
      expect(chatRepository.updateMessageStatusById).not.toHaveBeenCalled();
      expect(publish).not.toHaveBeenCalled();
    });

    test("updateContract DENYLIST strips changeOrders, supplementalServiceTotal, baseCapturedCents, baseRefundedCents", async () => {
      const doc = makeContract({
        changeOrders: [{ _id: CO_ID_1, status: changeOrderStatus.paid, amount: 40 }],
        supplementalServiceTotal: 40,
        baseCapturedCents: 13300,
        baseRefundedCents: 0,
      });
      contractRepository.findById.mockResolvedValue(doc);
      contractRepository.save.mockResolvedValue(doc);

      await contractService.updateContract(MEMBER_ID, CONTRACT_ID, {
        changeOrders: [],
        supplementalServiceTotal: 9999,
        baseCapturedCents: 1,
        baseRefundedCents: 9999,
        afterFormNotes: "Clean note",
      });

      expect(doc.changeOrders).toHaveLength(1);
      expect(doc.supplementalServiceTotal).toBe(40);
      expect(doc.baseCapturedCents).toBe(13300);
      expect(doc.baseRefundedCents).toBe(0);
      expect(doc.afterFormNotes).toBe("Clean note");
    });
  });

  describe("Multi-PI Dispute Refunds, PnL, Pending Payouts & Party Dispute View", () => {
    const disputedWithTwoCos = () =>
      makeContract({
        status: contractStatus.underManualReview,
        payoutStatus: payoutStatus.frozen,
        price: 100,
        shippingFee: 20,
        insuranceFee: 0,
        taxFee: 14, // $8 base tax + $4 CO1 tax + $2 CO2 tax
        supplementalServiceTotal: 70, // $50 + $20
        platformFee: 25.5,
        payoutAmount: 144.5,
        baseCapturedCents: null, // exercise legacy fallback without double-counting CO tax!
        baseRefundedCents: 0,
        stripePaymentIntentId: "pi_base",
        changeOrders: [
          {
            _id: CO_ID_1,
            type: changeOrderType.scopeExpansion,
            title: "Reglue",
            amount: 50,
            taxFee: 4,
            capturedCents: 5400,
            refundedCents: 0,
            status: changeOrderStatus.paid,
            stripePaymentIntentId: "pi_co_1",
            respondedAt: new Date("2026-12-01T10:00:00Z"),
          },
          {
            _id: CO_ID_2,
            type: changeOrderType.upsell,
            title: "Laces",
            amount: 20,
            taxFee: 2,
            capturedCents: 2200,
            refundedCents: 0,
            status: changeOrderStatus.paid,
            stripePaymentIntentId: "pi_co_2",
            respondedAt: new Date("2026-12-02T10:00:00Z"),
          },
        ],
      });

    test("resolveDisputeInconclusive includes paid COs in captured cap without double-counting CO tax and refunds LIFO", async () => {
      // Base: 100 + 20 + 0 + (14 - 4 - 2) = 128 ($128 = 12800c)
      // CO1: 5400c, CO2: 2200c -> Total captured = 20400c (NOT 21000c!)
      contractRepository.findById.mockResolvedValue(disputedWithTwoCos());

      await expect(
        contractService.resolveDisputeInconclusive(CONTRACT_ID, {
          refundCents: 20401,
          payoutCents: 0,
        })
      ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);

      // Refund 9000c LIFO: CO2 (2200c) -> CO1 (5400c) -> base (1400c)
      stripeService.refundContractPayment
        .mockResolvedValueOnce({ id: "re_co2" })
        .mockResolvedValueOnce({ id: "re_co1" })
        .mockResolvedValueOnce({ id: "re_base" });

      await expect(
        contractService.resolveDisputeInconclusive(CONTRACT_ID, {
          refundCents: 9000,
          payoutCents: 0,
          reason: "Partial multi-PI refund",
        })
      ).resolves.toBe(true);

      expect(stripeService.refundContractPayment).toHaveBeenCalledTimes(3);
      expect(stripeService.refundContractPayment.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          paymentIntentId: "pi_co_2",
          amountCents: 2200,
          idempotencyKey: `dispute_refund_split_${CONTRACT_ID}_9000_co_${CO_ID_2}`,
        })
      );
      expect(stripeService.refundContractPayment.mock.calls[1][0]).toEqual(
        expect.objectContaining({
          paymentIntentId: "pi_co_1",
          amountCents: 5400,
          idempotencyKey: `dispute_refund_split_${CONTRACT_ID}_9000_co_${CO_ID_1}`,
        })
      );
      expect(stripeService.refundContractPayment.mock.calls[2][0]).toEqual(
        expect.objectContaining({
          paymentIntentId: "pi_base",
          amountCents: 1400,
          idempotencyKey: `dispute_refund_split_${CONTRACT_ID}_9000_base_pi_base`,
        })
      );

      expect(contractRepository.recordChangeOrderRefund).toHaveBeenCalledWith(
        CONTRACT_ID,
        CO_ID_2,
        2200,
        "re_co2",
        true
      );
      expect(contractRepository.recordChangeOrderRefund).toHaveBeenCalledWith(
        CONTRACT_ID,
        CO_ID_1,
        5400,
        "re_co1",
        true
      );
      expect(contractRepository.recordBaseRefund).toHaveBeenCalledWith(CONTRACT_ID, 1400);
    });

    test("resolveDisputeForUser refunds all paid COs LIFO then base PI", async () => {
      contractRepository.findById.mockResolvedValue(disputedWithTwoCos());
      stripeService.refundContractPayment
        .mockResolvedValueOnce({ id: "re_co2" })
        .mockResolvedValueOnce({ id: "re_co1" })
        .mockResolvedValueOnce({ id: "re_base" });

      await expect(
        contractService.resolveDisputeForUser(CONTRACT_ID, { reason: "Full refund" })
      ).resolves.toBe(true);

      expect(stripeService.refundContractPayment.mock.calls.map((c) => c[0].paymentIntentId)).toEqual([
        "pi_co_2",
        "pi_co_1",
        "pi_base",
      ]);
      expect(contractRepository.recordChangeOrderRefund).toHaveBeenCalledTimes(2);
      expect(contractRepository.recordBaseRefund).toHaveBeenCalledWith(CONTRACT_ID, 12800);
    });

    test("computeContractPnL includes supplementalServiceTotal and charges $0.30 * paymentCount without double-counting tax/fee/payout", () => {
      const pnl = computeContractPnL({
        price: 100,
        supplementalServiceTotal: 70, // 50 + 20
        shippingFee: 20,
        insuranceFee: 0,
        taxFee: 14, // already includes CO tax
        platformFee: 25.5, // already includes CO platformFee
        payoutAmount: 144.5, // already includes CO payoutAmount
        labelCostActual: 20,
        stripePaymentIntentId: "pi_base",
        changeOrders: [
          { status: changeOrderStatus.paid, amount: 50, taxFee: 4, platformFee: 7.5, payoutAmount: 42.5 },
          { status: changeOrderStatus.paid, amount: 20, taxFee: 2, platformFee: 3, payoutAmount: 17 },
          { status: changeOrderStatus.declined, amount: 30 },
          { status: changeOrderStatus.pending, amount: 15 },
        ],
      });

      // servicePrice = 100 + 70 = 170
      expect(pnl.servicePrice).toBe(170);
      // grossCollected = 170 + 20 + 0 + 14 = 204
      expect(pnl.grossCollected).toBe(204);
      expect(pnl.platformFee).toBe(25.5);
      expect(pnl.payoutAmount).toBe(144.5);
      expect(pnl.salesTaxRemittance).toBe(14);
      // paymentCount = 1 base + 2 paid COs = 3 -> 204 * 0.029 + 0.30 * 3 = 5.916 + 0.90 = 6.816 -> 6.82
      expect(pnl.estimatedStripeFee).toBe(6.82);
    });

    test("findPendingPayoutsByMember sums price/proposedPrice + supplementalServiceTotal into totalGross", async () => {
      const ContractModel = (await import("../../models/Contract.model.js")).default;
      ContractModel.aggregate.mockResolvedValue([
        { _id: null, total: 144.5, count: 1, totalFees: 25.5, totalGross: 170 },
      ]);
      const realRepo = jest.requireActual("../contract.repository.js").contractRepository;

      await realRepo.findPendingPayoutsByMember(MEMBER_ID);
      const pipeline = ContractModel.aggregate.mock.calls[0][0];
      expect(pipeline[1].$group.totalGross).toEqual({
        $sum: {
          $add: [
            { $ifNull: ["$price", { $ifNull: ["$proposedPrice", 0] }] },
            { $ifNull: ["$supplementalServiceTotal", 0] },
          ],
        },
      });
    });

    test("getDisputeDetail exposes changeOrders, supplementalServiceTotal, baseCapturedCents, baseRefundedCents", async () => {
      const c = disputedWithTwoCos();
      contractRepository.findByOrderRef.mockResolvedValue(c);
      chatRepository.findMessagesByChatId.mockResolvedValue([]);

      const detail = await contractService.getDisputeDetail("SS-CO0001");
      expect(detail.changeOrders).toHaveLength(2);
      expect(detail.supplementalServiceTotal).toBe(70);
      expect(detail.baseCapturedCents).toBeNull();
      expect(detail.baseRefundedCents).toBe(0);
    });

    test("getMyDisputeView keeps CHANGE_ORDER_* events visible to parties while still redacting admin actors", async () => {
      const c = makeContract({
        timeline: [
          {
            event: contractEvent.changeOrderProposed,
            date: new Date("2026-12-01T00:00:00Z"),
            actor: "member",
            reason: "Upsell: Waterproofing ($20.00)",
          },
          {
            event: contractEvent.changeOrderPaid,
            date: new Date("2026-12-01T01:00:00Z"),
            actor: "client",
            reason: "Change order paid: Waterproofing ($20.00)",
          },
          {
            event: contractEvent.changeOrderCanceled,
            date: new Date("2026-12-01T02:00:00Z"),
            actor: "admin:staff_1",
            reason: "INTERNAL ADMIN NOTE",
          },
        ],
      });
      contractRepository.findByOrderRefForParty.mockResolvedValue(c);

      const view = await contractService.getMyDisputeView("SS-CO0001", {
        role: "client",
        dbUser: { _id: CLIENT_ID },
      });

      expect(view.timeline).toEqual([
        {
          event: contractEvent.changeOrderProposed,
          date: "2026-12-01T00:00:00.000Z",
          publicNote: "Upsell: Waterproofing ($20.00)",
        },
        {
          event: contractEvent.changeOrderPaid,
          date: "2026-12-01T01:00:00.000Z",
          publicNote: "Change order paid: Waterproofing ($20.00)",
        },
        {
          event: contractEvent.changeOrderCanceled,
          date: "2026-12-01T02:00:00.000Z",
          publicNote: "Change order canceled",
        },
      ]);
      expect(JSON.stringify(view)).not.toContain("INTERNAL ADMIN NOTE");
    });
  });

  describe("Resolvers — auth guards, error mapping, and ChangeOrder field serialization", () => {
    const memberCtx = { role: "member", userId: "m_clerk", dbUser: { _id: MEMBER_ID } };
    const clientCtx = { role: "client", userId: "c_clerk", dbUser: { _id: CLIENT_ID } };

    test("proposeChangeOrder and cancelChangeOrder require member; declineChangeOrder requires client", async () => {
      await expect(
        contractResolvers.Mutation.proposeChangeOrder(null, { input: {} }, clientCtx)
      ).rejects.toThrow(ForbiddenError);
      await expect(
        contractResolvers.Mutation.cancelChangeOrder(
          null,
          { contractId: CONTRACT_ID, changeOrderId: CO_ID_1 },
          clientCtx
        )
      ).rejects.toThrow(ForbiddenError);
      await expect(
        contractResolvers.Mutation.declineChangeOrder(
          null,
          { contractId: CONTRACT_ID, changeOrderId: CO_ID_1 },
          memberCtx
        )
      ).rejects.toThrow(ForbiddenError);
    });

    test("ChangeOrder field resolver formats id, ISO dates, and default arrays", () => {
      const proposedAt = new Date("2026-12-01T10:00:00Z");
      const expiresAt = new Date("2026-12-02T10:00:00Z");
      const co = {
        _id: { toString: () => CO_ID_1 },
        messageId: { toString: () => MSG_ID_1 },
        proposedBy: { toString: () => MEMBER_ID },
        proposedAt,
        expiresAt,
        respondedAt: null,
      };
      expect(contractResolvers.ChangeOrder.id(co)).toBe(CO_ID_1);
      expect(contractResolvers.ChangeOrder.messageId(co)).toBe(MSG_ID_1);
      expect(contractResolvers.ChangeOrder.proposedBy(co)).toBe(MEMBER_ID);
      expect(contractResolvers.ChangeOrder.proposedAt(co)).toBe(proposedAt.toISOString());
      expect(contractResolvers.ChangeOrder.expiresAt(co)).toBe(expiresAt.toISOString());
      expect(contractResolvers.ChangeOrder.respondedAt(co)).toBeNull();
      expect(contractResolvers.ChangeOrder.evidencePhotos(co)).toEqual([]);
      expect(contractResolvers.ChangeOrder.stripeRefundIds(co)).toEqual([]);
    });

    test("markWorkComplete maps PENDING_CHANGE_ORDER_BLOCKS_COMPLETION to UserInputError", async () => {
      contractRepository.findByIdForParty.mockResolvedValue(
        makeContract({
          status: contractStatus.workInProgress,
          changeOrders: [
            {
              _id: CO_ID_1,
              status: changeOrderStatus.pending,
              expiresAt: new Date(Date.now() + 3600000),
            },
          ],
        })
      );

      await expect(
        contractResolvers.Mutation.markWorkComplete(null, { contractId: CONTRACT_ID }, memberCtx)
      ).rejects.toThrow(UserInputError);
    });

    test("resolveDisputeInconclusive, approveReturnForRefund, and completeReturnForRefund cap split by maxRefundableCents when prior refunds exist", async () => {
      // Base $100 captured + CO1 $50 already refunded -> $100 remains in escrow
      const partiallyRefundedContract = makeContract({
        status: contractStatus.underManualReview,
        payoutStatus: payoutStatus.frozen,
        price: 100,
        shippingFee: 0,
        insuranceFee: 0,
        taxFee: 0,
        baseCapturedCents: 10000,
        baseRefundedCents: 0,
        stripePaymentIntentId: "pi_base",
        changeOrders: [
          {
            _id: CO_ID_1,
            type: changeOrderType.upsell,
            title: "Laces",
            amount: 50,
            taxFee: 0,
            capturedCents: 5000,
            refundedCents: 5000,
            status: changeOrderStatus.refunded,
            stripePaymentIntentId: "pi_co_1",
          },
        ],
      });

      contractRepository.findById.mockResolvedValue(partiallyRefundedContract);

      // Total gross = $150, but remaining escrow = $100 (10000 cents).
      // 10000 refund + 5000 payout = 15000 > 10000 remaining -> MUST reject
      await expect(
        contractService.resolveDisputeInconclusive(CONTRACT_ID, {
          refundCents: 10000,
          payoutCents: 5000,
        })
      ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);

      await expect(
        contractService.approveReturnForRefund(CONTRACT_ID, {
          refundCents: 10000,
          payoutCents: 5000,
        })
      ).rejects.toThrow(contractErrors.INVALID_SPLIT_AMOUNT);

      contractRepository.findById.mockResolvedValue({
        ...partiallyRefundedContract,
        status: contractStatus.awaitingReturnForRefund,
        pendingResolution: {
          refundCents: 10000,
          payoutCents: 5000,
          reason: "Legacy over-cap",
        },
      });

      await expect(contractService.completeReturnForRefund(CONTRACT_ID)).rejects.toThrow(
        contractErrors.INVALID_SPLIT_AMOUNT
      );

      // Valid split within remaining $100 (e.g., 6000 refund + 4000 payout = 10000) succeeds
      contractRepository.findById.mockResolvedValue(partiallyRefundedContract);
      await expect(
        contractService.approveReturnForRefund(CONTRACT_ID, {
          refundCents: 6000,
          payoutCents: 4000,
        })
      ).resolves.toBe(true);
    });
  });
});
