import { itemView, memberLookup, planOrder, tripHeader, type ItemView, type TripHeader, type ViewInput } from "./shared.js";

/** One date of the itinerary and its items in plan order. */
export interface ItineraryDay {
  readonly date: string;
  readonly items: ItemView[];
}

/** The itinerary view (ADR-002 §7). */
export interface ItineraryView {
  readonly view: "itinerary";
  readonly trip: TripHeader;
  /** One entry per date that has items, in date order. No cancelled items. */
  readonly days: ItineraryDay[];
  /**
   * Items with no date, in plan order. In a trip with no dates (M1-CEO-24), every item that is
   * not cancelled. No cancelled items.
   */
  readonly unscheduled: ItemView[];
  /** Cancelled items, apart from the plan, in plan order. */
  readonly cancelled: ItemView[];
  readonly counts: { readonly scheduled: number; readonly unscheduled: number; readonly cancelled: number; readonly total: number };
}

/**
 * Builds the itinerary: items grouped by date, then by time (items with a time first), then in
 * creation order. Undated items go in `unscheduled`. When the trip has no dates (M1-CEO-24),
 * every item goes in `unscheduled`, in plan order. Cancelled items go in `cancelled` only.
 * Pure: the trip is not changed.
 */
export function itineraryView(trip: ViewInput): ItineraryView {
  const member = memberLookup(trip);
  const days: { date: string; items: ItemView[] }[] = [];
  const unscheduled: ItemView[] = [];
  const cancelled: ItemView[] = [];
  // The trip schema keeps start and end both set or both absent, so start alone decides.
  const dated = trip.start !== undefined;
  for (const item of planOrder(trip.items)) {
    const view = itemView(item, member, trip.currency);
    if (item.status === "cancelled") {
      cancelled.push(view);
    } else if (!dated || item.date === undefined) {
      unscheduled.push(view);
    } else {
      const last = days.at(-1);
      if (last?.date === item.date) {
        last.items.push(view);
      } else {
        days.push({ date: item.date, items: [view] });
      }
    }
  }
  const scheduled = days.reduce((sum, day) => sum + day.items.length, 0);
  return {
    view: "itinerary",
    trip: tripHeader(trip),
    days,
    unscheduled,
    cancelled,
    counts: { scheduled, unscheduled: unscheduled.length, cancelled: cancelled.length, total: trip.items.length },
  };
}
