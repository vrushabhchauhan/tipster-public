import type { Item, Price } from "../../contracts/index.js";

/**
 * Returns true when the item's status lets it count (ADR-002 §4 rule 1, L1-1, L1-7, C12):
 * `booked` or `paid`, or `cancelled` from `booked` or `paid`.
 */
function countingStatus(item: Item): boolean {
  const status = item.status === "cancelled" ? item.cancelled_from : item.status;
  return status === "booked" || status === "paid";
}

/** Returns the item's price when the item counts, else `undefined`. */
function countedPrice(item: Item, tripCurrency: string): Price | undefined {
  const price = item.price;
  if (price?.currency !== tripCurrency || item.payer_id === undefined || !countingStatus(item)) {
    return undefined;
  }
  return price;
}

/**
 * The one counted rule (M1-CEO-11, ADR-002 §4). An item counts in balances when all of these
 * are true:
 *
 * 1. Its status is `booked` or `paid`, or it is `cancelled` and `cancelled_from` is `booked`
 *    or `paid` (L1-1, L1-7, C12).
 * 2. It has a price in `tripCurrency`.
 * 3. It has a payer.
 *
 * A fully refunded cancelled item still counts, at 0. Balances, views and ledger operations
 * all use this function, so the rule has one copy.
 */
export function isCounted(item: Item, tripCurrency: string): boolean {
  return countedPrice(item, tripCurrency) !== undefined;
}

/**
 * The counted amount `A` in minor units (ADR-002 §4): `price.amount_minor` for a `booked` or
 * `paid` item, and `price.amount_minor − refunded_amount` for a cancelled item (an absent
 * refund is 0). Returns 0 for an item that does not count ({@link isCounted}).
 */
export function countedAmount(item: Item, tripCurrency: string): number {
  const price = countedPrice(item, tripCurrency);
  return price === undefined ? 0 : price.amount_minor - (item.refunded_amount ?? 0);
}

/**
 * Returns true when the item would count but its price is in another currency (ADR-002 §4
 * `excluded`): rules 1 and 3 hold, and the price currency is not `tripCurrency`.
 */
export function isOtherCurrency(item: Item, tripCurrency: string): boolean {
  return (
    item.price !== undefined && item.price.currency !== tripCurrency && item.payer_id !== undefined && countingStatus(item)
  );
}
