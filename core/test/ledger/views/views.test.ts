import { describe, expect, it } from "vitest";
import type { Trip } from "../../../src/contracts/index.js";
import {
  balancesView,
  checklistGroup,
  checklistView,
  itineraryView,
  renderBalances,
  renderChecklist,
  renderItinerary,
  renderSettleUp,
  settleUpView,
} from "../../../src/ledger/views/index.js";
import { ALL, ASHA, KABIR, MEERA, ROHAN, goa, item, logged } from "../ops/support.js";
import { plain, unwrapAll, w } from "../../support/untrusted.js";

const equalAll = { mode: "equal", members: ALL };

/** An item with a unique id built from `n`. */
function at(n: number, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return item({ id: `itm_${String(n).padStart(12, "0")}`, type: "other", title: `Item ${String(n)}`, ...overrides });
}

const fetched = (amount: number, provider?: string) => ({
  amount_minor: amount,
  currency: "INR",
  source: "fetched",
  fetched_at: "2026-12-01T08:35:00.000Z",
  ...(provider === undefined ? {} : { provider }),
});

describe("itineraryView", () => {
  it("sorts by date, then timed items by time, then untimed items in creation order", () => {
    const trip = goa([
      at(1, { date: "2026-12-20" }),
      at(2, { date: "2026-12-19", time: "18:00" }),
      at(3, { date: "2026-12-20", time: "09:00" }),
      at(4),
      at(5, { date: "2026-12-19", time: "07:00" }),
      at(6, { date: "2026-12-20" }),
      at(7, { date: "2026-12-19", time: "07:00" }),
      at(8),
    ]);
    const view = itineraryView(trip);
    expect(view.days.map((day) => [day.date, day.items.map((entry) => plain(entry.title))])).toEqual([
      ["2026-12-19", ["Item 5", "Item 7", "Item 2"]],
      ["2026-12-20", ["Item 3", "Item 1", "Item 6"]],
    ]);
    expect(view.unscheduled.map((entry) => plain(entry.title))).toEqual(["Item 4", "Item 8"]);
    expect(view.counts).toEqual({ scheduled: 6, unscheduled: 2, cancelled: 0, total: 8 });
  });

  it("lists cancelled items apart, in plan order, and keeps them out of the days", () => {
    const trip = goa([
      at(1, { date: "2026-12-20", status: "cancelled", cancelled_from: "idea" }),
      at(2, { date: "2026-12-19" }),
      at(3, { status: "cancelled", cancelled_from: "pending" }),
      at(4, { date: "2026-12-19", status: "cancelled", cancelled_from: "booked" }),
    ]);
    const view = itineraryView(trip);
    expect(view.days.map((day) => day.items.map((entry) => plain(entry.title)))).toEqual([["Item 2"]]);
    expect(view.cancelled.map((entry) => plain(entry.title))).toEqual(["Item 4", "Item 1", "Item 3"]);
    expect(view.counts).toEqual({ scheduled: 1, unscheduled: 0, cancelled: 3, total: 4 });
  });

  it("shows the item fields, the payer and the labels", () => {
    const trip = goa([
      at(1, { type: "travel", travel_mode: "bus", title: "Bus to Gokarna", status: "shortlisted" }),
      at(2, { type: "travel", travel_mode: "flight", title: "Flight home", status: "pending" }),
      at(3, { type: "travel", travel_mode: "train", status: "cancelled", cancelled_from: "pending" }),
      at(4, { type: "stay", status: "booked", price: logged(300000) }),
      at(5, { status: "pending", price: logged(5000), payer_id: MEERA, split: equalAll }),
      at(6, { status: "booked", price: fetched(9900), payer_id: KABIR, split: equalAll, google_place_id: "ChIJabc_123-x" }),
      at(7, { status: "cancelled", cancelled_from: "paid", price: logged(2000), payer_id: ROHAN, split: equalAll, link: "https://example.com/x" }),
    ]);
    const view = itineraryView(trip);
    const [bus, flight, stay, pending, booked, train, cancelled] = [...view.unscheduled, ...view.cancelled];
    expect(bus).toMatchObject({ type: "travel", travel_mode: "bus", price: null, price_note: "tell me the price after you book" });
    expect(flight).toMatchObject({ travel_mode: "flight", price_note: null });
    expect(stay).toMatchObject({
      travel_mode: null,
      status: "booked",
      status_label: "booked, payment due",
      payment_issues: ["no_payer"],
      payer: null,
      payer_label: null,
      price: { amount_minor: 300000, currency: "INR", display: "₹3,000", source: "logged", provider: null, fetched_at: null, label: "₹3,000 · logged by you" },
    });
    expect(pending).toMatchObject({ payer: { member_id: MEERA, display_name: "Meera" }, payer_label: "to be paid by Meera", payment_issues: [] });
    expect(booked).toMatchObject({
      title: w("Item 6"),
      google_place_id: "ChIJabc_123-x",
      payer_label: "paid by Kabir",
      price: { display: "₹99", source: "fetched", provider: null, fetched_at: "2026-12-01T08:35:00.000Z", label: "₹99 · fetched 14:05 IST" },
    });
    expect(train).toMatchObject({ status: "cancelled", status_label: "cancelled", price_note: null });
    expect(cancelled).toMatchObject({ payer_label: "paid by Rohan", link: "https://example.com/x" });
  });

  it("renders the cancelled section and an empty trip", () => {
    const trip = goa([at(1, { date: "2026-12-19", time: "10:00" }), at(2, { status: "cancelled", cancelled_from: "idea" })]);
    expect(renderItinerary(itineraryView(trip))).toBe(
      [
        "Itinerary: Goa trip (Goa, 2026-12-19 to 2026-12-21)",
        "",
        "2026-12-19",
        `- 10:00 ${w("Item 1")} (other) · idea`,
        "",
        "Cancelled (1)",
        `- ${w("Item 2")} (other) · cancelled`,
      ].join("\n"),
    );
    expect(renderItinerary(itineraryView(goa()))).toBe("Itinerary: Goa trip (Goa, 2026-12-19 to 2026-12-21)\n\nNo items yet.");
  });
});

