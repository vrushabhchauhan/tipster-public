import type { TripBody } from "../../contracts/index.js";
import { countedAmount, isCounted, isOtherCurrency } from "./counted.js";
import { shares } from "./split.js";

/** One member's totals in minor units of the trip currency (ADR-002 §4). */
export interface MemberBalance {
  readonly member_id: string;
  /** The counted amounts of the items that this member paid. */
  readonly paid: number;
  /** This member's shares of the counted items. */
  readonly owed: number;
  /** `paid − owed`. Positive: the member gets money back. Negative: the member owes. */
  readonly balance: number;
}

/** A counted item and its counted amount `A`. A cancelled item also shows its refund. */
export interface CountedItem {
  readonly item_id: string;
  readonly amount_minor: number;
  /** Only for a cancelled item. An absent refund shows as 0. */
  readonly refunded_amount?: number;
}

/** An item that would count but has a price in another currency (ADR-002 §2 and §4). */
export interface ExcludedItem {
  readonly item_id: string;
  readonly reason: "other_currency";
}

/** The result of {@link balances} (ADR-002 §4). Every list is in trip order. */
export interface Balances {
  /** One row per trip member, in member order. The balances sum to exactly 0. */
  readonly per_member: MemberBalance[];
  readonly counted: CountedItem[];
  readonly excluded: ExcludedItem[];
  /** Ids of `booked` items with a price and no payer. */
  readonly payment_due: string[];
}

/** The trip fields that {@link balances} reads. A `Trip` or a `TripBody` fits. */
export type BalanceInput = Pick<TripBody, "currency" | "members" | "items">;

/**
 * Computes the balances of a trip (ADR-002 §4). For each counted item ({@link isCounted}) the
 * payer gets `+A` (`paid`), and each split member gets their share of `A` from
 * {@link shares} (`owed`). `balance = paid − owed`. The shares of each item add up to `A`, so
 * the balances add up to exactly 0. Items that do not count add nothing.
 *
 * Sums use `number`: 500 items × 10^10 minor units stays below 2^53 (ADR-002 §2).
 *
 * @throws Error when a counted item names a payer or split member that is not a trip member.
 *   The trip schema rejects such a trip, so only an unchecked trip gets here.
 */
export function balances(trip: BalanceInput): Balances {
  const totals = new Map(trip.members.map((member) => [member.id, { paid: 0, owed: 0 }]));
  const row = (memberId: string) => {
    const found = totals.get(memberId);
    if (found === undefined) {
      throw new Error("A counted item names someone who is not a trip member.");
    }
    return found;
  };
  const counted: CountedItem[] = [];
  const excluded: ExcludedItem[] = [];
  const paymentDue: string[] = [];
  for (const item of trip.items) {
    if (item.status === "booked" && item.price !== undefined && item.payer_id === undefined) {
      paymentDue.push(item.id);
    }
    if (isOtherCurrency(item, trip.currency)) {
      excluded.push({ item_id: item.id, reason: "other_currency" });
    }
    if (item.payer_id === undefined || !isCounted(item, trip.currency)) {
      continue;
    }
    const amount = countedAmount(item, trip.currency);
    row(item.payer_id).paid += amount;
    for (const share of shares(item, trip.currency)) {
      row(share.member_id).owed += share.amount_minor;
    }
    counted.push(
      item.status === "cancelled"
        ? { item_id: item.id, amount_minor: amount, refunded_amount: item.refunded_amount ?? 0 }
        : { item_id: item.id, amount_minor: amount },
    );
  }
  const perMember = trip.members.map((member) => {
    const { paid, owed } = row(member.id);
    return { member_id: member.id, paid, owed, balance: paid - owed };
  });
  return { per_member: perMember, counted, excluded, payment_due: paymentDue };
}
