import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { STATUSES, TRAVEL_MODES, tripSchema, type Status, type Trip } from "../../../src/contracts/index.js";
import { isCounted } from "../../../src/ledger/money/index.js";
import { balancesView, CHECKLIST_GROUPS, checklistView, itineraryView, renderView, tripView, VIEW_MODES } from "../../../src/ledger/views/index.js";
import { T0 } from "../ops/support.js";

const BEFORE_CANCEL = STATUSES.filter((status): status is Exclude<Status, "cancelled"> => status !== "cancelled");
const DATES = ["2026-12-19", "2026-12-20", "2026-12-21", "2026-12-22"];
const TIMES = ["06:10", "09:00", "17:30", "21:15"];

/** One item that passes `itemSchema`: every status, dates and times, travel modes, prices, payers. */
function itemArb(ids: readonly string[]): fc.Arbitrary<Record<string, unknown>> {
  return fc
    .record({
      status: fc.constantFrom(...STATUSES),
      from: fc.constantFrom(...BEFORE_CANCEL),
      travel: fc.option(fc.constantFrom(...TRAVEL_MODES), { nil: undefined }),
      date: fc.option(fc.constantFrom(...DATES), { nil: undefined }),
      time: fc.option(fc.constantFrom(...TIMES), { nil: undefined }),
      amount: fc.option(fc.integer({ min: 1, max: 1e10 }), { nil: undefined }),
      fetched: fc.boolean(),
      currency: fc.constantFrom("INR", "INR", "INR", "USD"),
      payer: fc.option(fc.constantFrom(...ids), { nil: undefined }),
      link: fc.boolean(),
    })
    .map(({ status, from, travel, date, time, amount, fetched, currency, payer, link }) => {
      const paid = status === "paid";
      const amountMinor = amount ?? (paid ? 100 : undefined);
      const payerId = payer ?? (paid ? ids[0] : undefined);
      const built: Record<string, unknown> = { type: travel === undefined ? "other" : "travel", status, created_at: T0, updated_at: T0 };
      if (travel !== undefined) built.travel_mode = travel;
      if (date !== undefined) {
        built.date = date;
        if (time !== undefined) built.time = time;
      }
      if (amountMinor !== undefined) {
        built.price = fetched
          ? { amount_minor: amountMinor, currency, source: "fetched", fetched_at: T0 }
          : { amount_minor: amountMinor, currency, source: "logged", logged_at: T0 };
      }
      if (payerId !== undefined) {
        built.payer_id = payerId;
        built.split = { mode: "equal", members: [...ids] };
      }
      if (link) built.link = "https://example.com/booking";
      if (status === "cancelled") built.cancelled_from = from;
      return built;
    });
}

/** A valid trip with 1 to 8 members and 0 to 40 items. */
const tripArb: fc.Arbitrary<Trip> = fc.integer({ min: 1, max: 8 }).chain((count) => {
  const ids = Array.from({ length: count }, (_, index) => `mem_${String(index).padStart(8, "0")}`);
  return fc.array(itemArb(ids), { maxLength: 40 }).map((drafts) =>
    tripSchema.parse({
      schema_version: 1,
      id: "trp_property0001",
      version: 1,
      name: "Property trip",
      destination: "Goa",
      start: "2026-12-19",
      end: "2026-12-22",
      currency: "INR",
      created_at: T0,
      updated_at: T0,
      members: ids.map((id, index) => ({ id, display_name: `Member ${String(index)}` })),
      items: drafts.map((draft, index) => ({ ...draft, id: `itm_${String(index).padStart(12, "0")}`, title: `Item ${String(index)}` })),
      history: [],
    }),
  );
});

const count = (values: readonly string[], value: string) => values.filter((entry) => entry === value).length;

describe("view properties (fast-check)", () => {
  it("every item appears in exactly one checklist group", () => {
    fc.assert(
      fc.property(tripArb, (trip) => {
        const view = checklistView(trip);
        const listed = CHECKLIST_GROUPS.flatMap((group) => view.groups[group].map((entry) => entry.item_id));
        expect(listed).toHaveLength(trip.items.length);
        for (const entry of trip.items) {
          expect(count(listed, entry.id)).toBe(1);
        }
        for (const group of CHECKLIST_GROUPS) {
          expect(view.counts[group]).toBe(view.groups[group].length);
        }
        expect(view.counts.total).toBe(trip.items.length);
      }),
      { numRuns: 500 },
    );
  });

  it("a non-cancelled item is in Done exactly when it counts in balances (M1-CEO-11, M1-CEO-15)", () => {
    const seen = { done: 0, notCountedBooked: 0 };
    fc.assert(
      fc.property(tripArb, (trip) => {
        const view = checklistView(trip);
        const done = new Set(view.groups.done.map((entry) => entry.item_id));
        const due = new Set(view.groups.booked_payment_due.map((entry) => entry.item_id));
        for (const entry of trip.items.filter((candidate) => candidate.status !== "cancelled")) {
          const counted = isCounted(entry, trip.currency);
          expect(done.has(entry.id)).toBe(counted);
          // A booked or paid item that does not count is "payment due", with at least one reason.
          if ((entry.status === "booked" || entry.status === "paid") && !counted) {
            expect(due.has(entry.id)).toBe(true);
            seen.notCountedBooked += 1;
          }
          seen.done += counted ? 1 : 0;
        }
        for (const entry of view.groups.booked_payment_due) {
          expect(entry.payment_issues.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 500 },
    );
    // The generator reached both sides of the rule.
    expect(seen.done).toBeGreaterThan(0);
    expect(seen.notCountedBooked).toBeGreaterThan(0);
  });

  it("the itinerary lists every non-cancelled item exactly once, and cancelled items only apart", () => {
    fc.assert(
      fc.property(tripArb, (trip) => {
        const view = itineraryView(trip);
        const planned = [...view.days.flatMap((day) => day.items), ...view.unscheduled].map((entry) => entry.item_id);
        const cancelled = view.cancelled.map((entry) => entry.item_id);
        for (const entry of trip.items) {
          expect(count(planned, entry.id)).toBe(entry.status === "cancelled" ? 0 : 1);
          expect(count(cancelled, entry.id)).toBe(entry.status === "cancelled" ? 1 : 0);
        }
        // Days are in date order, each date once, and every day item has that date.
        const dates = view.days.map((day) => day.date);
        expect([...dates].sort()).toEqual(dates);
        expect(new Set(dates).size).toBe(dates.length);
        for (const day of view.days) {
          expect(day.items.every((entry) => entry.date === day.date)).toBe(true);
        }
        expect(view.unscheduled.every((entry) => entry.date === null)).toBe(true);
      }),
      { numRuns: 500 },
    );
  });

  it("balances sum to 0, and every view is plain JSON and renders", () => {
    fc.assert(
      fc.property(tripArb, (trip) => {
        const view = balancesView(trip);
        expect(view.members.reduce((sum, row) => sum + row.balance, 0)).toBe(0);
        for (const mode of VIEW_MODES) {
          const data = tripView(trip, mode);
          expect(JSON.parse(JSON.stringify(data))).toEqual(data);
          expect(renderView(data).length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 200 },
    );
  });
});
