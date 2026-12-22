import {
  ITEMS_MAX,
  itemSchema,
  newItemId,
  toTimestamp,
  type Item,
  type Price,
  type Split,
  type Status,
  type Trip,
} from "../../contracts/index.js";
import {
  itemStatusCommandSchema,
  itemUpsertCommandSchema,
  type PriceInput,
} from "./commands.js";
import {
  bodyOf,
  changedKeys,
  commit,
  failure,
  formatMoney,
  invalid,
  parseCommand,
  pick,
  quote,
  uniqueId,
  unchanged,
  type OpContext,
  type OpResult,
} from "./result.js";
import { countedAmount, isCounted } from "../money/index.js";
import { REQUIRED_FIELDS, transitionKind, type TransitionKind } from "./transitions.js";

/** An item while an operation builds it. `itemSchema` checks it before it enters the trip. */
type Draft = Readonly<Record<string, unknown>>;

/** Sets `key` to `value`. `undefined` keeps the field. `null` removes it. */
function patch(draft: Draft, key: string, value: unknown): Draft {
  if (value === undefined) {
    return draft;
  }
  if (value === null) {
    return Object.fromEntries(Object.entries(draft).filter(([name]) => name !== key));
  }
  return { ...draft, [key]: value };
}

/** Fields that `item_upsert` copies from the command as given. */
const PLAIN_FIELDS = [
  "type",
  "title",
  "travel_mode",
  "date",
  "time",
  "google_place_id",
  "refunded_amount",
  "link",
  "notes",
] as const;

/**
 * Makes a stored price. A `logged` price gets `logged_at` now, except when it repeats the
 * current logged amount and currency, which keeps the current price. A `fetched` price keeps
 * the `fetched_at` it brings. The currency defaults to the trip currency.
 */
function toPrice(input: PriceInput, trip: Trip, at: string, current: Price | undefined): Price {
  const currency = input.currency ?? trip.currency;
  if (input.source === "fetched") {
    const provider = input.provider === undefined ? {} : { provider: input.provider };
    return { amount_minor: input.amount_minor, currency, source: "fetched", ...provider, fetched_at: input.fetched_at };
  }
  if (current?.source === "logged" && current.amount_minor === input.amount_minor && current.currency === currency) {
    return current;
  }
  return { amount_minor: input.amount_minor, currency, source: "logged", logged_at: at };
}

/**
 * Puts the split members (and their shares) in the trip's member order, as the trip schema
 * requires. Returns null when a split member is not a trip member.
 */
function orderSplit(split: Split, trip: Trip): Split | null {
  const order = new Map(trip.members.map((member, index) => [member.id, index]));
  const pairs: { id: string; rank: number; share: number }[] = [];
  for (const [index, id] of split.members.entries()) {
    const rank = order.get(id);
    if (rank === undefined) {
      return null;
    }
    pairs.push({ id, rank, share: split.mode === "shares" ? pick(split.shares, index) : 1 });
  }
  pairs.sort((a, b) => a.rank - b.rank);
  const members = pairs.map((pair) => pair.id);
  if (split.mode === "equal") {
    return { mode: "equal", members };
  }
  return { mode: "shares", members, shares: pairs.map((pair) => pair.share) };
}

/** The price, payer and split that one call sets. `null` removes the field. */
interface MoneyFields {
  price?: PriceInput | null | undefined;
  payer_id?: string | null | undefined;
  split?: Split | null | undefined;
}

/**
 * Applies a call's price, payer and split (ADR-002 §3). When the call sets a price or a payer
 * and the item has no split, adds the default split: `equal` over all current members (none
 * when the trip has no members). Returns an error message when the payer or a split member is
 * not a trip member.
 */
function applyMoney(
  draft: Draft,
  fields: MoneyFields,
  trip: Trip,
  current: Item | undefined,
  at: string,
): { ok: true; draft: Draft } | { ok: false; message: string } {
  const isMember = new Set(trip.members.map((member) => member.id));
  let next = draft;
  if (fields.price !== undefined) {
    next = patch(next, "price", fields.price === null ? null : toPrice(fields.price, trip, at, current?.price));
  }
  if (typeof fields.payer_id === "string" && !isMember.has(fields.payer_id)) {
    return { ok: false, message: "payer_id is not a member of this trip." };
  }
  next = patch(next, "payer_id", fields.payer_id);
  if (fields.split !== undefined && fields.split !== null) {
    const ordered = orderSplit(fields.split, trip);
    if (ordered === null) {
      return { ok: false, message: "split.members holds an id that is not a member of this trip." };
    }
    next = patch(next, "split", ordered);
  } else {
    next = patch(next, "split", fields.split);
  }
  const setsMoney =
    (fields.price !== undefined && fields.price !== null) || typeof fields.payer_id === "string";
  if (setsMoney && next.split === undefined && trip.members.length > 0) {
    next = patch(next, "split", { mode: "equal", members: trip.members.map((member) => member.id) });
  }
  return { ok: true, draft: next };
}

