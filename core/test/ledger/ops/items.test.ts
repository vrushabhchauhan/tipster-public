import { describe, expect, it } from "vitest";
import { ITEMS_MAX, type Trip } from "../../../src/contracts/index.js";
import { upsertItem } from "../../../src/ledger/ops/index.js";
import {
  ALL,
  ASHA,
  KABIR,
  MEERA,
  ROHAN,
  T0,
  context,
  expectChanged,
  expectFailure,
  expectUnchanged,
  goa,
  item,
  itemOf,
  logged,
} from "./support.js";

const ID = "itm_flights00001";

function created(result: ReturnType<typeof upsertItem>) {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  return itemOf(result, result.subject_id);
}

describe("item_upsert: create", () => {
  it("creates an idea by default with a new id and clock timestamps", () => {
    const trip = goa();
    const result = upsertItem(trip, { type: "stay", title: "Anjuna hostel" }, context());
    const success = expectChanged(result, trip);
    const stay = created(result);
    expect(stay).toEqual({
      id: success.subject_id,
      type: "stay",
      title: "Anjuna hostel",
      status: "idea",
      created_at: "2026-12-01T08:00:01.000Z",
      updated_at: "2026-12-01T08:00:01.000Z",
    });
    expect(stay.id).toMatch(/^itm_[a-z0-9]{12}$/u);
    expect(success.summary).toBe("Added 'Anjuna hostel' as idea.");
    expect(success.entry?.tool).toBe("item_upsert");
  });

  it("gives the same id for the same random seed", () => {
    const a = upsertItem(goa(), { type: "stay", title: "A" }, context(42));
    const b = upsertItem(goa(), { type: "stay", title: "A" }, context(42));
    expect(a.ok && b.ok && a.subject_id === b.subject_id).toBe(true);
  });

  it("stores the title as given, with its spaces", () => {
    expect(created(upsertItem(goa(), { type: "other", title: "  Beach day  " }, context())).title).toBe("  Beach day  ");
  });

  it("creates a paid item when price and payer are present, with the default split", () => {
    const trip = goa();
    const result = upsertItem(
      trip,
      { type: "stay", title: "Hostel", status: "paid", price: { source: "logged", amount_minor: 420000 }, payer_id: ROHAN },
      context(),
    );
    const stay = created(result);
    expect(stay).toMatchObject({ status: "paid", payer_id: ROHAN, split: { mode: "equal", members: ALL } });
    expect(stay.price).toEqual({ amount_minor: 420000, currency: "INR", source: "logged", logged_at: "2026-12-01T08:00:01.000Z" });
  });

  it("keeps the fetched_at and provider of a fetched price", () => {
    const result = upsertItem(
      goa(),
      {
        type: "stay",
        title: "Hostel",
        status: "shortlisted",
        price: { source: "fetched", amount_minor: 420000, currency: "USD", provider: "Example", fetched_at: T0 },
        link: "https://example.com/stay",
      },
      context(),
    );
    const stay = created(result);
    expect(stay.price).toEqual({ amount_minor: 420000, currency: "USD", source: "fetched", provider: "Example", fetched_at: T0 });
    expect(stay.split).toEqual({ mode: "equal", members: ALL });
    expect(stay.link).toBe("https://example.com/stay");
  });

  it("keeps a fetched price without a provider", () => {
    const stay = created(upsertItem(goa(), { type: "stay", title: "H", price: { source: "fetched", amount_minor: 1, fetched_at: T0 } }, context()));
    expect(stay.price).toEqual({ amount_minor: 1, currency: "INR", source: "fetched", fetched_at: T0 });
  });

  it("adds no split when the trip has no members", () => {
    const empty = goa([], { members: [] });
    const stay = created(upsertItem(empty, { type: "stay", title: "H", price: { source: "logged", amount_minor: 5 } }, context()));
    expect(stay.split).toBeUndefined();
  });

  it("ignores null for fields on create", () => {
    const stay = created(upsertItem(goa(), { type: "travel", title: "Bus", travel_mode: null, date: null, notes: null }, context()));
    expect(stay).not.toHaveProperty("travel_mode");
  });

  it("fails paid without a payer, naming the field", () => {
    const result = upsertItem(goa(), { type: "stay", title: "H", status: "paid", price: { source: "logged", amount_minor: 5 } }, context());
    expectFailure(result, "INVALID_INPUT", /A paid item needs payer_id/u);
  });

  it("fails a new cancelled item", () => {
    expectFailure(upsertItem(goa(), { type: "stay", title: "H", status: "cancelled" }, context()), "INVALID_INPUT", /cannot start as cancelled/u);
  });

  it("fails without type or title", () => {
    expectFailure(upsertItem(goa(), { title: "H" }, context()), "INVALID_INPUT", /type and title/u);
    expectFailure(upsertItem(goa(), { type: "stay" }, context()), "INVALID_INPUT", /type and title/u);
  });

  it("fails an unknown payer or split member", () => {
    expectFailure(upsertItem(goa(), { type: "stay", title: "H", payer_id: "mem_zzzzzzzz" }, context()), "INVALID_INPUT", /payer_id/u);
    const split = { mode: "equal", members: ["mem_zzzzzzzz"] };
    expectFailure(upsertItem(goa(), { type: "stay", title: "H", split }, context()), "INVALID_INPUT", /split\.members/u);
  });

  it("fails item rules from the contract with the field path", () => {
    expectFailure(upsertItem(goa(), { type: "stay", title: "H", travel_mode: "train" }, context()), "INVALID_INPUT", /item\.travel_mode/u);
    expectFailure(upsertItem(goa(), { type: "event", title: "H", time: "10:00" }, context()), "INVALID_INPUT", /item\.time/u);
    expectFailure(upsertItem(goa(), { type: "stay", title: "H", refunded_amount: 0 }, context()), "INVALID_INPUT", /item\.refunded_amount/u);
  });

  it("fails titles with control characters or over 120 characters, without echoing them", () => {
    const bad = upsertItem(goa(), { type: "stay", title: "Bad\u0007title" }, context());
    const failed = expectFailure(bad, "INVALID_INPUT", /title/u);
    expect(failed.errors[0]?.message).not.toContain("Bad");
    expectFailure(upsertItem(goa(), { type: "stay", title: "x".repeat(121) }, context()), "INVALID_INPUT");
  });

  it("does not echo an unknown key", () => {
    const failed = expectFailure(upsertItem(goa(), { type: "stay", title: "H", secret_field: 1 }, context()), "INVALID_INPUT");
    expect(failed.errors[0]?.message).not.toContain("secret_field");
    expect(failed.errors[0]?.message).toBe("Not valid at the input: failed the unrecognized_keys check.");
  });

  it("fails when the trip already has 500 items", () => {
    const items = Array.from({ length: ITEMS_MAX }, (_, index) =>
      item({ id: `itm_${String(index).padStart(12, "0")}`, title: `I${String(index)}` }),
    );
    const full = goa(items);
    expectFailure(upsertItem(full, { type: "stay", title: "H" }, context()), "INVALID_INPUT", /at most 500 items/u);
  });

  it("draws a new id when the first one is taken", () => {
    const first = upsertItem(goa(), { type: "stay", title: "A" }, context(9));
    if (!first.ok) throw new Error("create failed");
    const again = upsertItem(first.trip, { type: "stay", title: "B" }, context(9));
    expect(again.ok && again.subject_id).not.toBe(first.subject_id);
    expect(again.ok && again.trip.items).toHaveLength(2);
  });
});

