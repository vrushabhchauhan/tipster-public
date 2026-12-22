import type { Item, ItemType, Price, Status, TravelMode, Trip } from "../../contracts/index.js";
import { isCounted } from "../money/index.js";
import { wrapUntrusted } from "../../text/sanitize.js";
import { formatFetchedTime, formatMoney } from "./format.js";

/** The trip fields that the views read. A `Trip` fits. */
export type ViewInput = Pick<Trip, "id" | "name" | "destination" | "start" | "end" | "currency" | "members" | "items">;

/** The separator between the parts of one line of view text. */
export const SEP = " · ";

/** The `source` of the untrusted marker around trip text in tool output (M2-CEO-13). */
export const TRIP_TEXT_SOURCE = "trip";

/**
 * Wraps a text that a user or a provider wrote (an item title, a note, a history summary) in the
 * untrusted marker of TIP-215: `<untrusted source="trip">…</untrusted>`. Tool output never shows
 * such text bare, because a kept offer title is provider text and user text is data too
 * (M1-CEO-19, M2-CEO-13). The stored trip keeps the plain text.
 */
export function tripText(text: string): string {
  return wrapUntrusted(text, TRIP_TEXT_SOURCE);
}

/** Shown for a train or bus with no price (ADR-002 §7, S1-1). */
export const PRICE_AFTER_BOOKING = "tell me the price after you book";

/** The trip fields at the top of every view. */
export interface TripHeader {
  readonly trip_id: string;
  readonly name: string;
  /** `null` when the trip has no destination (M1-CEO-24). */
  readonly destination: string | null;
  /** `start` and `end` are both `null` when the trip has no dates (M1-CEO-24). */
  readonly start: string | null;
  readonly end: string | null;
  readonly currency: string;
}

/** A member id with the member's display name (user data, shown as stored). */
export interface MemberRef {
  readonly member_id: string;
  readonly display_name: string;
}

/** An amount in minor units with its formatted text. */
export interface Money {
  readonly amount_minor: number;
  readonly currency: string;
  readonly display: string;
}

/** A price with its source line: "₹4,200 · logged by you" or "₹4,200 · fetched 14:05 IST · Booking.com". */
export interface PriceView extends Money {
  readonly source: Price["source"];
  readonly provider: string | null;
  readonly fetched_at: string | null;
  readonly label: string;
}

/** Why a `booked` or `paid` item does not count in balances (M1-CEO-15). */
export type PaymentIssue = "no_amount" | "no_payer" | "other_currency";

/** One item as the itinerary and the checklist show it. Absent fields are `null`. */
export interface ItemView {
  readonly item_id: string;
  readonly type: ItemType;
  readonly travel_mode: TravelMode | null;
  readonly title: string;
  readonly date: string | null;
  readonly time: string | null;
  readonly status: Status;
  /**
   * The status. A `booked` item that does not count shows "booked, payment due", and a `paid`
   * item that does not count (another currency) shows "paid, not counted".
   */
  readonly status_label: string;
  readonly price: PriceView | null;
  /** {@link PRICE_AFTER_BOOKING} for a train or bus with no price that is not cancelled. */
  readonly price_note: string | null;
  readonly payer: MemberRef | null;
  /** "paid by X" when the item is or was `booked` or `paid`, else "to be paid by X". */
  readonly payer_label: string | null;
  readonly link: string | null;
  /** Kept for the display-time Google details of M3. The view shows the user's title. */
  readonly google_place_id: string | null;
  /**
   * Non-empty only for a `booked` or `paid` item that does not count ({@link isCounted}): the
   * reasons, in the order `no_amount` or `other_currency`, then `no_payer`.
   */
  readonly payment_issues: PaymentIssue[];
}

export function tripHeader(trip: ViewInput): TripHeader {
  return {
    trip_id: trip.id,
    name: trip.name,
    destination: trip.destination ?? null,
    start: trip.start ?? null,
    end: trip.end ?? null,
    currency: trip.currency,
  };
}

/** Finds a member by id. */
export type MemberLookup = (memberId: string) => MemberRef;

