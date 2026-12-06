jest.mock("../config.js", () => ({
  stripe: {
    subscriptions: { list: jest.fn(), cancel: jest.fn() },
  },
}));
jest.mock("../../models/Member.model", () => ({ updateOne: jest.fn(), findByIdAndUpdate: jest.fn() }));
jest.mock("../../config/redis", () => ({ get: jest.fn(), set: jest.fn() }));
jest.mock("../../utils/redis/stripeSubscritpitonCache", () => ({ syncStripeDataToKV: jest.fn() }));

import { stripe } from "../config.js";
import MemberModel from "../../models/Member.model";
import redis from "../../config/redis";
import { syncStripeDataToKV } from "../../utils/redis/stripeSubscritpitonCache";
import {
  cancelMemberSubscriptionImmediately,
  getMemberSubscriptionDetails,
} from "../stripe.service.js";

describe("cancelMemberSubscriptionImmediately", () => {
  let errorSpy;
  beforeEach(() => {
    jest.resetAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    stripe.subscriptions.cancel.mockResolvedValue({});
    MemberModel.updateOne.mockResolvedValue({});
    syncStripeDataToKV.mockResolvedValue({});
  });
  afterEach(() => errorSpy.mockRestore());

  test("lists ALL statuses and cancels every live (including incomplete) subscription immediately", async () => {
    stripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: "sub_active", status: "active" },
        { id: "sub_trial", status: "trialing" },
        { id: "sub_due", status: "past_due" },
        { id: "sub_unpaid", status: "unpaid" },
        { id: "sub_paused", status: "paused" },
        { id: "sub_incomplete", status: "incomplete" },
        { id: "sub_canceled", status: "canceled" },
        { id: "sub_incomplete_exp", status: "incomplete_expired" },
      ],
    });

    const res = await cancelMemberSubscriptionImmediately("cus_1");

    expect(stripe.subscriptions.list).toHaveBeenCalledWith(
      expect.objectContaining({ customer: "cus_1", status: "all" })
    );
    expect(stripe.subscriptions.cancel.mock.calls.map((c) => c[0])).toEqual([
      "sub_active",
      "sub_trial",
      "sub_due",
      "sub_unpaid",
      "sub_paused",
      "sub_incomplete",
    ]);
    expect(res.canceledSubscriptionIds).toHaveLength(6);
    expect(syncStripeDataToKV).toHaveBeenCalledWith("cus_1");
    expect(MemberModel.updateOne).toHaveBeenCalledWith(
      { stripeCustomerId: "cus_1" },
      { $set: { subscriptionStatus: "canceled" } }
    );
  });

  test("is idempotent: with only canceled subscriptions nothing is canceled and never-subscribed inactive members don't drift", async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [{ id: "sub_x", status: "canceled" }] });
    await cancelMemberSubscriptionImmediately("cus_1");
    expect(stripe.subscriptions.cancel).not.toHaveBeenCalled();
    expect(MemberModel.updateOne).toHaveBeenCalledWith(
      { stripeCustomerId: "cus_1", subscriptionStatus: { $ne: "inactive" } },
      { $set: { subscriptionStatus: "canceled" } }
    );
  });

  test("continues canceling remaining subscriptions when one is already canceled in Stripe", async () => {
    stripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: "sub_race", status: "active" },
        { id: "sub_second", status: "trialing" },
      ],
    });
    const alreadyCanceled = Object.assign(new Error("No such subscription"), {
      code: "resource_missing",
    });
    stripe.subscriptions.cancel
      .mockRejectedValueOnce(alreadyCanceled)
      .mockResolvedValueOnce({});

    const res = await cancelMemberSubscriptionImmediately("cus_1");
    expect(res.canceledSubscriptionIds).toEqual(["sub_second"]);
    expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
    expect(syncStripeDataToKV).toHaveBeenCalledWith("cus_1");
  });

  test("continues attempting remaining subscriptions before propagating non-benign Stripe errors", async () => {
    stripe.subscriptions.list.mockResolvedValue({
      data: [
        { id: "sub_err", status: "active" },
        { id: "sub_ok", status: "active" },
      ],
    });
    stripe.subscriptions.cancel
      .mockRejectedValueOnce(new Error("stripe down"))
      .mockResolvedValueOnce({});

    await expect(cancelMemberSubscriptionImmediately("cus_1")).rejects.toThrow("stripe down");
    expect(stripe.subscriptions.cancel).toHaveBeenCalledTimes(2);
    expect(syncStripeDataToKV).toHaveBeenCalledWith("cus_1");
    expect(MemberModel.updateOne).toHaveBeenCalledWith(
      { stripeCustomerId: "cus_1" },
      { $set: { subscriptionStatus: "canceled" } }
    );
  });

  test("KV sync failure is fail-safe and does not skip the Mongo update", async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [{ id: "sub_a", status: "active" }] });
    syncStripeDataToKV.mockRejectedValue(new Error("redis down"));

    await expect(cancelMemberSubscriptionImmediately("cus_1")).resolves.toBeDefined();
    expect(MemberModel.updateOne).toHaveBeenCalledTimes(1);
  });

  test("propagates Stripe cancel errors (caller banAccount logs them) and rejects a missing customer id", async () => {
    stripe.subscriptions.list.mockResolvedValue({ data: [{ id: "sub_a", status: "active" }] });
    stripe.subscriptions.cancel.mockRejectedValue(new Error("stripe down"));
    await expect(cancelMemberSubscriptionImmediately("cus_1")).rejects.toThrow("stripe down");
    await expect(cancelMemberSubscriptionImmediately(undefined)).rejects.toThrow(
      "Missing customer Id"
    );
  });
});

describe("getMemberSubscriptionDetails currentPeriodEnd", () => {
  let errorSpy;
  beforeEach(() => {
    jest.resetAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  test("returns null (not RangeError) when the cached record has no currentPeriodEnd", async () => {
    redis.get.mockResolvedValue(JSON.stringify({ status: "canceled", subscriptionId: "sub_1" }));
    const res = await getMemberSubscriptionDetails("cus_1");
    expect(res.currentPeriodEnd).toBeNull();
    expect(res.status).toBe("canceled");
  });

  test("returns null for a falsy / none KV record", async () => {
    redis.get.mockResolvedValue(JSON.stringify({ status: "none", currentPeriodEnd: 0 }));
    const res = await getMemberSubscriptionDetails("cus_1");
    expect(res.currentPeriodEnd).toBeNull();
  });

  test("still formats a valid period end as ISO", async () => {
    redis.get.mockResolvedValue(JSON.stringify({ status: "active", currentPeriodEnd: 1767225600 }));
    const res = await getMemberSubscriptionDetails("cus_1");
    expect(res.currentPeriodEnd).toBe("2026-01-01T00:00:00.000Z");
  });

  test("Stripe fallback path also yields null for a missing current_period_end", async () => {
    redis.get.mockResolvedValue(null);
    stripe.subscriptions.list.mockResolvedValue({
      data: [{ status: "canceled", cancel_at_period_end: false, default_payment_method: null }],
    });
    syncStripeDataToKV.mockResolvedValue({});
    const res = await getMemberSubscriptionDetails("cus_1");
    expect(res.currentPeriodEnd).toBeNull();
  });
});
