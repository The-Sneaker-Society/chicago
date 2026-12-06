jest.mock("@clerk/express", () => ({
  clerkClient: { users: { getUser: jest.fn() } },
}));
jest.mock("../../../users/user.repository", () => ({
  userRepository: { findByClerkId: jest.fn() },
}));
jest.mock("../../../members/member.repository", () => ({
  memberRepository: { findByClerkId: jest.fn() },
}));

import { clerkClient } from "@clerk/express";
import { userRepository } from "../../../users/user.repository";
import { memberRepository } from "../../../members/member.repository";
import { getRequestAuth, clearkAuthorizeUser } from "../auth.js";

describe("getRequestAuth", () => {
  test("calls req.auth when it is a function (Clerk middleware shape)", () => {
    const auth = { userId: "u1" };
    expect(getRequestAuth({ auth: () => auth })).toBe(auth);
  });

  test("returns req.auth as-is when it is a plain object", () => {
    const auth = { userId: "u2" };
    expect(getRequestAuth({ auth })).toBe(auth);
  });

  test("tolerates missing req / auth", () => {
    expect(getRequestAuth(undefined)).toBeUndefined();
    expect(getRequestAuth({})).toBeUndefined();
  });

  test("dev-impersonation shape (function with own props) resolves to the dev auth", () => {
    const devAuth = { userId: "dev", sessionId: "dev-session" };
    const fn = Object.assign(() => devAuth, devAuth);
    expect(getRequestAuth({ auth: fn })).toBe(devAuth);
  });
});

describe("clearkAuthorizeUser", () => {
  beforeEach(() => jest.clearAllMocks());

  const clerk = (publicMetadata, unsafeMetadata) => ({ id: "clerk1", publicMetadata, unsafeMetadata });

  test("works with function-style req.auth", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({ role: "member" }));
    memberRepository.findByClerkId.mockResolvedValue({ _id: "m1", isActive: true });
    const ctx = await clearkAuthorizeUser({ req: { auth: () => ({ userId: "clerk1" }) } });
    expect(ctx).toEqual({ userId: "clerk1", role: "member", dbUser: { _id: "m1", isActive: true }, isBanned: false });
  });

  test("works with object-style req.auth", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({ role: "client" }));
    userRepository.findByClerkId.mockResolvedValue({ _id: "c1" });
    const ctx = await clearkAuthorizeUser({ req: { auth: { userId: "clerk1" } } });
    expect(ctx.userId).toBe("clerk1");
    expect(ctx.isBanned).toBe(false);
  });

  test("throws Unauthorized without a userId", async () => {
    await expect(clearkAuthorizeUser({ req: { auth: () => ({}) } })).rejects.toThrow("Unauthorized");
    await expect(clearkAuthorizeUser({ req: {} })).rejects.toThrow("Unauthorized");
  });

  test("isBanned is true when dbUser.isActive === false", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({ role: "member" }));
    memberRepository.findByClerkId.mockResolvedValue({ _id: "m1", isActive: false });
    const ctx = await clearkAuthorizeUser({ req: { auth: { userId: "clerk1" } } });
    expect(ctx.isBanned).toBe(true);
  });

  test("isBanned is true when dbUser.deletedAt is set", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({ role: "client" }));
    userRepository.findByClerkId.mockResolvedValue({ _id: "c1", deletedAt: new Date() });
    const ctx = await clearkAuthorizeUser({ req: { auth: { userId: "clerk1" } } });
    expect(ctx.isBanned).toBe(true);
  });

  test("isBanned is true when dbUser.suspendedAt is set", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({ role: "member" }));
    memberRepository.findByClerkId.mockResolvedValue({ _id: "m1", isActive: true, suspendedAt: new Date() });
    const ctx = await clearkAuthorizeUser({ req: { auth: { userId: "clerk1" } } });
    expect(ctx.isBanned).toBe(true);
  });

  test("admins get isBanned: false", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({ role: "admin" }));
    const ctx = await clearkAuthorizeUser({ req: { auth: { userId: "clerk1" } } });
    expect(ctx).toEqual({ userId: "clerk1", role: "admin", dbUser: null, isBanned: false });
  });

  test("unprovisioned accounts (dbUser null) get isBanned: false", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({ role: "member" }));
    memberRepository.findByClerkId.mockResolvedValue(null);
    const ctx = await clearkAuthorizeUser({ req: { auth: { userId: "clerk1" } } });
    expect(ctx).toEqual({ userId: "clerk1", role: "member", dbUser: null, isBanned: false });
  });

  test("rejects admin self-escalation via client-writable unsafeMetadata", async () => {
    clerkClient.users.getUser.mockResolvedValue(clerk({}, { role: "admin" }));
    await expect(clearkAuthorizeUser({ req: { auth: { userId: "clerk1" } } })).rejects.toThrow(
      "User role is missing in publicMetadata."
    );
  });
});
