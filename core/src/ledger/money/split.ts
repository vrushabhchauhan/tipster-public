import type { Item } from "../../contracts/index.js";
import { countedAmount } from "./counted.js";

/** One split member's share of an item, in minor units. */
export interface Share {
  readonly member_id: string;
  readonly amount_minor: number;
}

/**
 * Splits `amount` minor units by integer `weights` with the largest-remainder rule
 * (ADR-002 §2). With `W` the sum of the weights:
 *
 * 1. `base_i = floor(amount × w_i / W)` and `rem_i = (amount × w_i) mod W`.
 * 2. `R = amount − Σ base_i`, which is less than the number of weights.
 * 3. The `R` weights with the largest `rem_i` get 1 more unit. On a tie, the earlier weight wins.
 *
 * The parts add up to exactly `amount`. `amount × w_i` can pass 2^53 (10^10 × 10^10), so the
 * math uses `BigInt`. Each part is at most `amount`, so it fits in a `number`.
 *
 * @param amount - A safe integer ≥ 0.
 * @param weights - At least 1 weight. Each is a safe integer ≥ 1. All 1 for an equal split.
 * @returns One part per weight, in the same order.
 * @throws RangeError when `amount` or a weight is outside these limits.
 */
export function splitAmount(amount: number, weights: readonly number[]): number[] {
  if (!Number.isSafeInteger(amount) || amount < 0) {
    throw new RangeError("The amount must be a safe integer of 0 or more.");
  }
  if (weights.length === 0 || weights.some((weight) => !Number.isSafeInteger(weight) || weight < 1)) {
    throw new RangeError("The weights must be at least 1 safe integer, each 1 or more.");
  }
  const total = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
  const whole = BigInt(amount);
  const parts = weights.map((weight, index) => {
    const product = whole * BigInt(weight);
    return { index, base: product / total, rem: product % total };
  });
  const left = Number(whole - parts.reduce((sum, part) => sum + part.base, 0n));
  const order = [...parts].sort((a, b) => (a.rem === b.rem ? a.index - b.index : a.rem > b.rem ? -1 : 1));
  const extra = new Set(order.slice(0, left).map((part) => part.index));
  return parts.map((part) => Number(part.base) + (extra.has(part.index) ? 1 : 0));
}

/**
 * The shares of an item's counted amount ({@link countedAmount}) over `split.members`, in split
 * order (which is member order). `equal` uses weight 1 for each member, and `shares` uses its
 * weights. The shares add up to exactly the counted amount, so an item that does not count
 * gives every split member 0. An item without a split has no shares.
 */
export function shares(item: Item, tripCurrency: string): Share[] {
  const split = item.split;
  if (split === undefined) {
    return [];
  }
  const weights = split.mode === "shares" ? split.shares : split.members.map(() => 1);
  const parts = splitAmount(countedAmount(item, tripCurrency), weights);
  return split.members.map((memberId, index) => {
    const part = parts[index];
    if (part === undefined) {
      // The contract gives `shares` one weight per member, so only an unchecked item gets here.
      throw new RangeError("The split has fewer shares than members.");
    }
    return { member_id: memberId, amount_minor: part };
  });
}
