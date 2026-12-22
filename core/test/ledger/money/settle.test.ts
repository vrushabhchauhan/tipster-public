import { describe, expect, it } from "vitest";
import { balances, settleUp, type Payment, type SettleInput } from "../../../src/ledger/money/index.js";
import { ALL, ASHA, KABIR, MEERA, ROHAN, goa, item, logged } from "../ops/support.js";

const equal = { mode: "equal", members: ALL };
const FLIGHTS = item({ id: "itm_flights00001", title: "Flights", status: "paid", price: logged(960000), payer_id: ASHA, split: equal });
const HOSTEL = item({ id: "itm_hostel000001", type: "stay", title: "Anjuna hostel", status: "paid", price: logged(420000), payer_id: ROHAN, split: equal });
const BOAT = item({
  id: "itm_boattour0001",
  type: "activity",
  title: "Boat tour",
  status: "cancelled",
  cancelled_from: "paid",
  price: logged(200000),
  payer_id: MEERA,
  split: equal,
  refunded_amount: 120000,
});

/** Members `m01`, `m02`, … in member order, with the given balances. */
function rows(values: readonly number[]): SettleInput[] {
  return values.map((balance, index) => ({ member_id: `m${String(index + 1).padStart(2, "0")}`, balance }));
}

const pay = (from: string, to: string, amount: number): Payment => ({ from_member_id: from, to_member_id: to, amount_minor: amount });

describe("settleUp: ADR-002 §10 worked examples", () => {
  it("J4: gives exactly the 3 ADR payments", () => {
    const result = settleUp(balances(goa([FLIGHTS, HOSTEL])).per_member);
    expect(result).toEqual({
      payments: [pay(MEERA, ASHA, 345000), pay(KABIR, ASHA, 270000), pay(KABIR, ROHAN, 75000)],
      exact: true,
    });
  });

  it("partial refund: gives the ADR payments, largest debtor first", () => {
    const result = settleUp(balances(goa([FLIGHTS, HOSTEL, BOAT])).per_member);
    expect(result).toEqual({
      payments: [pay(KABIR, ASHA, 365000), pay(MEERA, ASHA, 230000), pay(MEERA, ROHAN, 55000)],
      exact: true,
    });
  });
});

describe("settleUp: edge cases (ADR-002 §5)", () => {
  it("returns no payments when every balance is 0", () => {
    expect(settleUp(rows([0, 0, 0]))).toEqual({ payments: [], exact: true });
  });

  it("returns no payments for no members, and for a trip with no counted items", () => {
    expect(settleUp([])).toEqual({ payments: [], exact: true });
    expect(settleUp(balances(goa()).per_member)).toEqual({ payments: [], exact: true });
  });

  it("drops members at 0", () => {
    expect(settleUp(rows([0, 500, 0, -500, 0]))).toEqual({ payments: [pay("m04", "m02", 500)], exact: true });
  });

  it("one debtor and many creditors: one payment per creditor, largest credit first, ties by member order", () => {
    expect(settleUp(rows([100, 300, -900, 300, 200])).payments).toEqual([
      pay("m03", "m02", 300),
      pay("m03", "m04", 300),
      pay("m03", "m05", 200),
      pay("m03", "m01", 100),
    ]);
  });

  it("one creditor and many debtors: one payment per debtor, largest debt first", () => {
    expect(settleUp(rows([-200, 700, -400, -100])).payments).toEqual([
      pay("m03", "m02", 400),
      pay("m01", "m02", 200),
      pay("m04", "m02", 100),
    ]);
  });

  it("splits the members into zero-sum groups and lists the groups in member order", () => {
    // Groups {m01, m04} and {m02, m03}. Greedy over all four would also give 2 here, so the
    // order of the payments shows the groups: the group of m01 comes first.
    expect(settleUp(rows([5, 7, -7, -5])).payments).toEqual([pay("m04", "m01", 5), pay("m03", "m02", 7)]);
  });

  it("breaks DP ties by member order, so the same input gives the same payments", () => {
    const input = rows([1, 1, -1, -1, 2, -2]);
    const first = settleUp(input);
    expect(first.payments).toEqual([pay("m03", "m01", 1), pay("m04", "m02", 1), pay("m06", "m05", 2)]);
    expect(settleUp(input)).toEqual(first);
  });

  it("does not change its input", () => {
    const input = Object.freeze(rows([3, -1, -2]).map((row) => Object.freeze(row)));
    const copy = structuredClone(input);
    settleUp(input);
    expect(input).toEqual(copy);
  });
});

describe("settleUp: the ADR greedy counter-example +4 +3 +2 −5 −4", () => {
  it("n ≤ 12: the exact search finds {+4, −4} and {+3, +2, −5} and makes 3 payments", () => {
    expect(settleUp(rows([4, 3, 2, -5, -4]))).toEqual({
      payments: [pay("m05", "m01", 4), pay("m04", "m02", 3), pay("m04", "m03", 2)],
      exact: true,
    });
  });

  it("n > 12: greedy only, which can miss the minimum (documented limit, exact: false)", () => {
    // The counter-example plus 4 pairs (+100, −100): 13 non-zero members. The minimum is
    // 13 − 6 groups = 7 payments. Greedy settles the pairs in 4 payments, then needs 4 more
    // for the counter-example, so it makes 8.
    const input = rows([4, 3, 2, -5, -4, 100, -100, 100, -100, 100, -100, 100, -100]);
    const result = settleUp(input);
    expect(result.exact).toBe(false);
    expect(result.payments).toEqual([
      pay("m07", "m06", 100),
      pay("m09", "m08", 100),
      pay("m11", "m10", 100),
      pay("m13", "m12", 100),
      pay("m04", "m01", 4),
      pay("m05", "m02", 3),
      pay("m04", "m03", 1),
      pay("m05", "m03", 1),
    ]);
  });

  it("n > 12 with zeros: only non-zero members count toward the limit of 12", () => {
    const twelve = [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, -5, -6];
    expect(settleUp(rows([...twelve, 0, 0])).exact).toBe(true);
    expect(settleUp(rows([...twelve, 7, -7])).exact).toBe(false);
  });
});

describe("settleUp: unchecked input throws", () => {
  it("throws RangeError when the balances do not sum to 0", () => {
    expect(() => settleUp(rows([5, -4]))).toThrow(RangeError);
  });

  it("throws RangeError on a balance that is not a safe integer", () => {
    expect(() => settleUp(rows([0.5, -0.5]))).toThrow(RangeError);
    expect(() => settleUp(rows([Number.NaN, 0]))).toThrow(RangeError);
    expect(() => settleUp(rows([2 ** 53, -(2 ** 53)]))).toThrow(RangeError);
  });

  it("throws RangeError when a member is listed twice", () => {
    expect(() => settleUp([{ member_id: "m01", balance: 1 }, { member_id: "m01", balance: -1 }])).toThrow(RangeError);
  });
});
