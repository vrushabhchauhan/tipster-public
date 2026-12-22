import type { z } from "zod";
import {
  ContractError,
  type Envelope,
  type EnvelopeError,
  type FailEnvelope,
  type HistoryEntry,
  type RandomIndex,
  type Trip,
  type TripId,
  parseAmount,
  tripSchema,
} from "../../contracts/index.js";
import type { Env } from "../../env.js";
import {
  type OpContext,
  type OpResult,
  type OpSuccess,
  createTrip,
  removeMember,
  setItemStatus,
  updateTrip,
  upsertItem,
  upsertMember,
} from "../../ledger/ops/index.js";
import { describeIssue } from "../../ledger/ops/result.js";
import {
  type LoadResult,
  type SaveResult,
  type TripStore,
  type TripStoreOptions,
  openTripStore,
} from "../../ledger/store/index.js";
import { renderView, tripText, tripView } from "../../ledger/views/index.js";
import { errorFrom, failure, failureFromError, ledgerError, partialWith, success } from "./envelope.js";
import {
  type ToolAmount,
  itemStatusInputSchema,
  itemUpsertInputSchema,
  memberRemoveInputSchema,
  memberUpsertInputSchema,
  tripDeleteInputSchema,
  tripExportInputSchema,
  tripGetInputSchema,
  tripUndoInputSchema,
  tripUpsertInputSchema,
  tripViewInputSchema,
} from "./schemas.js";

/** What a handler reads besides its input. Tests inject the clock, the random source and file faults. */
export interface Deps {
  readonly env: Env;
  readonly now: () => Date;
  readonly random: RandomIndex;
  readonly store: Omit<TripStoreOptions, "dataDir" | "now">;
}

/** One tool handler: unchecked input in, an envelope out. It can throw; {@link runHandler} catches. */
export type Handler = (input: unknown, deps: Deps) => Promise<Envelope<unknown>>;

/** Text of `trip_delete` without `confirm: true` (M1-CEO-8). */
export const DELETE_NEEDS_CONFIRM = "Set confirm to true to delete the trip. Ask the user first.";

/** Text of `trip_export` with `overwrite: true` and no `confirm: true` (M1-CEO-8). */
export const OVERWRITE_NEEDS_CONFIRM =
  "Replacing a file needs overwrite: true and confirm: true. Ask the user first.";

/** Text of the `NOT_FOUND` error of `trip_get` with no trip id and no active trip. */
export const NO_ACTIVE_TRIP = "No active trip. Give a trip_id from the trips list, or create a trip.";

/** Note in every `trip_delete` and `trip_export` result (ADR-002 §6). */
export const EXPORT_NOTE = "trip_delete does not delete exported files.";

/**
 * An operation failure, carried through the store as a `ContractError` (the store passes a
 * `ContractError` through unchanged). The handler returns the operation's own envelope.
 */
class OpFailure extends ContractError {
  readonly envelope: FailEnvelope;

  constructor(envelope: FailEnvelope) {
    super("INVALID_INPUT", "The ledger operation failed.");
    this.envelope = envelope;
  }
}

/** Runs a handler. Any throw becomes a failure envelope, never a raw error (M1-CEO-12). */
export async function runHandler(handler: Handler, input: unknown, deps: Deps): Promise<Envelope<unknown>> {
  try {
    return await handler(input, deps);
  } catch (error) {
    if (error instanceof OpFailure) {
      return error.envelope;
    }
    return failureFromError(error, deps.now());
  }
}

/** Parses tool input. A failure throws `INVALID_INPUT` with the field path and a fixed message. */
function parse<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ContractError("INVALID_INPUT", describeIssue(parsed.error));
  }
  return parsed.data;
}

/** Returns the success of an operation, or throws its failure envelope. */
function unwrap(result: OpResult): OpSuccess {
  if (!result.ok) {
    throw new OpFailure(result);
  }
  return result;
}

function openStore(deps: Deps): TripStore {
  return openTripStore(deps.env, { ...deps.store, now: deps.now });
}

function opContext(deps: Deps): OpContext {
  return { now: deps.now, random: deps.random };
}

type TripOp = (trip: Trip, command: unknown, ctx: OpContext) => OpResult;

