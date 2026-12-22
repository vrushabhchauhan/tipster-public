import { MEMBERS_MAX, foldName, newMemberId, type Trip } from "../../contracts/index.js";
import { memberRemoveCommandSchema, memberUpsertCommandSchema } from "./commands.js";
import {
  bodyOf,
  commit,
  failure,
  parseCommand,
  quote,
  uniqueId,
  unchanged,
  type OpContext,
  type OpResult,
} from "./result.js";

/**
 * `member_upsert` (ADR-002 §1 member rules, §7 tool 3, L1-2).
 *
 * - No `member_id`: adds a member at the end of member order. A new member joins no existing split.
 * - With `member_id`: renames that member. Items refer to members by id, so no item changes.
 * - Display names must be unique after trim and case folding. A rename that keeps the folded
 *   name of the same member (for example "asha" to "Asha") is allowed.
 * - A rename to the exact same name is a no-op.
 *
 * Fails with `INVALID_INPUT` (schema, duplicate name, more than 50 members) or `NOT_FOUND`.
 */
export function upsertMember(trip: Trip, input: unknown, ctx: OpContext): OpResult {
  const now = ctx.now();
  const parsed = parseCommand(memberUpsertCommandSchema, input, now);
  if (!parsed.ok) {
    return parsed.error;
  }
  const { member_id: memberId, display_name: displayName } = parsed.value;
  const folded = foldName(displayName);
  const clash = trip.members.find((member) => member.id !== memberId && foldName(member.display_name) === folded);
  if (memberId === undefined) {
    if (trip.members.length >= MEMBERS_MAX) {
      return failure("INVALID_INPUT", `A trip can have at most ${String(MEMBERS_MAX)} members.`, now);
    }
    if (clash !== undefined) {
      return failure("INVALID_INPUT", `Member ${clash.id} already has this name after trim and case folding.`, now);
    }
    const id = uniqueId(() => newMemberId(ctx.random), new Set(trip.members.map((member) => member.id)));
    const members = [...trip.members, { id, display_name: displayName }];
    return commit(trip, { ...bodyOf(trip), members }, "member_upsert", `Added member ${quote(displayName)}.`, now, id);
  }
  const current = trip.members.find((member) => member.id === memberId);
  if (current === undefined) {
    return failure("NOT_FOUND", `Member ${memberId} was not found.`, now);
  }
  if (current.display_name === displayName) {
    return unchanged(trip, `Nothing changed: member ${quote(displayName)} already has this name.`, memberId);
  }
  if (clash !== undefined) {
    return failure("INVALID_INPUT", `Member ${clash.id} already has this name after trim and case folding.`, now);
  }
  const members = trip.members.map((member) =>
    member.id === memberId ? { id: memberId, display_name: displayName } : member,
  );
  const summary = `Renamed member ${quote(current.display_name)} to ${quote(displayName)}.`;
  return commit(trip, { ...bodyOf(trip), members }, "member_upsert", summary, now, memberId);
}

/**
 * `member_remove` (ADR-002 §1 member rules, §7 tool 4, L1-2). Removes a member that no item
 * (any status, `cancelled` included) uses as `payer_id` or in `split.members`. Else
 * `INVALID_INPUT`, and the message lists the item ids. An unknown id is `NOT_FOUND`.
 */
export function removeMember(trip: Trip, input: unknown, ctx: OpContext): OpResult {
  const now = ctx.now();
  const parsed = parseCommand(memberRemoveCommandSchema, input, now);
  if (!parsed.ok) {
    return parsed.error;
  }
  const memberId = parsed.value.member_id;
  const current = trip.members.find((member) => member.id === memberId);
  if (current === undefined) {
    return failure("NOT_FOUND", `Member ${memberId} was not found.`, now);
  }
  const users = trip.items
    .filter((item) => item.payer_id === memberId || item.split?.members.includes(memberId) === true)
    .map((item) => item.id);
  if (users.length > 0) {
    return failure("INVALID_INPUT", `Member ${memberId} is used by items: ${users.join(", ")}.`, now);
  }
  const members = trip.members.filter((member) => member.id !== memberId);
  const summary = `Removed member ${quote(current.display_name)}.`;
  return commit(trip, { ...bodyOf(trip), members }, "member_remove", summary, now, memberId);
}
