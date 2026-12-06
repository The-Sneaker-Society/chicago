import { banAccount, unbanAccount } from "../moderation.service.js";
import { memberRepository } from "../../members/member.repository.js";
import { userRepository } from "../../users/user.repository.js";
import * as stripeService from "../../stripe/stripe.service.js";
import { sendEmail } from "../../utils/sendEmail.js";
import { PUBLIC_SUSPENSION_REASON } from "../../contracts/contract.constants.js";

jest.mock("../../members/member.repository.js", () => ({
  memberRepository: { findById: jest.fn(), updateById: jest.fn() },
}));
jest.mock("../../users/user.repository.js", () => ({
  userRepository: { findById: jest.fn(), updateUserById: jest.fn() },
}));
jest.mock("../../stripe/stripe.service.js", () => ({
  cancelMemberSubscriptionImmediately: jest.fn(),
}));
jest.mock("../../utils/sendEmail.js", () => ({ sendEmail: jest.fn() }));
jest.mock("../banContainment.js", () => ({ sweepContractsOnBan: jest.fn() }));

import { sweepContractsOnBan } from "../banContainment.js";

const activeMember = (overrides = {}) => ({
  _id: "m1",
  email: "member@example.com",
  firstName: "Mo",
  isActive: true,
  suspendedAt: null,
  stripeCustomerId: "cus_1",
  contractsDisabled: false,
  ...overrides,
});

