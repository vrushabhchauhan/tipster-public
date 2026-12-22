import {
  DEFAULT_CURRENCY,
  foldName,
  SCHEMA_VERSION,
  newMemberId,
  newTripId,
  toTimestamp,
  tripDatesIssue,
  type Member,
  type Trip,
} from "../../contracts/index.js";
import { createTripCommandSchema, updateTripCommandSchema } from "./commands.js";
import {
  bodyOf,
  changedKeys,
  checked,
  commit,
  failure,
  fitSummary,
  parseCommand,
  quote,
  uniqueId,
  unchanged,
  type OpContext,
  type OpResult,
} from "./result.js";

/**
 * `trip_upsert` without a trip id (ADR-002 §7 tool 1, L1-9): creates a trip with a new id,
 * `version` 1, the given members (in the given order) and currency (default `INR`).
 * `destination`, `start` and `end` are optional (M1-CEO-24). A trip with no dates lists every
 * item under "Unscheduled". A create adds no history entry (ADR-002 §6), so `entry` is `null`.
 *
 * Fails with `INVALID_INPUT` when the command fails its schema, only one of `start` and `end`
 * is given, `end` is before `start`, or two member names are equal after trim and case folding.
 */
export function createTrip(input: unknown, ctx: OpContext): OpResult {
  const now = ctx.now();
  const parsed = parseCommand(createTripCommandSchema, input, now);
  if (!parsed.ok) {
    return parsed.error;
  }
  const command = parsed.value;
  const dates = tripDatesIssue(command.start, command.end);
  if (dates !== null) {
    return failure("INVALID_INPUT", dates, now);
  }
  const names = command.members ?? [];
  if (new Set(names.map(foldName)).size !== names.length) {
    return failure("INVALID_INPUT", "Member names must be unique after trim and case folding.", now);
  }
  const taken = new Set<string>();
  const members: Member[] = names.map((displayName) => {
    const id = uniqueId(() => newMemberId(ctx.random), taken);
    taken.add(id);
    return { id, display_name: displayName };
  });
  const at = toTimestamp(now);
  // Every field was checked above. The new trip still gets the same final tripSchema check
  // as every other change (see commit()).
  const trip: Trip = {
    schema_version: SCHEMA_VERSION,
    id: newTripId(ctx.random),
    version: 1,
    name: command.name,
    // An absent field stays absent, so the trip file has no undefined keys.
    ...(command.destination === undefined ? {} : { destination: command.destination }),
    ...(command.start === undefined ? {} : { start: command.start }),
    ...(command.end === undefined ? {} : { end: command.end }),
    currency: command.currency ?? DEFAULT_CURRENCY,
    created_at: at,
    updated_at: at,
    members,
    items: [],
    history: [],
  };
  const count = members.length === 1 ? "1 member" : `${String(members.length)} members`;
  return checked(trip, now, (parsed) => ({
    ok: true,
    changed: true,
    trip: parsed,
    entry: null,
    summary: fitSummary(`Created trip ${quote(command.name)} with ${count}.`),
    subject_id: parsed.id,
  }));
}

/**
 * `trip_upsert` with a trip id (ADR-002 §7 tool 1, L1-9): updates any of `name`,
 * `destination`, `start`, `end` and `currency`.
 *
 * - `start` and `end` must stay both set or both absent, with `end` on or after `start`. A trip
 *   with no dates gets both in one command (M1-CEO-24).
 * - The currency can change only while no item has a price. Else `INVALID_INPUT`.
 * - `members` is allowed only on create. Later changes use `member_upsert`.
 * - A command that changes nothing is a no-op: no new version and no history entry.
 */
export function updateTrip(trip: Trip, input: unknown, ctx: OpContext): OpResult {
  const now = ctx.now();
  if (typeof input === "object" && input !== null && "members" in input) {
    return failure("INVALID_INPUT", "members is allowed only when a trip is created. Use member_upsert.", now);
  }
  const parsed = parseCommand(updateTripCommandSchema, input, now);
  if (!parsed.ok) {
    return parsed.error;
  }
  const command = parsed.value;
  const body = bodyOf(trip);
  const next = {
    ...body,
    name: command.name ?? body.name,
    destination: command.destination ?? body.destination,
    start: command.start ?? body.start,
    end: command.end ?? body.end,
    currency: command.currency ?? body.currency,
  };
  const dates = tripDatesIssue(next.start, next.end);
  if (dates !== null) {
    return failure("INVALID_INPUT", dates, now);
  }
  if (next.currency !== body.currency && trip.items.some((item) => item.price !== undefined)) {
    return failure("INVALID_INPUT", "The currency cannot change after an item has a price.", now);
  }
  const changed = changedKeys(body, next);
  if (changed.length === 0) {
    return unchanged(trip, `Nothing changed in trip ${quote(trip.name)}.`, trip.id);
  }
  return commit(trip, next, "trip_upsert", `Updated trip ${quote(next.name)}: ${changed.join(", ")}.`, now, trip.id);
}
