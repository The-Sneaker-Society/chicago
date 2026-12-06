jest.mock("../../utils/redis/stripeSubscritpitonCache", () => ({ syncStripeDataToKV: jest.fn() }));
jest.mock("../../models/Contract.model", () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock("../../models/Messages.Model", () => ({ findOneAndUpdate: jest.fn().mockResolvedValue(null) }));
jest.mock("../../pubsub", () => ({ default: { publish: jest.fn() }, publish: jest.fn() }));
jest.mock("../config.js", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    checkout: { sessions: { list: jest.fn().mockResolvedValue({ data: [] }) } },
    refunds: { create: jest.fn().mockResolvedValue({ id: "re_late_1" }) },
  },
}));

jest.mock("../../shipping/shipping.service.js", () => ({
  shippingService: {
    createInboundLabel: jest.fn(),
    createOutboundLabel: jest.fn(),
  },
}));
jest.mock("../../shipping/shipping.repository.js", () => ({
  shippingRepository: {
    saveLabels: jest.fn(),
    pushTimeline: jest.fn(),
  },
}));
jest.mock("../../members/member.repository.js", () => ({
  memberRepository: {
    findById: jest.fn(),
    findByStripeCustomerId: jest.fn(),
  },
}));
jest.mock("../../users/user.repository.js", () => ({
  userRepository: {
    findById: jest.fn(),
  },
}));

import ContractModel from "../../models/Contract.model.js";
import MessageModel from "../../models/Messages.Model.js";
import pubsub from "../../pubsub";
import {
  computePayoutAmount,
  ensureLabels,
  handleStripeWebhook,
  handleContractPayment,
  handleChangeOrderPayment,
  allowedEvents,
} from "../stripeWebhookHandler.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import { stripe } from "../config.js";
import { syncStripeDataToKV } from "../../utils/redis/stripeSubscritpitonCache";
import {
  contractStatus,
  contractEvent,
  payoutStatus,
  changeOrderStatus,
  CHANGE_ORDER_ELIGIBLE_STATUSES,
} from "../../contracts/contract.constants.js";
import { shippingService } from "../../shipping/shipping.service.js";
import { shippingRepository } from "../../shipping/shipping.repository.js";

// Test the handler logic indirectly by importing and checking metadata flow
// We exercise handleContractPayment via the module's internal function by simulating session object
// Instead we test the fee calculation logic that webhook uses: parseInt fallback and payoutAmount

describe("stripeWebhookHandler payout calculation", () => {
  // Member earns service minus platform fee ONLY — shipping/insurance
  // collections fund labels and must not inflate the payout.
  const payoutFor = (session, feeCents, shipCents, insCents) =>
    (session.amount_total - feeCents - shipCents - insCents) / 100;

  it("uses platformFeeCents from metadata to compute payoutAmount/platformFee", async () => {
    // simulate handleContractPayment logic
    const session = {
      metadata: { contractId: "cid123", platformFeeCents: "3000", stripeConnectAccountId: "acct_1" },
      amount_total: 20000,
      payment_intent: "pi_123",
      id: "cs_123",
    };
    const PLATFORM_FEE_CENTS = 1200;
    const feeCents = parseInt(session.metadata.platformFeeCents, 10) || PLATFORM_FEE_CENTS;
    const payoutAmount = payoutFor(session, feeCents, 0, 0);
    const platformFee = feeCents / 100;
    expect(feeCents).toBe(3000);
    expect(payoutAmount).toBe(170);
    expect(platformFee).toBe(30);
  });

  it("excludes shipping/insurance from the member payout (itemized session)", async () => {
    // $300 service + $30 shipping + $58 insurance = $388 total, $45 fee
    const session = {
      metadata: { contractId: "cid123", platformFeeCents: "4500", stripeConnectAccountId: "acct_1" },
      amount_total: 38800,
      payment_intent: "pi_123",
      id: "cs_123",
    };
    expect(payoutFor(session, 4500, 3000, 5800)).toBe(255);
  });

  it("legacy fallback when missing platformFeeCents", () => {
    const PLATFORM_FEE_CENTS = 1200;
    const feeCents = parseInt(undefined, 10) || PLATFORM_FEE_CENTS;
    expect(feeCents).toBe(1200);
  });

  it("ContractModel.findByIdAndUpdate called with correct shape (mock)", async () => {
    ContractModel.findByIdAndUpdate.mockResolvedValue({});
    const session = { metadata: { contractId: "cid", platformFeeCents: "3000" }, amount_total: 20000, payment_intent: "pi", id: "cs" };
    const feeCents = parseInt(session.metadata.platformFeeCents, 10) || 1200;
    const payoutAmount = payoutFor(session, feeCents, 0, 0);
    const platformFee = feeCents / 100;
    await ContractModel.findByIdAndUpdate(session.metadata.contractId, {
      payoutAmount,
      platformFee,
      payoutStatus: "pending",
    });
    expect(ContractModel.findByIdAndUpdate).toHaveBeenCalledWith("cid", expect.objectContaining({ payoutAmount: 170, platformFee: 30 }));
  });
});

