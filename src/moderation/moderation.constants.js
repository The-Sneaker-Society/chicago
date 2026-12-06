// Persisted vocabulary for moderationHistory[].action — never rename values
// without a data migration.
export const moderationAction = Object.freeze({
  ban: "BAN",
  unban: "UNBAN",
});

export const moderationErrors = Object.freeze({
  ACCOUNT_NOT_FOUND: "ACCOUNT_NOT_FOUND",
  INVALID_PARTY_ROLE: "INVALID_PARTY_ROLE",
  INVALID_PARTY_ID: "INVALID_PARTY_ID",
});

// partyRole values accepted by banAccount/unbanAccount.
export const partyRole = Object.freeze({
  member: "member",
  client: "client",
  // "user" is the legacy name for the client-side account (Users collection).
  user: "user",
});

export const SUSPENSION_EMAIL_SUBJECT =
  "Your Sneaker Society account has been suspended";
