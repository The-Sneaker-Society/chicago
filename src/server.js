import { ApolloServer } from "apollo-server-express";
import { ApolloServerPluginDrainHttpServer } from "apollo-server-core";
import express from "express";
import cors from "cors";
import http from "http";
import typeDefs from "./models/schema/index";
import resolvers from "./resolvers";
import connectDb from "./config/db";
import { clearkAuthorizeUser, getRequestAuth } from "./utils/auth/auth";
import { authorizeWsConnection, refreshWsAuthContext } from "./utils/auth/wsAuth";
import { makeExecutableSchema } from "@graphql-tools/schema";
import { WebSocketServer } from "ws";
import { useServer } from "graphql-ws/lib/use/ws";
import { clerkMiddleware } from "@clerk/express";
import redis from "./config/redis";
import { handleStripeWebhook } from "./stripe/stripeWebhookHandler";
import { handleShippoWebhook } from "./shipping/shipping.webhook";
import { checkEnvVars } from "./utils/checkVars";
import { startPayoutCron } from "./cron-jobs/payout.cron";

async function startApolloServer() {
  const requiredVars = [
    "CLERK_PUBLISHABLE_KEY",
    "CLERK_SECRET_KEY",
    "STRIPE_API_KEY",
    "STRIPE_MEMBER_SUBSCRIPTION_ID",
    "SHIPPO_API_KEY",
    "ATLAS_URI",
    "REACT_APP_URL",
  ];

  if (!process.env.REDIS_URL && (!process.env.REDIS_HOST || !process.env.REDIS_PORT)) {
    requiredVars.push("REDIS_HOST", "REDIS_PORT");
  }

  checkEnvVars(requiredVars);

  const app = express();

  app.use(
    express.json({
      verify: (req, res, buf) => {
        req.rawBody = buf.toString();
      },
    }),
  );

  // CORS BEFORE clerk/requireAuth
  app.use(
    cors({
      origin: process.env.ALLOWED_ORIGIN || "http://localhost:5173",
      credentials: true,
    }),
  );

  const clerk = clerkMiddleware({ enableHandshake: false });
  app.use((req, res, next) =>
    clerk(req, res, (err) => {
      if (err) {
        console.error("Clerk middleware error:", err.message);
        return res.status(401).json({ errors: [{ message: "Unauthorized" }] });
      }
      next();
    })
  );

  // DEV: allow impersonation via header or env for local testing only.
  // Opt-in (ALLOW_DEV_IMPERSONATION=true) AND never in production, so a stray
  // x-dev-user-id header can't hijack a session on a misconfigured deploy.
  if (
    process.env.NODE_ENV !== "production" &&
    process.env.ALLOW_DEV_IMPERSONATION === "true"
  ) {
    app.use((req, res, next) => {
      const devUser = req.headers["x-dev-user-id"] || process.env.DEV_USER_ID;
      if (devUser) {
        // clerkMiddleware makes req.auth a function; keep both call styles working.
        const devAuth = {
          ...(getRequestAuth(req) || {}),
          userId: devUser,
          sessionId: getRequestAuth(req)?.sessionId || "dev-session",
        };
        req.auth = Object.assign(() => devAuth, devAuth);
      }
      next();
    });
  }

  app.use((req, res, next) => {
    if (req.path === "/webhook" || req.path.startsWith("/webhook/")) {
      return next();
    }
    if (!getRequestAuth(req)?.userId) {
      return res.status(401).json({ errors: [{ message: "Unauthorized" }] });
    }
    next();
  });

  app.get("/", (req, res) => {
    res.send("hello world");
  });

  app.post(
    "/webhook",
    (req, res, next) => {
      console.log("Using req.rawBody");
      next();
    },
    handleStripeWebhook,
  );

  // Shippo sends plain JSON (no HMAC) — default parser is fine.
  app.post("/webhook/shippo", handleShippoWebhook);

  const httpServer = http.createServer(app);

  const schema = new makeExecutableSchema({ typeDefs, resolvers });

  connectDb();

  const wsServer = new WebSocketServer({
    server: httpServer,

    path: "/subscriptions",
  });

  const serverCleanup = useServer(
    {
      schema,
      // Authenticate the socket up front: the Clerk token travels in
      // connectionParams. Unauthenticated or suspended users are refused at
      // connect time (graphql-ws closes with 4403 when onConnect returns false).
      onConnect: async (ctx) => {
        try {
          ctx.extra.authContext = await authorizeWsConnection(ctx.connectionParams);
          return true;
        } catch (err) {
          console.warn("[WS] connection rejected:", err?.message || err);
          return false;
        }
      },
      // Re-resolve live DB/ban state per subscription operation so accounts
      // banned mid-session can't open new chat subscriptions on an old socket.
      context: async (ctx) => {
        const liveAuth = await refreshWsAuthContext(ctx.extra?.authContext);
        return {
          ...liveAuth,
          redis,
        };
      },
    },
    wsServer
  );

  const server = new ApolloServer({
    schema,
    csrfPrevention: true,
    cache: "bounded",
    plugins: [
      ApolloServerPluginDrainHttpServer({ httpServer }),
      {
        async serverWillStart() {
          return {
            async drainServer() {
              await serverCleanup.dispose();
            },
          };
        },
      },
    ],
    formatError: (error) => {
      if (error.message.startsWith("Database error: ")) {
        return new Error("Internal server error");
      }
      return error;
    },
    context: async (integrationContext) => {
      const authContext = await clearkAuthorizeUser(integrationContext);
      return {
        ...authContext,
        redis,
      };
    },
  });

  await server.start();
  server.applyMiddleware({ app, cors: false });
  // 72h escrow auto-payout (plan-escrow-dispute.md §4). Disabled in tests
  // and one-off scripts via DISABLE_CRON=1.
  if (process.env.DISABLE_CRON !== "1") {
    startPayoutCron();
  }
  httpServer.listen({ port: process.env.PORT || 4000 });
  console.log(`🚀 Server ready at ${server.graphqlPath}`);
}

// Start the server
startApolloServer();