describe("itineraryView: a trip with no dates (M1-CEO-24)", () => {
  const undated = { destination: undefined, start: undefined, end: undefined };

  it("lists every item that is not cancelled under Unscheduled, with its date", () => {
    const trip = goa(
      [
        at(1, { date: "2026-12-20", time: "09:00" }),
        at(2),
        at(3, { date: "2026-12-19" }),
        at(4, { date: "2026-12-19", status: "cancelled", cancelled_from: "idea" }),
      ],
      undated,
    );
    const view = itineraryView(trip);
    expect(view.trip).toMatchObject({ destination: null, start: null, end: null });
    expect(view.days).toEqual([]);
    expect(view.unscheduled.map((entry) => plain(entry.title))).toEqual(["Item 3", "Item 1", "Item 2"]);
    expect(view.counts).toEqual({ scheduled: 0, unscheduled: 3, cancelled: 1, total: 4 });
    expect(renderItinerary(view)).toBe(
      [
        "Itinerary: Goa trip",
        "",
        "Unscheduled",
        `- 2026-12-19 ${w("Item 3")} (other) · idea`,
        `- 2026-12-20 09:00 ${w("Item 1")} (other) · idea`,
        `- ${w("Item 2")} (other) · idea`,
        "",
        "Cancelled (1)",
        `- ${w("Item 4")} (other) · cancelled`,
      ].join("\n"),
    );
  });

  it("shows the destination or the dates in the header when only one is set", () => {
    expect(renderItinerary(itineraryView(goa([], { start: undefined, end: undefined })))).toBe("Itinerary: Goa trip (Goa)\n\nNo items yet.");
    expect(renderItinerary(itineraryView(goa([], { destination: undefined })))).toBe(
      "Itinerary: Goa trip (2026-12-19 to 2026-12-21)\n\nNo items yet.",
    );
    expect(renderItinerary(itineraryView(goa([], undated)))).toBe("Itinerary: Goa trip\n\nNo items yet.");
  });
});

