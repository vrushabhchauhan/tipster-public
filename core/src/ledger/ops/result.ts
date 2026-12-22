import type { z } from "zod";
import {
  SUMMARY_MAX,
  envelopeError,
  fail,
  toTimestamp,
  tripSchema,
  type FailEnvelope,
  type HistoryEntry,
  type LedgerErrorCode,
  type RandomIndex,
  type Trip,
  type TripBody,
} from "../../contracts/index.js";

/**
 * What an operation may read from outside its arguments. Operations read no other clock and
 * no other random source.
 */
export interface OpContext {
  /** The clock. An operation calls it once. */
  readonly now: () => Date;
  /** The random source for new ids (see `newMemberId` and `newItemId`). */
  readonly random: RandomIndex;
}

/** The tool names that a history entry records (ADR-002 §6). `price_search` records its keep step (TIP-207). */
export type LedgerTool = "trip_upsert" | "member_upsert" | "member_remove" | "item_upsert" | "item_status" | "price_search";

/**
 * A successful operation.
 *
 * - `changed: true`: `trip` has the new body and passed `tripSchema`. Its `version`,
 *   `updated_at` and `history` are those of the input (M1-CEO-7). `entry` is the history entry
 *   that the store appends when it saves. A trip create also has `changed: true`, with
 *   `version` 1, an empty history and `entry: null` (ADR-002 §6).
 * - `changed: false`: a no-op. `trip` is the input object itself and `entry` is `null`. The
 *   caller saves nothing (L1-3).
 */
export interface OpSuccess {
  readonly ok: true;
  readonly changed: boolean;
  readonly trip: Trip;
  readonly entry: HistoryEntry | null;
  /** One line for the user. It can hold trip content (ADR-002 §8). */
  readonly summary: string;
  /** The id of the trip, member or item that the operation created or targeted. */
  readonly subject_id: string;
}

/**
 * The result of an operation: a success, or a failure envelope with one ledger error. On a
 * failure the input trip is unchanged and nothing must be saved.
 */
export type OpResult = OpSuccess | FailEnvelope;

/** Builds a failure envelope with one ledger error. The message holds no trip content. */
export function failure(code: LedgerErrorCode, message: string, now: Date): FailEnvelope {
  return fail(envelopeError(code, message, { source: "ledger" }), { now, sources_failed: ["ledger"] });
}

/**
 * Describes the first issue of a zod error with no user content: the path and, for custom
 * checks from the contracts, their fixed message. Other zod messages can echo input (for
 * example an unknown key), so only the issue code is used for them.
 */
export function describeIssue(error: z.ZodError, prefix = ""): string {
  const [issue] = error.issues;
  if (issue === undefined) {
    return "The input is not valid.";
  }
  const path = [prefix, ...issue.path.map(String)].filter((part) => part !== "").join(".");
  const where = path === "" ? "the input" : path;
  const detail = issue.code === "custom" ? issue.message : `failed the ${issue.code} check.`;
  return `Not valid at ${where}: ${detail}`;
}

/** Builds an `INVALID_INPUT` failure from a zod error. */
export function invalid(error: z.ZodError, now: Date, prefix = ""): FailEnvelope {
  return failure("INVALID_INPUT", describeIssue(error, prefix), now);
}

/** Parses a command. Returns the value, or an `INVALID_INPUT` failure. */
export function parseCommand<S extends z.ZodType>(
  schema: S,
  input: unknown,
  now: Date,
): { ok: true; value: z.output<S> } | { ok: false; error: FailEnvelope } {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, error: invalid(parsed.error, now) };
  }
  return { ok: true, value: parsed.data };
}

/** Most attempts to draw an id that the trip does not use yet. */
export const ID_ATTEMPTS = 16;

/**
 * Draws ids from `make` until one is not in `taken`.
 *
 * @throws Error after {@link ID_ATTEMPTS} taken ids. With `crypto.randomInt` this does not
 *   happen in practice. It means that an injected random source is broken.
 */
