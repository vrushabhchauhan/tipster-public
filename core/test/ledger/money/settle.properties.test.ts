import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { settleUp, type SettleInput } from "../../../src/ledger/money/index.js";

const RUNS = 500;

/**
 * Balances for `min`–`max` members that sum to exactly 0. Some members are at 0. Small values
 * make zero-sum groups common, so the exact search has real work to do. Large values check
 * that big amounts stay exact.
 */
function balancesArb(min: number, max: number): fc.Arbitrary<SettleInput[]> {
  const value = fc.oneof(
    { weight: 4, arbitrary: fc.integer({ min: -9, max: 9 }) },
    { weight: 1, arbitrary: fc.integer({ min: -1_000_000_000, max: 1_000_000_000 }) },
  );
  return fc.array(value, { minLength: Math.max(min - 1, 0), maxLength: max - 1 }).map((values) => {
    const all = [...values, -values.reduce((sum, v) => sum + v, 0)];
    return all.map((balance, index) => ({ member_id: `m${String(index)}`, balance: balance === 0 ? 0 : balance }));
  });
}

/** Balances with exactly `n` non-zero members, sum 0. */
function nonZeroArb(minN: number, maxN: number): fc.Arbitrary<SettleInput[]> {
  const value = fc.oneof(fc.integer({ min: 1, max: 6 }), fc.integer({ min: -6, max: -1 }), fc.integer({ min: -100, max: 100 }));
  return fc
    .array(value.filter((v) => v !== 0), { minLength: minN - 1, maxLength: maxN - 1 })
    .filter((values) => values.reduce((sum, v) => sum + v, 0) !== 0)
    .map((values) => {
      const all = [...values, -values.reduce((sum, v) => sum + v, 0)];
      return all.map((balance, index) => ({ member_id: `m${String(index)}`, balance }));
    });
}

const nonZero = (input: readonly SettleInput[]) => input.filter((row) => row.balance !== 0).length;

/**
 * Brute-force minimum number of payments, written without the zero-sum-group idea: settle the
 * first open member against every member of the opposite sign in turn and keep the best count.
 * One of these choices starts an optimal solution, so the search is exact. Used for n ≤ 8.
 */
function bruteForceMinimum(values: readonly number[]): number {
  const left = values.filter((v) => v !== 0);
  const search = (start: number): number => {
    let first = start;
    while (first < left.length && left[first] === 0) first += 1;
    if (first === left.length) return 0;
    const own = left[first] ?? 0;
    let best = Number.POSITIVE_INFINITY;
    for (let other = first + 1; other < left.length; other += 1) {
      const theirs = left[other] ?? 0;
      if (theirs * own >= 0) continue;
      left[other] = theirs + own;
      best = Math.min(best, 1 + search(first + 1));
      left[other] = theirs;
    }
    return best;
  };
  return search(0);
}

/**
 * Independent exact oracle for 9–12 members: the largest number of disjoint zero-sum groups
 * that cover everyone. It picks the group of the lowest open member from all zero-sum subsets
 * that hold that member, and memoises on the open set. This is a different recursion from the
 * production DP, which removes one member at a time. The minimum is then n − g.
 */
function oracleMinimum(values: readonly number[]): number {
  const open = values.filter((v) => v !== 0);
  const n = open.length;
  const sums = new Float64Array(1 << n);
  for (let mask = 1; mask < 1 << n; mask += 1) {
    for (let i = 0; i < n; i += 1) if (mask & (1 << i)) sums[mask] = (sums[mask] ?? 0) + (open[i] ?? 0);
  }
  // -1: not computed yet. Only zero-sum sets are ever asked for, and they always have an answer.
  const memo = new Int32Array(1 << n).fill(-1);
  memo[0] = 0;
  const groups = (mask: number): number => {
    const cached = memo[mask] ?? -1;
    if (cached >= 0) return cached;
    const low = mask & -mask;
    const rest = mask ^ low;
    let best = 0;
    // Every subset of `rest`, plus the lowest member, is a candidate group.
    for (let sub = rest; ; sub = (sub - 1) & rest) {
      const group = sub | low;
      if (sums[group] === 0) best = Math.max(best, 1 + groups(mask ^ group));
      if (sub === 0) break;
    }
    memo[mask] = best;
    return best;
  };
  return n === 0 ? 0 : n - groups((1 << n) - 1);
}