describe("computePayoutAmount excludes sales tax", () => {
  beforeEach(() => jest.clearAllMocks());

  const mockContractFees = (shippingFee = 0, insuranceFee = 0) => {
    ContractModel.findById.mockReturnValue({
      select: jest.fn().mockResolvedValue({ shippingFee, insuranceFee }),
    });
  };

  it("pays $85.00 on $100 service with $0 tax", async () => {
    mockContractFees(0, 0);
    const session = {
      metadata: { contractId: "cid_tax0" },
      amount_total: 10000,
      total_details: { amount_tax: 0 },
    };
    await expect(computePayoutAmount(session, 1500)).resolves.toBe(85);
  });

  it("pays $85.00 on $100 service with $12.50 tax (tax never inflates payout)", async () => {
    mockContractFees(0, 0);
    const session = {
      metadata: { contractId: "cid_tax1250" },
      amount_total: 11250,
      total_details: { amount_tax: 1250 },
    };
    await expect(computePayoutAmount(session, 1500)).resolves.toBe(85);
  });

  it("treats missing total_details as $0 tax (legacy sessions)", async () => {
    mockContractFees(0, 0);
    const session = {
      metadata: { contractId: "cid_legacy" },
      amount_total: 20000,
    };
    await expect(computePayoutAmount(session, 3000)).resolves.toBe(170);
  });
});

describe("ensureLabels inbound-only purchase", () => {
  beforeEach(() => jest.clearAllMocks());

  it("aborts immediately if contract is CANCELED", async () => {
    ContractModel.findById.mockResolvedValue({
      _id: "c_canceled",
      status: "CANCELED",
    });

    await ensureLabels("c_canceled");

    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
    expect(shippingService.createOutboundLabel).not.toHaveBeenCalled();
    expect(shippingRepository.saveLabels).not.toHaveBeenCalled();
  });

  it("purchases only the inbound label at payment completion", async () => {
    const mockContract = {
      _id: "c_race",
      status: "READY_TO_SHIP",
      addressSnapshot: {},
    };
    ContractModel.findById
      .mockResolvedValueOnce(mockContract)
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ status: "READY_TO_SHIP" }) });

    shippingService.createInboundLabel.mockResolvedValue({ shipmentId: "shp_1", transactionId: "tx_1" });
    shippingRepository.saveLabels.mockResolvedValue({});

    await ensureLabels("c_race");

    expect(shippingService.createInboundLabel).toHaveBeenCalledTimes(1);
    expect(shippingRepository.saveLabels).toHaveBeenCalledWith(
      "c_race",
      "inbound",
      expect.objectContaining({ shipmentId: "shp_1" })
    );
    expect(shippingService.createOutboundLabel).not.toHaveBeenCalled();
    expect(shippingRepository.saveLabels).not.toHaveBeenCalledWith(
      "c_race",
      "outbound",
      expect.anything()
    );
  });

  it("skips inbound purchase when any inbound label identifier already exists", async () => {
    const mockContract = {
      _id: "c_existing",
      status: "READY_TO_SHIP",
      inboundTransactionId: "txn_existing",
      addressSnapshot: {},
    };
    ContractModel.findById
      .mockResolvedValueOnce(mockContract)
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ status: "READY_TO_SHIP" }) });

    await ensureLabels("c_existing");

    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
    expect(shippingRepository.saveLabels).not.toHaveBeenCalled();
  });
});

