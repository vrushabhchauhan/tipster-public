/**
 * Itinerary, checklist, balances and settle-up views (TIP-107, ADR-002 §7). Pure functions:
 * a trip in, JSON-serialisable view data out. No I/O, no network, no change to the trip.
 * One plain-text renderer per view serves the tests and the `trip-ledger` skill (TIP-109).
 *
 * The money functions throw on an unchecked trip. The tool layer passes only trips that passed
 * `tripSchema` and wraps each call (M1-CEO-12).
 */
import { balancesView, settleUpView, type BalancesView, type SettleUpView } from "./balances.js";
import { checklistView, type ChecklistView } from "./checklist.js";
import { itineraryView, type ItineraryView } from "./itinerary.js";
import { renderBalances, renderChecklist, renderItinerary, renderSettleUp } from "./render.js";
import type { ViewInput } from "./shared.js";

export { formatFetchedTime, formatMoney, formatSignedMoney, MINUS } from "./format.js";
export { PRICE_AFTER_BOOKING, TRIP_TEXT_SOURCE, tripText, type ItemView, type MemberRef, type Money, type PaymentIssue, type PriceView, type TripHeader, type ViewInput } from "./shared.js";
export { itineraryView, type ItineraryDay, type ItineraryView } from "./itinerary.js";
export {
  CHECKLIST_GROUPS,
  CHECKLIST_LABELS,
  checklistGroup,
  checklistView,
  NO_LINK,
  type ChecklistEntry,
  type ChecklistGroup,
  type ChecklistView,
} from "./checklist.js";
export {
  balancesView,
  settleUpView,
  type BalancesView,
  type CountedItemView,
  type ExcludedItemView,
  type MemberBalanceView,
  type PaymentDueView,
  type PaymentView,
  type SettleUpView,
} from "./balances.js";
export { renderBalances, renderChecklist, renderItinerary, renderSettleUp } from "./render.js";

/** The `trip_view` modes (ADR-002 §7). */
export const VIEW_MODES = ["itinerary", "checklist", "balances", "settle_up"] as const;

/** One `trip_view` mode. */
export type ViewMode = (typeof VIEW_MODES)[number];

/** The data of any view. `view` tells them apart. */
export type TripView = ItineraryView | ChecklistView | BalancesView | SettleUpView;

/** Builds the view of one mode. */
export function tripView(trip: ViewInput, mode: ViewMode): TripView {
  switch (mode) {
    case "itinerary":
      return itineraryView(trip);
    case "checklist":
      return checklistView(trip);
    case "balances":
      return balancesView(trip);
    case "settle_up":
      return settleUpView(trip);
  }
}

/** Renders any view as plain text. */
export function renderView(view: TripView): string {
  switch (view.view) {
    case "itinerary":
      return renderItinerary(view);
    case "checklist":
      return renderChecklist(view);
    case "balances":
      return renderBalances(view);
    case "settle_up":
      return renderSettleUp(view);
  }
}
