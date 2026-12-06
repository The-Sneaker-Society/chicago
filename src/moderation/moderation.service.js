import path from "path";
import { memberRepository } from "../members/member.repository.js";
import { userRepository } from "../users/user.repository.js";
// Infra services (stripe, email) may be called from any domain service.
import * as stripeService from "../stripe/stripe.service.js";
import { sendEmail } from "../utils/sendEmail.js";
import { PUBLIC_SUSPENSION_REASON } from "../contracts/contract.constants.js";
import {
  moderationAction,
  moderationErrors,
  partyRole,
  SUSPENSION_EMAIL_SUBJECT,
} from "./moderation.constants.js";

const SUPPORT_EMAIL = () =>
  process.env.EMAIL_FROM || "support@thesneakersociety.com";

const SUSPENDED_TEMPLATE = path.resolve(
  __dirname,
  "../emails/account_suspended.html"
);

const resolveParty = (role) => {
  if (role === partyRole.member) {
    return {
      isMember: true,
      find: (id) => memberRepository.findById(id),
      update: (id, updates) => memberRepository.updateById(id, updates),
    };
  }
  if (role === partyRole.client || role === partyRole.user) {
    return {
      isMember: false,
      find: (id) => userRepository.findById(id),
      update: (id, updates) => userRepository.updateUserById(id, updates),
    };
  }
  throw new Error(moderationErrors.INVALID_PARTY_ROLE);
};

const hasBanEntry = (doc) =>
  (doc?.moderationHistory || []).some((h) => h?.action === moderationAction.ban);

/**
 * Centralized, idempotent account suspension.
 *
 * - Sets isActive:false + suspendedAt (first ban timestamp is preserved).
 * - NEVER writes deletedAt: that field is reserved for self-deletion so an
 *   unban can never collide with (or resurrect) a self-deleted account.
 * - Members: immediately cancels the Stripe subscription (fail-safe).
 * - First suspension only: appends a BAN moderationHistory entry and sends the
 *   neutral suspension email (fail-safe). Repeat calls (e.g. approveReturnFor-
 *   Refund followed by completeReturnForRefund) change nothing but still retry
 *   the subscription cancel.
 *
 * Side-effect failures are logged and never roll the ban back.
 */
export const banAccount = async ({
  partyId,
  partyRole: role,
  adminActor,
  internalReason,
  publicReason,
} = {}) => {
  if (!partyId) throw new Error(moderationErrors.INVALID_PARTY_ID);
  const party = resolveParty(role);

  const doc = await party.find(partyId);
  if (!doc) throw new Error(moderationErrors.ACCOUNT_NOT_FOUND);

  const alreadySuspended = doc.isActive === false && Boolean(doc.suspendedAt);

  if (!alreadySuspended) {
    const now = new Date();
    const actor = adminActor || "admin";
    const publicMessage = publicReason || PUBLIC_SUSPENSION_REASON;
    await party.update(partyId, {
      isActive: false,
      suspendedAt: doc.suspendedAt || now,
      bannedBy: actor,
      banReason: publicMessage,
      $push: {
        moderationHistory: {
          action: moderationAction.ban,
          at: now,
          by: actor,
          internalReason: internalReason || "",
          publicReason: publicMessage,
        },
      },
    });
  }

  if (party.isMember && doc.stripeCustomerId) {
    try {
      await stripeService.cancelMemberSubscriptionImmediately(doc.stripeCustomerId);
    } catch (err) {
      console.error(
        `[MODERATION] failed to cancel subscription for member ${partyId}:`,
        err?.message || err
      );
    }
  }

  if (!alreadySuspended && doc.email) {
    try {
      await sendEmail(
        SUSPENSION_EMAIL_SUBJECT,
        doc.email,
        { firstName: doc.firstName || "", supportEmail: SUPPORT_EMAIL() },
        SUSPENDED_TEMPLATE
      );
    } catch (err) {
      console.error(
        `[MODERATION] failed to send suspension email to ${party.isMember ? "member" : "client"} ${partyId}:`,
        err?.message || err
      );
    }
  }

  return { alreadySuspended };
};

/**
 * Lifts a suspension. Idempotent: an account that isn't suspended is left
 * untouched (no history spam). Preserves contractsDisabled, and only clears the
 * legacy deletedAt marker when it was written by an old-style ban (BAN history
 * entry or banReason present) — a plain self-deleted account stays deleted.
 */
export const unbanAccount = async ({
  partyId,
  partyRole: role,
  adminActor,
  internalReason,
} = {}) => {
  if (!partyId) throw new Error(moderationErrors.INVALID_PARTY_ID);
  const party = resolveParty(role);

  const doc = await party.find(partyId);
  if (!doc) throw new Error(moderationErrors.ACCOUNT_NOT_FOUND);

  const legacyBanMarker = Boolean(doc.deletedAt) && (hasBanEntry(doc) || Boolean(doc.banReason));
  const isSuspended =
    doc.isActive === false || Boolean(doc.suspendedAt) || legacyBanMarker;
  if (!isSuspended) {
    return { alreadyActive: true };
  }

  const now = new Date();
  const actor = adminActor || "admin";
  const updates = {
    isActive: true,
    suspendedAt: null,
    bannedBy: null,
    banReason: null,
    $push: {
      moderationHistory: {
        action: moderationAction.unban,
        at: now,
        by: actor,
        internalReason: internalReason || "",
        publicReason: "",
      },
    },
  };
  if (legacyBanMarker) {
    updates.deletedAt = null;
  }

  await party.update(partyId, updates);
  return { alreadyActive: false };
};

export const moderationService = { banAccount, unbanAccount };
