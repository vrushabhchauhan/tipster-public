import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { HISTORY_MAX, LEDGER_ERROR_CODES, STATUSES, ITEM_TYPES, tripSchema, type HistoryEntry, type Trip } from "../../../src/contracts/index.js";
import {
  createTrip,
  removeMember,
  setItemStatus,
  updateTrip,
  upsertItem,
  upsertMember,
  type OpContext,
  type OpResult,
} from "../../../src/ledger/ops/index.js";
import { T0, deepFreeze, seeded } from "./support.js";

// Every name and title holds "Canary", so a test can check that no error message holds trip content.
const CANARY = "Canary";

const nameArb = fc.constantFrom("A", "B", "C", "a", " b", "Dev", "Eve").map((suffix) => `${CANARY}${suffix}`);
const titleArb = fc.oneof(
  fc.constantFrom("Flights", "Hostel", "Boat", "Dinner"),
  fc.string({ maxLength: 8 }),
).map((text) => `${CANARY} ${text}`);
const indexArb = fc.nat({ max: 7 });
// Mostly valid values, with some that a schema rejects.
const amountArb = fc.oneof(
  { arbitrary: fc.integer({ min: 1, max: 1_000_000 }), weight: 18 },
  { arbitrary: fc.constantFrom(0, 10_000_000_001), weight: 1 },
);
const currencyArb = fc.oneof(
  { arbitrary: fc.constantFrom(undefined, "INR"), weight: 6 },
  { arbitrary: fc.constant("USD"), weight: 2 },
  { arbitrary: fc.constant("JPY"), weight: 1 },
);
const refundArb = fc.oneof(
  { arbitrary: fc.constant(undefined), weight: 6 },
  { arbitrary: fc.integer({ min: 0, max: 1_000_000 }), weight: 2 },
);
const statusArb = fc.constantFrom(...STATUSES);
const priceArb = fc.record({
  amount: amountArb,
  currency: currencyArb,
  fetched: fc.boolean(),
});
const shareArb = fc.oneof({ arbitrary: fc.integer({ min: 1, max: 5 }), weight: 30 }, { arbitrary: fc.constant(0), weight: 1 });
// A member mask (with the order reversed or not), optional shares, and sometimes an unknown member.
const splitArb = fc.record({
  mask: fc.array(fc.boolean(), { minLength: 8, maxLength: 8 }),
  reverse: fc.boolean(),
  shares: fc.option(fc.array(shareArb, { minLength: 8, maxLength: 8 }), { nil: undefined, freq: 2 }),
  unknown: fc.oneof({ arbitrary: fc.constant(false), weight: 20 }, { arbitrary: fc.constant(true), weight: 1 }),
});

const commandArb = fc.oneof(
  fc.record({ kind: fc.constant("addMember" as const), name: nameArb }),
  fc.record({ kind: fc.constant("rename" as const), target: indexArb, name: nameArb }),
  fc.record({ kind: fc.constant("remove" as const), target: indexArb }),
  fc.record({ kind: fc.constant("updateTrip" as const), currency: currencyArb, end: fc.constantFrom(undefined, "2026-12-18", "2026-12-25") }),
  {
    weight: 3,
    arbitrary: fc.record(
    {
      kind: fc.constant("createItem" as const),
      type: fc.constantFrom(...ITEM_TYPES),
      title: titleArb,
      status: fc.option(statusArb, { nil: undefined }),
      price: fc.option(priceArb, { nil: undefined }),
      payer: fc.option(indexArb, { nil: undefined }),
      split: fc.option(splitArb, { nil: undefined }),
    },
    { requiredKeys: ["kind", "type", "title"] },
    ),
  },
  fc.record(
    {
      kind: fc.constant("editItem" as const),
      target: indexArb,
      title: titleArb,
      price: fc.option(priceArb, { nil: null }),
      payer: fc.option(indexArb, { nil: null }),
      split: fc.option(splitArb, { nil: null }),
      refund: fc.oneof(refundArb, fc.constant(null)),
      date: fc.constantFrom(null, "2026-12-20"),
      time: fc.constantFrom(null, "10:30"),
    },
    { requiredKeys: ["kind", "target"] },
  ),
  {
    weight: 4,
    arbitrary: fc.record(
    {
      kind: fc.constant("status" as const),
      target: indexArb,
      status: statusArb,
      amount: fc.option(amountArb, { nil: undefined }),
      payer: fc.option(indexArb, { nil: undefined }),
      refund: refundArb,
      split: fc.option(splitArb, { nil: undefined }),
    },
    { requiredKeys: ["kind", "target", "status"] },
    ),
  },
);

