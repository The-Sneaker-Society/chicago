import { sweepContractsOnBan } from "../banContainment.js";
import { contractRepository } from "../../contracts/contract.repository.js";
import { chatRepository } from "../../chat/chat.repository.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import { expireCheckoutSession } from "../../stripe/stripe.service.js";
import { sendEmail } from "../../utils/sendEmail.js";
import {
  contractStatus,
  contractEvent,
  payoutStatus,
  changeOrderStatus,
} from "../../contracts/contract.constants.js";

jest.mock("../../contracts/contract.repository.js", () => ({
  contractRepository: {
    findForParty: jest.fn(),
    updateIfStatus: jest.fn(),
    transitionPendingChangeOrder: jest.fn(),
    freezePendingPayout: jest.fn(),
  },
}));
jest.mock("../../chat/chat.repository.js", () => ({
  chatRepository: {
    findPendingProposals: jest.fn(),
    saveMessage: jest.fn(),
    updateMessageStatusById: jest.fn(),
    updateMessageStatusByCheckoutSessionId: jest.fn(),
  },
}));
jest.mock("../../members/member.repository.js", () => ({
  memberRepository: { findById: jest.fn() },
}));
jest.mock("../../users/user.repository.js", () => ({
  userRepository: { findById: jest.fn() },
}));
jest.mock("../../stripe/stripe.service.js", () => ({
  expireCheckoutSession: jest.fn(),
}));
jest.mock("../../utils/sendEmail.js", () => ({
  sendEmail: jest.fn(),
}));