describe("moderation.service", () => {
  let errorSpy;
  beforeEach(() => {
    jest.resetAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    memberRepository.updateById.mockResolvedValue({});
    userRepository.updateUserById.mockResolvedValue({});
    stripeService.cancelMemberSubscriptionImmediately.mockResolvedValue({});
    sendEmail.mockResolvedValue({ sent: true });
    sweepContractsOnBan.mockResolvedValue({
      canceledContracts: [],
      canceledChangeOrders: [],
      frozenPayouts: [],
    });
  });
  afterEach(() => errorSpy.mockRestore());

  describe("banAccount", () => {
    test("suspends a member: flags, history, stripe cancel, email — never touches deletedAt", async () => {
      memberRepository.findById.mockResolvedValue(activeMember());

      const res = await banAccount({
        partyId: "m1",
        partyRole: "member",
        adminActor: "admin:1",
        internalReason: "chargeback fraud",
      });

      expect(res).toEqual({ alreadySuspended: false });
      const [id, update] = memberRepository.updateById.mock.calls[0];
      expect(id).toBe("m1");
      expect(update).toEqual(
        expect.objectContaining({
          isActive: false,
          suspendedAt: expect.any(Date),
          bannedBy: "admin:1",
          banReason: PUBLIC_SUSPENSION_REASON,
        })
      );
      expect(update).not.toHaveProperty("deletedAt");
      expect(update.$push.moderationHistory).toEqual({
        action: "BAN",
        at: expect.any(Date),
        by: "admin:1",
        internalReason: "chargeback fraud",
        publicReason: PUBLIC_SUSPENSION_REASON,
      });
      expect(stripeService.cancelMemberSubscriptionImmediately).toHaveBeenCalledWith("cus_1");
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledWith(
        expect.any(String),
        "member@example.com",
        expect.objectContaining({ firstName: "Mo" }),
        expect.stringMatching(/account_suspended\.html$/)
      );
    });

    test("defaults bannedBy to 'admin' and honors a custom publicReason", async () => {
      memberRepository.findById.mockResolvedValue(activeMember());
      await banAccount({ partyId: "m1", partyRole: "member", publicReason: "Custom public" });
      const update = memberRepository.updateById.mock.calls[0][1];
      expect(update.bannedBy).toBe("admin");
      expect(update.banReason).toBe("Custom public");
    });

    test("suspends a client via the user repository without stripe cancel", async () => {
      userRepository.findById.mockResolvedValue({
        _id: "u1",
        email: "c@example.com",
        isActive: true,
        stripeCustomerId: "cus_ignored",
      });
      await banAccount({ partyId: "u1", partyRole: "client", adminActor: "admin:1" });
      expect(userRepository.updateUserById).toHaveBeenCalledWith(
        "u1",
        expect.objectContaining({ isActive: false, suspendedAt: expect.any(Date) })
      );
      expect(memberRepository.updateById).not.toHaveBeenCalled();
      expect(stripeService.cancelMemberSubscriptionImmediately).not.toHaveBeenCalled();
      expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    test("is idempotent: an already-suspended account gets no new history entry or email", async () => {
      const suspendedAt = new Date("2026-01-01T00:00:00Z");
      memberRepository.findById.mockResolvedValue(
        activeMember({ isActive: false, suspendedAt })
      );

      const res = await banAccount({ partyId: "m1", partyRole: "member", adminActor: "admin:2" });

      expect(res).toEqual({ alreadySuspended: true });
      expect(memberRepository.updateById).not.toHaveBeenCalled();
      expect(sendEmail).not.toHaveBeenCalled();
      // Subscription cancel is retried (cheap + idempotent) in case it failed earlier.
      expect(stripeService.cancelMemberSubscriptionImmediately).toHaveBeenCalledWith("cus_1");
    });

    test("legacy-banned accounts (isActive:false, no suspendedAt) are upgraded without re-emailing", async () => {
      memberRepository.findById.mockResolvedValue(
        activeMember({ isActive: false, deletedAt: new Date(), banReason: "old" })
      );
      const res = await banAccount({ partyId: "m1", partyRole: "member" });
      expect(res.alreadySuspended).toBe(false);
      expect(memberRepository.updateById.mock.calls[0][1].suspendedAt).toEqual(expect.any(Date));
      expect(sendEmail).not.toHaveBeenCalled();
    });

    test("preserves the original suspendedAt when re-banning", async () => {
      const original = new Date("2026-01-01T00:00:00Z");
      memberRepository.findById.mockResolvedValue(
        activeMember({ isActive: true, suspendedAt: original })
      );
      await banAccount({ partyId: "m1", partyRole: "member" });
      expect(memberRepository.updateById.mock.calls[0][1].suspendedAt).toBe(original);
    });

    test("skips stripe cancel for members without a stripeCustomerId", async () => {
      memberRepository.findById.mockResolvedValue(activeMember({ stripeCustomerId: null }));
      await banAccount({ partyId: "m1", partyRole: "member" });
      expect(stripeService.cancelMemberSubscriptionImmediately).not.toHaveBeenCalled();
    });

    test("fail-safe: stripe errors are logged and the ban (and email) still stand", async () => {
      memberRepository.findById.mockResolvedValue(activeMember());
      stripeService.cancelMemberSubscriptionImmediately.mockRejectedValue(new Error("stripe down"));

      await expect(banAccount({ partyId: "m1", partyRole: "member" })).resolves.toEqual({
        alreadySuspended: false,
      });
      expect(memberRepository.updateById).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to cancel subscription"),
        "stripe down"
      );
    });

    test("fail-safe: email errors are logged and never roll back the ban", async () => {
      memberRepository.findById.mockResolvedValue(activeMember());
      sendEmail.mockRejectedValue(new Error("smtp down"));

      await expect(banAccount({ partyId: "m1", partyRole: "member" })).resolves.toEqual({
        alreadySuspended: false,
      });
      expect(memberRepository.updateById).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to send suspension email"),
        "smtp down"
      );
    });

    test("calls sweepContractsOnBan with publish and is fail-safe when sweep throws", async () => {
      const publish = jest.fn();
      memberRepository.findById.mockResolvedValue(activeMember());
      sweepContractsOnBan.mockRejectedValue(new Error("sweep db hiccup"));

      await expect(
        banAccount({
          partyId: "m1",
          partyRole: "member",
          adminActor: "admin:9",
          publish,
        })
      ).resolves.toEqual({ alreadySuspended: false });

      expect(sweepContractsOnBan).toHaveBeenCalledWith({
        partyId: "m1",
        partyRole: "member",
        adminActor: "admin:9",
        publish,
      });
      expect(memberRepository.updateById).toHaveBeenCalledTimes(1);
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("failed to sweep contracts"),
        "sweep db hiccup"
      );
    });

    test("throws ACCOUNT_NOT_FOUND / INVALID_PARTY_ROLE / INVALID_PARTY_ID", async () => {
      memberRepository.findById.mockResolvedValue(null);
      await expect(banAccount({ partyId: "m1", partyRole: "member" })).rejects.toThrow(
        "ACCOUNT_NOT_FOUND"
      );
      await expect(banAccount({ partyId: "m1", partyRole: "admin" })).rejects.toThrow(
        "INVALID_PARTY_ROLE"
      );
      await expect(banAccount({ partyRole: "member" })).rejects.toThrow("INVALID_PARTY_ID");
    });
  });

  describe("unbanAccount", () => {
    test("restores access, clears moderation fields, logs UNBAN, preserves contractsDisabled", async () => {
      memberRepository.findById.mockResolvedValue(
        activeMember({
          isActive: false,
          suspendedAt: new Date(),
          bannedBy: "admin:1",
          banReason: PUBLIC_SUSPENSION_REASON,
          contractsDisabled: true,
          moderationHistory: [{ action: "BAN" }],
        })
      );

      const res = await unbanAccount({
        partyId: "m1",
        partyRole: "member",
        adminActor: "admin:2",
        internalReason: "appeal granted",
      });

      expect(res).toEqual({ alreadyActive: false });
      const update = memberRepository.updateById.mock.calls[0][1];
      expect(update).toEqual(
        expect.objectContaining({
          isActive: true,
          suspendedAt: null,
          bannedBy: null,
          banReason: null,
        })
      );
      expect(update).not.toHaveProperty("contractsDisabled");
      expect(update).not.toHaveProperty("deletedAt"); // new-style ban never wrote it
      expect(update.$push.moderationHistory).toEqual(
        expect.objectContaining({ action: "UNBAN", by: "admin:2", internalReason: "appeal granted" })
      );
    });

    test("clears the legacy deletedAt marker written by old-style dispute bans", async () => {
      userRepository.findById.mockResolvedValue({
        _id: "u1",
        isActive: false,
        deletedAt: new Date(),
        banReason: PUBLIC_SUSPENSION_REASON,
      });
      await unbanAccount({ partyId: "u1", partyRole: "client", adminActor: "admin:1" });
      expect(userRepository.updateUserById.mock.calls[0][1]).toEqual(
        expect.objectContaining({ isActive: true, deletedAt: null })
      );
    });

    test("treats plain self-deleted accounts (no ban marker) as non-unbannable no-ops", async () => {
      memberRepository.findById.mockResolvedValue(
        activeMember({ isActive: false, deletedAt: new Date(), banReason: null, moderationHistory: [] })
      );
      const res = await unbanAccount({ partyId: "m1", partyRole: "member" });
      expect(res).toEqual({ alreadyActive: true });
      expect(memberRepository.updateById).not.toHaveBeenCalled();
    });

    test("ban -> unban -> self-delete (deletedAt) -> unban does NOT resurrect", async () => {
      memberRepository.findById.mockResolvedValue(
        activeMember({
          isActive: true,
          suspendedAt: null,
          banReason: null,
          deletedAt: new Date("2026-06-01T00:00:00Z"),
          moderationHistory: [
            { action: "BAN", at: new Date("2026-01-01T00:00:00Z") },
            { action: "UNBAN", at: new Date("2026-02-01T00:00:00Z") },
          ],
        })
      );

      const res = await unbanAccount({ partyId: "m1", partyRole: "member", adminActor: "admin:1" });
      expect(res).toEqual({ alreadyActive: true });
      expect(memberRepository.updateById).not.toHaveBeenCalled();
    });

    test("is idempotent: unbanning an active (or merely self-deleted) account is a no-op", async () => {
      memberRepository.findById.mockResolvedValueOnce(activeMember());
      await expect(unbanAccount({ partyId: "m1", partyRole: "member" })).resolves.toEqual({
        alreadyActive: true,
      });
      memberRepository.findById.mockResolvedValueOnce(activeMember({ deletedAt: new Date() }));
      await expect(unbanAccount({ partyId: "m1", partyRole: "member" })).resolves.toEqual({
        alreadyActive: true,
      });
      expect(memberRepository.updateById).not.toHaveBeenCalled();
    });

    test("throws ACCOUNT_NOT_FOUND for unknown accounts", async () => {
      userRepository.findById.mockResolvedValue(null);
      await expect(unbanAccount({ partyId: "u1", partyRole: "client" })).rejects.toThrow(
        "ACCOUNT_NOT_FOUND"
      );
    });
  });
});
