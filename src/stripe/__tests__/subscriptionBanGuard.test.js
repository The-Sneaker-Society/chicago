jest.mock("../../utils/redis/stripeSubscritpitonCache", () => ({ syncStripeDataToKV: jest.fn() }));
jest.mock("../../models/Contract.model", () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
  findByIdAndUpdate: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));
jest.mock("../../models/Messages.Model", () => ({ findOneAndUpdate: jest.fn() }));
jest.mock("../../pubsub", () => ({ default: { publish: jest.fn() }, publish: jest.fn() }));
jest.mock("../config.js", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() } },
}));
jest.mock("../stripe.service", () => ({
  refundContractPayment: jest.fn(),
  cancelMemberSubscriptionImmediately: jest.fn(),
}));
jest.mock("../../members/member.repository.js", () => ({
  memberRepository: { findByStripeCustomerId: jest.fn() },
}));
jest.mock("../../shipping/shipping.service.js", () => ({ shippingService: {} }));
jest.mock("../../shipping/shipping.repository.js", () => ({ shippingRepository: {} }));

import { stripe } from "../config.js";
import { handleStripeWebhook } from "../stripeWebhookHandler.js";
import { cancelMemberSubscriptionImmediately } from "../stripe.service";
import { memberRepository } from "../../members/member.repository.js";
import { syncStripeDataToKV } from "../../utils/redis/stripeSubscritpitonCache";

describe("customer.subscription.created ban guard", () => {
  const originalSecret = process.env.STRIPE_WEBHOOK_SECRET;
  let res;
  let next;
  let warnSpy;

  beforeAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  });
  afterAll(() => {
    process.env.STRIPE_WEBHOOK_SECRET = originalSecret;
  });
  beforeEach(() => {
    jest.resetAllMocks();
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    res = { status: jest.fn().mockReturnThis(), send: jest.fn(), json: jest.fn() };
    next = jest.fn();
    cancelMemberSubscriptionImmediately.mockResolvedValue({});
    syncStripeDataToKV.mockResolvedValue({});
  });
  afterEach(() => warnSpy.mockRestore());

  const dispatch = async (type = "customer.subscription.created", status = "active") => {
    stripe.webhooks.constructEvent.mockReturnValue({
      type,
      data: { object: { id: "sub_1", customer: "cus_1", status } },
    });
    await handleStripeWebhook(
      { headers: { "stripe-signature": "sig" }, rawBody: "{}" },
      res,
      next
    );
  };

  test.each([
    ["isActive === false", { _id: "m1", isActive: false }],
    ["suspendedAt set", { _id: "m1", isActive: true, suspendedAt: new Date() }],
    ["deletedAt set", { _id: "m1", isActive: true, deletedAt: new Date() }],
  ])("banned member (%s): subscription is canceled immediately, never activated", async (_l, member) => {
    memberRepository.findByStripeCustomerId.mockResolvedValue(member);

    await dispatch();

    expect(memberRepository.findByStripeCustomerId).toHaveBeenCalledWith("cus_1");
    expect(cancelMemberSubscriptionImmediately).toHaveBeenCalledWith("cus_1");
    // The normal path (sync active state into KV) must be skipped.
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith({ received: true });
  });

  test("active member: normal KV sync, no cancel", async () => {
    memberRepository.findByStripeCustomerId.mockResolvedValue({ _id: "m1", isActive: true });
    await dispatch();
    expect(cancelMemberSubscriptionImmediately).not.toHaveBeenCalled();
    expect(syncStripeDataToKV).toHaveBeenCalledWith("cus_1");
  });

  test("unknown customer (no member row yet): normal KV sync, no cancel", async () => {
    memberRepository.findByStripeCustomerId.mockResolvedValue(null);
    await dispatch();
    expect(cancelMemberSubscriptionImmediately).not.toHaveBeenCalled();
    expect(syncStripeDataToKV).toHaveBeenCalledWith("cus_1");
  });

  test("customer.subscription.created with incomplete status still triggers ban cancel for banned member", async () => {
    memberRepository.findByStripeCustomerId.mockResolvedValue({ _id: "m1", isActive: false });
    await dispatch("customer.subscription.created", "incomplete");
    expect(cancelMemberSubscriptionImmediately).toHaveBeenCalledWith("cus_1");
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
  });

  test("customer.subscription.updated (active/trialing/incomplete) also enforces ban guard", async () => {
    memberRepository.findByStripeCustomerId.mockResolvedValue({ _id: "m1", isActive: false });
    await dispatch("customer.subscription.updated", "active");
    expect(cancelMemberSubscriptionImmediately).toHaveBeenCalledWith("cus_1");
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
  });

  test("customer.subscription.updated (canceled) and non-subscription events skip ban lookup", async () => {
    await dispatch("customer.subscription.updated", "canceled");
    await dispatch("invoice.paid");
    expect(memberRepository.findByStripeCustomerId).not.toHaveBeenCalled();
    expect(syncStripeDataToKV).toHaveBeenCalledTimes(2);
  });

  test("cancel failure surfaces to Stripe (non-2xx → retry) instead of silently activating", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    memberRepository.findByStripeCustomerId.mockResolvedValue({ _id: "m1", isActive: false });
    cancelMemberSubscriptionImmediately.mockRejectedValue(new Error("stripe down"));
    await dispatch();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: "stripe down" }));
    expect(syncStripeDataToKV).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});