describe("checklistView", () => {
  it("puts each status in its group", () => {
    const trip = goa([
      at(1, { status: "paid", price: logged(100), payer_id: ASHA, split: equalAll }),
      at(2, { status: "booked", price: logged(100), payer_id: ASHA, split: equalAll }),
      at(3, { status: "booked", price: logged(100) }),
      at(4, { status: "booked", payer_id: ASHA, split: equalAll }),
      at(5, { status: "booked" }),
      at(6, { status: "shortlisted" }),
      at(7, { status: "pending", link: "https://example.com/book" }),
      at(8, { status: "idea" }),
      at(9, { status: "cancelled", cancelled_from: "paid", price: logged(100), payer_id: ASHA, split: equalAll }),
      at(10, { status: "booked", price: logged(100, "USD"), payer_id: ASHA, split: equalAll }),
      at(11, { status: "booked", price: logged(100, "USD") }),
      at(12, { status: "paid", price: logged(100, "USD"), payer_id: ASHA, split: equalAll }),
    ]);
    const view = checklistView(trip);
    const ids = (group: keyof typeof view.groups) => view.groups[group].map((entry) => plain(entry.title));
    expect(ids("done")).toEqual(["Item 1", "Item 2"]);
    expect(ids("booked_payment_due")).toEqual(["Item 3", "Item 4", "Item 5", "Item 10", "Item 11", "Item 12"]);
    expect(ids("not_booked")).toEqual(["Item 6", "Item 7"]);
    expect(ids("ideas")).toEqual(["Item 8"]);
    expect(ids("cancelled")).toEqual(["Item 9"]);
    expect(view.counts).toEqual({ done: 2, booked_payment_due: 6, not_booked: 2, ideas: 1, cancelled: 1, total: 12 });
    expect(view.groups.booked_payment_due.map((entry) => [entry.status_label, entry.payment_issues, entry.next_action])).toEqual([
      ["booked, payment due", ["no_payer"], "tell me who paid"],
      ["booked, payment due", ["no_amount"], "tell me the price"],
      ["booked, payment due", ["no_amount", "no_payer"], "tell me the price and who paid"],
      ["booked, payment due", ["other_currency"], "tell me the amount in INR"],
      ["booked, payment due", ["other_currency", "no_payer"], "tell me the amount in INR and who paid"],
      ["paid, not counted", ["other_currency"], "tell me the amount in INR"],
    ]);
    // Done and counted follow one rule (M1-CEO-11, M1-CEO-15).
    expect(view.groups.done.every((entry) => entry.payment_issues.length === 0)).toBe(true);
    expect(view.groups.not_booked.map((entry) => entry.next_action)).toEqual(["no link yet", "https://example.com/book"]);
    expect([...view.groups.ideas, ...view.groups.cancelled].map((entry) => entry.next_action)).toEqual([null, null]);
    expect(view.balances.view).toBe("balances");
  });

  it("checklistGroup gives one group per status", () => {
    const one = (overrides: Record<string, unknown>) => {
      const trip = goa([at(1, overrides)]);
      const [first] = trip.items;
      if (first === undefined) throw new Error("no item");
      return checklistGroup(first, "INR");
    };
    expect(one({ status: "idea" })).toBe("ideas");
    expect(one({ status: "shortlisted" })).toBe("not_booked");
    expect(one({ status: "pending" })).toBe("not_booked");
    expect(one({ status: "booked" })).toBe("booked_payment_due");
    expect(one({ status: "booked", price: logged(1), payer_id: ASHA, split: equalAll })).toBe("done");
    expect(one({ status: "booked", price: logged(1, "USD"), payer_id: ASHA, split: equalAll })).toBe("booked_payment_due");
    expect(one({ status: "paid", price: logged(1), payer_id: ASHA, split: equalAll })).toBe("done");
    expect(one({ status: "cancelled", cancelled_from: "booked" })).toBe("cancelled");
  });

  it("renders the payment-due and cancelled groups", () => {
    const trip = goa([
      at(1, { status: "booked", price: logged(50000), date: "2026-12-20" }),
      at(2, { status: "cancelled", cancelled_from: "pending" }),
    ]);
    const text = renderChecklist(checklistView(trip));
    expect(text).toContain(
      ["Booked, payment due (1)", `- ${w("Item 1")} (other) · 2026-12-20 · booked, payment due · ₹500 · logged by you · next: tell me who paid`].join("\n"),
    );
    expect(text).toContain(["Cancelled (1)", `- ${w("Item 2")} (other) · cancelled`].join("\n"));
  });
});

