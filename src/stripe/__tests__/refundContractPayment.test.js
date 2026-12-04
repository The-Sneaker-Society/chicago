jest.mock("../config.js", () => ({
  stripe: {
    refunds: { create: jest.fn() },
  },
}));
jest.mock("../../models/Member.model", () => ({ findByIdAndUpdate: jest.fn() }));
jest.mock("../../config/redis", () => ({ get: jest.fn() }));
jest.mock("../../utils/redis/stripeSubscritpitonCache", () => ({ syncStripeDataToKV: jest.fn() }));

import { stripe } from "../config.js";
import { refundContractPayment } from "../stripe.service.js";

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
