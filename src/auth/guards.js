import { ForbiddenError } from "apollo-server-core";

export const ROLES = Object.freeze({
  MEMBER: "member",
  CLIENT: "client",
  ADMIN: "admin",
});

// Internal factory — do not export publicly.
const guard = (predicate, message) => (resolver) =>
  async (parent, args, ctx, info) => {
    if (!predicate(ctx)) {
      throw new ForbiddenError(message);
    }
    return resolver(parent, args, ctx, info);
  };

const isBannedCtx = (ctx) =>
  Boolean(
    ctx?.isBanned ||
      ctx?.dbUser?.isActive === false ||
      ctx?.dbUser?.deletedAt ||
      ctx?.dbUser?.suspendedAt
  );

// Suspended (banned) accounts keep a valid Clerk session, so every
// non-admin guard must reject them explicitly.
const ACCOUNT_SUSPENDED_MESSAGE = "ACCOUNT_SUSPENDED: Account has been suspended.";

// Like `guard`, but suspended accounts get a distinct, machine-readable error
// (checked after the base predicate so unauthenticated callers still see the
// plain message).
const guardActive = (predicate, message) => (resolver) =>
  async (parent, args, ctx, info) => {
    if (!predicate(ctx)) {
      throw new ForbiddenError(message);
    }
    if (isBannedCtx(ctx)) {
      throw new ForbiddenError(ACCOUNT_SUSPENDED_MESSAGE);
    }
    return resolver(parent, args, ctx, info);
  };

/**
 * Pure wind-down guard factory: enforces `predicate(ctx)` for all callers,
 * allows active callers straight through, and lets suspended callers through
 * only when `await canWindDown(args, ctx)` returns truthy.
 */
export const requireWindDown = (predicate, message, canWindDown) => (resolver) =>
  async (parent, args, ctx, info) => {
    if (!predicate(ctx)) {
      throw new ForbiddenError(message);
    }
    if (isBannedCtx(ctx)) {
      const allowed =
        typeof canWindDown === "function" ? await canWindDown(args, ctx) : false;
      if (!allowed) {
        throw new ForbiddenError(ACCOUNT_SUSPENDED_MESSAGE);
      }
    }
    return resolver(parent, args, ctx, info);
  };

const isAuthCtx = (ctx) => Boolean(ctx?.userId && ctx?.role);
const isMemberCtx = (ctx) => ctx?.role === ROLES.MEMBER && Boolean(ctx?.dbUser);
const isClientCtx = (ctx) => ctx?.role === ROLES.CLIENT && Boolean(ctx?.dbUser);

const UNAUTHORIZED_MESSAGE = "Unauthorized";
const MEMBER_ONLY_MESSAGE = "Only authenticated members can perform this action.";
const CLIENT_ONLY_MESSAGE = "Only authenticated clients can perform this action.";

/** Any authenticated, non-suspended user (Clerk userId + role resolved in context). */
export const requireAuth = guardActive(isAuthCtx, UNAUTHORIZED_MESSAGE);

/**
 * Any authenticated user INCLUDING suspended ones — for read-only flows a
 * banned account must still reach (e.g. viewing its own suspension state).
 */
export const requireAuthAllowBanned = guard(isAuthCtx, UNAUTHORIZED_MESSAGE);

/** Authenticated user, with suspended accounts gated by `canWindDown(args, ctx)`. */
export const requireAuthWindDown = (canWindDown) =>
  requireWindDown(isAuthCtx, UNAUTHORIZED_MESSAGE, canWindDown);

/** Authenticated, non-suspended AND role === "member" with a provisioned Member row. */
export const requireMember = guardActive(isMemberCtx, MEMBER_ONLY_MESSAGE);

/** Authenticated member, with suspended members gated by `canWindDown(args, ctx)`. */
export const requireMemberWindDown = (canWindDown) =>
  requireWindDown(isMemberCtx, MEMBER_ONLY_MESSAGE, canWindDown);

/** Authenticated, non-suspended AND role === "client" with a provisioned User row. */
export const requireClient = guardActive(isClientCtx, CLIENT_ONLY_MESSAGE);

/**
 * Authenticated AND role === "admin". Admins are staff with no db row,
 * so unlike member/client guards this must NOT check ctx.dbUser.
 */
export const requireAdmin = guard(
  (ctx) => ctx?.role === ROLES.ADMIN,
  "Only admins can perform this action."
);