describe("settleUp: properties (fast-check, 500 runs each)", () => {
  it("the payments settle every balance to exactly 0", () => {
    fc.assert(
      fc.property(balancesArb(0, 16), (input) => {
        const left = new Map(input.map((row) => [row.member_id, row.balance]));
        for (const payment of settleUp(input).payments) {
          left.set(payment.from_member_id, (left.get(payment.from_member_id) ?? Number.NaN) + payment.amount_minor);
          left.set(payment.to_member_id, (left.get(payment.to_member_id) ?? Number.NaN) - payment.amount_minor);
        }
        expect([...left.values()].every((balance) => balance === 0)).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("every amount is a positive integer", () => {
    fc.assert(
      fc.property(balancesArb(0, 16), (input) => {
        for (const payment of settleUp(input).payments) {
          expect(Number.isSafeInteger(payment.amount_minor)).toBe(true);
          expect(payment.amount_minor).toBeGreaterThan(0);
          expect(payment.from_member_id).not.toBe(payment.to_member_id);
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("no member both pays and receives", () => {
    fc.assert(
      fc.property(balancesArb(0, 16), (input) => {
        const { payments } = settleUp(input);
        const payers = new Set(payments.map((payment) => payment.from_member_id));
        expect(payments.some((payment) => payers.has(payment.to_member_id))).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  it("makes at most n − 1 payments, and exact is true only for n ≤ 12", () => {
    fc.assert(
      fc.property(balancesArb(0, 16), (input) => {
        const n = nonZero(input);
        const result = settleUp(input);
        expect(result.payments.length).toBeLessThanOrEqual(Math.max(n - 1, 0));
        expect(result.exact).toBe(n <= 12);
      }),
      { numRuns: RUNS },
    );
  });

  it("is deterministic: the same input gives the same output", () => {
    fc.assert(
      fc.property(balancesArb(0, 16), (input) => {
        expect(settleUp(input)).toEqual(settleUp(input));
      }),
      { numRuns: RUNS },
    );
  });
});

describe("settleUp: optimality against independent searches", () => {
  it("n ≤ 8: the count equals a brute-force minimum", () => {
    fc.assert(
      fc.property(nonZeroArb(2, 8), (input) => {
        expect(settleUp(input).payments).toHaveLength(bruteForceMinimum(input.map((row) => row.balance)));
      }),
      { numRuns: RUNS },
    );
  });

  it("n = 9 to 12: the count equals an independent exact oracle", () => {
    fc.assert(
      fc.property(nonZeroArb(9, 12), (input) => {
        expect(nonZero(input)).toBeGreaterThanOrEqual(9);
        expect(settleUp(input).payments).toHaveLength(oracleMinimum(input.map((row) => row.balance)));
      }),
      { numRuns: RUNS },
    );
  });

  it("the two test searches agree with each other for n ≤ 8", () => {
    fc.assert(
      fc.property(nonZeroArb(2, 8), (input) => {
        const values = input.map((row) => row.balance);
        expect(oracleMinimum(values)).toBe(bruteForceMinimum(values));
      }),
      { numRuns: RUNS },
    );
  });

  it("the generators reach several zero-sum groups", () => {
    // Guards the optimality tests: they only prove something when the minimum is often
    // below n − 1, that is when the inputs often split into 2 or more zero-sum groups.
    const samples = fc.sample(nonZeroArb(9, 12), { numRuns: 200, seed: 106 });
    const split = samples.filter((input) => oracleMinimum(input.map((row) => row.balance)) < nonZero(input) - 1);
    expect(split.length).toBeGreaterThan(20);
  });
});
