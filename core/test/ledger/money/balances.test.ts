import { describe, expect, it } from "vitest";
import type { Trip } from "../../../src/contracts/index.js";
import { balances, type Balances } from "../../../src/ledger/money/index.js";
import { ALL, ASHA, KABIR, MEERA, ROHAN, goa, item, logged } from "../ops/support.js";

const equal = { mode: "equal", members: ALL };

// J2 (ADR-002 §10): Asha paid 9,600 for flights, Rohan paid 4,200 for the hostel, both equal over 4.
const FLIGHTS = item({ id: "itm_flights00001", title: "Flights", status: "paid", price: logged(960000), payer_id: ASHA, split: equal });
const HOSTEL = item({ id: "itm_hostel000001", type: "stay", title: "Anjuna hostel", status: "paid", price: logged(420000), payer_id: ROHAN, split: equal });

function boat(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return item({ id: "itm_boattour0001", type: "activity", title: "Boat tour", status: "paid", price: logged(200000), payer_id: MEERA, split: equal, ...overrides });
}

const net = (result: Balances) => result.per_member.map((row) => row.balance);
const total = (result: Balances) => result.per_member.reduce((sum, row) => sum + row.balance, 0);

describe("balances: J4 (ADR-002 §10, docs/journeys.md)", () => {
  it("gives Asha +615000, Rohan +75000, Meera −345000 and Kabir −345000", () => {
    const result = balances(goa([FLIGHTS, HOSTEL]));
    expect(result.per_member).toEqual([
      { member_id: ASHA, paid: 960000, owed: 345000, balance: 615000 },
      { member_id: ROHAN, paid: 420000, owed: 345000, balance: 75000 },
      { member_id: MEERA, paid: 0, owed: 345000, balance: -345000 },
      { member_id: KABIR, paid: 0, owed: 345000, balance: -345000 },
    ]);
    expect(result.counted).toEqual([
      { item_id: "itm_flights00001", amount_minor: 960000 },
      { item_id: "itm_hostel000001", amount_minor: 420000 },
    ]);
    expect(result.excluded).toEqual([]);
    expect(result.payment_due).toEqual([]);
    expect(total(result)).toBe(0);
  });
});

describe("balances: cancelled with a partial refund (ADR-002 §10 extension, L1-7)", () => {
  it("counts the boat tour at 200000 − 120000 = 80000", () => {
    const result = balances(goa([FLIGHTS, HOSTEL, boat({ status: "cancelled", cancelled_from: "paid", refunded_amount: 120000 })]));
    expect(result.per_member).toEqual([
      { member_id: ASHA, paid: 960000, owed: 365000, balance: 595000 },
      { member_id: ROHAN, paid: 420000, owed: 365000, balance: 55000 },
      { member_id: MEERA, paid: 80000, owed: 365000, balance: -285000 },
      { member_id: KABIR, paid: 0, owed: 365000, balance: -365000 },
    ]);
    expect(result.counted).toContainEqual({ item_id: "itm_boattour0001", amount_minor: 80000, refunded_amount: 120000 });
    expect(total(result)).toBe(0);
  });

  it("counts the full 200000 with no refund", () => {
    const result = balances(goa([FLIGHTS, HOSTEL, boat({ status: "cancelled", cancelled_from: "paid" })]));
    expect(net(result)).toEqual([565000, 25000, -195000, -395000]);
    expect(result.counted).toContainEqual({ item_id: "itm_boattour0001", amount_minor: 200000, refunded_amount: 0 });
  });

  it("gives the J4 numbers back with a full refund, and lists the item at 0", () => {
    const result = balances(goa([FLIGHTS, HOSTEL, boat({ status: "cancelled", cancelled_from: "paid", refunded_amount: 200000 })]));
    expect(net(result)).toEqual([615000, 75000, -345000, -345000]);
    expect(result.counted).toContainEqual({ item_id: "itm_boattour0001", amount_minor: 0, refunded_amount: 200000 });
  });

  it("does not count an item cancelled from pending (C12)", () => {
    const result = balances(goa([FLIGHTS, HOSTEL, boat({ status: "cancelled", cancelled_from: "pending" })]));
    expect(net(result)).toEqual([615000, 75000, -345000, -345000]);
    expect(result.counted.map((entry) => entry.item_id)).toEqual(["itm_flights00001", "itm_hostel000001"]);
  });
});

