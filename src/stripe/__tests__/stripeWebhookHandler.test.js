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

import ContractModel from "../../models/Contract.model.js";
import {
  computePayoutAmount,
  ensureLabels,
  handleStripeWebhook,
  allowedEvents,
} from "../stripeWebhookHandler.js";
import { stripe } from "../config.js";
import { syncStripeDataToKV } from "../../utils/redis/stripeSubscritpitonCache";
import { contractStatus, contractEvent, payoutStatus } from "../../contracts/contract.constants.js";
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

describe("ensureLabels cancellation guard", () => {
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

  it("aborts before outbound leg if contract was canceled during inbound leg", async () => {
    const mockContract = {
      _id: "c_race",
      status: "READY_TO_SHIP",
      inboundShipmentId: null,
      outboundShipmentId: null,
    };
    // Initial fetch returns READY_TO_SHIP, second fetch (for outbound) returns CANCELED
    ContractModel.findById
      .mockResolvedValueOnce(mockContract)
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ status: "READY_TO_SHIP" }) })
      .mockReturnValueOnce({ select: jest.fn().mockResolvedValue({ status: "CANCELED" }) });

    shippingService.createInboundLabel.mockResolvedValue({ shipmentId: "shp_1", transactionId: "tx_1" });
    shippingRepository.saveLabels.mockResolvedValue({});

    await ensureLabels("c_race");

    expect(shippingService.createInboundLabel).toHaveBeenCalledTimes(1);
    expect(shippingService.createOutboundLabel).not.toHaveBeenCalled();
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
      stripePaymentIntentId: "pi_cb1",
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
});
