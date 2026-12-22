import type { Status } from "../../contracts/index.js";

/**
 * The kind of one status move (ADR-002 §3).
 *
 * - `noop`: same status. Nothing changes (L1-3).
 * - `forward`: a forward move. It can skip steps.
 * - `cancel`: a move to `cancelled`. It sets `cancelled_from` and takes an optional `refunded_amount`.
 * - `reopen`: `booked` → `pending` or `cancelled` → `pending`. It drops `cancelled_from` and `refunded_amount`.
 * - `illegal`: every other move. The operation returns `ILLEGAL_TRANSITION`.
 */
export type TransitionKind = "noop" | "forward" | "cancel" | "reopen" | "illegal";

/**
 * The full 6 × 6 transition table of ADR-002 §3 as data. Row: current status. Column: requested status.
 */
export const TRANSITIONS: Readonly<Record<Status, Readonly<Record<Status, TransitionKind>>>> = {
  idea: {
    idea: "noop",
    shortlisted: "forward",
    pending: "forward",
    booked: "forward",
    paid: "forward",
    cancelled: "cancel",
  },
  shortlisted: {
    idea: "illegal",
    shortlisted: "noop",
    pending: "forward",
    booked: "forward",
    paid: "forward",
    cancelled: "cancel",
  },
  pending: {
    idea: "illegal",
    shortlisted: "illegal",
    pending: "noop",
    booked: "forward",
    paid: "forward",
    cancelled: "cancel",
  },
  booked: {
    idea: "illegal",
    shortlisted: "illegal",
    pending: "reopen",
    booked: "noop",
    paid: "forward",
    cancelled: "cancel",
  },
  paid: {
    idea: "illegal",
    shortlisted: "illegal",
    pending: "illegal",
    booked: "illegal",
    paid: "noop",
    cancelled: "cancel",
  },
  cancelled: {
    idea: "illegal",
    shortlisted: "illegal",
    pending: "reopen",
    booked: "illegal",
    paid: "illegal",
    cancelled: "noop",
  },
};

/** An item field that a status can require. */
export type RequiredField = "price" | "payer_id";

/**
 * Fields that an item must have in each status (ADR-002 §3, "Required fields per status").
 * The operation checks them after it applies the call's own amount, payer and split.
 */
export const REQUIRED_FIELDS: Readonly<Record<Status, readonly RequiredField[]>> = {
  idea: [],
  shortlisted: [],
  pending: [],
  booked: [],
  paid: ["price", "payer_id"],
  cancelled: [],
};

/** Returns the kind of the move from `from` to `to`. */
export function transitionKind(from: Status, to: Status): TransitionKind {
  return TRANSITIONS[from][to];
}