type Command = typeof commandArb extends fc.Arbitrary<infer C> ? C : never;

function memberAt(trip: Trip, index: number): string {
  return trip.members[index % Math.max(trip.members.length, 1)]?.id ?? "mem_zzzzzzzz";
}

function itemAt(trip: Trip, index: number): string {
  return trip.items[index % Math.max(trip.items.length, 1)]?.id ?? "itm_zzzzzzzzzzzz";
}

function priceOf(price: { amount: number; currency: string | undefined; fetched: boolean }) {
  const currency = price.currency === undefined ? {} : { currency: price.currency };
  return price.fetched
    ? { source: "fetched", amount_minor: price.amount, fetched_at: T0, ...currency }
    : { source: "logged", amount_minor: price.amount, ...currency };
}

function splitOf(trip: Trip, split: { mask: boolean[]; reverse: boolean; shares: number[] | undefined; unknown: boolean }) {
  const members = trip.members.filter((_, index) => split.mask[index] === true).map((member) => member.id);
  if (members.length === 0) {
    members.push(memberAt(trip, 0));
  }
  if (split.unknown) {
    members.push("mem_zzzzzzzz");
  }
  if (split.reverse) {
    members.reverse();
  }
  return split.shares === undefined
    ? { mode: "equal", members }
    : { mode: "shares", members, shares: split.shares.slice(0, members.length) };
}

function run(trip: Trip, command: Command, ctx: OpContext): OpResult {
  switch (command.kind) {
    case "addMember":
      return upsertMember(trip, { display_name: command.name }, ctx);
    case "rename":
      return upsertMember(trip, { member_id: memberAt(trip, command.target), display_name: command.name }, ctx);
    case "remove":
      return removeMember(trip, { member_id: memberAt(trip, command.target) }, ctx);
    case "updateTrip": {
      const input: Record<string, unknown> = {};
      if (command.currency !== undefined) input.currency = command.currency;
      if (command.end !== undefined) input.end = command.end;
      return updateTrip(trip, input, ctx);
    }
    case "createItem": {
      const input: Record<string, unknown> = { type: command.type, title: command.title };
      if (command.status !== undefined) input.status = command.status;
      if (command.price !== undefined) input.price = priceOf(command.price);
      if (command.payer !== undefined) input.payer_id = memberAt(trip, command.payer);
      if (command.split !== undefined) input.split = splitOf(trip, command.split);
      return upsertItem(trip, input, ctx);
    }
    case "editItem": {
      const input: Record<string, unknown> = { id: itemAt(trip, command.target) };
      if (command.title !== undefined) input.title = command.title;
      if (command.price !== undefined) input.price = command.price === null ? null : priceOf(command.price);
      if (command.payer !== undefined) input.payer_id = command.payer === null ? null : memberAt(trip, command.payer);
      if (command.split !== undefined) input.split = command.split === null ? null : splitOf(trip, command.split);
      if (command.refund !== undefined) input.refunded_amount = command.refund;
      if (command.date !== undefined) input.date = command.date;
      if (command.time !== undefined) input.time = command.time;
      return upsertItem(trip, input, ctx);
    }
    case "status": {
      const input: Record<string, unknown> = { item_id: itemAt(trip, command.target), status: command.status };
      if (command.amount !== undefined) input.amount = { amount_minor: command.amount };
      if (command.payer !== undefined) input.payer_id = memberAt(trip, command.payer);
      if (command.refund !== undefined) input.refunded_amount = command.refund;
      if (command.split !== undefined) input.split = splitOf(trip, command.split);
      return setItemStatus(trip, input, ctx);
    }
  }
}