describe("balances: what counts (L1-1)", () => {
  it("counts a booked item with an amount and a payer", () => {
    const result = balances(goa([boat({ status: "booked" })]));
    expect(net(result)).toEqual([-50000, -50000, 150000, -50000]);
  });

  it("does not count a booked item without a payer, and lists it as payment due", () => {
    const result = balances(goa([FLIGHTS, item({ id: "itm_dinner000001", title: "Dinner", status: "booked", price: logged(500000) })]));
    expect(net(result)).toEqual([720000, -240000, -240000, -240000]);
    expect(result.payment_due).toEqual(["itm_dinner000001"]);
  });

  it("does not list a booked item without a price as payment due", () => {
    expect(balances(goa([item({ status: "booked" })])).payment_due).toEqual([]);
  });

  it("does not count a pending item with an amount and a payer", () => {
    const result = balances(goa([boat({ status: "pending" })]));
    expect(net(result)).toEqual([0, 0, 0, 0]);
    expect(result.counted).toEqual([]);
    expect(result.payment_due).toEqual([]);
  });

  it("excludes an item in another currency that would count, and nothing else", () => {
    const result = balances(
      goa([
        FLIGHTS,
        boat({ price: logged(200000, "USD") }),
        boat({ id: "itm_boattour0002", status: "cancelled", cancelled_from: "booked", price: logged(200000, "USD") }),
        boat({ id: "itm_boattour0003", status: "pending", price: logged(200000, "USD") }),
        item({ id: "itm_dinner000001", title: "Dinner", status: "booked", price: logged(500000, "USD") }),
      ]),
    );
    expect(net(result)).toEqual([720000, -240000, -240000, -240000]);
    expect(result.excluded).toEqual([
      { item_id: "itm_boattour0001", reason: "other_currency" },
      { item_id: "itm_boattour0002", reason: "other_currency" },
    ]);
    expect(result.payment_due).toEqual(["itm_dinner000001"]);
  });

  it("records a repayment as a paid item split over one member (ADR-002 §4)", () => {
    const repay = item({
      id: "itm_repay0000001",
      type: "other",
      title: "Meera paid Asha back",
      status: "paid",
      price: logged(345000),
      payer_id: MEERA,
      split: { mode: "shares", members: [ASHA], shares: [1] },
    });
    expect(net(balances(goa([FLIGHTS, HOSTEL, repay])))).toEqual([270000, 75000, 0, -345000]);
  });

  it("lets the payer stay out of the split", () => {
    const gift = boat({ split: { mode: "shares", members: [ASHA, KABIR], shares: [2, 1] } });
    expect(balances(goa([gift])).per_member).toEqual([
      { member_id: ASHA, paid: 0, owed: 133333, balance: -133333 },
      { member_id: ROHAN, paid: 0, owed: 0, balance: 0 },
      { member_id: MEERA, paid: 200000, owed: 0, balance: 200000 },
      { member_id: KABIR, paid: 0, owed: 66667, balance: -66667 },
    ]);
  });
});

describe("balances: edge cases", () => {
  it("gives an empty result for a trip with no members and no items", () => {
    expect(balances(goa([], { members: [] }))).toEqual({ per_member: [], counted: [], excluded: [], payment_due: [] });
  });

  it("works on a trip body without file fields", () => {
    const { members, items, currency } = goa([FLIGHTS]);
    expect(net(balances({ members, items, currency }))).toEqual([720000, -240000, -240000, -240000]);
  });

  it("throws when a counted item names a payer or split member that is not in the trip", () => {
    const trip = goa([FLIGHTS]);
    const ghostPayer = { ...trip, items: [{ ...trip.items[0], payer_id: "mem_ghost001" }] } as Trip;
    expect(() => balances(ghostPayer)).toThrow(/not a trip member/u);
    const ghostSplit = { ...trip, members: trip.members.slice(0, 3) } as Trip;
    expect(() => balances(ghostSplit)).toThrow(/not a trip member/u);
  });
});
