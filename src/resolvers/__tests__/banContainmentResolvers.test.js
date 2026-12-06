import { ForbiddenError, UserInputError } from "apollo-server-core";
import productResolvers from "../products.js";
import memberResolvers from "../members.resolver.js";
import contractResolvers from "../contracts.js";
import chatResolvers from "../chat/chat.js";
import { productService } from "../../products/product.service.js";
import { memberService } from "../../members/member.service.js";
import { chatService } from "../../chat/chat.service.js";
import { moderationService } from "../../moderation/moderation.service.js";
import pubsub from "../../pubsub";

jest.mock("../../products/product.service.js");
jest.mock("../../members/member.service.js");
jest.mock("../../chat/chat.service.js");
jest.mock("../../contracts/contract.service.js");
jest.mock("../../moderation/moderation.service.js", () => ({
  moderationService: { unbanAccount: jest.fn(), banAccount: jest.fn() },
  banAccount: jest.fn(),
}));

const memberCtx = (dbUser = {}) => ({
  userId: "clerk_m1",
  role: "member",
  dbUser: { _id: "m1", stripeConnectAccountId: "acct_1", ...dbUser },
});
const clientCtx = (dbUser = {}) => ({ userId: "clerk_c1", role: "client", dbUser: { _id: "c1", ...dbUser } });
const adminCtx = { userId: "clerk_a1", role: "admin", dbUser: null, isBanned: false };

afterEach(() => jest.clearAllMocks());

describe("products resolver guards", () => {
  const call = (fn, ctx, args = {}) => fn(null, args, ctx, null);

  test("products requires an authenticated, non-suspended user", async () => {
    productService.getProducts.mockResolvedValue([{ id: "p1" }]);
    await expect(call(productResolvers.Query.products, undefined)).rejects.toThrow(ForbiddenError);
    await expect(call(productResolvers.Query.products, {})).rejects.toThrow(ForbiddenError);
    await expect(
      call(productResolvers.Query.products, { ...clientCtx(), isBanned: true })
    ).rejects.toThrow("ACCOUNT_SUSPENDED");
    await expect(call(productResolvers.Query.products, clientCtx())).resolves.toEqual([{ id: "p1" }]);
  });

  test.each([
    ["createProduct", { name: "n", price: 1, description: "d" }],
    ["deleteProductById", { id: "p1" }],
    ["createProductPaymentLink", { productId: "p1" }],
  ])("%s is member-only", async (name, args) => {
    productService.createProduct.mockResolvedValue(true);
    productService.deleteProductById.mockResolvedValue(true);
    productService.createPaymentLink.mockResolvedValue("https://pay");
    const fn = productResolvers.Mutation[name];

    await expect(call(fn, undefined, args)).rejects.toThrow(ForbiddenError);
    await expect(call(fn, clientCtx(), args)).rejects.toThrow(ForbiddenError);
    await expect(call(fn, adminCtx, args)).rejects.toThrow(ForbiddenError);
    await expect(call(fn, memberCtx({ suspendedAt: new Date() }), args)).rejects.toThrow(
      "ACCOUNT_SUSPENDED"
    );
    await expect(call(fn, memberCtx(), args)).resolves.toBeTruthy();
  });

  test("deleteProductById and createProductPaymentLink pass caller memberId and Connect account", async () => {
    productService.deleteProductById.mockResolvedValue(true);
    await call(productResolvers.Mutation.deleteProductById, memberCtx(), { id: "p1" });
    expect(productService.deleteProductById).toHaveBeenCalledWith("p1", "m1");

    productService.createPaymentLink.mockResolvedValue("https://pay");
    await call(productResolvers.Mutation.createProductPaymentLink, memberCtx(), { productId: "p1" });
    expect(productService.createPaymentLink).toHaveBeenCalledWith("p1", "acct_1", "m1");
  });

  test("createProductPaymentLink translates MEMBER_STRIPE_NOT_CONNECTED to UserInputError", async () => {
    productService.createPaymentLink.mockRejectedValue(new Error("MEMBER_STRIPE_NOT_CONNECTED"));
    await expect(
      call(productResolvers.Mutation.createProductPaymentLink, memberCtx({ stripeConnectAccountId: "" }), {
        productId: "p1",
      })
    ).rejects.toThrow(UserInputError);
  });
});

describe("createMember guard", () => {
  const data = { clerkId: "clerk_new", email: "new@example.com" };
  const create = (ctx, d = data) => memberResolvers.Mutation.createMember(null, { data: d }, ctx, null);
  const unprovisioned = { userId: "clerk_new", role: "member", dbUser: null, isBanned: false };

  test("rejects unauthenticated callers (no forged accounts)", async () => {
    await expect(create(undefined)).rejects.toThrow(ForbiddenError);
    await expect(create({})).rejects.toThrow(ForbiddenError);
    expect(memberService.createMember).not.toHaveBeenCalled();
  });

  test("rejects a clerkId that doesn't match the authenticated session", async () => {
    await expect(create({ ...unprovisioned, userId: "clerk_attacker" })).rejects.toThrow(
      "clerkId must match"
    );
    expect(memberService.createMember).not.toHaveBeenCalled();
  });

  test("rejects non-member roles (e.g. client or admin) creating a member profile", async () => {
    await expect(
      create({ userId: "clerk_new", role: "client", dbUser: null, isBanned: false })
    ).rejects.toThrow(ForbiddenError);
    await expect(
      create({ userId: "clerk_new", role: "admin", dbUser: null, isBanned: false })
    ).rejects.toThrow(ForbiddenError);
    expect(memberService.createMember).not.toHaveBeenCalled();
  });

  test("allows an unprovisioned user to create their own member row", async () => {
    memberService.createMember.mockResolvedValue({ id: "m_new" });
    await expect(create(unprovisioned)).resolves.toEqual({ id: "m_new" });
    expect(memberService.createMember).toHaveBeenCalledWith(data);
  });

  test("still validates required fields and maps CLERK_ID_TAKEN", async () => {
    await expect(create(unprovisioned, { clerkId: "clerk_new" })).rejects.toThrow(UserInputError);
    memberService.createMember.mockRejectedValue(new Error("CLERK_ID_TAKEN"));
    const spy = jest.spyOn(console, "error").mockImplementation(() => {});
    await expect(create(unprovisioned)).rejects.toThrow(/already exists/);
    spy.mockRestore();
  });
});