describe("item_upsert: update", () => {
  const paid = (): Trip =>
    goa([
      item({ status: "paid", price: logged(960000), payer_id: ASHA, split: { mode: "equal", members: ALL }, date: "2026-12-19" }),
    ]);

  it("edits the price of a counted paid item and records it in history", () => {
    const trip = paid();
    const result = upsertItem(trip, { id: ID, price: { source: "logged", amount_minor: 900000 } }, context());
    const success = expectChanged(result, trip);
    expect(itemOf(result, ID).price?.amount_minor).toBe(900000);
    expect(success.entry?.previous.items[0]?.price?.amount_minor).toBe(960000);
    expect(success.summary).toBe("Updated 'Flights': price.");
  });

  it("edits the payer and split of a counted item", () => {
    const trip = paid();
    const result = upsertItem(trip, { id: ID, payer_id: MEERA, split: { mode: "shares", members: [KABIR, ASHA], shares: [1, 2] } }, context());
    expectChanged(result, trip);
    expect(itemOf(result, ID)).toMatchObject({ payer_id: MEERA, split: { mode: "shares", members: [ASHA, KABIR], shares: [2, 1] } });
  });

  it("does not let a paid item lose its price or payer", () => {
    expectFailure(upsertItem(paid(), { id: ID, price: null }, context()), "INVALID_INPUT", /A paid item needs price/u);
    expectFailure(upsertItem(paid(), { id: ID, payer_id: null }, context()), "INVALID_INPUT", /A paid item needs payer_id/u);
  });

  it("needs a split while there is a payer", () => {
    expectFailure(upsertItem(paid(), { id: ID, split: null }, context()), "INVALID_INPUT", /item\.split/u);
  });

  it("removes optional fields with null and sets plain fields", () => {
    const trip = paid();
    const result = upsertItem(trip, { id: ID, date: null, title: "Flights home", notes: "Window seat\nRow 12" }, context());
    const edited = itemOf(result, ID);
    expect(edited).not.toHaveProperty("date");
    expect(edited.title).toBe("Flights home");
    expect(edited.notes).toBe("Window seat\nRow 12");
    expect(result.ok && result.summary).toBe("Updated 'Flights home': date, notes, title.");
  });

  it("is a no-op when nothing changes, including a repeated logged price", () => {
    const trip = paid();
    const result = upsertItem(trip, { id: ID, title: "Flights", status: "paid", price: { source: "logged", amount_minor: 960000 } }, context());
    expect(expectUnchanged(result, trip).summary).toBe("Nothing changed in 'Flights'.");
  });

  it("gives a new logged_at when the logged amount changes or replaces a fetched price", () => {
    const fetched = goa([item({ price: { amount_minor: 5, currency: "INR", source: "fetched", fetched_at: T0 } })]);
    const result = upsertItem(fetched, { id: ID, price: { source: "logged", amount_minor: 5 } }, context());
    expect(itemOf(result, ID).price).toEqual({ amount_minor: 5, currency: "INR", source: "logged", logged_at: "2026-12-01T08:00:01.000Z" });
    const usd = upsertItem(paid(), { id: ID, price: { source: "logged", amount_minor: 960000, currency: "USD" } }, context());
    expect(itemOf(usd, ID).price?.currency).toBe("USD");
  });

  it("changes only the named item and keeps item order", () => {
    const trip = goa([item(), item({ id: "itm_other0000001", title: "Other" })]);
    const result = upsertItem(trip, { id: "itm_other0000001", title: "Other 2" }, context());
    const success = expectChanged(result, trip);
    expect(success.trip.items[0]).toEqual(trip.items[0]);
    expect(success.trip.items.map((entry) => entry.title)).toEqual(["Flights", "Other 2"]);
  });

  it("refuses a status change", () => {
    expectFailure(upsertItem(paid(), { id: ID, status: "booked" }, context()), "INVALID_INPUT", /Use item_status/u);
  });

  it("fails an unknown item with NOT_FOUND", () => {
    expectFailure(upsertItem(paid(), { id: "itm_zzzzzzzzzzzz", title: "X" }, context()), "NOT_FOUND", /itm_zzzzzzzzzzzz/u);
  });

  describe("refunds on a cancelled item", () => {
    const cancelled = (): Trip =>
      goa([
        item({
          status: "cancelled",
          cancelled_from: "paid",
          refunded_amount: 100000,
          price: logged(200000),
          payer_id: MEERA,
          split: { mode: "equal", members: ALL },
        }),
      ]);

    it("changes the refund", () => {
      const trip = cancelled();
      const result = upsertItem(trip, { id: ID, refunded_amount: 150000 }, context());
      expectChanged(result, trip);
      expect(itemOf(result, ID).refunded_amount).toBe(150000);
    });

    it("removes the refund with null", () => {
      expect(itemOf(upsertItem(cancelled(), { id: ID, refunded_amount: null }, context()), ID)).not.toHaveProperty("refunded_amount");
    });

    it("fails a price edit that leaves the refund above the new price, and changes nothing", () => {
      const trip = cancelled();
      const result = upsertItem(trip, { id: ID, price: { source: "logged", amount_minor: 99999 } }, context());
      expectFailure(result, "INVALID_INPUT", /refunded_amount must be at most the price amount/u);
    });

    it("fails a refund above the price", () => {
      expectFailure(upsertItem(cancelled(), { id: ID, refunded_amount: 200001 }, context()), "INVALID_INPUT", /at most the price/u);
    });

    it("fails removing the price while a refund stays", () => {
      expectFailure(upsertItem(cancelled(), { id: ID, price: null }, context()), "INVALID_INPUT", /item\.refunded_amount/u);
    });

    it("fails a refund on an item that is not cancelled", () => {
      expectFailure(upsertItem(paid(), { id: ID, refunded_amount: 1 }, context()), "INVALID_INPUT", /only on a cancelled item/u);
    });
  });
});