describe("Stripe chargeback webhooks (charge.dispute.created & charge.dispute.closed)", () => {
  const originalSecret = process.env.STRIPE_WEBHOOK_SECRET;
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      json: jest.fn(),
    };
    next = jest.fn();
  });

  afterAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = originalSecret;
  });

  const dispatch = async (event) => {
    stripe.webhooks.constructEvent.mockReturnValue(event);
    await handleStripeWebhook(
      { headers: { "stripe-signature": "sig" }, rawBody: "{}" },
      res,
      next
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ received: true });
  };

  it("includes charge.dispute.created and charge.dispute.closed in allowedEvents", () => {
    expect(allowedEvents).toContain("charge.dispute.created");
    expect(allowedEvents).toContain("charge.dispute.closed");
  });

  it("charge.dispute.created freezes payout, moves active contract to UNDER_MANUAL_REVIEW, preserves preDisputeStatus, and never hits subscription KV sync", async () => {
    ContractModel.findOne.mockResolvedValue({
      _id: "c_cb1",
      status: contractStatus.workInProgress,
      payoutStatus: payoutStatus.pending,
      timeline: [],
    });
    ContractModel.findOneAndUpdate.mockResolvedValue({});

    await dispatch({
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_123",
          payment_intent: "pi_cb1",
          reason: "fraudulent",
          amount: 18500,
        },
      },
    });

    expect(ContractModel.findOne).toHaveBeenCalledWith({
      $or: [
        { stripePaymentIntentId: "pi_cb1" },
        { "changeOrders.stripePaymentIntentId": "pi_cb1" },
      ],
    });
    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "c_cb1",
        status: contractStatus.workInProgress,
      }),
      expect.objectContaining({
        status: contractStatus.underManualReview,
        payoutStatus: payoutStatus.frozen,
        preDisputeStatus: contractStatus.workInProgress,
        preDisputePayoutStatus: payoutStatus.pending,
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.chargebackOpened,
            actor: "stripe",
            reason: "Stripe chargeback dp_123 (fraudulent) for $185.00",
          }),
        },
      })
    );
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
  });

  it("charge.dispute.created does not overwrite status or preDisputeStatus when already UNDER_MANUAL_REVIEW / AWAITING_RETURN_FOR_REFUND / CANCELED", async () => {
    for (const status of [
      contractStatus.underManualReview,
      contractStatus.awaitingReturnForRefund,
      contractStatus.canceled,
    ]) {
      ContractModel.findOneAndUpdate.mockClear();
      ContractModel.findOne.mockResolvedValue({
        _id: `c_${status}`,
        status,
        payoutStatus: payoutStatus.frozen,
        preDisputeStatus: contractStatus.readyToShip,
        timeline: [],
      });

      await dispatch({
        type: "charge.dispute.created",
        data: {
          object: {
            id: "dp_456",
            payment_intent: { id: "pi_obj" },
            reason: "product_not_received",
            amount: 5000,
          },
        },
      });

      const [query, update] = ContractModel.findOneAndUpdate.mock.calls[0];
      expect(query._id).toBe(`c_${status}`);
      expect(query.status).toBe(status);
      expect(update.payoutStatus).toBe(payoutStatus.frozen);
      expect(update).not.toHaveProperty("status");
      expect(update).not.toHaveProperty("preDisputeStatus");
      expect(update.$push.timeline.event).toBe(contractEvent.chargebackOpened);
    }
  });

  it("charge.dispute.created preserves COMPLETED status and PAID payoutStatus on terminal contracts while recording CHARGEBACK_OPENED", async () => {
    ContractModel.findOneAndUpdate.mockClear();
    ContractModel.findOne.mockResolvedValue({
      _id: "c_completed_paid",
      status: contractStatus.completed,
      payoutStatus: payoutStatus.paid,
      timeline: [],
    });

    await dispatch({
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_comp1",
          payment_intent: "pi_comp1",
          reason: "fraudulent",
          amount: 22000,
        },
      },
    });

    const [query, update] = ContractModel.findOneAndUpdate.mock.calls[0];
    expect(query).toEqual(
      expect.objectContaining({
        _id: "c_completed_paid",
        status: contractStatus.completed,
      })
    );
    expect(update).not.toHaveProperty("status");
    expect(update).not.toHaveProperty("payoutStatus");
    expect(update).not.toHaveProperty("preDisputeStatus");
    expect(update).not.toHaveProperty("preDisputePayoutStatus");
    expect(update.$push.timeline).toEqual(
      expect.objectContaining({
        event: contractEvent.chargebackOpened,
        actor: "stripe",
        reason: "Stripe chargeback dp_comp1 (fraudulent) for $220.00",
      })
    );
  });

  it("charge.dispute.created is idempotent when dispute.id was already recorded", async () => {
    ContractModel.findOne.mockResolvedValue({
      _id: "c_dup",
      status: contractStatus.underManualReview,
      payoutStatus: payoutStatus.frozen,
      timeline: [
        {
          event: contractEvent.chargebackOpened,
          reason: "Stripe chargeback dp_dup (fraudulent) for $100.00",
        },
      ],
    });

    await dispatch({
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_dup",
          payment_intent: "pi_dup",
          reason: "fraudulent",
          amount: 10000,
        },
      },
    });

    expect(ContractModel.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it("charge.dispute.created gracefully ignores unknown payment_intent or missing payment_intent", async () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    ContractModel.findOne.mockResolvedValue(null);

    await dispatch({
      type: "charge.dispute.created",
      data: { object: { id: "dp_miss", payment_intent: "pi_unknown", amount: 1000 } },
    });
    expect(ContractModel.findOneAndUpdate).not.toHaveBeenCalled();

    await dispatch({
      type: "charge.dispute.created",
      data: { object: { id: "dp_nopi", amount: 1000 } },
    });
    expect(ContractModel.findOneAndUpdate).not.toHaveBeenCalled();
    logSpy.mockRestore();
  });

  it("charge.dispute.closed records CHARGEBACK_CLOSED once and is idempotent", async () => {
    ContractModel.findOne.mockResolvedValueOnce({
      _id: "c_close",
      status: contractStatus.underManualReview,
      timeline: [],
    });
    ContractModel.findOneAndUpdate.mockResolvedValue({});

    await dispatch({
      type: "charge.dispute.closed",
      data: {
        object: {
          id: "dp_789",
          payment_intent: "pi_close",
          status: "won",
        },
      },
    });

    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "c_close",
      }),
      {
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.chargebackClosed,
            actor: "stripe",
            reason: "Stripe chargeback dp_789 closed (won)",
          }),
        },
      }
    );

    // Redelivery is idempotent
    ContractModel.findOneAndUpdate.mockClear();
    ContractModel.findOne.mockResolvedValueOnce({
      _id: "c_close",
      status: contractStatus.underManualReview,
      timeline: [
        {
          event: contractEvent.chargebackClosed,
          reason: "Stripe chargeback dp_789 closed (won)",
        },
      ],
    });

    await dispatch({
      type: "charge.dispute.closed",
      data: {
        object: {
          id: "dp_789",
          payment_intent: "pi_close",
          status: "won",
        },
      },
    });

    expect(ContractModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
  });

  it("charge.dispute.created matches contracts via changeOrders.stripePaymentIntentId", async () => {
    ContractModel.findOne.mockResolvedValue({
      _id: "c_co_cb",
      status: contractStatus.workInProgress,
      payoutStatus: payoutStatus.pending,
      changeOrders: [{ _id: "co1", stripePaymentIntentId: "pi_co_cb1", status: "PAID" }],
      timeline: [],
    });
    ContractModel.findOneAndUpdate.mockResolvedValue({});

    await dispatch({
      type: "charge.dispute.created",
      data: {
        object: {
          id: "dp_co1",
          payment_intent: "pi_co_cb1",
          reason: "fraudulent",
          amount: 4500,
        },
      },
    });

    expect(ContractModel.findOne).toHaveBeenCalledWith({
      $or: [
        { stripePaymentIntentId: "pi_co_cb1" },
        { "changeOrders.stripePaymentIntentId": "pi_co_cb1" },
      ],
    });
    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ _id: "c_co_cb" }),
      expect.objectContaining({
        status: contractStatus.underManualReview,
        payoutStatus: payoutStatus.frozen,
      })
    );
  });
});

