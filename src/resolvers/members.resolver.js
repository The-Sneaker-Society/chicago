import dotenv from "dotenv";
import { ForbiddenError, UserInputError } from "apollo-server-core";
import { memberService } from "../members/member.service.js";
import { requireAdmin, requireAuth, requireMember } from "../auth/guards.js";

dotenv.config({ path: "config.env" });

const Query = {
  // Directory dump — admin-only (plan.md Wave 3)
  members: requireAdmin(async (parent, args, ctx, info) => {
    try {
      return await memberService.getMembers();
    } catch (e) {
      throw new Error(e);
    }
  }),
  memberById: requireAuth(async (parent, args, ctx, info) => {
    try {
      // Full Member carries PII + Stripe IDs — self or admin only.
      // Everyone else uses publicMemberById (intake, discovery).
      const isAdmin = ctx?.role === "admin";
      const isSelf =
        ctx?.role === "member" &&
        ctx?.dbUser?._id?.toString() === String(args.id);
      if (!isAdmin && !isSelf) {
        throw new ForbiddenError("Member not found");
      }
      return await memberService.getMemberById(args.id);
    } catch (e) {
      if (e instanceof ForbiddenError) {
        throw e;
      }
      if (e.message === "MEMBER_NOT_FOUND" || e.message === "INVALID_MEMBER_ID") {
        throw new Error("Member not found");
      }
      throw new Error(e);
    }
  }),
  publicMemberById: requireAuth(async (parent, args, ctx, info) => {
    try {
      return await memberService.getMemberById(args.id);
    } catch (e) {
      if (e instanceof ForbiddenError) {
        throw e;
      }
      if (e.message === "MEMBER_NOT_FOUND" || e.message === "INVALID_MEMBER_ID") {
        throw new Error("Member not found");
      }
      throw new Error(e);
    }
  }),
  currentMember: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.getCurrentMember(ctx.userId);
    } catch (e) {
      if (e.message === "MEMBER_NOT_FOUND") {
        throw new Error("Member not found");
      }
      throw new Error(e);
    }
  }),
  stripeWidgetData: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.getStripeWidgetData(ctx.dbUser);
    } catch (e) {
      throw new Error(e);
    }
  }),
  subscriptionDetails: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.getSubscriptionDetails(
        ctx.dbUser.stripeCustomerId
      );
    } catch (e) {
      throw new Error(e);
    }
  }),

  revenueSummary: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.getRevenueSummary(ctx.dbUser.contracts);
    } catch (e) {
      throw new Error(e);
    }
  }),

  getDiscoverMembers: requireAuth(async (parent, args, ctx) => {
    try {
      const limit = args.limit ?? 10;
      const offset = args.offset ?? 0;
      return await memberService.getDiscoverMembers(ctx.userId, {
        limit,
        offset,
      });
    } catch (e) {
      throw new Error(e);
    }
  }),

  getServiceMenu: requireAuth(async (parent, args, ctx) => {
    try {
      return await memberService.getServiceMenu(args.memberId);
    } catch (e) {
      if (e.message === "INVALID_MEMBER_ID") throw new UserInputError("Invalid member ID");
      if (e.message === "MEMBER_NOT_FOUND") throw new Error("Member not found");
      throw new Error(e);
    }
  }),
};

