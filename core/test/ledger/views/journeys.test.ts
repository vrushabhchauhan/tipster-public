import { describe, expect, it } from "vitest";
import {
  balancesView,
  checklistView,
  itineraryView,
  renderBalances,
  renderChecklist,
  renderItinerary,
  renderSettleUp,
  renderView,
  settleUpView,
  tripView,
  VIEW_MODES,
} from "../../../src/ledger/views/index.js";
import { ASHA, KABIR, MEERA, ROHAN } from "../ops/support.js";
import { goaFixture } from "./support.js";
import { plain, w } from "../../support/untrusted.js";

const MINUS = "−";

const J2_ITINERARY = [
  "Itinerary: Goa trip (Goa, 2026-12-19 to 2026-12-21)",
  "",
  "2026-12-19",
  `- 06:10 ${w("Flights")} (travel, flight) · paid · ₹9,600 · logged by you · paid by Asha`,
  `- ${w("Anjuna hostel")} (stay) · paid · ₹4,200 · logged by you · paid by Rohan`,
  "",
  "2026-12-20",
  `- 17:30 ${w("Sunset cruise")} (activity) · idea`,
  `- 20:30 ${w("Dinner at the beach shack")} (reservation) · pending · https://example.com/beach-shack`,
  "",
  "2026-12-21",
  `- 21:15 ${w("Train back to Mumbai")} (travel, train) · pending · tell me the price after you book`,
  "",
  "Unscheduled",
  `- ${w("Scooter rental")} (other) · pending · ₹1,200 · fetched 14:05 IST · Example Rentals`,
  `- ${w("Spice plantation visit")} (activity) · idea · https://example.com/spice-farm`,
].join("\n");

const J4_BALANCES = [
  "Balances: Goa trip (INR)",
  "Total ₹13,800, ₹3,450 each",
  "- Asha: paid ₹9,600, owes ₹3,450, balance +₹6,150",
  "- Rohan: paid ₹4,200, owes ₹3,450, balance +₹750",
  `- Meera: paid ₹0, owes ₹3,450, balance ${MINUS}₹3,450`,
  `- Kabir: paid ₹0, owes ₹3,450, balance ${MINUS}₹3,450`,
  "",
  "Counted items (2)",
  `- ${w("Flights")} · ₹9,600 · paid by Asha`,
  `- ${w("Anjuna hostel")} · ₹4,200 · paid by Rohan`,
  "",
  "Settle-up in 3 payments",
  "- Meera → Asha ₹3,450",
  "- Kabir → Asha ₹2,700",
  "- Kabir → Rohan ₹750",
].join("\n");

const J3_CHECKLIST = [
  "Checklist: Goa trip",
  "",
  "Done (2)",
  `- ${w("Flights")} (travel, flight) · 2026-12-19 06:10 · paid · ₹9,600 · logged by you · paid by Asha`,
  `- ${w("Anjuna hostel")} (stay) · 2026-12-19 · paid · ₹4,200 · logged by you · paid by Rohan`,
  "",
  "Booked, payment due (0)",
  "",
  "Not booked yet (3)",
  `- ${w("Dinner at the beach shack")} (reservation) · 2026-12-20 20:30 · pending · next: https://example.com/beach-shack`,
  `- ${w("Train back to Mumbai")} (travel, train) · 2026-12-21 21:15 · pending · tell me the price after you book · next: no link yet`,
  `- ${w("Scooter rental")} (other) · pending · ₹1,200 · fetched 14:05 IST · Example Rentals · next: no link yet`,
  "",
  "Ideas (2)",
  `- ${w("Sunset cruise")} (activity) · 2026-12-20 17:30 · idea`,
  `- ${w("Spice plantation visit")} (activity) · idea`,
  "",
  "Cancelled (0)",
  "",
  J4_BALANCES,
].join("\n");

const J4_SETTLE_UP = [
  "Settle-up: Goa trip (INR)",
  "Settle-up in 3 payments",
  "- Meera → Asha ₹3,450",
  "- Kabir → Asha ₹2,700",
  "- Kabir → Rohan ₹750",
].join("\n");

describe("J2 trip fixture (core/fixtures/ledger/goa-4-friends.json)", () => {
  it("holds the J2 items plus 3 pending and 2 idea items", () => {
    const trip = goaFixture();
    expect(trip.members.map((member) => member.display_name)).toEqual(["Asha", "Rohan", "Meera", "Kabir"]);
    expect(trip.items.map((item) => item.status)).toEqual(["paid", "paid", "pending", "pending", "pending", "idea", "idea"]);
  });
});