/**
 * The adapter from a tool call to the store (M1-CEO-7): applies a pure operation inside
 * `store.update`, which owns `version`, `updated_at` and the history. The store can call the
 * operation twice (ADR-002 §6), so the result of the last call is used.
 */
async function applyOp(
  store: TripStore,
  tripId: TripId,
  command: unknown,
  op: TripOp,
  ctx: OpContext,
): Promise<{ save: SaveResult; result: OpSuccess }> {
  const results: OpSuccess[] = [];
  const save = await store.update(tripId, (current) => {
    const result = unwrap(op(current, command, ctx));
    results.push(result);
    return result;
  });
  // store.update resolves only after the operation ran and returned a success.
  const [result] = results.slice(-1) as [OpSuccess];
  return { save, result };
}

/** The data of a write: `change` as ADR-002 §7 says, plus whether anything changed. */
function writeData(save: SaveResult, result: OpSuccess) {
  return {
    change: { trip_id: save.trip.id, version: save.trip.version, summary: result.summary },
    changed: save.changed,
    subject_id: result.subject_id,
  };
}

/**
 * A trip for output: the history holds only `{ version, at, summary }` (ADR-002 §7 tool 2).
 * Item titles, item notes and history summaries are wrapped in the untrusted marker
 * (M1-CEO-19, M2-CEO-13): a title can be provider text from a kept offer.
 */
function publicTrip(trip: Trip) {
  return {
    ...trip,
    items: trip.items.map((item) => ({
      ...item,
      title: tripText(item.title),
      ...(item.notes === undefined ? {} : { notes: tripText(item.notes) }),
    })),
    history: trip.history.map((entry: HistoryEntry) => ({ version: entry.version, at: entry.at, summary: tripText(entry.summary) })),
  };
}

/** `trip_upsert` (ADR-002 §7 tool 1, L1-9). The trip becomes the active trip. */
export const tripUpsert: Handler = async (input, deps) => {
  const now = deps.now();
  const { trip_id: tripId, ...fields } = parse(tripUpsertInputSchema, input);
  const store = openStore(deps);
  const ctx = opContext(deps);
  if (tripId === undefined) {
    const result = unwrap(createTrip(fields, ctx));
    const trip = await store.create(result.trip);
    const data = {
      change: { trip_id: trip.id, version: trip.version, summary: result.summary },
      changed: true,
      subject_id: trip.id,
    };
    try {
      await store.setActive(trip.id);
    } catch (error) {
      // The trip is saved. Report its id with the error, so the caller does not create it again.
      return partialWith(data, errorFrom(error), now);
    }
    return success(data, null, now);
  }
  const { save, result } = await applyOp(store, tripId, fields, updateTrip, ctx);
  await store.setActive(tripId);
  return success(writeData(save, result), save.restoredFrom, now);
};

/** `trip_get` (ADR-002 §7 tool 2). Read only: it never changes the active trip. */
export const tripGet: Handler = async (input, deps) => {
  const now = deps.now();
  const { trip_id: requested } = parse(tripGetInputSchema, input);
  const store = openStore(deps);
  const active = await store.getActive();
  const tripId = requested ?? active;
  // With no trip id, a missing or unreadable active trip still gives the trip list, so the
  // user can pick another trip.
  const listOnly = async (error: EnvelopeError) => {
    const list = await store.list();
    const data = { trip: null, active_trip_id: active, trips: list.trips, unreadable: list.unreadable };
    return partialWith(data, error, now);
  };
  if (tripId === null) {
    return listOnly(ledgerError("NOT_FOUND", NO_ACTIVE_TRIP));
  }
  let loaded: LoadResult;
  try {
    loaded = await store.load(tripId);
  } catch (error) {
    if (requested !== undefined) {
      throw error;
    }
    return listOnly(errorFrom(error));
  }
  const list = await store.list();
  const data = { trip: publicTrip(loaded.trip), active_trip_id: active, trips: list.trips, unreadable: list.unreadable };
  return success(data, loaded.restoredFrom, now);
};

/** Builds a write tool over one operation. `select` splits the trip id from the command. */
function opTool<S extends z.ZodType<{ trip_id: TripId }>>(
  schema: S,
  select: (parsed: z.output<S>) => unknown,
  op: TripOp,
): Handler {
  return async (input, deps) => {
    const now = deps.now();
    const parsed = parse(schema, input);
    const store = openStore(deps);
    const { save, result } = await applyOp(store, parsed.trip_id, select(parsed), op, opContext(deps));
    return success(writeData(save, result), save.restoredFrom, now);
  };
}

