import { ForbiddenError } from "apollo-server-core";
import {
  requireAuth,
  requireAuthAllowBanned,
  requireMember,
  requireClient,
  requireAdmin,
} from "../guards.js";

const ok = jest.fn(async () => "ok");
const call = (guarded, ctx) => guarded(null, {}, ctx, null);

const member = (dbUser = {}) => ({ userId: "u", role: "member", dbUser: { _id: "m1", ...dbUser } });
const client = (dbUser = {}) => ({ userId: "u", role: "client", dbUser: { _id: "c1", ...dbUser } });

describe("ban enforcement in auth guards", () => {
  beforeEach(() => ok.mockClear());

  const banned = [
    ["ctx.isBanned", (base) => ({ ...base, isBanned: true })],
    ["dbUser.isActive === false", (base) => ({ ...base, dbUser: { ...base.dbUser, isActive: false } })],
    ["dbUser.deletedAt set", (base) => ({ ...base, dbUser: { ...base.dbUser, deletedAt: new Date() } })],
    ["dbUser.suspendedAt set", (base) => ({ ...base, dbUser: { ...base.dbUser, suspendedAt: new Date() } })],
  ];

  describe.each(banned)("banned via %s", (_label, mutate) => {
    test("requireAuth rejects with ACCOUNT_SUSPENDED", async () => {
      const p = call(requireAuth(ok), mutate(member()));
      await expect(p).rejects.toThrow(ForbiddenError);
      await expect(call(requireAuth(ok), mutate(member()))).rejects.toThrow(
        "ACCOUNT_SUSPENDED: Account has been suspended."
      );
      expect(ok).not.toHaveBeenCalled();
    });

    test("requireMember rejects with ACCOUNT_SUSPENDED", async () => {
      await expect(call(requireMember(ok), mutate(member()))).rejects.toThrow("ACCOUNT_SUSPENDED");
      expect(ok).not.toHaveBeenCalled();
    });

    test("requireClient rejects with ACCOUNT_SUSPENDED", async () => {
      await expect(call(requireClient(ok), mutate(client()))).rejects.toThrow("ACCOUNT_SUSPENDED");
      expect(ok).not.toHaveBeenCalled();
    });

    test("requireAuthAllowBanned still lets the suspended account through", async () => {
      await expect(call(requireAuthAllowBanned(ok), mutate(member()))).resolves.toBe("ok");
    });
  });

  test("active users pass every guard", async () => {
    await expect(call(requireAuth(ok), member({ isActive: true }))).resolves.toBe("ok");
    await expect(call(requireMember(ok), member())).resolves.toBe("ok");
    await expect(call(requireClient(ok), client())).resolves.toBe("ok");
  });

  test("admins (no dbUser, isBanned false) are unaffected", async () => {
    const admin = { userId: "a", role: "admin", dbUser: null, isBanned: false };
    await expect(call(requireAuth(ok), admin)).resolves.toBe("ok");
    await expect(call(requireAdmin(ok), admin)).resolves.toBe("ok");
  });

  test("unauthenticated callers still get the plain Unauthorized error", async () => {
    await expect(call(requireAuth(ok), {})).rejects.toThrow("Unauthorized");
    await expect(call(requireAuthAllowBanned(ok), {})).rejects.toThrow("Unauthorized");
    await expect(call(requireAuthAllowBanned(ok), undefined)).rejects.toThrow("Unauthorized");
  });

  test("role/provisioning checks are unchanged for non-banned users", async () => {
    await expect(call(requireMember(ok), client())).rejects.toThrow(
      "Only authenticated members can perform this action."
    );
    await expect(call(requireClient(ok), { userId: "u", role: "client", dbUser: null })).rejects.toThrow(
      "Only authenticated clients can perform this action."
    );
  });
});