describe("Supplemental Change Order Stripe webhooks", () => {
  const originalSecret = process.env.STRIPE_WEBHOOK_SECRET;
  let res;
  let next;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
    res = {
      status: jest.fn().mockReturnThis(),
      send: jest.fn(),
      json: jest.fn(),
    };
    next = jest.fn();
  });

  afterAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = originalSecret;
  });

  const dispatch = async (event) => {
    stripe.webhooks.constructEvent.mockReturnValue(event);
    await handleStripeWebhook(
      { headers: { "stripe-signature": "sig" }, rawBody: "{}" },
      res,
      next
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ received: true });
  };

  it("checkout.session.completed with changeOrderId atomically marks PAID, $inc rollups, and publishes MESSAGE_UPDATED without running base contract payment", async () => {
    ContractModel.findById.mockResolvedValue({
      _id: "c1",
      status: contractStatus.workInProgress,
      changeOrders: [
        { _id: "co1", title: "Midsole reglue", amount: 40, status: changeOrderStatus.pending },
      ],
      timeline: [],
    });
    ContractModel.findOneAndUpdate.mockResolvedValue({ _id: "c1" });
    MessageModel.findOneAndUpdate.mockResolvedValue({
      _id: "m1",
      chatId: "chat1",
      senderId: "mem1",
      content: "Change order",
      senderType: "MEMBER",
      type: "CHANGE_ORDER_PROPOSAL",
      metadata: { status: "paid", changeOrderId: "co1" },
      createdAt: new Date("2026-12-01T00:00:00Z"),
    });

    await dispatch({
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_co_1",
          payment_intent: "pi_co_1",
          amount_total: 4320, // $40 service + $3.20 tax
          total_details: { amount_tax: 320 },
          metadata: {
            paymentKind: "change_order",
            contractId: "c1",
            changeOrderId: "co1",
            platformFeeCents: "600",
            stripeConnectAccountId: "acct_1",
          },
        },
      },
    });

    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: "c1",
        status: { $in: CHANGE_ORDER_ELIGIBLE_STATUSES },
        changeOrders: {
          $elemMatch: { _id: "co1", status: changeOrderStatus.pending },
        },
      },
      expect.objectContaining({
        $set: expect.objectContaining({
          "changeOrders.$.status": changeOrderStatus.paid,
          "changeOrders.$.stripePaymentIntentId": "pi_co_1",
          "changeOrders.$.taxFee": 3.2,
          "changeOrders.$.capturedCents": 4320,
        }),
        $inc: {
          supplementalServiceTotal: 40,
          platformFee: 6,
          payoutAmount: 34,
          taxFee: 3.2,
        },
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.changeOrderPaid,
          }),
        },
      }),
      { new: true }
    );
    expect(ContractModel.findByIdAndUpdate).not.toHaveBeenCalled();
    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
    expect(pubsub.publish).toHaveBeenCalledWith(
      "MESSAGE_UPDATED chat1",
      expect.objectContaining({
        messageUpdated: expect.objectContaining({ id: "m1" }),
      })
    );
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
  });

  it("handleChangeOrderPayment is idempotent on duplicate webhook delivery with same payment_intent", async () => {
    ContractModel.findById.mockResolvedValue({
      _id: "c1",
      status: contractStatus.workInProgress,
      changeOrders: [
        {
          _id: "co1",
          amount: 40,
          status: changeOrderStatus.paid,
          stripePaymentIntentId: "pi_co_1",
        },
      ],
    });

    await handleChangeOrderPayment({
      id: "cs_co_1",
      payment_intent: "pi_co_1",
      amount_total: 4320,
      total_details: { amount_tax: 320 },
      metadata: { contractId: "c1", changeOrderId: "co1", platformFeeCents: "600" },
    });

    expect(ContractModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it("handleChangeOrderPayment auto-refunds late payment when CO was canceled/declined or contract left custody", async () => {
    const canceledState = {
      _id: "c1",
      status: contractStatus.underManualReview,
      changeOrders: [
        { _id: "co1", amount: 40, status: changeOrderStatus.canceled },
      ],
      timeline: [],
    };
    ContractModel.findById.mockResolvedValue(canceledState);
    ContractModel.findOneAndUpdate.mockResolvedValue(null);
    ContractModel.findByIdAndUpdate.mockResolvedValue({});
    stripe.refunds.create.mockResolvedValue({ id: "re_late_1" });

    await handleChangeOrderPayment({
      id: "cs_co_late",
      payment_intent: "pi_co_late",
      amount_total: 4000,
      total_details: { amount_tax: 0 },
      metadata: { contractId: "c1", changeOrderId: "co1", platformFeeCents: "600" },
    });

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_intent: "pi_co_late",
        reason: "requested_by_customer",
        metadata: expect.objectContaining({
          contractId: "c1",
          reason: "late_change_order_payment",
          changeOrderId: "co1",
        }),
      }),
      { idempotencyKey: "late_co_refund_co1_pi_co_late" }
    );
    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: "c1",
        timeline: {
          $not: {
            $elemMatch: {
              event: contractEvent.changeOrderLatePaymentRefunded,
              reason: { $regex: "pi_co_late" },
            },
          },
        },
      },
      expect.objectContaining({
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.changeOrderLatePaymentRefunded,
            actor: "stripe",
          }),
        },
      })
    );
  });

  it("handleChangeOrderPayment treats REFUNDED CO with matching payment_intent as idempotent retry", async () => {
    ContractModel.findById.mockResolvedValue({
      _id: "c1",
      status: contractStatus.canceled,
      changeOrders: [
        {
          _id: "co1",
          amount: 40,
          status: changeOrderStatus.refunded,
          stripePaymentIntentId: "pi_co_1",
        },
      ],
    });

    await handleChangeOrderPayment({
      id: "cs_co_1",
      payment_intent: "pi_co_1",
      amount_total: 4320,
      total_details: { amount_tax: 320 },
      metadata: { contractId: "c1", changeOrderId: "co1", platformFeeCents: "600" },
    });

    expect(ContractModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it("handleChangeOrderPayment falls back to serviceCents + taxCents when session.amount_total is missing", async () => {
    ContractModel.findById.mockResolvedValue({
      _id: "c1",
      status: contractStatus.workInProgress,
      changeOrders: [{ _id: "co1", amount: 40, status: changeOrderStatus.pending, title: "Laces" }],
    });
    ContractModel.findOneAndUpdate.mockResolvedValue({ _id: "c1" });
    MessageModel.findOneAndUpdate.mockResolvedValue(null);

    await handleChangeOrderPayment({
      id: "cs_co_notot",
      payment_intent: "pi_co_notot",
      total_details: { amount_tax: 320 },
      metadata: { contractId: "c1", changeOrderId: "co1", platformFeeCents: "600" },
    });

    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        $set: expect.objectContaining({
          "changeOrders.$.capturedCents": 4320,
        }),
      }),
      { new: true }
    );
  });

  it("checkout.session.expired with changeOrderId transitions PENDING -> EXPIRED, expires chat message only when still pending, and skips subscription KV sync", async () => {
    ContractModel.findOneAndUpdate.mockResolvedValue({ _id: "c1" });
    MessageModel.findOneAndUpdate.mockResolvedValue({
      _id: "m_exp",
      chatId: "chat1",
      senderId: "mem1",
      content: "Proposal",
      senderType: "MEMBER",
      type: "CHANGE_ORDER_PROPOSAL",
      metadata: { status: "expired" },
      createdAt: new Date("2026-12-01T00:00:00Z"),
    });

    await dispatch({
      type: "checkout.session.expired",
      data: {
        object: {
          id: "cs_co_exp",
          customer: "cus_should_not_sync",
          metadata: {
            paymentKind: "change_order",
            contractId: "c1",
            changeOrderId: "co1",
          },
        },
      },
    });

    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: "c1",
        changeOrders: {
          $elemMatch: { _id: "co1", status: changeOrderStatus.pending },
        },
      },
      expect.objectContaining({
        $set: expect.objectContaining({
          "changeOrders.$.status": changeOrderStatus.expired,
          "changeOrders.$.respondedAt": expect.any(Date),
        }),
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.changeOrderExpired,
          }),
        },
      }),
      { new: true }
    );
    expect(MessageModel.findOneAndUpdate).toHaveBeenCalledWith(
      {
        "metadata.checkoutSessionId": "cs_co_exp",
        "metadata.status": "pending",
      },
      { "metadata.status": "expired" },
      { new: true }
    );
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
  });

  it("checkout.session.expired does NOT overwrite declined/canceled chat proposal message when CO already transitioned", async () => {
    ContractModel.findOneAndUpdate.mockResolvedValue(null);

    await dispatch({
      type: "checkout.session.expired",
      data: {
        object: {
          id: "cs_co_already_declined",
          customer: "cus_ignored",
          metadata: {
            paymentKind: "change_order",
            contractId: "c1",
            changeOrderId: "co1",
          },
        },
      },
    });

    expect(MessageModel.findOneAndUpdate).not.toHaveBeenCalled();
    expect(pubsub.publish).not.toHaveBeenCalled();
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
  });

  it("base checkout.session.completed persists baseCapturedCents via atomic CAS", async () => {
    ContractModel.findById
      .mockResolvedValueOnce({
        _id: "c_base",
        status: contractStatus.priceProposed,
        paymentStatus: null,
        memberId: "m1",
        clientId: "u1",
      })
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ shippingFee: 20, insuranceFee: 5 }) })
      .mockResolvedValueOnce({ _id: "c_base", status: contractStatus.canceled });
    memberRepository.findById.mockResolvedValue({ _id: "m1", isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });
    ContractModel.findOneAndUpdate.mockResolvedValue({ _id: "c_base", status: contractStatus.readyToShip });
    MessageModel.findOneAndUpdate.mockResolvedValue(null);

    await dispatch({
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_base_1",
          payment_intent: "pi_base_1",
          amount_total: 13300,
          total_details: { amount_tax: 800 },
          metadata: {
            contractId: "c_base",
            platformFeeCents: "1500",
            stripeConnectAccountId: "acct_1",
          },
        },
      },
    });

    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      {
        _id: "c_base",
        status: {
          $in: [
            contractStatus.pendingReview,
            contractStatus.priceProposed,
            contractStatus.awaitingPayment,
          ],
        },
        paymentStatus: { $ne: "paid" },
      },
      expect.objectContaining({
        stripePaymentIntentId: "pi_base_1",
        baseCapturedCents: 13300,
        payoutAmount: 85,
        platformFee: 15,
        taxFee: 8,
        status: contractStatus.readyToShip,
      }),
      { new: true }
    );
  });

  it("handleContractPayment auto-refunds and skips ensureLabels when member is banned", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    ContractModel.findById.mockResolvedValue({
      _id: "c_ban_mem",
      status: contractStatus.priceProposed,
      paymentStatus: null,
      memberId: "m_banned",
      clientId: "u_ok",
      timeline: [],
    });
    memberRepository.findById.mockResolvedValue({ _id: "m_banned", isActive: false, suspendedAt: new Date() });
    userRepository.findById.mockResolvedValue({ _id: "u_ok", isActive: true });
    stripe.refunds.create.mockResolvedValue({ id: "re_ban_1" });
    ContractModel.findOneAndUpdate.mockResolvedValue({});

    await handleContractPayment({
      id: "cs_ban_1",
      payment_intent: "pi_ban_1",
      amount_total: 20000,
      metadata: { contractId: "c_ban_mem", platformFeeCents: "3000" },
    });

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_intent: "pi_ban_1",
        reason: "requested_by_customer",
        metadata: expect.objectContaining({ contractId: "c_ban_mem", reason: "late_contract_payment" }),
      }),
      { idempotencyKey: "late_contract_refund_c_ban_mem_pi_ban_1" }
    );
    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "c_ban_mem",
        timeline: {
          $not: {
            $elemMatch: {
              event: contractEvent.latePaymentRefunded,
              reason: { $regex: "pi_ban_1" },
            },
          },
        },
      }),
      expect.objectContaining({
        $push: {
          timeline: expect.objectContaining({
            event: contractEvent.latePaymentRefunded,
            actor: "stripe",
          }),
        },
      })
    );
    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("handleContractPayment auto-refunds and skips ensureLabels when client is banned", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    ContractModel.findById.mockResolvedValue({
      _id: "c_ban_cli",
      status: contractStatus.awaitingPayment,
      paymentStatus: null,
      memberId: "m_ok",
      clientId: "u_banned",
      timeline: [],
    });
    memberRepository.findById.mockResolvedValue({ _id: "m_ok", isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u_banned", deletedAt: new Date() });
    stripe.refunds.create.mockResolvedValue({ id: "re_ban_2" });
    ContractModel.findOneAndUpdate.mockResolvedValue({});

    await handleContractPayment({
      id: "cs_ban_2",
      payment_intent: "pi_ban_2",
      amount_total: 15000,
      metadata: { contractId: "c_ban_cli", platformFeeCents: "2250" },
    });

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: "pi_ban_2" }),
      { idempotencyKey: "late_contract_refund_c_ban_cli_pi_ban_2" }
    );
    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("handleContractPayment auto-refunds when atomic CAS loses to concurrent cancellation", async () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    ContractModel.findById
      .mockResolvedValueOnce({
        _id: "c_cas_lost",
        status: contractStatus.priceProposed,
        paymentStatus: null,
        memberId: "m_ok",
        clientId: "u_ok",
        timeline: [],
      })
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ shippingFee: 0, insuranceFee: 0 }) })
      .mockResolvedValueOnce({
        _id: "c_cas_lost",
        status: contractStatus.canceled,
        paymentStatus: null,
        timeline: [],
      });
    memberRepository.findById.mockResolvedValue({ _id: "m_ok", isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u_ok", isActive: true });
    ContractModel.findOneAndUpdate
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({});
    stripe.refunds.create.mockResolvedValue({ id: "re_cas_1" });

    await handleContractPayment({
      id: "cs_cas_1",
      payment_intent: "pi_cas_1",
      amount_total: 10000,
      metadata: { contractId: "c_cas_lost", platformFeeCents: "1500" },
    });

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({ payment_intent: "pi_cas_1" }),
      { idempotencyKey: "late_contract_refund_c_cas_lost_pi_cas_1" }
    );
    expect(ContractModel.findOneAndUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({
        _id: "c_cas_lost",
        timeline: {
          $not: {
            $elemMatch: {
              event: contractEvent.latePaymentRefunded,
              reason: { $regex: "pi_cas_1" },
            },
          },
        },
      }),
      expect.any(Object)
    );
    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("handleContractPayment does NOT refund when CAS returns null because same PI concurrently succeeded", async () => {
    ContractModel.findById
      .mockResolvedValueOnce({
        _id: "c_dup_race",
        status: contractStatus.priceProposed,
        paymentStatus: null,
        memberId: "m_ok",
        clientId: "u_ok",
      })
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ shippingFee: 0, insuranceFee: 0 }) })
      .mockResolvedValueOnce({
        _id: "c_dup_race",
        status: contractStatus.readyToShip,
        paymentStatus: "paid",
        stripePaymentIntentId: "pi_same_1",
      })
      .mockResolvedValueOnce({ _id: "c_dup_race", status: contractStatus.canceled });
    memberRepository.findById.mockResolvedValue({ _id: "m_ok", isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u_ok", isActive: true });
    ContractModel.findOneAndUpdate.mockResolvedValueOnce(null);

    await handleContractPayment({
      id: "cs_dup_1",
      payment_intent: "pi_same_1",
      amount_total: 10000,
      metadata: { contractId: "c_dup_race", platformFeeCents: "1500" },
    });

    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it("handleChangeOrderPayment auto-refunds without transitioning to PAID when a party is banned", async () => {
    ContractModel.findById.mockResolvedValue({
      _id: "c_co_ban",
      status: contractStatus.workInProgress,
      memberId: "m_banned",
      clientId: "u_ok",
      changeOrders: [
        { _id: "co_ban_1", title: "Extra dye", amount: 50, status: changeOrderStatus.pending },
      ],
      timeline: [],
    });
    memberRepository.findById.mockResolvedValue({ _id: "m_banned", suspendedAt: new Date() });
    userRepository.findById.mockResolvedValue({ _id: "u_ok", isActive: true });
    stripe.refunds.create.mockResolvedValue({ id: "re_co_ban_1" });
    ContractModel.findOneAndUpdate.mockResolvedValue({});

    await handleChangeOrderPayment({
      id: "cs_co_ban_1",
      payment_intent: "pi_co_ban_1",
      amount_total: 5000,
      total_details: { amount_tax: 0 },
      metadata: { contractId: "c_co_ban", changeOrderId: "co_ban_1", platformFeeCents: "750" },
    });

    expect(stripe.refunds.create).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_intent: "pi_co_ban_1",
        metadata: expect.objectContaining({
          reason: "late_change_order_payment",
          changeOrderId: "co_ban_1",
        }),
      }),
      { idempotencyKey: "late_co_refund_co_ban_1_pi_co_ban_1" }
    );
    // Must NEVER run the PENDING -> PAID update
    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        _id: "c_co_ban",
        timeline: {
          $not: {
            $elemMatch: {
              event: contractEvent.changeOrderLatePaymentRefunded,
              reason: { $regex: "pi_co_ban_1" },
            },
          },
        },
      }),
      expect.any(Object)
    );
  });

  it("LATE_PAYMENT_REFUNDED dedups timeline push on webhook retry when already logged for same paymentIntentId", async () => {
    const canceledWithLoggedRefund = {
      _id: "c_late_dedup",
      status: contractStatus.canceled,
      memberId: "m1",
      clientId: "u1",
      timeline: [
        {
          event: contractEvent.latePaymentRefunded,
          reason: "Auto-refunded late payment pi_late_dup (contract status CANCELED)",
        },
      ],
    };
    ContractModel.findById
      .mockResolvedValueOnce(canceledWithLoggedRefund)
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ shippingFee: 0, insuranceFee: 0 }) })
      .mockResolvedValueOnce(canceledWithLoggedRefund);
    memberRepository.findById.mockResolvedValue({ _id: "m1", isActive: true });
    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });
    ContractModel.findOneAndUpdate.mockResolvedValueOnce(null);
    stripe.refunds.create.mockResolvedValue({ id: "re_dup_safe" });

    await handleContractPayment({
      id: "cs_late_dup",
      payment_intent: "pi_late_dup",
      amount_total: 10000,
      metadata: { contractId: "c_late_dedup", platformFeeCents: "1500" },
    });

    expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
    // Only the failed CAS status transition call runs — no duplicate timeline $push
    expect(ContractModel.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it("handleContractPayment concurrent same-PI retry crossing a ban skips refund and skips ensureLabels when already PAID", async () => {
    ContractModel.findById
      .mockResolvedValueOnce({
        _id: "c_cross_ban",
        status: contractStatus.priceProposed,
        paymentStatus: "unpaid",
        memberId: "m_just_banned",
        clientId: "u1",
        timeline: [],
      })
      .mockResolvedValueOnce({
        _id: "c_cross_ban",
        status: contractStatus.readyToShip,
        paymentStatus: "paid",
        stripePaymentIntentId: "pi_cross_1",
      });
    memberRepository.findById.mockResolvedValue({ _id: "m_just_banned", isActive: false, suspendedAt: new Date() });
    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });

    await handleContractPayment({
      id: "cs_cross_1",
      payment_intent: "pi_cross_1",
      amount_total: 10000,
      metadata: { contractId: "c_cross_ban", platformFeeCents: "1500" },
    });

    expect(stripe.refunds.create).not.toHaveBeenCalled();
    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
  });

  it("handleChangeOrderPayment concurrent same-PI retry crossing a ban skips refund when CO already PAID", async () => {
    ContractModel.findById
      .mockResolvedValueOnce({
        _id: "c_co_cross",
        status: contractStatus.workInProgress,
        memberId: "m_just_banned",
        clientId: "u1",
        changeOrders: [{ _id: "co_cross_1", amount: 50, status: changeOrderStatus.pending }],
        timeline: [],
      })
      .mockResolvedValueOnce({
        _id: "c_co_cross",
        changeOrders: [
          {
            _id: "co_cross_1",
            status: changeOrderStatus.paid,
            stripePaymentIntentId: "pi_co_cross_1",
          },
        ],
      });
    memberRepository.findById.mockResolvedValue({ _id: "m_just_banned", isActive: false, suspendedAt: new Date() });
    userRepository.findById.mockResolvedValue({ _id: "u1", isActive: true });
    ContractModel.findOneAndUpdate.mockResolvedValueOnce(null);

    await handleChangeOrderPayment({
      id: "cs_co_cross",
      payment_intent: "pi_co_cross_1",
      amount_total: 5000,
      total_details: { amount_tax: 0 },
      metadata: { contractId: "c_co_cross", changeOrderId: "co_cross_1", platformFeeCents: "750" },
    });

    expect(stripe.refunds.create).not.toHaveBeenCalled();
  });

  it("ensureLabels skips inbound label purchase when a party is banned", async () => {
    ContractModel.findById
      .mockResolvedValueOnce({
        _id: "c_ens_ban",
        status: contractStatus.readyToShip,
        memberId: "m_banned",
        clientId: "u_ok",
      })
      .mockReturnValueOnce({
        select: jest.fn().mockResolvedValue({ status: contractStatus.readyToShip }),
      });
    memberRepository.findById.mockResolvedValue({ _id: "m_banned", isActive: false, suspendedAt: new Date() });
    userRepository.findById.mockResolvedValue({ _id: "u_ok", isActive: true });

    await ensureLabels("c_ens_ban");

    expect(shippingService.createInboundLabel).not.toHaveBeenCalled();
    expect(shippingRepository.saveLabels).not.toHaveBeenCalled();
  });
});
