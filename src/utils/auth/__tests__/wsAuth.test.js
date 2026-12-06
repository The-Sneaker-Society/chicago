import { verifyToken } from "@clerk/express";
import {
  authorizeWsConnection,
  extractWsToken,
  refreshWsAuthContext,
} from "../wsAuth.js";
import { clearkAuthorizeUser } from "../auth.js";

jest.mock("@clerk/express", () => ({ verifyToken: jest.fn() }));
jest.mock("../auth.js", () => ({ clearkAuthorizeUser: jest.fn() }));

describe("extractWsToken", () => {
  test.each([
    [{ Authorization: "Bearer abc" }, "abc"],
    [{ authorization: "bearer abc" }, "abc"],
    [{ token: "abc" }, "abc"],
    [{ Authorization: "  Bearer   abc  " }, "abc"],
    [{ Authorization: "" }, null],
    [{ Authorization: 123 }, null],
    [{}, null],
    [undefined, null],
  ])("%j → %s", (params, expected) => {
    expect(extractWsToken(params)).toBe(expected);
  });
});

describe("authorizeWsConnection", () => {
  beforeEach(() => jest.resetAllMocks());

  test("rejects connections without a token (never verifies)", async () => {
    await expect(authorizeWsConnection({})).rejects.toThrow("Unauthorized");
    await expect(authorizeWsConnection(undefined)).rejects.toThrow("Unauthorized");
    expect(verifyToken).not.toHaveBeenCalled();
  });

  test("rejects invalid tokens", async () => {
    verifyToken.mockRejectedValue(new Error("jwt expired"));
    await expect(authorizeWsConnection({ Authorization: "Bearer bad" })).rejects.toThrow("jwt expired");
    expect(clearkAuthorizeUser).not.toHaveBeenCalled();
  });

  test("rejects tokens without a subject", async () => {
    verifyToken.mockResolvedValue({});
    await expect(authorizeWsConnection({ token: "t" })).rejects.toThrow("Unauthorized");
  });

  test("builds the same context as HTTP via clearkAuthorizeUser", async () => {
    verifyToken.mockResolvedValue({ sub: "clerk_1" });
    const ctx = { userId: "clerk_1", role: "member", dbUser: { _id: "m1" }, isBanned: false };
    clearkAuthorizeUser.mockResolvedValue(ctx);

    await expect(authorizeWsConnection({ Authorization: "Bearer good" })).resolves.toBe(ctx);
    expect(verifyToken).toHaveBeenCalledWith("good", expect.any(Object));
    expect(clearkAuthorizeUser).toHaveBeenCalledWith({ req: { auth: { userId: "clerk_1" } } });
  });

  test("rejects suspended non-admin accounts at connect time", async () => {
    verifyToken.mockResolvedValue({ sub: "clerk_1" });
    clearkAuthorizeUser.mockResolvedValue({ userId: "clerk_1", role: "client", dbUser: {}, isBanned: true });
    await expect(authorizeWsConnection({ token: "t" })).rejects.toThrow("ACCOUNT_SUSPENDED");
  });

  test("admins are allowed through", async () => {
    verifyToken.mockResolvedValue({ sub: "clerk_a" });
    const adminCtx = { userId: "clerk_a", role: "admin", dbUser: null, isBanned: false };
    clearkAuthorizeUser.mockResolvedValue(adminCtx);
    await expect(authorizeWsConnection({ token: "t" })).resolves.toBe(adminCtx);
  });
});

describe("refreshWsAuthContext", () => {
  beforeEach(() => jest.resetAllMocks());

  test("returns {} when authContext has no userId", async () => {
    await expect(refreshWsAuthContext(undefined)).resolves.toEqual({});
    await expect(refreshWsAuthContext({})).resolves.toEqual({});
    expect(clearkAuthorizeUser).not.toHaveBeenCalled();
  });

  test("re-evaluates DB ban state so accounts banned mid-session fail live subscriptions", async () => {
    const bannedLive = {
      userId: "clerk_1",
      role: "member",
      dbUser: { _id: "m1", isActive: false },
      isBanned: true,
    };
    clearkAuthorizeUser.mockResolvedValue(bannedLive);

    const res = await refreshWsAuthContext({
      userId: "clerk_1",
      role: "member",
      isBanned: false,
    });

    expect(clearkAuthorizeUser).toHaveBeenCalledWith({ req: { auth: { userId: "clerk_1" } } });
    expect(res).toBe(bannedLive);
    expect(res.isBanned).toBe(true);
  });
});