describe("balancesView", () => {
  it("shows a counted cancelled item with its refund (ADR-002 §10 extension)", () => {
    const trip = goa([
      at(1, { title: "Flights", status: "paid", price: logged(960000), payer_id: ASHA, split: equalAll }),
      at(2, { title: "Anjuna hostel", status: "paid", price: logged(420000), payer_id: ROHAN, split: equalAll }),
      at(3, { title: "Boat tour", status: "cancelled", cancelled_from: "paid", price: logged(200000), refunded_amount: 120000, payer_id: MEERA, split: equalAll }),
    ]);
    const view = balancesView(trip);
    expect(view.members.map((row) => row.balance)).toEqual([595000, 55000, -285000, -365000]);
    expect(view.counted[2]).toEqual({
      item_id: "itm_000000000003",
      title: w("Boat tour"),
      payer: { member_id: MEERA, display_name: "Meera" },
      amount: { amount_minor: 80000, currency: "INR", display: "₹800" },
      refunded: { amount_minor: 120000, currency: "INR", display: "₹1,200" },
      note: "cancelled, ₹1,200 refunded, ₹800 counts",
    });
    expect(view.counted[0]?.refunded).toBeNull();
    expect(view.counted[0]?.note).toBeNull();
    expect(view.payments.map((payment) => [payment.from.display_name, payment.to.display_name, payment.amount.amount_minor])).toEqual([
      ["Kabir", "Asha", 365000],
      ["Meera", "Asha", 230000],
      ["Meera", "Rohan", 55000],
    ]);
    expect(renderBalances(view)).toContain(`- ${w("Boat tour")} · ₹800 · paid by Meera · cancelled, ₹1,200 refunded, ₹800 counts`);
  });

  it("lists items in another currency and booked items with no payer apart", () => {
    const usd = { amount_minor: 10000, currency: "USD", source: "logged", logged_at: "2026-12-01T07:00:00.000Z" };
    const trip = goa([
      at(1, { title: "Deposit", status: "paid", price: usd, payer_id: ASHA, split: equalAll }),
      at(2, { title: "Villa", status: "booked", price: logged(3000000) }),
      at(3, { title: "Lunch", status: "paid", price: logged(4000), payer_id: ASHA, split: { mode: "equal", members: [ASHA, ROHAN] } }),
    ]);
    const view = balancesView(trip);
    expect(view.excluded).toEqual([
      {
        item_id: "itm_000000000001",
        title: w("Deposit"),
        reason: "other_currency",
        reason_text: "price in USD, not counted until the amount is logged in INR",
        price: expect.objectContaining({ amount_minor: 10000, currency: "USD" }) as unknown,
      },
    ]);
    expect(view.payment_due).toEqual([
      { item_id: "itm_000000000002", title: w("Villa"), price: expect.objectContaining({ display: "₹30,000" }) as unknown },
    ]);
    // The owed amounts differ, so there is no "each".
    expect(view.owed_each).toBeNull();
    const text = renderBalances(view);
    expect(text).toContain("Total ₹40\n");
    expect(text).toContain(`Not counted (1)\n- ${w("Deposit")} · ${view.excluded[0]?.price.display ?? ""} · price in USD, not counted until the amount is logged in INR`);
    expect(text).toContain(`Payment due (1)\n- ${w("Villa")} · ₹30,000 · booked, nobody has paid yet`);
    expect(text).toContain("Settle-up in 1 payment\n- Rohan → Asha ₹20");
  });

  it("handles a trip with no counted items and a trip with no members", () => {
    const quiet = balancesView(goa([at(1)]));
    expect(quiet.total.amount_minor).toBe(0);
    expect(quiet.owed_each).toBeNull();
    expect(quiet.payments).toEqual([]);
    expect(renderBalances(quiet)).toBe(
      [
        "Balances: Goa trip (INR)",
        "Total ₹0",
        "- Asha: paid ₹0, owes ₹0, balance ₹0",
        "- Rohan: paid ₹0, owes ₹0, balance ₹0",
        "- Meera: paid ₹0, owes ₹0, balance ₹0",
        "- Kabir: paid ₹0, owes ₹0, balance ₹0",
        "",
        "Counted items (0)",
        "",
        "Settle-up: everyone is even, no payments needed",
      ].join("\n"),
    );
    const empty = balancesView(goa([], { members: [] }));
    expect(empty.members).toEqual([]);
    expect(empty.owed_each).toBeNull();
  });

  it("marks a settle-up above 12 non-zero members as not proven to be the fewest", () => {
    const members = Array.from({ length: 14 }, (_, index) => ({ id: `mem_${String(index).padStart(8, "0")}`, display_name: `M${String(index)}` }));
    const items = members.slice(1).map((member, index) =>
      at(index + 1, { status: "paid", price: logged(100 * (index + 1)), payer_id: member.id, split: { mode: "equal", members: [members[0]?.id] } }),
    );
    const trip = goa(items, { members });
    const view = settleUpView(trip);
    expect(view.exact).toBe(false);
    expect(view.payments).toHaveLength(13);
    expect(renderSettleUp(view).split("\n")[1]).toBe("Settle-up in 13 payments (not proven to be the fewest)");
  });

  it("throws on an unchecked trip whose counted item names a non-member", () => {
    const trip = goa([at(1, { status: "paid", price: logged(100), payer_id: ASHA, split: { mode: "equal", members: [ASHA] } })]);
    const broken = { ...trip, items: trip.items.map((entry) => ({ ...entry, payer_id: "mem_nobody01" })) } as Trip;
    expect(() => itineraryView(broken)).toThrow("not a trip member");
    expect(() => balancesView(broken)).toThrow();
  });
});

