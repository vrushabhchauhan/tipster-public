import type { MemberBalance } from "./balances.js";

/** One member's net balance, in member order. A {@link MemberBalance} row fits. */
export type SettleInput = Pick<MemberBalance, "member_id" | "balance">;

/** One payment of settle-up (ADR-002 §5). `amount_minor` is a positive integer. */
export interface Payment {
  readonly from_member_id: string;
  readonly to_member_id: string;
  readonly amount_minor: number;
}

/** The result of {@link settleUp}. */
export interface SettleUp {
  /** The payments, in the order they were made. */
  readonly payments: Payment[];
  /**
   * `true` when the count is the proven minimum (at most {@link EXACT_LIMIT} non-zero members).
   * `false` above that limit, where the greedy result is at most `n − 1` but can miss the minimum.
   */
  readonly exact: boolean;
}

/** The largest number of non-zero members for the exact zero-sum-group search (ADR-002 §5). */
export const EXACT_LIMIT = 12;

/**
 * Settles the balances with the fewest payments (ADR-002 §5). Pure, with no I/O.
 *
 * 1. Drop members at 0. Let `n` be the number left.
 * 2. `n ≤ 12`: split the members into the largest number `g` of disjoint zero-sum groups with a
 *    bitmask DP over all `2^n` subsets. This gives `n − g` payments, the minimum.
 * 3. `n > 12`: one group with all members (greedy only, `exact: false`).
 * 4. Inside each group, the largest debtor pays the largest creditor `min(debt, credit)`. Ties go
 *    to the member who comes first in member order.
 *
 * Groups are listed by their first member in member order. Inside a group, payments are listed
 * in the order they were made.
 *
 * @param perMember the balances in member order, for example `balances(trip).per_member`.
 * @throws RangeError when a balance is not a safe integer, a member is listed twice, or the
 *   balances do not sum to 0. `balances()` never gives such input.
 */
export function settleUp(perMember: readonly SettleInput[]): SettleUp {
  check(perMember);
  const open = perMember.filter((row) => row.balance !== 0);
  if (open.length > EXACT_LIMIT) {
    return { payments: greedy(open), exact: false };
  }
  const payments = zeroSumGroups(open.map((row) => row.balance)).flatMap((group) =>
    greedy(open.filter((_, index) => has(group, index))),
  );
  return { payments, exact: true };
}

function check(perMember: readonly SettleInput[]): void {
  const seen = new Set<string>();
  let total = 0;
  for (const row of perMember) {
    if (!Number.isSafeInteger(row.balance)) {
      throw new RangeError("A balance must be a safe integer in minor units.");
    }
    if (seen.has(row.member_id)) {
      throw new RangeError("A member is listed more than once.");
    }
    seen.add(row.member_id);
    total += row.balance;
  }
  if (total !== 0) {
    throw new RangeError("The balances must sum to 0.");
  }
}

/** `true` when member `index` is in the set `mask`. */
function has(mask: number, index: number): boolean {
  return (mask & (1 << index)) !== 0;
}

/**
 * Splits `values` (at most {@link EXACT_LIMIT}, all non-zero, sum 0) into the largest number of
 * disjoint groups that each sum to 0. Returns each group as a bitmask over the indexes of
 * `values`, ordered by the group's first member.
 *
 * `best(mask)` is the largest number of zero-sum prefixes over all orders of the members in
 * `mask`: `max over i in mask of best(mask without i)`, plus 1 when `mask` is not empty and sums
 * to 0. For the full set, that is the largest number of zero-sum groups. The rebuild walks back
 * from the full set and removes the lowest-index member that keeps the optimum (the ADR-002 §5
 * tie rule). Each time the remaining set sums to 0, the members removed since the last such
 * point form one group.
 */
function zeroSumGroups(values: readonly number[]): number[] {
  const sumOf = (mask: number) => values.reduce((sum, value, index) => (has(mask, index) ? sum + value : sum), 0);
  const memo = new Map<number, number>([[0, 0]]);
  const best = (mask: number): number => {
    const known = memo.get(mask);
    if (known !== undefined) {
      return known;
    }
    let top = 0;
    values.forEach((_, index) => {
      if (has(mask, index)) top = Math.max(top, best(mask ^ (1 << index)));
    });
    const result = top + (sumOf(mask) === 0 ? 1 : 0);
    memo.set(mask, result);
    return result;
  };

  const groups: number[] = [];
  let group = 0;
  let mask = (1 << values.length) - 1;
  while (mask !== 0) {
    const rest = mask;
    const target = best(rest) - (sumOf(rest) === 0 ? 1 : 0);
    const index = values.findIndex((_, i) => has(rest, i) && best(rest ^ (1 << i)) === target);
    group |= 1 << index;
    mask ^= 1 << index;
    if (sumOf(mask) === 0) {
      groups.push(group);
      group = 0;
    }
  }
  return groups.sort((a, b) => (a & -a) - (b & -b));
}

/**
 * Settles one zero-sum group (rows in member order, at least 1). Each step, the largest debtor
 * pays the largest creditor `min(debt, credit)`, with ties to the first member. Each payment sets
 * at least one balance to 0 and never takes a balance past 0, so a group of `k` makes at most
 * `k − 1` payments and no member both pays and receives.
 */
function greedy(rows: readonly SettleInput[]): Payment[] {
  const open = rows.map((row) => ({ member_id: row.member_id, left: row.balance }));
  const payments: Payment[] = [];
  for (;;) {
    // `reduce` keeps the first of equal entries, so ties go to member order.
    const debtor = open.reduce((a, b) => (b.left < a.left ? b : a));
    const creditor = open.reduce((a, b) => (b.left > a.left ? b : a));
    // The group sums to 0, so the largest debt is 0 only when every balance is 0.
    if (debtor.left === 0) {
      return payments;
    }
    const amount = Math.min(-debtor.left, creditor.left);
    debtor.left += amount;
    creditor.left -= amount;
    payments.push({ from_member_id: debtor.member_id, to_member_id: creditor.member_id, amount_minor: amount });
  }
}
