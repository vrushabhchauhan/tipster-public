import { describe, expect, it } from "vitest";
import { STATUSES, itemSchema, type Item, type Status } from "../../../src/contracts/index.js";
import { countedAmount, isCounted, isOtherCurrency } from "../../../src/ledger/money/index.js";
import { ALL, ASHA, item, logged } from "../ops/support.js";

const equal = { mode: "equal", members: ALL };

/** An item with a price of 4200.00 and a payer, parsed by the contract. */
function priced(status: Status, overrides: Record<string, unknown> = {}): Item {
  return itemSchema.parse(item({ status, price: logged(420000), payer_id: ASHA, split: equal, ...overrides }));
}

/** A cancelled item with a price and a payer. */
function cancelled(from: Exclude<Status, "cancelled">, overrides: Record<string, unknown> = {}): Item {
  return priced("cancelled", { cancelled_from: from, ...overrides });
}

describe("isCounted and countedAmount (L1-1, L1-7, C12, ADR-002 §4)", () => {
  it.each([
    ["booked", true],
    ["paid", true],
    ["idea", false],
    ["shortlisted", false],
    ["pending", false],
  ] as const)("a %s item with a price in the trip currency and a payer counts: %s", (status, counts) => {
    const subject = priced(status);
    expect(isCounted(subject, "INR")).toBe(counts);
    expect(countedAmount(subject, "INR")).toBe(counts ? 420000 : 0);
  });

  it.each([
    ["booked", true],
    ["paid", true],
    ["idea", false],
    ["shortlisted", false],
    ["pending", false],
  ] as const)("a cancelled item with cancelled_from %s counts: %s (C12)", (from, counts) => {
    const subject = cancelled(from, { refunded_amount: 120000 });
    expect(isCounted(subject, "INR")).toBe(counts);
    expect(countedAmount(subject, "INR")).toBe(counts ? 300000 : 0);
  });

  it("counts a cancelled item without a refund at the full amount", () => {
    expect(countedAmount(cancelled("paid"), "INR")).toBe(420000);
  });

  it("counts a fully refunded item at 0, and it still counts", () => {
    const subject = cancelled("booked", { refunded_amount: 420000 });
    expect(isCounted(subject, "INR")).toBe(true);
    expect(countedAmount(subject, "INR")).toBe(0);
  });

  it("does not count an item without a price", () => {
    const subject = itemSchema.parse(item({ status: "booked", payer_id: ASHA, split: equal }));
    expect(isCounted(subject, "INR")).toBe(false);
    expect(countedAmount(subject, "INR")).toBe(0);
  });

  it("does not count an item without a payer", () => {
    const subject = itemSchema.parse(item({ status: "booked", price: logged(420000) }));
    expect(isCounted(subject, "INR")).toBe(false);
    expect(countedAmount(subject, "INR")).toBe(0);
  });

  it("does not count an item in another currency", () => {
    expect(isCounted(priced("paid", { price: logged(420000, "USD") }), "INR")).toBe(false);
    expect(isCounted(cancelled("paid", { price: logged(420000, "USD") }), "INR")).toBe(false);
    expect(isCounted(priced("paid", { price: logged(420000, "USD") }), "USD")).toBe(true);
  });

  it("finds items that would count but have a price in another currency (ADR-002 §4 excluded)", () => {
    expect(isOtherCurrency(priced("paid", { price: logged(420000, "USD") }), "INR")).toBe(true);
    expect(isOtherCurrency(cancelled("booked", { price: logged(420000, "USD") }), "INR")).toBe(true);
    expect(isOtherCurrency(priced("paid"), "INR")).toBe(false);
    expect(isOtherCurrency(priced("pending", { price: logged(420000, "USD") }), "INR")).toBe(false);
    expect(isOtherCurrency(itemSchema.parse(item({ status: "booked", price: logged(420000, "USD") })), "INR")).toBe(false);
    expect(isOtherCurrency(itemSchema.parse(item({ status: "booked", payer_id: ASHA, split: equal })), "INR")).toBe(false);
  });

  it("covers every status", () => {
    // The tables above name every status except cancelled, which has its own table.
    expect(STATUSES).toEqual(["idea", "shortlisted", "pending", "booked", "paid", "cancelled"]);
  });
});
