import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { AMOUNT_MINOR_MAX, STATUSES, tripSchema, type Item, type Split, type Status, type Trip } from "../../../src/contracts/index.js";
import { balances, countedAmount, isCounted, shares, splitAmount } from "../../../src/ledger/money/index.js";
import { T0 } from "../ops/support.js";

const BEFORE_CANCEL = STATUSES.filter((status): status is Exclude<Status, "cancelled"> => status !== "cancelled");

const amountArb = fc.oneof(
  fc.integer({ min: 1, max: AMOUNT_MINOR_MAX }),
  fc.integer({ min: 1, max: 1_000_000 }),
  fc.constantFrom(1, 2, 3, 10000, AMOUNT_MINOR_MAX),
);
const weightArb = fc.oneof(fc.integer({ min: 1, max: 5 }), fc.integer({ min: 1, max: AMOUNT_MINOR_MAX }));

function splitArb(ids: readonly string[]): fc.Arbitrary<Split> {
  return fc.subarray([...ids], { minLength: 1 }).chain((members) =>
    fc.oneof(
      fc.constant<Split>({ mode: "equal", members }),
      fc
        .array(weightArb, { minLength: members.length, maxLength: members.length })
        .map((weights): Split => ({ mode: "shares", members, shares: weights })),
    ),
  );
}

/** One item that passes `itemSchema`: every status, cancels with refunds, other currencies. */
function itemArb(ids: readonly string[]): fc.Arbitrary<Record<string, unknown>> {
  return fc
    .record({
      status: fc.constantFrom(...STATUSES),
      from: fc.constantFrom(...BEFORE_CANCEL),
      amount: fc.option(amountArb, { nil: undefined }),
      currency: fc.constantFrom("INR", "INR", "INR", "USD"),
      payer: fc.option(fc.constantFrom(...ids), { nil: undefined }),
      split: splitArb(ids),
      keepSplit: fc.boolean(),
      refund: fc.option(fc.oneof(fc.double({ min: 0, max: 1, noNaN: true }), fc.constantFrom(0, 1)), { nil: undefined }),
    })
    .map(({ status, from, amount, currency, payer, split, keepSplit, refund }) => {
      const paid = status === "paid";
      const amountMinor = amount ?? (paid ? 1 : undefined);
      const payerId = payer ?? (paid ? ids[0] : undefined);
      const built: Record<string, unknown> = { type: "other", status, created_at: T0, updated_at: T0 };
      if (amountMinor !== undefined) {
        built.price = { amount_minor: amountMinor, currency, source: "logged", logged_at: T0 };
      }
      if (payerId !== undefined) {
        built.payer_id = payerId;
      }
      if (payerId !== undefined || keepSplit) {
        built.split = split;
      }
      if (status === "cancelled") {
        built.cancelled_from = from;
        if (amountMinor !== undefined && refund !== undefined) {
          built.refunded_amount = Math.floor(refund * amountMinor);
        }
      }
      return built;
    });
}

/** A trip with 1 to 12 members and 0 to 60 items. */
const tripArb: fc.Arbitrary<Trip> = fc.integer({ min: 1, max: 12 }).chain((count) => {
  const ids = Array.from({ length: count }, (_, index) => `mem_${String(index).padStart(8, "0")}`);
  return fc
    .array(itemArb(ids), { maxLength: 60, size: "max" })
    .map((drafts) =>
      drafts.map((draft, index) => ({ ...draft, id: `itm_${String(index).padStart(12, "0")}`, title: `Item ${String(index)}` }) as Item),
    )
    .map(
      (items): Trip =>
        ({
          schema_version: 1,
          id: "trp_property0001",
          version: 1,
          name: "Property trip",
          destination: "Goa",
          start: "2026-12-19",
          end: "2026-12-21",
          currency: "INR",
          created_at: T0,
          updated_at: T0,
          members: ids.map((id, index) => ({ id, display_name: `Member ${String(index)}` })),
          items,
          history: [],
        }) as unknown as Trip,
    );
});

const sum = (values: readonly number[]) => values.reduce((total, value) => total + value, 0);

