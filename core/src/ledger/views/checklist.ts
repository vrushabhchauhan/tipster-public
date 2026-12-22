import type { Item } from "../../contracts/index.js";
import { balancesView, type BalancesView } from "./balances.js";
import { isCounted } from "../money/index.js";
import { itemView, memberLookup, planOrder, tripHeader, type ItemView, type PaymentIssue, type TripHeader, type ViewInput } from "./shared.js";

/** The checklist groups, in display order. Every item is in exactly one. */
export const CHECKLIST_GROUPS = ["done", "booked_payment_due", "not_booked", "ideas", "cancelled"] as const;

/** One checklist group. */
export type ChecklistGroup = (typeof CHECKLIST_GROUPS)[number];

/** The heading of each group in the rendered text. */
export const CHECKLIST_LABELS: Readonly<Record<ChecklistGroup, string>> = {
  done: "Done",
  booked_payment_due: "Booked, payment due",
  not_booked: "Not booked yet",
  ideas: "Ideas",
  cancelled: "Cancelled",
};

/** The next action of a not-booked item with no link (ADR-002 §7). */
export const NO_LINK = "no link yet";

/** One checklist line: the item and what the user does next. */
export interface ChecklistEntry extends ItemView {
  /**
   * `not_booked`: the link, or {@link NO_LINK}. `booked_payment_due`: what to tell Tipster,
   * one part per issue ("tell me the price and who paid", "tell me the amount in INR").
   * Other groups: `null`.
   */
  readonly next_action: string | null;
}

/** The checklist view (ADR-002 §7, J3). It ends with the balances and settle-up (S1-3). */
export interface ChecklistView {
  readonly view: "checklist";
  readonly trip: TripHeader;
  /** Each group in plan order (date, time, creation; undated last). */
  readonly groups: Readonly<Record<ChecklistGroup, ChecklistEntry[]>>;
  readonly counts: Readonly<Record<ChecklistGroup | "total", number>>;
  readonly balances: BalancesView;
}

/**
 * The group of one item (M1-CEO-15):
 * - `done`: a `booked` or `paid` item that counts in balances ({@link isCounted}, the one
 *   counted rule of M1-CEO-11).
 * - `booked_payment_due`: a `booked` or `paid` item that does not count: no amount, no payer,
 *   or a price in another currency. `ItemView.payment_issues` gives the reasons.
 * - `not_booked`: `shortlisted` or `pending`.
 * - `ideas`: `idea`.
 * - `cancelled`: `cancelled`.
 */
export function checklistGroup(item: Item, tripCurrency: string): ChecklistGroup {
  switch (item.status) {
    case "booked":
    case "paid":
      return isCounted(item, tripCurrency) ? "done" : "booked_payment_due";
    case "shortlisted":
    case "pending":
      return "not_booked";
    case "idea":
      return "ideas";
    case "cancelled":
      return "cancelled";
  }
}

function issueText(issue: PaymentIssue, tripCurrency: string): string {
  switch (issue) {
    case "no_amount":
      return "the price";
    case "other_currency":
      return `the amount in ${tripCurrency}`;
    case "no_payer":
      return "who paid";
  }
}

function nextAction(group: ChecklistGroup, view: ItemView, tripCurrency: string): string | null {
  if (group === "not_booked") {
    return view.link ?? NO_LINK;
  }
  if (group === "booked_payment_due") {
    return `tell me ${view.payment_issues.map((issue) => issueText(issue, tripCurrency)).join(" and ")}`;
  }
  return null;
}

/** Builds the checklist. Pure: the trip is not changed. */
export function checklistView(trip: ViewInput): ChecklistView {
  const member = memberLookup(trip);
  const groups: Record<ChecklistGroup, ChecklistEntry[]> = { done: [], booked_payment_due: [], not_booked: [], ideas: [], cancelled: [] };
  for (const item of planOrder(trip.items)) {
    const group = checklistGroup(item, trip.currency);
    const view = itemView(item, member, trip.currency);
    groups[group].push({ ...view, next_action: nextAction(group, view, trip.currency) });
  }
  return {
    view: "checklist",
    trip: tripHeader(trip),
    groups,
    counts: {
      done: groups.done.length,
      booked_payment_due: groups.booked_payment_due.length,
      not_booked: groups.not_booked.length,
      ideas: groups.ideas.length,
      cancelled: groups.cancelled.length,
      total: trip.items.length,
    },
    balances: balancesView(trip),
  };
}