function startTrip(ctx: OpContext): Trip {
  const created = createTrip(
    { name: `${CANARY} trip`, destination: `${CANARY} Goa`, start: "2026-12-19", end: "2026-12-21", members: [`${CANARY}A`, `${CANARY}B`] },
    ctx,
  );
  if (!created.ok) {
    throw new Error("create failed");
  }
  return created.trip;
}

/** The store step of M1-CEO-7: version plus 1, updated_at, append the entry, keep 20. */
function saveLikeStore(trip: Trip, entry: HistoryEntry | null): Trip {
  if (entry === null) {
    throw new Error("A changed result needs an entry.");
  }
  return { ...trip, version: trip.version + 1, updated_at: entry.at, history: [...trip.history, entry].slice(-HISTORY_MAX) };
}

const tally = { changed: 0, unchanged: 0, failed: 0 };
const codes = new Set<string>();

// A 60 s per-test limit: under full parallel load the property run passed the 20 s default (M2-CEO-11).
describe("ledger operations under random command sequences", { timeout: 60_000 }, () => {
  it("keep the trip valid, and rejected commands change nothing", () => {
    tally.changed = 0;
    tally.unchanged = 0;
    tally.failed = 0;
    codes.clear();
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 2 ** 31 - 1 }), fc.array(commandArb, { minLength: 1, maxLength: 40, size: "max" }), (seed, commands) => {
        let tick = 0;
        const ctx: OpContext = { now: () => new Date(Date.parse(T0) + (tick += 1) * 1000), random: seeded(seed) };
        let trip = deepFreeze(startTrip(ctx));
        for (const command of commands) {
          const before = trip;
          const snapshot = structuredClone(before);
          // deepFreeze makes any mutation of the input throw.
          const result = run(before, command, ctx);
          if (!result.ok) {
            tally.failed += 1;
            const [error] = result.errors;
            codes.add(error?.code ?? "");
            expect(LEDGER_ERROR_CODES).toContain(error?.code);
            expect(error?.message).not.toContain(CANARY);
            expect(before).toEqual(snapshot);
            continue;
          }
          if (!result.changed) {
            tally.unchanged += 1;
            expect(result.trip).toBe(before);
            continue;
          }
          tally.changed += 1;
          expect(() => tripSchema.parse(result.trip)).not.toThrow();
          // The store owns version, updated_at and history (M1-CEO-7).
          expect(result.trip.version).toBe(before.version);
          expect(result.trip.updated_at).toBe(before.updated_at);
          expect(result.trip.history).toEqual(snapshot.history);
          expect(result.entry?.version).toBe(before.version + 1);
          expect(result.entry?.previous).toEqual({
            name: snapshot.name,
            destination: snapshot.destination,
            start: snapshot.start,
            end: snapshot.end,
            currency: snapshot.currency,
            members: snapshot.members,
            items: snapshot.items,
          });
          expect(before).toEqual(snapshot);
          // Save the result the way the store does, so the next command sees a saved trip.
          trip = deepFreeze(tripSchema.parse(saveLikeStore(result.trip, result.entry)));
        }
      }),
      { numRuns: 300 },
    );
    // The generators reach every outcome, so the property is not checked only on failures.
    expect(tally.changed).toBeGreaterThan(1000);
    expect(tally.unchanged).toBeGreaterThan(50);
    expect(tally.failed).toBeGreaterThan(500);
    expect([...codes].sort()).toEqual(["ILLEGAL_TRANSITION", "INVALID_INPUT", "NOT_FOUND"]);
  });
});