/** The flat command of an operation: the tool input without `trip_id`. */
function withoutTripId(parsed: { trip_id: TripId }): Record<string, unknown> {
  const command: Record<string, unknown> = { ...parsed };
  delete command.trip_id;
  return command;
}

/** `member_upsert` (ADR-002 §7 tool 3). */
export const memberUpsert = opTool(memberUpsertInputSchema, withoutTripId, (trip, command, ctx) =>
  upsertMember(trip, command, ctx),
);

/** `member_remove` (ADR-002 §7 tool 4). */
export const memberRemove = opTool(memberRemoveInputSchema, withoutTripId, (trip, command, ctx) =>
  removeMember(trip, command, ctx),
);

/** Text when an amount has both or neither of `amount_minor` and `amount_text` (M1-CEO-20). */
export const AMOUNT_ONE_OF = "Give exactly one of amount_minor and amount_text.";

/** Text when `parseAmount` cannot read `amount_text`. It never holds the text (SEC-2, M1-CEO-20). */
export const AMOUNT_TEXT_INVALID = "The amount text is not an amount that Tipster can read. Ask the user for the exact amount.";

/** Text when `amount_text` names another currency than `currency`. */
export const AMOUNT_TEXT_CURRENCY = "The amount text names a different currency than currency.";

/** Text when a call has both `refunded_amount` and `refunded_amount_text`. */
export const REFUND_ONE_OF = "Give at most one of refunded_amount and refunded_amount_text.";

/** Text when `refunded_amount_text` names another currency than the item price. */
export const REFUND_TEXT_CURRENCY = "The refund text names a different currency than the item price.";

function invalidAt(where: string, detail: string): ContractError {
  return new ContractError("INVALID_INPUT", `Not valid at ${where}: ${detail}`);
}

/**
 * Turns a tool amount into the operation's `{ amount_minor, currency? }` (M1-CEO-20). Exactly one
 * of `amount_minor` and `amount_text`. `amount_text` goes through the core `parseAmount`, with
 * `currency`, else the trip currency, as the default currency. `where` is the field path for errors.
 */
function resolveAmount(amount: ToolAmount, tripCurrency: string, where: string): { amount_minor: number; currency?: string } {
  const { amount_minor: minor, amount_text: text, currency } = amount;
  if (text === undefined) {
    if (minor === undefined) {
      throw invalidAt(where, AMOUNT_ONE_OF);
    }
    return currency === undefined ? { amount_minor: minor } : { amount_minor: minor, currency };
  }
  if (minor !== undefined) {
    throw invalidAt(where, AMOUNT_ONE_OF);
  }
  const parsed = parseAmount(text, currency ?? tripCurrency);
  if (!parsed.ok) {
    throw invalidAt(`${where}.amount_text`, AMOUNT_TEXT_INVALID);
  }
  if (currency !== undefined && parsed.money.currency !== currency) {
    throw invalidAt(`${where}.amount_text`, AMOUNT_TEXT_CURRENCY);
  }
  return parsed.money;
}

type ItemInput = z.output<typeof itemUpsertInputSchema>["item"];
type StatusInput = Omit<z.output<typeof itemStatusInputSchema>, "trip_id">;

/** The `item_upsert` command: a `logged` price with its amount resolved. */
function itemCommand(item: ItemInput, tripCurrency: string): unknown {
  const price = item.price;
  if (price?.source !== "logged") {
    return item;
  }
  const { source, ...amount } = price;
  return { ...item, price: { source, ...resolveAmount(amount, tripCurrency, "item.price") } };
}

/**
 * Turns `refunded_amount_text` into minor units of the price currency: the currency of the
 * call's own amount, else of the item's price, else the trip currency. The operation then checks
 * the refund against the item (no price, missing item, more than the price).
 */
function resolveRefund(text: string, currency: string): number {
  const parsed = parseAmount(text, currency);
  if (!parsed.ok) {
    throw invalidAt("refunded_amount_text", AMOUNT_TEXT_INVALID);
  }
  if (parsed.money.currency !== currency) {
    throw invalidAt("refunded_amount_text", REFUND_TEXT_CURRENCY);
  }
  return parsed.money.amount_minor;
}