/**
 * Returns a lookup of the trip's members.
 *
 * @throws Error from the lookup when an id is not a trip member. The trip schema rejects such a
 *   trip, so only an unchecked trip gets there. TIP-108 wraps the call (M1-CEO-12).
 */
export function memberLookup(trip: ViewInput): MemberLookup {
  const byId = new Map(trip.members.map((member) => [member.id, { member_id: member.id, display_name: member.display_name }]));
  return (memberId) => {
    const found = byId.get(memberId);
    if (found === undefined) {
      throw new Error("An item names someone who is not a trip member.");
    }
    return found;
  };
}

export function money(amountMinor: number, currency: string): Money {
  return { amount_minor: amountMinor, currency, display: formatMoney(amountMinor, currency) };
}

export function priceView(price: Price): PriceView {
  const base = money(price.amount_minor, price.currency);
  if (price.source === "fetched") {
    const parts = [base.display, `fetched ${formatFetchedTime(price.fetched_at)}`];
    if (price.provider !== undefined) {
      parts.push(price.provider);
    }
    return { ...base, source: "fetched", provider: price.provider ?? null, fetched_at: price.fetched_at, label: parts.join(SEP) };
  }
  return { ...base, source: "logged", provider: null, fetched_at: null, label: `${base.display}${SEP}logged by you` };
}

/**
 * Why a `booked` or `paid` item does not count in balances. Whether it counts comes only from
 * {@link isCounted} (M1-CEO-11, M1-CEO-15). The reasons only explain a `false` result. Empty for
 * an item that counts and for every other status.
 */
export function paymentIssues(item: Item, tripCurrency: string): PaymentIssue[] {
  if ((item.status !== "booked" && item.status !== "paid") || isCounted(item, tripCurrency)) {
    return [];
  }
  const issues: PaymentIssue[] = [];
  if (item.price === undefined) {
    issues.push("no_amount");
  } else if (item.price.currency !== tripCurrency) {
    issues.push("other_currency");
  }
  if (item.payer_id === undefined) {
    issues.push("no_payer");
  }
  return issues;
}

/** The status label: a `booked` or `paid` item that does not count says so. */
function statusLabel(item: Item, issues: readonly PaymentIssue[]): string {
  if (issues.length === 0) {
    return item.status;
  }
  return item.status === "booked" ? "booked, payment due" : "paid, not counted";
}

/** `true` when the item is, or was before a cancel, `booked` or `paid`: its payer has paid. */
function hasBeenPaid(item: Item): boolean {
  const status = item.status === "cancelled" ? item.cancelled_from : item.status;
  return status === "booked" || status === "paid";
}

export function itemView(item: Item, member: MemberLookup, tripCurrency: string): ItemView {
  const issues = paymentIssues(item, tripCurrency);
  const payer = item.payer_id === undefined ? null : member(item.payer_id);
  const unpricedTrainOrBus = item.price === undefined && (item.travel_mode === "train" || item.travel_mode === "bus");
  return {
    item_id: item.id,
    type: item.type,
    travel_mode: item.travel_mode ?? null,
    title: tripText(item.title),
    date: item.date ?? null,
    time: item.time ?? null,
    status: item.status,
    status_label: statusLabel(item, issues),
    price: item.price === undefined ? null : priceView(item.price),
    price_note: unpricedTrainOrBus && item.status !== "cancelled" ? PRICE_AFTER_BOOKING : null,
    payer,
    payer_label: payer === null ? null : `${hasBeenPaid(item) ? "paid by" : "to be paid by"} ${payer.display_name}`,
    link: item.link ?? null,
    google_place_id: item.google_place_id ?? null,
    payment_issues: issues,
  };
}

/**
 * Sorts items into plan order: by date, then items with a time by time, then items without a
 * time; undated items last. Equal keys keep the trip order (creation order), because
 * `Array.prototype.sort` is stable. "~" sorts after every digit.
 */
export function planOrder(items: readonly Item[]): Item[] {
  const key = (item: Item) => `${item.date ?? "~"} ${item.time ?? "~"}`;
  return [...items].sort((a, b) => {
    const left = key(a);
    const right = key(b);
    if (left === right) {
      return 0;
    }
    return left < right ? -1 : 1;
  });
}