/**
 * Checks the required fields of `status` (ADR-002 §3) and then the item schema. Returns the
 * item, or the failure.
 */
function checkItem(draft: Draft, status: Status, now: Date): { ok: true; item: Item } | { ok: false; result: OpResult } {
  const missing = REQUIRED_FIELDS[status].find((field) => draft[field] === undefined);
  if (missing !== undefined) {
    return { ok: false, result: failure("INVALID_INPUT", `A ${status} item needs ${missing}.`, now) };
  }
  const parsed = itemSchema.safeParse(draft);
  if (!parsed.success) {
    return { ok: false, result: invalid(parsed.error, now, "item") };
  }
  return { ok: true, item: parsed.data };
}

/**
 * `item_upsert` (ADR-002 §3 and §7 tool 5).
 *
 * Create (no `id`): `type` and `title` are required. `status` defaults to `idea` and can be any
 * status except `cancelled`, if that status's required fields are present. The item gets a new
 * id and `created_at` and `updated_at` from the clock.
 *
 * Update (`id` given): changes the non-status fields. A `status` other than the current one is
 * `INVALID_INPUT` (use `item_status`). Edits to a counted (`booked` or `paid`) item are allowed
 * and add a history entry. A `paid` item cannot lose its price or payer. An edit that leaves
 * `refunded_amount` above the new price is `INVALID_INPUT`. An update that changes nothing is a
 * no-op.
 *
 * Both: a payer and split members must be trip members. Split members are put in member order.
 * Titles are stored as given, within the contract limits.
 */
export function upsertItem(trip: Trip, input: unknown, ctx: OpContext): OpResult {
  const now = ctx.now();
  const parsed = parseCommand(itemUpsertCommandSchema, input, now);
  if (!parsed.ok) {
    return parsed.error;
  }
  const command = parsed.value;
  const at = toTimestamp(now);
  let draft: Draft;
  let status: Status;
  let current: Item | undefined;
  if (command.id === undefined) {
    if (trip.items.length >= ITEMS_MAX) {
      return failure("INVALID_INPUT", `A trip can have at most ${String(ITEMS_MAX)} items.`, now);
    }
    if (command.type === undefined || command.title === undefined) {
      return failure("INVALID_INPUT", "type and title are required to create an item.", now);
    }
    status = command.status ?? "idea";
    if (status === "cancelled") {
      return failure("INVALID_INPUT", "A new item cannot start as cancelled. Use item_status to cancel it.", now);
    }
    const id = uniqueId(() => newItemId(ctx.random), new Set(trip.items.map((item) => item.id)));
    draft = { id, status, created_at: at, updated_at: at };
  } else {
    const itemId = command.id;
    current = trip.items.find((item) => item.id === itemId);
    if (current === undefined) {
      return failure("NOT_FOUND", `Item ${itemId} was not found.`, now);
    }
    status = current.status;
    if (command.status !== undefined && command.status !== status) {
      return failure("INVALID_INPUT", "item_upsert cannot change the status. Use item_status.", now);
    }
    draft = { ...current, updated_at: at };
  }
  for (const key of PLAIN_FIELDS) {
    draft = patch(draft, key, command[key]);
  }
  const money = applyMoney(draft, command, trip, current, at);
  if (!money.ok) {
    return failure("INVALID_INPUT", money.message, now);
  }
  const checked = checkItem(money.draft, status, now);
  if (!checked.ok) {
    return checked.result;
  }
  const item = checked.item;
  if (current === undefined) {
    const body = { ...bodyOf(trip), items: [...trip.items, item] };
    return commit(trip, body, "item_upsert", `Added ${quote(item.title)} as ${status}.`, now, item.id);
  }
  const changed = changedKeys(current, item, ["updated_at"]);
  if (changed.length === 0) {
    return unchanged(trip, `Nothing changed in ${quote(current.title)}.`, item.id);
  }
  const body = { ...bodyOf(trip), items: trip.items.map((other) => (other.id === item.id ? item : other)) };
  return commit(trip, body, "item_upsert", `Updated ${quote(item.title)}: ${changed.join(", ")}.`, now, item.id);
}

