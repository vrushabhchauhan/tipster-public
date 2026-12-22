import type { BalancesView, PaymentView, SettleUpView } from "./balances.js";
import { CHECKLIST_GROUPS, CHECKLIST_LABELS, type ChecklistEntry, type ChecklistView } from "./checklist.js";
import type { ItineraryView } from "./itinerary.js";
import { SEP, type ItemView } from "./shared.js";

// Plain-text renderers, one per view. Titles, names and links are user data: they are printed
// exactly as stored. The renderers add no Markdown or HTML (no emphasis, code, links, headings
// or tables), so nothing in the output reads as markup unless the user typed it. The contracts
// already reject control and hidden characters (M1-CEO-5), so every value stays on its line.

function kind(view: ItemView): string {
  return view.travel_mode === null ? view.type : `${view.type}, ${view.travel_mode}`;
}

/** Status, price, price note and payer of one item. */
function details(view: ItemView): string[] {
  const parts = [view.status_label];
  if (view.price !== null) {
    parts.push(view.price.label);
  }
  if (view.price_note !== null) {
    parts.push(view.price_note);
  }
  if (view.payer_label !== null) {
    parts.push(view.payer_label);
  }
  return parts;
}

/**
 * One itinerary line. `withDate` adds the item's own date: a day section already names the
 * date, but "Unscheduled" in a trip with no dates (M1-CEO-24) does not.
 */
function itineraryLine(view: ItemView, withDate: boolean): string {
  const date = withDate && view.date !== null ? `${view.date} ` : "";
  const time = view.time === null ? "" : `${view.time} `;
  const parts = [`- ${date}${time}${view.title} (${kind(view)})`, ...details(view)];
  if (view.link !== null) {
    parts.push(view.link);
  }
  return parts.join(SEP);
}

function checklistLine(entry: ChecklistEntry): string {
  const parts = [`- ${entry.title} (${kind(entry)})`];
  if (entry.date !== null) {
    parts.push(entry.time === null ? entry.date : `${entry.date} ${entry.time}`);
  }
  parts.push(...details(entry));
  if (entry.next_action !== null) {
    parts.push(`next: ${entry.next_action}`);
  }
  return parts.join(SEP);
}

/** The itinerary title: the name, then the destination and the dates that the trip has. */
function itineraryTitle(view: ItineraryView): string {
  const { name, destination, start, end } = view.trip;
  const parts: string[] = [];
  if (destination !== null) {
    parts.push(destination);
  }
  if (start !== null && end !== null) {
    parts.push(`${start} to ${end}`);
  }
  return parts.length === 0 ? `Itinerary: ${name}` : `Itinerary: ${name} (${parts.join(", ")})`;
}

/** Renders the itinerary as plain text. */
export function renderItinerary(view: ItineraryView): string {
  const sections = [itineraryTitle(view)];
  for (const day of view.days) {
    sections.push([day.date, ...day.items.map((item) => itineraryLine(item, false))].join("\n"));
  }
  if (view.unscheduled.length > 0) {
    sections.push(["Unscheduled", ...view.unscheduled.map((item) => itineraryLine(item, true))].join("\n"));
  }
  if (view.cancelled.length > 0) {
    sections.push(
      [`Cancelled (${String(view.cancelled.length)})`, ...view.cancelled.map((item) => itineraryLine(item, false))].join("\n"),
    );
  }
  if (view.counts.total === 0) {
    sections.push("No items yet.");
  }
  return sections.join("\n\n");
}

/** Renders the checklist as plain text, followed by the balances. */
export function renderChecklist(view: ChecklistView): string {
  const sections = [`Checklist: ${view.trip.name}`];
  for (const group of CHECKLIST_GROUPS) {
    const entries = view.groups[group];
    sections.push([`${CHECKLIST_LABELS[group]} (${String(entries.length)})`, ...entries.map(checklistLine)].join("\n"));
  }
  sections.push(renderBalances(view.balances));
  return sections.join("\n\n");
}

function paymentLines(payments: readonly PaymentView[], exact: boolean): string[] {
  if (payments.length === 0) {
    return ["Settle-up: everyone is even, no payments needed"];
  }
  const noun = payments.length === 1 ? "payment" : "payments";
  const proof = exact ? "" : " (not proven to be the fewest)";
  return [
    `Settle-up in ${String(payments.length)} ${noun}${proof}`,
    ...payments.map((payment) => `- ${payment.from.display_name} → ${payment.to.display_name} ${payment.amount.display}`),
  ];
}

/** Renders the balances, the counted and left-out items, and the settle-up as plain text. */
export function renderBalances(view: BalancesView): string {
  const total = view.owed_each === null ? `Total ${view.total.display}` : `Total ${view.total.display}, ${view.owed_each.display} each`;
  const sections = [
    [
      `Balances: ${view.trip.name} (${view.trip.currency})`,
      total,
      ...view.members.map(
        (row) => `- ${row.display_name}: paid ${row.paid_display}, owes ${row.owed_display}, balance ${row.balance_display}`,
      ),
    ].join("\n"),
    [
      `Counted items (${String(view.counted.length)})`,
      ...view.counted.map((entry) =>
        [`- ${entry.title}`, entry.amount.display, `paid by ${entry.payer.display_name}`, ...(entry.note === null ? [] : [entry.note])].join(SEP),
      ),
    ].join("\n"),
  ];
  if (view.excluded.length > 0) {
    sections.push(
      [
        `Not counted (${String(view.excluded.length)})`,
        ...view.excluded.map((entry) => [`- ${entry.title}`, entry.price.display, entry.reason_text].join(SEP)),
      ].join("\n"),
    );
  }
  if (view.payment_due.length > 0) {
    sections.push(
      [
        `Payment due (${String(view.payment_due.length)})`,
        ...view.payment_due.map((entry) => [`- ${entry.title}`, entry.price.display, "booked, nobody has paid yet"].join(SEP)),
      ].join("\n"),
    );
  }
  sections.push(paymentLines(view.payments, view.exact).join("\n"));
  return sections.join("\n\n");
}

/** Renders the settle-up as plain text. No payment links, no UPI (S1-3). */
export function renderSettleUp(view: SettleUpView): string {
  return [`Settle-up: ${view.trip.name} (${view.trip.currency})`, ...paymentLines(view.payments, view.exact)].join("\n");
}