describe("moderation/banContainment.sweepContractsOnBan", () => {
  let errorSpy;

  beforeEach(() => {
    jest.resetAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    expireCheckoutSession.mockResolvedValue(true);
    sendEmail.mockResolvedValue({ sent: true });
    chatRepository.saveMessage.mockResolvedValue(true);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  test("auto-cancels unpaid contracts atomically, expires all checkout sessions & proposals, publishes MESSAGE_UPDATED, and emails innocent counterparty", async () => {
    const unpaidContract = {
      _id: "c_unpaid",
      orderRef: "SS-UNP111",
      status: contractStatus.priceProposed,
      memberId: "m1",
      clientId: "u1",
      chatId: "chat1",
      activeCheckoutSessionIds: ["cs_itemized", "cs_proposal"],
    };
    const pendingProposal = {
      _id: "msg1",
      chatId: "chat1",
      senderId: "m1",
      content: "Price proposal: $150",
      senderType: "MEMBER",
      type: "PRICE_PROPOSAL",
      metadata: { status: "pending", checkoutSessionId: "cs_proposal" },
      createdAt: new Date("2026-12-01T00:00:00Z"),
    };

    contractRepository.findForParty.mockResolvedValue([unpaidContract]);
    contractRepository.updateIfStatus.mockResolvedValue({
      ...unpaidContract,
      status: contractStatus.canceled,
    });
    chatRepository.findPendingProposals.mockResolvedValue([pendingProposal]);
    userRepository.findById.mockResolvedValue({
      _id: "u1",
      email: "client@example.com",
      firstName: "Jordan",
    });

    const publish = jest.fn();
    const res = await sweepContractsOnBan({
      partyId: "m1",
      partyRole: "member",
      adminActor: "admin:1",
      publish,
    });

    expect(res.canceledContracts).toEqual(["c_unpaid"]);
    expect(contractRepository.updateIfStatus).toHaveBeenCalledWith(
      "c_unpaid",
      contractStatus.priceProposed,
      expect.objectContaining({
        status: contractStatus.canceled,
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.contractCanceled,
            actor: "admin:1",
            reason: "Auto-canceled due to account suspension",
          }),
        },
      })
    );
    // Deduplicated across activeCheckoutSessionIds + pendingProposals
    expect(expireCheckoutSession).toHaveBeenCalledTimes(2);
    expect(expireCheckoutSession).toHaveBeenCalledWith("cs_itemized");
    expect(expireCheckoutSession).toHaveBeenCalledWith("cs_proposal");
    expect(pendingProposal.metadata.status).toBe("canceled");
    expect(chatRepository.saveMessage).toHaveBeenCalledWith(pendingProposal);
    expect(publish).toHaveBeenCalledWith(
      "MESSAGE_UPDATED chat1",
      expect.objectContaining({
        messageUpdated: expect.objectContaining({ id: "msg1" }),
      })
    );
    expect(sendEmail).toHaveBeenCalledWith(
      expect.any(String),
      "client@example.com",
      expect.objectContaining({ firstName: "Jordan", orderRef: "SS-UNP111" }),
      expect.stringMatching(/order_canceled_neutral\.html$/)
    );
  });

  test("does not expire sessions or email counterparty if atomic CAS loses race", async () => {
    contractRepository.findForParty.mockResolvedValue([
      {
        _id: "c_raced",
        status: contractStatus.awaitingPayment,
        memberId: "m1",
        clientId: "u1",
        chatId: "chat1",
        activeCheckoutSessionIds: ["cs_live"],
      },
    ]);
    contractRepository.updateIfStatus.mockResolvedValue(null);

    const res = await sweepContractsOnBan({
      partyId: "m1",
      partyRole: "member",
      adminActor: "admin:1",
    });

    expect(res.canceledContracts).toEqual([]);
    expect(expireCheckoutSession).not.toHaveBeenCalled();
    expect(chatRepository.findPendingProposals).not.toHaveBeenCalled();
    expect(sendEmail).not.toHaveBeenCalled();
  });

  test("emails member counterparty when a client is banned and stays fail-safe if email throws", async () => {
    contractRepository.findForParty.mockResolvedValue([
      {
        _id: "c_cli_ban",
        orderRef: "SS-CLI222",
        status: contractStatus.pendingReview,
        memberId: "m2",
        clientId: "u_banned",
      },
    ]);
    contractRepository.updateIfStatus.mockResolvedValue({ _id: "c_cli_ban" });
    memberRepository.findById.mockResolvedValue({
      _id: "m2",
      email: "restorer@example.com",
      firstName: "Sam",
    });
    sendEmail.mockRejectedValue(new Error("smtp down"));

    const res = await sweepContractsOnBan({
      partyId: "u_banned",
      partyRole: "client",
      adminActor: "admin:2",
    });

    expect(res.canceledContracts).toEqual(["c_cli_ban"]);
    expect(sendEmail).toHaveBeenCalledWith(
      expect.any(String),
      "restorer@example.com",
      expect.objectContaining({ firstName: "Sam", orderRef: "SS-CLI222" }),
      expect.stringMatching(/order_canceled_neutral\.html$/)
    );
    expect(errorSpy).toHaveBeenCalled();
  });

  test("sweeps PENDING change orders on non-terminal contracts, expires Stripe sessions, and publishes MESSAGE_UPDATED", async () => {
    const wipContract = {
      _id: "c_wip",
      status: contractStatus.workInProgress,
      memberId: "m1",
      clientId: "u1",
      chatId: "chat_wip",
      changeOrders: [
        {
          _id: "co_pending",
          status: changeOrderStatus.pending,
          stripeCheckoutSessionId: "cs_co_1",
          messageId: "msg_co_1",
        },
        {
          _id: "co_paid",
          status: changeOrderStatus.paid,
          stripeCheckoutSessionId: "cs_co_paid",
        },
      ],
    };
    const terminalContract = {
      _id: "c_done",
      status: contractStatus.completed,
      memberId: "m1",
      clientId: "u1",
      changeOrders: [
        { _id: "co_ignored", status: changeOrderStatus.pending, stripeCheckoutSessionId: "cs_ign" },
      ],
    };

    contractRepository.findForParty.mockResolvedValue([wipContract, terminalContract]);
    contractRepository.transitionPendingChangeOrder.mockResolvedValue({ _id: "c_wip" });
    chatRepository.updateMessageStatusById.mockResolvedValue({
      _id: "msg_co_1",
      chatId: "chat_wip",
      senderId: "m1",
      content: "CO",
      senderType: "MEMBER",
      type: "CHANGE_ORDER_PROPOSAL",
      metadata: { status: "canceled" },
      createdAt: new Date("2026-12-01T00:00:00Z"),
    });

    const publish = jest.fn();
    const res = await sweepContractsOnBan({
      partyId: "m1",
      partyRole: "member",
      adminActor: "admin:1",
      publish,
    });

    expect(res.canceledChangeOrders).toEqual(["co_pending"]);
    expect(contractRepository.transitionPendingChangeOrder).toHaveBeenCalledTimes(1);
    expect(contractRepository.transitionPendingChangeOrder).toHaveBeenCalledWith(
      "c_wip",
      "co_pending",
      changeOrderStatus.canceled,
      expect.objectContaining({
        respondedAt: expect.any(Date),
        timelineEntry: expect.objectContaining({
          event: contractEvent.changeOrderCanceled,
          actor: "admin:1",
        }),
      })
    );
    expect(expireCheckoutSession).toHaveBeenCalledWith("cs_co_1");
    expect(chatRepository.updateMessageStatusById).toHaveBeenCalledWith("msg_co_1", "canceled");
    expect(publish).toHaveBeenCalledWith(
      "MESSAGE_UPDATED chat_wip",
      expect.objectContaining({
        messageUpdated: expect.objectContaining({ id: "msg_co_1" }),
      })
    );
  });

  test("freezes DELIVERED_TO_USER pending payouts when member is banned (and skips for client ban or non-pending payouts)", async () => {
    const deliveredPending = {
      _id: "c_deliv_1",
      status: contractStatus.deliveredToUser,
      payoutStatus: payoutStatus.pending,
      memberId: "m1",
      clientId: "u1",
    };
    const deliveredPaid = {
      _id: "c_deliv_paid",
      status: contractStatus.deliveredToUser,
      payoutStatus: payoutStatus.paid,
      memberId: "m1",
      clientId: "u1",
    };

    contractRepository.findForParty.mockResolvedValue([deliveredPending, deliveredPaid]);
    contractRepository.freezePendingPayout.mockResolvedValue({
      ...deliveredPending,
      payoutStatus: payoutStatus.frozen,
    });

    const memberRes = await sweepContractsOnBan({
      partyId: "m1",
      partyRole: "member",
      adminActor: "admin:1",
    });

    expect(memberRes.frozenPayouts).toEqual(["c_deliv_1"]);
    expect(contractRepository.freezePendingPayout).toHaveBeenCalledTimes(1);
    expect(contractRepository.freezePendingPayout).toHaveBeenCalledWith("c_deliv_1");

    // Client ban must NOT freeze member's pending payout
    contractRepository.freezePendingPayout.mockClear();
    const clientRes = await sweepContractsOnBan({
      partyId: "u1",
      partyRole: "client",
      adminActor: "admin:1",
    });
    expect(clientRes.frozenPayouts).toEqual([]);
    expect(contractRepository.freezePendingPayout).not.toHaveBeenCalled();
  });

  test("handles empty or null contracts defensively", async () => {
    contractRepository.findForParty.mockResolvedValue(undefined);
    const res = await sweepContractsOnBan({ partyId: "m1", partyRole: "member" });
    expect(res).toEqual({
      canceledContracts: [],
      canceledChangeOrders: [],
      frozenPayouts: [],
    });
  });

  test("isolates per-contract errors so one failing contract does not abort subsequent containment sweeps", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const failingUnpaid = {
      _id: "c_fail_1",
      status: contractStatus.priceProposed,
      chatId: "chat_boom",
    };
    const healthyDelivered = {
      _id: "c_ok_2",
      status: contractStatus.deliveredToUser,
      payoutStatus: payoutStatus.pending,
      memberId: "m1",
      clientId: "u1",
    };

    contractRepository.findForParty.mockResolvedValue([failingUnpaid, healthyDelivered]);
    contractRepository.updateIfStatus.mockResolvedValue({
      ...failingUnpaid,
      status: contractStatus.canceled,
    });
    chatRepository.findPendingProposals.mockRejectedValueOnce(new Error("DB timeout on chat"));
    contractRepository.freezePendingPayout.mockResolvedValue({
      ...healthyDelivered,
      payoutStatus: payoutStatus.frozen,
    });

    const res = await sweepContractsOnBan({
      partyId: "m1",
      partyRole: "member",
      adminActor: "admin:1",
    });

    expect(res.canceledContracts).toEqual(["c_fail_1"]);
    expect(res.frozenPayouts).toEqual(["c_ok_2"]);
    expect(contractRepository.freezePendingPayout).toHaveBeenCalledWith("c_ok_2");
    errSpy.mockRestore();
  });
});
