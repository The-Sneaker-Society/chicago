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

/** Any authenticated, non-suspended user (Clerk userId + role resolved in context). */
export const requireAuth = guardActive(
  (ctx) => Boolean(ctx?.userId && ctx?.role),
  "Unauthorized"
);

/**
 * Any authenticated user INCLUDING suspended ones — for read-only flows a
 * banned account must still reach (e.g. viewing its own suspension state).
 */
export const requireAuthAllowBanned = guard(
  (ctx) => Boolean(ctx?.userId && ctx?.role),
  "Unauthorized"
);

/** Authenticated, non-suspended AND role === "member" with a provisioned Member row. */
export const requireMember = guardActive(
  (ctx) => ctx?.role === ROLES.MEMBER && Boolean(ctx?.dbUser),
  "Only authenticated members can perform this action."
);

/** Authenticated, non-suspended AND role === "client" with a provisioned User row. */
export const requireClient = guardActive(
  (ctx) => ctx?.role === ROLES.CLIENT && Boolean(ctx?.dbUser),
  "Only authenticated clients can perform this action."
);

/**
 * Authenticated AND role === "admin". Admins are staff with no db row,
 * so unlike member/client guards this must NOT check ctx.dbUser.
 */
export const requireAdmin = guard(
  (ctx) => ctx?.role === ROLES.ADMIN,
  "Only admins can perform this action."
);
