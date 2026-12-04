jest.mock("../config.js", () => ({
  stripe: {
    refunds: { create: jest.fn() },
  },
}));
jest.mock("../../models/Member.model", () => ({ findByIdAndUpdate: jest.fn() }));
jest.mock("../../config/redis", () => ({ get: jest.fn() }));
jest.mock("../../utils/redis/stripeSubscritpitonCache", () => ({ syncStripeDataToKV: jest.fn() }));

import { stripe } from "../config.js";
import { refundContractPayment, refundAcrossContractPayments } from "../stripe.service.js";
import {
  computeContractCapturedCents,
  getBaseCapturedCents,
} from "../refundAcrossContractPayments.js";

describe("refundContractPayment reason & metadata", () => {
  let errorSpy;
  beforeEach(() => {
    jest.clearAllMocks();
    stripe.refunds.create.mockResolvedValue({ id: "re_1" });
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  it("defaults reason to requested_by_customer and stamps contractId metadata", async () => {
    await refundContractPayment({ paymentIntentId: "pi_1", contractId: { toString: () => "c1" } });
    expect(stripe.refunds.create).toHaveBeenCalledWith(
      { payment_intent: "pi_1", reason: "requested_by_customer", metadata: { contractId: "c1" } },
      expect.objectContaining({ idempotencyKey: expect.any(String) })
    );
  });

  it.each(["requested_by_customer", "duplicate", "fraudulent"])("accepts Stripe reason %s", async (reason) => {
    await refundContractPayment({ paymentIntentId: "pi_1", reason, contractId: "c1" });
    expect(stripe.refunds.create.mock.calls[0][0].reason).toBe(reason);
  });

  it.each(["dispute_resolved_customer", "dispute_inconclusive", "", "other"])(
    "rejects non-enum reason %p before calling Stripe",
    async (reason) => {
      await expect(
        refundContractPayment({ paymentIntentId: "pi_1", reason, contractId: "c1" })
      ).rejects.toThrow(`Invalid Stripe refund reason: ${reason}`);
      expect(stripe.refunds.create).not.toHaveBeenCalled();
    }
  );

  it("merges metadata, drops null/undefined, stringifies and truncates to 500 chars", async () => {
    await refundContractPayment({
      paymentIntentId: "pi_1",
      amountCents: 1234,
      contractId: "c1",
      idempotencyKey: "key-1",
      metadata: {
        disputeOutcome: "dispute_inconclusive",
        adminReason: "x".repeat(900),
        nothing: null,
        missing: undefined,
        count: 42,
      },
    });
    const [params, opts] = stripe.refunds.create.mock.calls[0];
    expect(params.amount).toBe(1234);
    expect(params.metadata).toEqual({
      contractId: "c1",
      disputeOutcome: "dispute_inconclusive",
      adminReason: "x".repeat(500),
      count: "42",
    });
    expect(Object.keys(params.metadata)).not.toContain("nothing");
    expect(Object.keys(params.metadata)).not.toContain("missing");
    expect(opts).toEqual({ idempotencyKey: "key-1" });
  });

  it("omits contractId metadata when no contractId is given", async () => {
    await refundContractPayment({ paymentIntentId: "pi_1", metadata: { a: "b" } });
    expect(stripe.refunds.create.mock.calls[0][0].metadata).toEqual({ a: "b" });
  });
});

describe("refundAcrossContractPayments (LIFO multi-PI)", () => {
  let errorSpy;
  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  const makeMultiPiContract = (overrides = {}) => ({
    _id: "c_multi",
    price: 100,
    shippingFee: 20,
    insuranceFee: 0,
    taxFee: 15, // $10 base tax + $3 CO1 tax + $2 CO2 tax
    stripePaymentIntentId: "pi_base",
    baseRefundedCents: 0,
    changeOrders: [
      {
        _id: "co_older",
        status: "PAID",
        amount: 30,
        taxFee: 3,
        capturedCents: 3300,
        refundedCents: 0,
        stripePaymentIntentId: "pi_co_older",
        respondedAt: new Date("2026-12-01T10:00:00Z"),
      },
      {
        _id: "co_newer",
        status: "PAID",
        amount: 20,
        taxFee: 2,
        capturedCents: 2200,
        refundedCents: 0,
        stripePaymentIntentId: "pi_co_newer",
        respondedAt: new Date("2026-12-02T10:00:00Z"),
      },
      {
        _id: "co_declined",
        status: "DECLINED",
        amount: 50,
        stripePaymentIntentId: "pi_never",
      },
    ],
    ...overrides,
  });

  it("computes legacy baseCapturedCents without double-counting paid CO taxFee", () => {
    const c = makeMultiPiContract();
    // Base = 100 + 20 + 0 + (15 - 3 - 2) = 130 -> 13000c
    expect(getBaseCapturedCents(c)).toBe(13000);
    // Total = 13000 + 3300 + 2200 = 18500c
    expect(computeContractCapturedCents(c)).toBe(18500);
  });

  it("distributes partial refund LIFO across 2 paid COs then base PI with per-PI idempotency keys", async () => {
    stripe.refunds.create
      .mockResolvedValueOnce({ id: "re_1" })
      .mockResolvedValueOnce({ id: "re_2" })
      .mockResolvedValueOnce({ id: "re_3" });
    const persisted = [];

    const result = await refundAcrossContractPayments({
      contract: makeMultiPiContract(),
      amountCents: 7000, // 2200 (newer) + 3300 (older) + 1500 (base)
      idempotencyPrefix: "split_c_multi_7000",
      metadata: { disputeOutcome: "dispute_inconclusive" },
      onPiRefunded: async (target, sliceCents, refund) => {
        persisted.push({ kind: target.kind, pi: target.paymentIntentId, sliceCents, refundId: refund.id });
      },
    });

    expect(result.totalRefundedCents).toBe(7000);
    expect(result.unrefundedCents).toBe(0);
    expect(persisted).toEqual([
      { kind: "change_order", pi: "pi_co_newer", sliceCents: 2200, refundId: "re_1" },
      { kind: "change_order", pi: "pi_co_older", sliceCents: 3300, refundId: "re_2" },
      { kind: "base", pi: "pi_base", sliceCents: 1500, refundId: "re_3" },
    ]);

    expect(stripe.refunds.create.mock.calls[0][1]).toEqual({
      idempotencyKey: "split_c_multi_7000_co_co_newer",
    });
    expect(stripe.refunds.create.mock.calls[1][1]).toEqual({
      idempotencyKey: "split_c_multi_7000_co_co_older",
    });
    expect(stripe.refunds.create.mock.calls[2][1]).toEqual({
      idempotencyKey: "split_c_multi_7000_base_pi_base",
    });
  });

  it("breaks timestamp ties by reverse array index", async () => {
    const sameDate = new Date("2026-12-01T12:00:00Z");
    const c = makeMultiPiContract({
      changeOrders: [
        {
          _id: "co_first",
          status: "PAID",
          amount: 10,
          capturedCents: 1000,
          stripePaymentIntentId: "pi_first",
          respondedAt: sameDate,
        },
        {
          _id: "co_second",
          status: "PAID",
          amount: 10,
          capturedCents: 1000,
          stripePaymentIntentId: "pi_second",
          respondedAt: sameDate,
        },
      ],
    });
    stripe.refunds.create.mockResolvedValue({ id: "re_tie" });

    await refundAcrossContractPayments({
      contract: c,
      amountCents: 1000,
      idempotencyPrefix: "tie",
    });

    expect(stripe.refunds.create).toHaveBeenCalledTimes(1);
    expect(stripe.refunds.create.mock.calls[0][0].payment_intent).toBe("pi_second");
  });

  it("persists prior PI refunds via onPiRefunded immediately before throwing on mid-loop Stripe failure", async () => {
    stripe.refunds.create
      .mockResolvedValueOnce({ id: "re_ok_1" })
      .mockRejectedValueOnce(new Error("stripe transient error"));
    const persisted = [];

    await expect(
      refundAcrossContractPayments({
        contract: makeMultiPiContract(),
        amountCents: 5000,
        idempotencyPrefix: "midfail",
        onPiRefunded: async (target, sliceCents, refund) => {
          persisted.push({ pi: target.paymentIntentId, sliceCents, refundId: refund.id });
        },
      })
    ).rejects.toThrow("stripe transient error");

    expect(persisted).toEqual([
      { pi: "pi_co_newer", sliceCents: 2200, refundId: "re_ok_1" },
    ]);
  });
});