describe("balances properties (fast-check)", () => {
  it("generates trips that pass the trip schema", () => {
    fc.assert(
      fc.property(tripArb, (trip) => {
        expect(() => tripSchema.parse(trip)).not.toThrow();
      }),
      { numRuns: 300 },
    );
  });

  it("for 10,000 random trips, balances sum to 0 and every item's shares sum to its counted amount", { timeout: 600_000 }, () => {
    // Counts of the cases that the generator must reach, checked after the run.
    const seen = { twelveMembers: 0, fiftyItems: 0, partRefund: 0, fullRefund: 0, weighted: 0, excluded: 0, uncounted: 0 };
    fc.assert(
      fc.property(tripArb, (trip) => {
        const result = balances(trip);
        const counted = trip.items.filter((entry) => isCounted(entry, trip.currency));
        seen.twelveMembers += trip.members.length === 12 ? 1 : 0;
        seen.fiftyItems += trip.items.length >= 50 ? 1 : 0;
        seen.excluded += result.excluded.length;
        seen.uncounted += trip.items.length - counted.length;
        for (const entry of counted) {
          const refund = entry.refunded_amount ?? 0;
          seen.partRefund += refund > 0 && refund < (entry.price?.amount_minor ?? 0) ? 1 : 0;
          seen.fullRefund += refund > 0 && refund === entry.price?.amount_minor ? 1 : 0;
          seen.weighted += entry.split?.mode === "shares" ? 1 : 0;
        }

        // Balances sum to exactly 0, and paid and owed each equal the counted total.
        expect(sum(result.per_member.map((row) => row.balance))).toBe(0);
        const countedTotal = sum(counted.map((entry) => countedAmount(entry, trip.currency)));
        expect(sum(result.per_member.map((row) => row.paid))).toBe(countedTotal);
        expect(sum(result.per_member.map((row) => row.owed))).toBe(countedTotal);
        for (const row of result.per_member) {
          expect(row.balance).toBe(row.paid - row.owed);
        }
        expect(result.per_member.map((row) => row.member_id)).toEqual(trip.members.map((member) => member.id));
        expect(result.counted.map((entry) => entry.item_id)).toEqual(counted.map((entry) => entry.id));

        // Every item's shares sum to its counted amount (0 when it does not count).
        for (const entry of trip.items) {
          const amount = countedAmount(entry, trip.currency);
          const list = shares(entry, trip.currency);
          expect(list.map((share) => share.member_id)).toEqual(entry.split?.members ?? []);
          expect(sum(list.map((share) => share.amount_minor))).toBe(entry.split === undefined ? 0 : amount);
          if (!isCounted(entry, trip.currency)) {
            expect(amount).toBe(0);
          }
        }

        // Uncounted items contribute 0: dropping them leaves every balance the same.
        expect(balances({ ...trip, items: counted }).per_member).toEqual(result.per_member);
      }),
      { numRuns: 10_000 },
    );
    for (const [name, count] of Object.entries(seen)) {
      expect(count, name).toBeGreaterThan(0);
    }
  });

  it("gives each member within one unit of the exact share, and extra units to the largest remainders", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: AMOUNT_MINOR_MAX }),
        fc.array(weightArb, { minLength: 1, maxLength: 50 }),
        (amount, weights) => {
          const parts = splitAmount(amount, weights);
          expect(sum(parts)).toBe(amount);
          const total = weights.reduce((acc, weight) => acc + BigInt(weight), 0n);
          const exact = weights.map((weight) => BigInt(amount) * BigInt(weight));
          const extra = parts.map((part, index) => {
            const floor = (exact[index] ?? 0n) / total;
            const gap = BigInt(part) - floor;
            expect(gap === 0n || gap === 1n).toBe(true);
            return gap === 1n;
          });
          // A member with a strictly larger remainder never gets less than one without the extra unit.
          weights.forEach((_weight, i) => {
            weights.forEach((_other, j) => {
              const ri = (exact[i] ?? 0n) % total;
              const rj = (exact[j] ?? 0n) % total;
              if (extra[j] === true && extra[i] !== true) {
                expect(ri < rj || (ri === rj && j < i)).toBe(true);
              }
            });
          });
        },
      ),
      { numRuns: 2_000 },
    );
  });
});