const Mutation = {
  // Provisioning mutation: reachable by a signed-in (not yet provisioned)
  // Clerk user, but the clerkId is bound to the verified session so callers
  // can't forge accounts for other identities.
  createMember: requireAuth(async (parent, args, ctx, info) => {
    const { clerkId, email } = args.data || {};
    if (!clerkId || !email) {
      throw new UserInputError("clerkId and email are required", {
        errors: {
          email: !email ? "Email is required." : undefined,
          clerkId: !clerkId ? "clerkId is required." : undefined,
        },
      });
    }

    if (clerkId !== ctx.userId) {
      throw new ForbiddenError("clerkId must match the authenticated user.");
    }

    if (ctx.role !== "member") {
      throw new ForbiddenError("Only members can create a member profile.");
    }

    try {
      return await memberService.createMember(args.data);
    } catch (error) {
      if (error.message === "CLERK_ID_TAKEN") {
        throw new UserInputError(
          "An account with this ID already exists. If this is wrong please contact support",
          {
            errors: {
              clerkId: "An account with this ID already exists.",
            },
          }
        );
      }
      console.error(error);
      throw error;
    }
  }),
  updateMember: requireMember(async (parent, args, ctx, info) => {
    // ctx.dbUser._id is the Mongo id for the requester's member document.
    try {
      return await memberService.updateMember(ctx.dbUser._id, {
        ...args.data,
      });
    } catch (error) {
      throw error;
    }
  }),
  deleteMember: requireMember(async (parent, args, ctx, info) => {
    // Uses ctx.dbUser._id — the same id source as updateMember. The previous
    // implementation used ctx.id, which did not match the Mongo _id used by
    // every other mutation in this domain.
    try {
      return await memberService.deleteMember(ctx.dbUser._id);
    } catch (e) {
      throw new Error(e);
    }
  }),
  onboardMemberToStripe: requireMember(async (parent, args, ctx, info) => {
    // ctx.userId is the Clerk id; the service resolves it to the db member id.
    try {
      return await memberService.onboardMemberToStripe(ctx.userId);
    } catch (error) {
      throw new Error(error);
    }
  }),
  resumeAccountOnboarding: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.resumeAccountOnboarding(ctx.dbUser._id);
    } catch (error) {
      throw new Error(error);
    }
  }),
  syncStripeData: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.syncStripeData(ctx.dbUser.stripeCustomerId);
    } catch (error) {
      if (error.message === "STRIPE_CUSTOMER_ID_MISSING") {
        throw new Error("Stripe customer ID not found for this user.");
      }
      throw new Error("Failed to sync Stripe data.");
    }
  }),
  createMemberSubsctiprion: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.createSubscriptionForCurrentMember(
        ctx.dbUser
      );
    } catch (error) {
      console.error(error);
      throw error;
    }
  }),
  cancelSubscription: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.cancelSubscription(
        ctx.dbUser.stripeCustomerId
      );
    } catch {
      throw new Error("Failed to cancel subscription");
    }
  }),
  pauseSubscription: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.pauseSubscription(
        ctx.dbUser.stripeCustomerId
      );
    } catch {
      throw new Error("Failed to pause subscription");
    }
  }),
  reactivateSubscription: requireMember(async (parent, args, ctx, info) => {
    try {
      return await memberService.reactivateSubscription(
        ctx.dbUser.stripeCustomerId
      );
    } catch {
      throw new Error("Failed to reactivate subscription");
    }
  }),

  followMember: requireMember(async (parent, args, ctx) => {
    try {
      return await memberService.followMember(ctx.userId, args.memberId);
    } catch (e) {
      if (e.message === "MEMBER_NOT_FOUND") {
        throw new Error("Member not found");
      }
      if (e.message === "TARGET_MEMBER_NOT_FOUND") {
        throw new Error("Target member not found");
      }
      throw new Error(e);
    }
  }),

  unfollowMember: requireMember(async (parent, args, ctx) => {
    try {
      return await memberService.unfollowMember(ctx.userId, args.memberId);
    } catch (e) {
      if (e.message === "MEMBER_NOT_FOUND") {
        throw new Error("Member not found");
      }
      throw new Error(e);
    }
  }),

  upsertServiceMenu: requireMember(async (parent, args, ctx) => {
    try {
      return await memberService.upsertServiceMenu(ctx.dbUser._id, args.items);
    } catch (e) {
      if (e.message === "VALIDATION_ERROR") {
        throw new UserInputError("Invalid service menu item", { errors: { items: e.message } });
      }
      if (e.message === "INVALID_MEMBER_ID") throw new UserInputError("Invalid member ID");
      if (e.message === "MEMBER_NOT_FOUND") throw new Error("Member not found");
      throw new Error(e);
    }
  }),
};

const Member = {
  async clients(parent, args, ctx, info) {
    try {
      const targetMember = ctx?.role === "admin" ? parent : ctx?.dbUser;
      if (!targetMember) return [];
      return await memberService.getClientsForMember(targetMember);
    } catch (e) {
      throw new Error(e);
    }
  },

  async contracts(parent, args, ctx, info) {
    try {
      const targetMember = ctx?.role === "admin" ? parent : ctx?.dbUser;
      if (!targetMember) return [];
      return await memberService.getContractsForMember(targetMember);
    } catch (e) {
      throw new Error(e);
    }
  },
  async products(parent, args, ctx, info) {
    try {
      return await memberService.getProductsForMember(parent._id);
    } catch (e) {
      throw new Error(e);
    }
  },
  async qrWidgetData(parent, args, ctx, info) {
    try {
      const targetMember = ctx?.role === "admin" ? parent : ctx?.dbUser;
      if (!targetMember) {
        return { image: "", url: "", contractsDisabled: Boolean(parent?.contractsDisabled) };
      }
      return await memberService.getQrWidgetData(targetMember);
    } catch (error) {
      throw new Error(error);
    }
  },
  async chats(parent, args, ctx, info) {
    try {
      // Scoped: a member's chat list is visible to that member or an admin.
      // Anyone else (including other members/clients via memberById) gets [].
      const isAdmin = ctx?.role === "admin";
      const isSelf =
        ctx?.role === "member" &&
        ctx?.dbUser?._id?.toString() === parent?._id?.toString();
      if (!isAdmin && !isSelf) {
        return [];
      }
      return await memberService.getChatsForMember(parent._id);
    } catch (error) {
      throw new Error(error);
    }
  },
  async isSubscribed(parent, args, ctx, info) {
    try {
      return await memberService.getIsSubscribed(parent);
    } catch (error) {
      throw new Error(error);
    }
  },
  async isOnboardedWithStripe(parent, args, ctx, info) {
    try {
      return await memberService.getIsOnboardedWithStripe(parent);
    } catch (error) {
      throw new Error(error);
    }
  },

  async following(parent) {
    try {
      return await memberService.getFollowing(parent);
    } catch (e) {
      throw new Error(e);
    }
  },

  async followers(parent) {
    try {
      return await memberService.getFollowers(parent);
    } catch (e) {
      throw new Error(e);
    }
  },

  async serviceMenu(parent) {
    // Graceful fallback for legacy docs where serviceMenu is undefined — avoids
    // non-null violation on Member.serviceMenu: [ServiceMenuItem!]!
    return parent.serviceMenu || [];
  },
  contractsDisabled(parent) {
    return Boolean(parent.contractsDisabled);
  },
};

const PublicMember = {
  // Suspended/inactive members can't take contracts — surface that through the
  // existing flag so intake UIs disable ordering without a schema change.
  contractsDisabled(parent) {
    return Boolean(
      parent.contractsDisabled ||
        parent.isActive === false ||
        parent.deletedAt ||
        parent.suspendedAt
    );
  },
};

export default { Query, Mutation, Member, PublicMember };