describe("J3: the checklist of the J2 trip", () => {
  it("puts both J2 items under Done, 3 under Not booked yet and 2 under Ideas", () => {
    const view = checklistView(goaFixture());
    const titles = (group: keyof typeof view.groups) => view.groups[group].map((entry) => plain(entry.title));
    expect(titles("done")).toEqual(["Flights", "Anjuna hostel"]);
    expect(titles("booked_payment_due")).toEqual([]);
    expect(titles("not_booked")).toEqual(["Dinner at the beach shack", "Train back to Mumbai", "Scooter rental"]);
    expect(titles("ideas")).toEqual(["Sunset cruise", "Spice plantation visit"]);
    expect(titles("cancelled")).toEqual([]);
    expect(view.counts).toEqual({ done: 2, booked_payment_due: 0, not_booked: 3, ideas: 2, cancelled: 0, total: 7 });
  });

  it("gives each not-booked item its next action: the link, or no link yet", () => {
    const view = checklistView(goaFixture());
    expect(view.groups.not_booked.map((entry) => entry.next_action)).toEqual([
      "https://example.com/beach-shack",
      "no link yet",
      "no link yet",
    ]);
    expect(view.groups.done.map((entry) => entry.next_action)).toEqual([null, null]);
  });

  it("renders as plain text that ends with the balances", () => {
    expect(renderChecklist(checklistView(goaFixture()))).toBe(J3_CHECKLIST);
  });
});

describe("J4: the balances and settle-up of the J2 trip", () => {
  it("gives Asha +615000, Rohan +75000, Meera −345000, Kabir −345000", () => {
    const view = balancesView(goaFixture());
    expect(view.members.map(({ member_id, paid, owed, balance }) => ({ member_id, paid, owed, balance }))).toEqual([
      { member_id: ASHA, paid: 960000, owed: 345000, balance: 615000 },
      { member_id: ROHAN, paid: 420000, owed: 345000, balance: 75000 },
      { member_id: MEERA, paid: 0, owed: 345000, balance: -345000 },
      { member_id: KABIR, paid: 0, owed: 345000, balance: -345000 },
    ]);
    expect(view.members.map((row) => row.balance_display)).toEqual(["+₹6,150", "+₹750", `${MINUS}₹3,450`, `${MINUS}₹3,450`]);
    expect(view.total).toEqual({ amount_minor: 1380000, currency: "INR", display: "₹13,800" });
    expect(view.owed_each).toEqual({ amount_minor: 345000, currency: "INR", display: "₹3,450" });
    expect(view.excluded).toEqual([]);
    expect(view.payment_due).toEqual([]);
  });

  it("settles in exactly 3 payments: Meera → Asha 345000, Kabir → Asha 270000, Kabir → Rohan 75000", () => {
    const expected = [
      { from: { member_id: MEERA, display_name: "Meera" }, to: { member_id: ASHA, display_name: "Asha" }, amount: { amount_minor: 345000, currency: "INR", display: "₹3,450" } },
      { from: { member_id: KABIR, display_name: "Kabir" }, to: { member_id: ASHA, display_name: "Asha" }, amount: { amount_minor: 270000, currency: "INR", display: "₹2,700" } },
      { from: { member_id: KABIR, display_name: "Kabir" }, to: { member_id: ROHAN, display_name: "Rohan" }, amount: { amount_minor: 75000, currency: "INR", display: "₹750" } },
    ];
    const balances = balancesView(goaFixture());
    expect(balances.payments).toEqual(expected);
    expect(balances.exact).toBe(true);
    const settle = settleUpView(goaFixture());
    expect(settle.payments).toEqual(expected);
    expect(settle.exact).toBe(true);
  });

  it("renders the balances and the settle-up as plain text", () => {
    expect(renderBalances(balancesView(goaFixture()))).toBe(J4_BALANCES);
    expect(renderSettleUp(settleUpView(goaFixture()))).toBe(J4_SETTLE_UP);
  });
});

describe("J2 itinerary", () => {
  it("renders days in date order, timed items first, then Unscheduled", () => {
    expect(renderItinerary(itineraryView(goaFixture()))).toBe(J2_ITINERARY);
  });
});

describe("all four views of the J2 trip (snapshots)", () => {
  it.each(VIEW_MODES)("%s view data", (mode) => {
    const view = tripView(goaFixture(), mode);
    expect(view.view).toBe(mode);
    // The view is plain JSON: a round trip gives the same value.
    expect(JSON.parse(JSON.stringify(view))).toEqual(view);
    expect(view).toMatchSnapshot();
  });

  it("renderView dispatches on the view kind", () => {
    const trip = goaFixture();
    expect(renderView(tripView(trip, "itinerary"))).toBe(J2_ITINERARY);
    expect(renderView(tripView(trip, "checklist"))).toBe(J3_CHECKLIST);
    expect(renderView(tripView(trip, "balances"))).toBe(J4_BALANCES);
    expect(renderView(tripView(trip, "settle_up"))).toBe(J4_SETTLE_UP);
  });
});