describe("PublicMember.contractsDisabled", () => {
  const { contractsDisabled } = memberResolvers.PublicMember;
  test.each([
    ["flag set", { contractsDisabled: true }, true],
    ["isActive false", { isActive: false }, true],
    ["deletedAt set", { deletedAt: new Date() }, true],
    ["suspendedAt set", { isActive: true, suspendedAt: new Date() }, true],
    ["healthy", { isActive: true, contractsDisabled: false, suspendedAt: null, deletedAt: null }, false],
    ["legacy doc without fields", {}, false],
  ])("%s → %s", (_l, parent, expected) => {
    expect(contractsDisabled(parent)).toBe(expected);
  });
});

describe("adminUnbanAccount", () => {
  const unban = (ctx, args) => contractResolvers.Mutation.adminUnbanAccount(null, args, ctx, null);
  const validId = "507f1f77bcf86cd799439011";

  test("is admin-only", async () => {
    const args = { partyId: validId, partyRole: "member" };
    await expect(unban(memberCtx(), args)).rejects.toThrow(ForbiddenError);
    await expect(unban(clientCtx(), args)).rejects.toThrow(ForbiddenError);
    await expect(unban(undefined, args)).rejects.toThrow(ForbiddenError);
    expect(moderationService.unbanAccount).not.toHaveBeenCalled();
  });

  test("delegates to moderationService with the admin actor and internal reason", async () => {
    moderationService.unbanAccount.mockResolvedValue({ alreadyActive: false });
    await expect(
      unban(adminCtx, { partyId: validId, partyRole: "member", reason: "appeal granted" })
    ).resolves.toBe(true);
    expect(moderationService.unbanAccount).toHaveBeenCalledWith({
      partyId: validId,
      partyRole: "member",
      adminActor: "admin:clerk_a1",
      internalReason: "appeal granted",
    });
  });

  test("translates domain errors", async () => {
    moderationService.unbanAccount.mockRejectedValueOnce(new Error("ACCOUNT_NOT_FOUND"));
    await expect(unban(adminCtx, { partyId: validId, partyRole: "client" })).rejects.toThrow(
      "Account not found"
    );
    moderationService.unbanAccount.mockRejectedValueOnce(new Error("INVALID_PARTY_ROLE"));
    await expect(unban(adminCtx, { partyId: validId, partyRole: "admin" })).rejects.toThrow(
      UserInputError
    );
    await expect(unban(adminCtx, { partyId: "nope", partyRole: "member" })).rejects.toThrow(
      "Invalid account id"
    );
  });
});

describe("chat subscription authorization", () => {
  const args = { data: { chatId: "chat1" } };
  const subs = [
    ["subscribeToChat", "MESSAGE_CREATED chat1"],
    ["messageUpdated", "MESSAGE_UPDATED chat1"],
  ];

  describe.each(subs)("%s", (name, trigger) => {
    const subscribe = (ctx, a = args) => chatResolvers.Subscription[name].subscribe(null, a, ctx, null);

    test("rejects unauthenticated sockets", async () => {
      await expect(subscribe(undefined)).rejects.toThrow(ForbiddenError);
      await expect(subscribe({})).rejects.toThrow(ForbiddenError);
      expect(chatService.getChatById).not.toHaveBeenCalled();
    });

    test("rejects suspended users", async () => {
      await expect(subscribe({ ...memberCtx(), isBanned: true })).rejects.toThrow("ACCOUNT_SUSPENDED");
      await expect(subscribe(clientCtx({ suspendedAt: new Date() }))).rejects.toThrow(
        "ACCOUNT_SUSPENDED"
      );
      expect(chatService.getChatById).not.toHaveBeenCalled();
    });

    test("rejects non-participants as 'chat does not exist'", async () => {
      chatService.getChatById.mockRejectedValue(new Error("CHAT_NOT_FOUND"));
      await expect(subscribe(clientCtx())).rejects.toThrow(/Chat does not exist/);
      expect(chatService.getChatById).toHaveBeenCalledWith("chat1", "c1");
    });

    test("admins (no db row) can't subscribe — same doctrine as getChatById", async () => {
      chatService.getChatById.mockRejectedValue(new Error("CHAT_NOT_FOUND"));
      await expect(subscribe(adminCtx)).rejects.toThrow(/Chat does not exist/);
      expect(chatService.getChatById).toHaveBeenCalledWith("chat1", undefined);
    });

    test("requires a chatId", async () => {
      await expect(subscribe(clientCtx(), {})).rejects.toThrow("chatId is required");
    });

    test("participants get the chat-scoped async iterator", async () => {
      chatService.getChatById.mockResolvedValue({ _id: "chat1" });
      const spy = jest.spyOn(pubsub, "asyncIterator").mockReturnValue("ITERATOR");
      await expect(subscribe(clientCtx())).resolves.toBe("ITERATOR");
      expect(spy).toHaveBeenCalledWith([trigger]);
      spy.mockRestore();
    });
  });
});