/** The `item_status` command with its amount and refund text resolved. */
function statusCommand(input: StatusInput, trip: Trip): unknown {
  const { refunded_amount_text: refundText, ...command } = input;
  const amount = command.amount === undefined ? undefined : resolveAmount(command.amount, trip.currency, "amount");
  if (refundText === undefined) {
    return amount === undefined ? command : { ...command, amount };
  }
  if (command.refunded_amount !== undefined) {
    throw invalidAt("refunded_amount_text", REFUND_ONE_OF);
  }
  const price = trip.items.find((item) => item.id === command.item_id)?.price;
  const currency = amount === undefined ? (price?.currency ?? trip.currency) : (amount.currency ?? trip.currency);
  return { ...command, amount, refunded_amount: resolveRefund(refundText, currency) };
}

/** `item_upsert(trip_id, item)` (ADR-002 §7 tool 5). The adapter passes the nested item to the flat operation. */
export const itemUpsert = opTool(itemUpsertInputSchema, (parsed) => parsed.item, (trip, command, ctx) =>
  upsertItem(trip, itemCommand(command as ItemInput, trip.currency), ctx),
);

/** `item_status` (ADR-002 §7 tool 6). */
export const itemStatus = opTool(itemStatusInputSchema, withoutTripId, (trip, command, ctx) =>
  setItemStatus(trip, statusCommand(command as StatusInput, trip), ctx),
);

/**
 * `trip_view` (ADR-002 §7 tool 7). Read only. The view functions run only on a trip that
 * passed `tripSchema` (M1-CEO-12). `json` returns the view data, `markdown` the plain text.
 */
export const tripViewTool: Handler = async (input, deps) => {
  const now = deps.now();
  const { trip_id: tripId, view, format } = parse(tripViewInputSchema, input);
  const loaded = await openStore(deps).load(tripId);
  const data = tripView(tripSchema.parse(loaded.trip), view);
  const out = format === "markdown" ? { view, format, text: renderView(data) } : data;
  return success(out, loaded.restoredFrom, now);
};

/** `trip_undo` (ADR-002 §7 tool 8). Never changes the active trip. */
export const tripUndo: Handler = async (input, deps) => {
  const now = deps.now();
  const { trip_id: tripId } = parse(tripUndoInputSchema, input);
  const store = openStore(deps);
  const before = await store.load(tripId);
  const save = await store.undo(tripId);
  // store.undo succeeds only when the history has an entry.
  const [undone] = before.trip.history.slice(-1) as [HistoryEntry];
  const change = { trip_id: save.trip.id, version: save.trip.version, summary: `Undid: ${tripText(undone.summary)}` };
  return success({ change, changed: true }, before.restoredFrom, now);
};

/**
 * `trip_export` (ADR-002 §7 tool 9). Replacing a file needs `overwrite: true` and
 * `confirm: true` (M1-CEO-8). The result never holds the path (SEC-2).
 */
export const tripExport: Handler = async (input, deps) => {
  const now = deps.now();
  const { trip_id: tripId, path, overwrite, confirm } = parse(tripExportInputSchema, input);
  const replace = overwrite === true;
  if (replace && confirm !== true) {
    return failure("INVALID_INPUT", OVERWRITE_NEEDS_CONFIRM, now);
  }
  const result = await openStore(deps).exportTo(tripId, path, { overwrite: replace });
  const summary = `Exported trip ${result.trip_id} at version ${String(result.version)}.`;
  const data = { trip_id: result.trip_id, version: result.version, overwritten: replace, summary, note: EXPORT_NOTE };
  return success(data, result.restoredFrom, now);
};

/** `trip_delete` (ADR-002 §7 tool 10). Needs `confirm: true` (M1-CEO-8). Cannot be undone. */
export const tripDelete: Handler = async (input, deps) => {
  const now = deps.now();
  const { trip_id: tripId, confirm } = parse(tripDeleteInputSchema, input);
  if (confirm !== true) {
    return failure("INVALID_INPUT", DELETE_NEEDS_CONFIRM, now);
  }
  const result = await openStore(deps).remove(tripId, true);
  const summary = `Deleted trip ${result.trip_id} and ${String(result.files_deleted)} files. This cannot be undone.`;
  return success({ ...result, summary, note: EXPORT_NOTE }, null, now);
};