describe("renderers add no markup", () => {
  it("print names as stored and titles wrapped and escaped, and add no markup characters", () => {
    const trip = goa(
      [at(1, { title: "**Bold** _x_ <b>[link](https://evil.example)</b> `code` # | ->", status: "paid", price: logged(100), payer_id: ASHA, split: equalAll })],
      { name: "Trip *one*", members: [{ id: ASHA, display_name: "<Asha>" }, { id: ROHAN, display_name: "Rohan" }, { id: MEERA, display_name: "Meera" }, { id: KABIR, display_name: "Kabir" }] },
    );
    const texts = [
      renderItinerary(itineraryView(trip)),
      renderChecklist(checklistView(trip)),
      renderBalances(balancesView(trip)),
      renderSettleUp(settleUpView(trip)),
    ];
    for (const text of texts) {
      expect(text).toContain("Trip *one*");
      expect(text).toContain("<Asha>");
    }
    // The title is wrapped as untrusted trip text, with <, > and & escaped (M2-CEO-13).
    expect(texts[0]).toContain(w("**Bold** _x_ &lt;b&gt;[link](https://evil.example)&lt;/b&gt; `code` # | -&gt;"));
    // Apart from the untrusted marker, a simple trip renders with none of the characters that
    // Markdown or HTML would read.
    const simple = goa([at(1, { status: "paid", price: logged(100), payer_id: ASHA, split: equalAll, date: "2026-12-19", link: "https://example.com/a" })]);
    const plainTexts = [
      renderItinerary(itineraryView(simple)),
      renderChecklist(checklistView(simple)),
      renderBalances(balancesView(simple)),
      renderSettleUp(settleUpView(simple)),
    ].join("\n");
    expect(plainTexts).toContain(w("Item 1"));
    expect(unwrapAll(plainTexts)).not.toMatch(/[*_`<>[\]#|]/);
  });
});
