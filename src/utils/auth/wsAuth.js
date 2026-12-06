import { verifyToken } from "@clerk/express";
import { clearkAuthorizeUser } from "./auth";

// Browsers can't set headers on a WebSocket handshake, so graphql-ws clients
// pass the Clerk session JWT in connectionParams. Accept the common spellings.
export const extractWsToken = (connectionParams) => {
  const raw =
    connectionParams?.Authorization ??
    connectionParams?.authorization ??
    connectionParams?.token ??
    null;
  if (typeof raw !== "string") return null;
  const token = raw.trim().replace(/^Bearer\s+/i, "").trim();
  return token || null;
};

/**
 * Verifies the Clerk token carried by a graphql-ws connection and builds the
 * SAME auth context HTTP requests get (clearkAuthorizeUser), so role / dbUser /
 * isBanned semantics can never drift between transports.
 *
 * Rejects (throws) for: missing/invalid token, unresolvable role, or a
 * suspended non-admin account. Callers translate a throw into closing the
 * socket (graphql-ws onConnect → return false).
 */
export const authorizeWsConnection = async (connectionParams) => {
  const token = extractWsToken(connectionParams);
  if (!token) {
    throw new Error("Unauthorized");
  }

  const payload = await verifyToken(token, {
    secretKey: process.env.CLERK_SECRET_KEY,
  });
  if (!payload?.sub) {
    throw new Error("Unauthorized");
  }

  const authContext = await clearkAuthorizeUser({
    req: { auth: { userId: payload.sub } },
  });

  if (authContext.isBanned && authContext.role !== "admin") {
    throw new Error("ACCOUNT_SUSPENDED: Account has been suspended.");
  }

  return authContext;
};

/**
 * Refreshes auth context from the DB so long-lived WebSocket connections
 * enforce bans applied mid-session before starting new subscription ops.
 */
export const refreshWsAuthContext = async (authContext) => {
  if (!authContext?.userId) {
    return {};
  }
  return await clearkAuthorizeUser({
    req: { auth: { userId: authContext.userId } },
  });
};
