/**
 * Pure ledger operations (TIP-104, ADR-002 §1 to §3 and §7). Each operation takes a valid trip
 * and an unchecked command. It returns the changed trip body with the history entry that the
 * store appends (M1-CEO-7), a no-op result, or a failure envelope. Operations do no I/O, and do
 * not change `version`, `updated_at` or `history`. They read the time and random values only
 * through the {@link OpContext} that the caller passes.
 *
 * Splits are stored and checked here. Balances and settle-up are TIP-105 and TIP-106.
 */
export * from "./commands.js";
export { createTrip, updateTrip } from "./trip.js";
export { removeMember, upsertMember } from "./members.js";
export { setItemStatus, upsertItem } from "./items.js";
export {
  SHORTLIST_MAX,
  shortlistItems,
  type ShortlistDraft,
  type ShortlistEntry,
  type ShortlistPrice,
  type ShortlistResult,
} from "./shortlist.js";
export { ID_ATTEMPTS, type LedgerTool, type OpContext, type OpResult, type OpSuccess } from "./result.js";
export { REQUIRED_FIELDS, TRANSITIONS, transitionKind, type RequiredField, type TransitionKind } from "./transitions.js";