/** The one-line summary of a status move (ADR-002 §7). */
function statusSummary(trip: Trip, item: Item, kind: TransitionKind): string {
  const title = quote(item.title);
  if (kind === "cancel") {
    const refund =
      item.price !== undefined && item.refunded_amount !== undefined
        ? ` ${formatMoney(item.refunded_amount, item.price.currency)} refunded.`
        : "";
    // The one counted rule (M1-CEO-11) decides whether the cancelled item still counts.
    const counts = isCounted(item, trip.currency)
      ? ` ${formatMoney(countedAmount(item, trip.currency), trip.currency)} still counts in balances.`
      : " It does not count in balances.";
    return `Cancelled ${title}.${refund}${counts}`;
  }
  if (kind === "reopen") {
    return `Reopened ${title} as pending. It does not count in balances.`;
  }
  const parts: string[] = [];
  if (item.price !== undefined) {
    parts.push(formatMoney(item.price.amount_minor, item.price.currency));
  }
  const payer = trip.members.find((member) => member.id === item.payer_id);
  if (payer !== undefined) {
    parts.push(`${payer.display_name} paid`);
  }
  if (item.split !== undefined) {
    const count = item.split.members.length;
    parts.push(count === 1 ? "split 1 way" : `split ${String(count)} ways`);
  }
  const details = parts.length === 0 ? "" : `: ${parts.join(", ")}`;
  return `Marked ${title} ${item.status}${details}.`;
}

/**
 * `item_status` (ADR-002 §3 and §7 tool 6). Applies the transition table:
 *
 * - Same status: a no-op, also when the call carries an amount, payer, split or refund (L1-3).
 *   The summary says that `item_upsert` changes the amount, payer or split.
 * - A move marked illegal: `ILLEGAL_TRANSITION` that names both statuses.
 * - Otherwise the call's `amount` (a `logged` price), payer and split are applied, then the
 *   move. A cancel sets `cancelled_from` and the optional `refunded_amount` (0 to the price
 *   amount, only on an item with a price). A reopen to `pending` drops `cancelled_from` and
 *   `refunded_amount`. `refunded_amount` on any other move is `INVALID_INPUT`.
 * - Then the required fields of the new status: `paid` needs a price and a payer.
 */
export function setItemStatus(trip: Trip, input: unknown, ctx: OpContext): OpResult {
  const now = ctx.now();
  const parsed = parseCommand(itemStatusCommandSchema, input, now);
  if (!parsed.ok) {
    return parsed.error;
  }
  const command = parsed.value;
  const current = trip.items.find((item) => item.id === command.item_id);
  if (current === undefined) {
    return failure("NOT_FOUND", `Item ${command.item_id} was not found.`, now);
  }
  const from = current.status;
  const to = command.status;
  const kind = transitionKind(from, to);
  if (kind === "noop") {
    const summary = `Nothing changed: ${quote(current.title)} is already ${to}. Use item_upsert to change the amount, payer or split.`;
    return unchanged(trip, summary, current.id);
  }
  if (kind === "illegal") {
    return failure("ILLEGAL_TRANSITION", `An item cannot move from ${from} to ${to}.`, now);
  }
  if (command.refunded_amount !== undefined && kind !== "cancel") {
    return failure("INVALID_INPUT", "refunded_amount is allowed only when status is cancelled.", now);
  }
  const at = toTimestamp(now);
  const price = command.amount === undefined ? undefined : { source: "logged" as const, ...command.amount };
  const money = applyMoney(
    { ...current, status: to, updated_at: at },
    { price, payer_id: command.payer_id, split: command.split },
    trip,
    current,
    at,
  );
  if (!money.ok) {
    return failure("INVALID_INPUT", money.message, now);
  }
  let draft = money.draft;
  if (kind === "cancel") {
    draft = patch(patch(draft, "cancelled_from", from), "refunded_amount", command.refunded_amount);
  } else if (kind === "reopen") {
    draft = patch(patch(draft, "cancelled_from", null), "refunded_amount", null);
  }
  const checked = checkItem(draft, to, now);
  if (!checked.ok) {
    return checked.result;
  }
  const item = checked.item;
  const body = { ...bodyOf(trip), items: trip.items.map((other) => (other.id === item.id ? item : other)) };
  return commit(trip, body, "item_status", statusSummary(trip, item, kind), now, item.id);
}
