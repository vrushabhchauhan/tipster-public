import { balances, settleUp } from "../money/index.js";
import { formatMoney, formatSignedMoney } from "./format.js";
import { memberLookup, money, priceView, tripHeader, tripText, type MemberLookup, type MemberRef, type Money, type PriceView, type TripHeader, type ViewInput } from "./shared.js";

/** One member's row: amounts in minor units of the trip currency, and their text. */
export interface MemberBalanceView extends MemberRef {
  readonly paid: number;
  readonly owed: number;
  readonly balance: number;
  readonly paid_display: string;
  readonly owed_display: string;
  /** With "+" for a credit and U+2212 for a debt. */
  readonly balance_display: string;
}

/** A counted item (ADR-002 §4). A cancelled one also shows its refund and a note. */
export interface CountedItemView {
  readonly item_id: string;
  readonly title: string;
  readonly payer: MemberRef;
  /** The counted amount `A`. */
  readonly amount: Money;
  readonly refunded: Money | null;
  /** "cancelled, ₹1,200 refunded, ₹800 counts" for a cancelled item, else `null`. */
  readonly note: string | null;
}

/** An item left out of balances, with the reason. */
export interface ExcludedItemView {
  readonly item_id: string;
  readonly title: string;
  readonly reason: "other_currency";
  readonly reason_text: string;
  readonly price: PriceView;
}

/** A `booked` item with a price and no payer (ADR-002 §4 `payment_due`). */
export interface PaymentDueView {
  readonly item_id: string;
  readonly title: string;
  readonly price: PriceView;
}

/** One settle-up payment. Tipster makes no payment and no payment link (S1-3). */
export interface PaymentView {
  readonly from: MemberRef;
  readonly to: MemberRef;
  readonly amount: Money;
}

/** The balances view (ADR-002 §4 and §7): balances, the math behind them, and the settle-up. */
export interface BalancesView {
  readonly view: "balances";
  readonly trip: TripHeader;
  /** The sum of the counted amounts. */
  readonly total: Money;
  /** Each member's share when every member owes the same non-zero amount, else `null`. */
  readonly owed_each: Money | null;
  readonly members: MemberBalanceView[];
  readonly counted: CountedItemView[];
  readonly excluded: ExcludedItemView[];
  readonly payment_due: PaymentDueView[];
  readonly payments: PaymentView[];
  /** `true` when the payment count is the proven minimum (TIP-106). */
  readonly exact: boolean;
}

/** The settle-up view (ADR-002 §5 and §7). */
export interface SettleUpView {
  readonly view: "settle_up";
  readonly trip: TripHeader;
  readonly payments: PaymentView[];
  readonly exact: boolean;
}

function settle(perMember: ReturnType<typeof balances>["per_member"], member: MemberLookup, currency: string) {
  const result = settleUp(perMember);
  const payments = result.payments.map(
    (payment): PaymentView => ({
      from: member(payment.from_member_id),
      to: member(payment.to_member_id),
      amount: money(payment.amount_minor, currency),
    }),
  );
  return { payments, exact: result.exact };
}

/**
 * Builds the balances view from `balances()` (TIP-105) and `settleUp()` (TIP-106). Pure.
 *
 * @throws Error when the trip is unchecked and names a non-member (see `balances`).
 */
export function balancesView(trip: ViewInput): BalancesView {
  const member = memberLookup(trip);
  const currency = trip.currency;
  const result = balances(trip);
  const counted = new Map(result.counted.map((entry) => [entry.item_id, entry]));
  const excluded = new Set(result.excluded.map((entry) => entry.item_id));
  const due = new Set(result.payment_due);

  const countedViews: CountedItemView[] = [];
  const excludedViews: ExcludedItemView[] = [];
  const dueViews: PaymentDueView[] = [];
  for (const item of trip.items) {
    const entry = counted.get(item.id);
    if (entry !== undefined && item.payer_id !== undefined) {
      const refund = entry.refunded_amount;
      countedViews.push({
        item_id: item.id,
        title: tripText(item.title),
        payer: member(item.payer_id),
        amount: money(entry.amount_minor, currency),
        refunded: refund === undefined ? null : money(refund, currency),
        note:
          refund === undefined
            ? null
            : `cancelled, ${formatMoney(refund, currency)} refunded, ${formatMoney(entry.amount_minor, currency)} counts`,
      });
    }
    if (item.price !== undefined && excluded.has(item.id)) {
      excludedViews.push({
        item_id: item.id,
        title: tripText(item.title),
        reason: "other_currency",
        reason_text: `price in ${item.price.currency}, not counted until the amount is logged in ${currency}`,
        price: priceView(item.price),
      });
    }
    if (item.price !== undefined && due.has(item.id)) {
      dueViews.push({ item_id: item.id, title: tripText(item.title), price: priceView(item.price) });
    }
  }

  const members = result.per_member.map(
    (row): MemberBalanceView => ({
      ...member(row.member_id),
      paid: row.paid,
      owed: row.owed,
      balance: row.balance,
      paid_display: formatMoney(row.paid, currency),
      owed_display: formatMoney(row.owed, currency),
      balance_display: formatSignedMoney(row.balance, currency),
    }),
  );
  const total = result.counted.reduce((sum, entry) => sum + entry.amount_minor, 0);
  const first = members[0];
  const same = first !== undefined && first.owed > 0 && members.every((row) => row.owed === first.owed);
  return {
    view: "balances",
    trip: tripHeader(trip),
    total: money(total, currency),
    owed_each: same ? money(first.owed, currency) : null,
    members,
    counted: countedViews,
    excluded: excludedViews,
    payment_due: dueViews,
    ...settle(result.per_member, member, currency),
  };
}

/** Builds the settle-up view: the fewest payments (TIP-106). Pure. */
export function settleUpView(trip: ViewInput): SettleUpView {
  const member = memberLookup(trip);
  return {
    view: "settle_up",
    trip: tripHeader(trip),
    ...settle(balances(trip).per_member, member, trip.currency),
  };
}
