/**
 * Single source of truth for member-ledger vocabularies. Values are the exact
 * strings persisted in Mongo — never change them here without a data migration.
 */

// What the debt is for
export const ledgerEntryType = Object.freeze({
  returnLabel: "RETURN_LABEL",
  outboundShipping: "OUTBOUND_SHIPPING",
  other: "OTHER",
});

// Lifecycle of a single entry; amounts track progress, status is the flag
export const ledgerEntryStatus = Object.freeze({
  outstanding: "OUTSTANDING",
  settled: "SETTLED",
  writtenOff: "WRITTEN_OFF",
});

export const ledgerErrors = Object.freeze({
  MEMBER_NOT_FOUND: "MEMBER_NOT_FOUND",
  CONTRACT_NOT_FOUND: "CONTRACT_NOT_FOUND",
  INVALID_AMOUNT: "INVALID_AMOUNT",
  ENTRY_NOT_FOUND: "ENTRY_NOT_FOUND",
  ENTRY_NOT_OUTSTANDING: "ENTRY_NOT_OUTSTANDING",
});

// Configurable soft debt cap (cents): blocks new contracts for members
// whose outstanding ledger balance reaches or exceeds the cap.
// Override priority: member.debtCapOverrideCents > env > default ($50).
// Setting override to 0 disables enforcement for that member.
export const DEFAULT_MEMBER_DEBT_SOFT_CAP_CENTS = 5000;

const parseNonNegativeInt = (val) => {
  if (val === null || val === undefined) return null;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }
  if (typeof val === "number") {
    return Number.isInteger(val) && val >= 0 ? val : null;
  }
  return null;
};

export function getMemberDebtCapCents(member) {
  const memberOverride = parseNonNegativeInt(member?.debtCapOverrideCents);
  if (memberOverride !== null) {
    return memberOverride;
  }
  const envCap = parseNonNegativeInt(process.env.MEMBER_DEBT_SOFT_CAP_CENTS);
  if (envCap !== null) {
    return envCap;
  }
  return DEFAULT_MEMBER_DEBT_SOFT_CAP_CENTS;
}
