import contractResolvers from "../contracts.js";
import { contractEvent } from "../../contracts/contract.constants.js";

// contracts.js pulls in contract.service; stub its heavy collaborators (same
// approach as the contract service tests) so the REAL sanitizer is exercised.
jest.mock("../../contracts/contract.repository.js");
jest.mock("../../models/Contract.model.js", () => ({
  __esModule: true,
  default: { find: jest.fn(), findById: jest.fn(), findByIdAndUpdate: jest.fn(), aggregate: jest.fn() },
}));
jest.mock("../../members/member.repository.js");
jest.mock("../../users/user.repository.js", () => ({
  userRepository: { findById: jest.fn(), updateUserById: jest.fn() },
}));
jest.mock("../../chat/chat.repository.js", () => ({ chatRepository: {} }));
jest.mock("../../member-ledger/member-ledger.repository.js");
jest.mock("../../stripe/stripe.service.js", () => ({}));
jest.mock("../../shipping/shipping.service.js", () => ({ shippingService: {} }));
jest.mock("../../moderation/moderation.service.js", () => ({
  moderationService: { unbanAccount: jest.fn() },
  banAccount: jest.fn(),
}));

const { timeline } = contractResolvers.Contract;

const fullTimeline = [
  { event: contractEvent.contractCompleted ?? "CONTRACT_COMPLETED", date: new Date("2026-10-01"), reason: "all good", actor: "clerk_client_1", refundCents: 0 },
  { event: contractEvent.disputeOpened, date: new Date("2026-10-02"), reason: "SECRET customer reason", actor: "clerk_client_1" },
  { event: contractEvent.adminRuledForUser, date: new Date("2026-10-03"), reason: "INTERNAL ADMIN MEMO", actor: "admin:clerk_admin_9", refundCents: 8000 },
  { event: contractEvent.payoutWithheldForDebt, date: new Date("2026-10-03"), reason: "debt netting", actor: "admin:clerk_admin_9" },
  { event: contractEvent.debtWrittenOff, date: new Date("2026-10-04"), reason: "write off", actor: "admin:clerk_admin_9" },
  // Non-redacted event type but authored by an admin → still redacted.
  { event: "CONTRACT_CANCELED", date: new Date("2026-10-05"), reason: "admin private cancel note", actor: "admin:clerk_admin_9" },
  // Same event type authored by the client → safe to show.
  { event: "CONTRACT_CANCELED", date: new Date("2026-10-06"), reason: "changed my mind", actor: "client:1", refundCents: 100 },
  { reason: "no event name" },
];

describe("Contract.timeline field resolver", () => {
  const parent = { timeline: fullTimeline };

  test("admin receives the full, unmodified timeline", () => {
    const result = timeline(parent, {}, { role: "admin" });
    expect(result).toBe(fullTimeline);
  });

  test.each([
    ["client", { role: "client", dbUser: { _id: "c1" } }],
    ["member", { role: "member", dbUser: { _id: "m1" } }],
    ["no ctx", undefined],
  ])("non-admin (%s) gets a sanitized timeline", (_label, ctx) => {
    const result = timeline(parent, {}, ctx);
    const serialized = JSON.stringify(result);

    expect(serialized).not.toContain("INTERNAL ADMIN MEMO");
    expect(serialized).not.toContain("SECRET customer reason");
    expect(serialized).not.toContain("admin:clerk_admin_9");
    expect(serialized).not.toContain("debt netting");
    expect(serialized).not.toContain("admin private cancel note");

    const events = result.map((e) => e.event);
    // Debt events and nameless entries dropped, everything else keeps event + date.
    expect(events).not.toContain(contractEvent.payoutWithheldForDebt);
    expect(events).not.toContain(contractEvent.debtWrittenOff);
    expect(events).toEqual([
      contractEvent.contractCompleted ?? "CONTRACT_COMPLETED",
      contractEvent.disputeOpened,
      contractEvent.adminRuledForUser,
      "CONTRACT_CANCELED",
      "CONTRACT_CANCELED",
    ]);
    result.forEach((entry) => expect(entry.date).toBeTruthy());
  });

  test("redacted entries expose only the fixed public note; safe entries keep reason/actor/refund", () => {
    const result = timeline(parent, {}, { role: "client", dbUser: { _id: "c1" } });
    const byEvent = (e, i = 0) => result.filter((r) => r.event === e)[i];

    expect(byEvent(contractEvent.adminRuledForUser)).toEqual({
      event: contractEvent.adminRuledForUser,
      date: new Date("2026-10-03"),
      reason: "Resolved in favor of customer",
      actor: null,
      refundCents: null,
    });
    expect(byEvent(contractEvent.disputeOpened).reason).toBe("Dispute opened for review");
    // Admin-authored cancel: reason dropped (no public note exists for it).
    expect(byEvent("CONTRACT_CANCELED", 0)).toEqual(
      expect.objectContaining({ reason: null, actor: null, refundCents: null })
    );
    // Client-authored cancel: preserved.
    expect(byEvent("CONTRACT_CANCELED", 1)).toEqual(
      expect.objectContaining({ reason: "changed my mind", actor: "client:1", refundCents: 100 })
    );
  });

  test("handles missing/empty timelines", () => {
    expect(timeline({}, {}, { role: "client" })).toEqual([]);
    expect(timeline({ timeline: [] }, {}, { role: "admin" })).toEqual([]);
    expect(timeline({}, {}, { role: "admin" })).toEqual([]);
  });
});