export function uniqueId(make: () => string, taken: ReadonlySet<string>): string {
  for (let attempt = 0; attempt < ID_ATTEMPTS; attempt += 1) {
    const id = make();
    if (!taken.has(id)) {
      return id;
    }
  }
  throw new Error("The random source gave only ids that the trip already uses.");
}

/**
 * Returns `list[index]`.
 *
 * @throws RangeError when the index is outside the list. Callers pass only checked indexes.
 */
export function pick<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) {
    throw new RangeError("The index is outside the list.");
  }
  return value;
}

/** Returns the body of a trip: the part that a history entry stores as `previous`. */
export function bodyOf(trip: Trip): TripBody {
  return {
    name: trip.name,
    destination: trip.destination,
    start: trip.start,
    end: trip.end,
    currency: trip.currency,
    members: trip.members,
    items: trip.items,
  };
}

function sortKeys(_key: string, value: unknown): unknown {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  return value;
}

/** Returns true when two JSON values are equal, whatever the key order. */
export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a, sortKeys) === JSON.stringify(b, sortKeys);
}

/** Returns the keys whose values differ between two objects, in sorted order. */
export function changedKeys(before: object, after: object, ignore: readonly string[] = []): string[] {
  const left: Record<string, unknown> = { ...before };
  const right: Record<string, unknown> = { ...after };
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  return [...keys].filter((key) => !ignore.includes(key) && !sameJson(left[key], right[key])).sort();
}

/** Puts `text` in single quotes for a summary. */
export function quote(text: string): string {
  return `'${text}'`;
}

/**
 * Money text in summaries: the views' en-IN formatter (TIP-107), so a summary shows ₹4,200 and
 * ₹1,23,456.78 like the views do (M1-CEO-16, M1-CEO-21).
 */
export { formatMoney } from "../views/format.js";

/** Cuts a summary to {@link SUMMARY_MAX} code points. A cut summary ends in "…". */
export function fitSummary(summary: string): string {
  const points = Array.from(summary);
  if (points.length <= SUMMARY_MAX) {
    return summary;
  }
  return `${points.slice(0, SUMMARY_MAX - 1).join("")}…`;
}

/**
 * Builds the changed result from a new body (M1-CEO-7). The returned trip has the new body and
 * the input's `version`, `updated_at` and `history`. The store owns those fields: it adds 1 to
 * `version`, sets `updated_at`, appends `entry` and keeps the newest 20 entries.
 * `entry.version` is the version that the save produces (input `version` plus 1), `entry.at` is
 * the operation clock and `entry.previous` is the old body. The trip must pass `tripSchema`,
 * else the operation fails with `INVALID_INPUT` and changes nothing.
 */
export function commit(
  trip: Trip,
  body: TripBody,
  tool: LedgerTool,
  summary: string,
  now: Date,
  subjectId: string,
): OpResult {
  const fitted = fitSummary(summary);
  const entry: HistoryEntry = {
    version: trip.version + 1,
    at: toTimestamp(now),
    tool,
    summary: fitted,
    previous: bodyOf(trip),
  };
  return checked({ ...trip, ...body }, now, (parsed) => ({
    ok: true,
    changed: true,
    trip: parsed,
    entry,
    summary: fitted,
    subject_id: subjectId,
  }));
}

/**
 * The final check of every changed trip: parses `trip` with `tripSchema` and returns
 * `build(parsed)`. When the parse fails, returns an `INVALID_INPUT` failure and changes nothing.
 */
export function checked(trip: unknown, now: Date, build: (parsed: Trip) => OpSuccess): OpResult {
  const parsed = tripSchema.safeParse(trip);
  if (!parsed.success) {
    return invalid(parsed.error, now, "trip");
  }
  return build(parsed.data);
}

/** A no-op result: the input trip itself, no history entry, nothing to save. */
export function unchanged(trip: Trip, summary: string, subjectId: string): OpSuccess {
  return { ok: true, changed: false, trip, entry: null, summary: fitSummary(summary), subject_id: subjectId };
}
