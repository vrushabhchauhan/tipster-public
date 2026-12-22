import { describe, expect, it } from "vitest";
import { AMOUNT_MINOR_MAX, itemSchema, type Item } from "../../../src/contracts/index.js";
import { shares, splitAmount } from "../../../src/ledger/money/index.js";
import { ALL, ASHA, KABIR, MEERA, ROHAN, item, logged } from "../ops/support.js";

const parse = (overrides: Record<string, unknown>): Item => itemSchema.parse(item(overrides));

describe("splitAmount: largest remainder in member order (ADR-002 §2)", () => {
  it("splits 100.00 three ways as 3334, 3333, 3333", () => {
    expect(splitAmount(10000, [1, 1, 1])).toEqual([3334, 3333, 3333]);
  });

  it("gives the extra units to the first members on a tie", () => {
    expect(splitAmount(10002, [1, 1, 1, 1])).toEqual([2501, 2501, 2500, 2500]);
    expect(splitAmount(1, [1, 1, 1])).toEqual([1, 0, 0]);
  });

  it("gives the extra units to the largest remainders first, not to the first members", () => {
    // 100 × 1/6 = 16 r 4, 100 × 2/6 = 33 r 2, 100 × 3/6 = 50 r 0. R = 1 goes to the first member.
    expect(splitAmount(100, [1, 2, 3])).toEqual([17, 33, 50]);
    // 100 × 3/6 = 50 r 0, 100 × 2/6 = 33 r 2, 100 × 1/6 = 16 r 4. R = 1 goes to the last member.
    expect(splitAmount(100, [3, 2, 1])).toEqual([50, 33, 17]);
    // 6 × 1/4 = 1 r 2, 6 × 2/4 = 3 r 0, 6 × 1/4 = 1 r 2. R = 1: the tie at 2 goes to the first.
    expect(splitAmount(6, [1, 2, 1])).toEqual([2, 3, 1]);
  });

  it("splits custom shares 2:1:1", () => {
    expect(splitAmount(420000, [2, 1, 1])).toEqual([210000, 105000, 105000]);
    expect(splitAmount(10001, [2, 1, 1])).toEqual([5001, 2500, 2500]);
  });

  it("gives exact amounts when the weights are the amounts in paise", () => {
    expect(splitAmount(420000, [150000, 270000])).toEqual([150000, 270000]);
  });

  it("splits 0 as all zeros and one member as the whole amount", () => {
    expect(splitAmount(0, [5, 1])).toEqual([0, 0]);
    expect(splitAmount(AMOUNT_MINOR_MAX, [7])).toEqual([AMOUNT_MINOR_MAX]);
  });

  it("is exact when amount × weight passes 2^53", () => {
    // (10^10 − 1) × 10^10 is about 10^20. A float division gives 5,000,000,000 for both.
    expect(splitAmount(AMOUNT_MINOR_MAX - 1, [AMOUNT_MINOR_MAX, AMOUNT_MINOR_MAX])).toEqual([5_000_000_000, 4_999_999_999]);
    const odd = splitAmount(AMOUNT_MINOR_MAX, [AMOUNT_MINOR_MAX, AMOUNT_MINOR_MAX - 1, 3]);
    expect(odd.reduce((sum, value) => sum + value, 0)).toBe(AMOUNT_MINOR_MAX);
    expect(odd).toEqual([5_000_000_000, 4_999_999_999, 1]);
  });

  it.each([
    ["a negative amount", -1, [1]],
    ["a fractional amount", 1.5, [1]],
    ["an unsafe amount", 2 ** 53, [1]],
    ["no weights", 100, []],
    ["a weight of 0", 100, [1, 0]],
    ["a fractional weight", 100, [1.5]],
  ])("throws on %s", (_name, amount, weights) => {
    expect(() => splitAmount(amount, weights)).toThrow(RangeError);
  });
});

describe("shares(item)", () => {
  it("splits a paid item equally over the split members, in member order", () => {
    const hostel = parse({ status: "paid", price: logged(420000), payer_id: ROHAN, split: { mode: "equal", members: ALL } });
    expect(shares(hostel, "INR")).toEqual([
      { member_id: ASHA, amount_minor: 105000 },
      { member_id: ROHAN, amount_minor: 105000 },
      { member_id: MEERA, amount_minor: 105000 },
      { member_id: KABIR, amount_minor: 105000 },
    ]);
  });

  it("splits by weights", () => {
    const dinner = parse({
      status: "booked",
      price: logged(10001),
      payer_id: ASHA,
      split: { mode: "shares", members: [ASHA, MEERA, KABIR], shares: [2, 1, 1] },
    });
    expect(shares(dinner, "INR")).toEqual([
      { member_id: ASHA, amount_minor: 5001 },
      { member_id: MEERA, amount_minor: 2500 },
      { member_id: KABIR, amount_minor: 2500 },
    ]);
  });

  it("splits the counted amount of a partly refunded item, not the price", () => {
    const boat = parse({
      status: "cancelled",
      cancelled_from: "paid",
      refunded_amount: 120000,
      price: logged(200000),
      payer_id: MEERA,
      split: { mode: "equal", members: ALL },
    });
    expect(shares(boat, "INR").map((share) => share.amount_minor)).toEqual([20000, 20000, 20000, 20000]);
  });

  it("gives every split member 0 for an item that does not count", () => {
    const pending = parse({ status: "pending", price: logged(420000), payer_id: ROHAN, split: { mode: "equal", members: [ASHA, ROHAN] } });
    expect(shares(pending, "INR")).toEqual([
      { member_id: ASHA, amount_minor: 0 },
      { member_id: ROHAN, amount_minor: 0 },
    ]);
    const other = parse({ status: "paid", price: logged(420000, "USD"), payer_id: ROHAN, split: { mode: "equal", members: [ROHAN] } });
    expect(shares(other, "INR")).toEqual([{ member_id: ROHAN, amount_minor: 0 }]);
  });

  it("returns no shares for an item without a split", () => {
    expect(shares(parse({ status: "booked", price: logged(420000) }), "INR")).toEqual([]);
  });

  it("throws on an unchecked split with fewer shares than members", () => {
    const valid = parse({ status: "paid", price: logged(100), payer_id: ASHA, split: { mode: "shares", members: [ASHA], shares: [1] } });
    const broken = { ...valid, split: { mode: "shares", members: [ASHA, ROHAN], shares: [1] } } as Item;
    expect(() => shares(broken, "INR")).toThrow(RangeError);
  });
});
