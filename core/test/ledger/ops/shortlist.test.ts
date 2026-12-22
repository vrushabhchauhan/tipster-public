// TIP-207: the keep step as a pure ledger operation (ADR-003 §9 rules 2, 3, 4 and 6).
import { describe, expect, it } from "vitest";
import { ITEMS_MAX } from "../../../src/contracts/index.js";
import { shortlistItems, type ShortlistDraft, type ShortlistResult } from "../../../src/ledger/ops/index.js";
import { ALL, context, expectChanged, expectFailure, expectUnchanged, goa, item } from "./support.js";

const FLIGHT: ShortlistDraft = {
  type: "travel",
  travel_mode: "flight",
  title: "IndiGo · 6E 5341 BOM→GOI 06:10",
  date: "2026-12-12",
  time: "06:10",
  link: "https://www.google.com/travel/flights?tfs=abc",
};

const STAY: ShortlistDraft = {
  type: "stay",
  title: "Sea Breeze Hostel",
  date: "2026-12-12",
  link: "https://www.booking.com/hotel/in/sea-breeze.html",
  price: { source: "fetched", amount_minor: 840000, currency: "INR", provider: "Booking.com", fetched_at: "2026-12-03T09:55:00.000Z" },
};

const TRAIN: ShortlistDraft = {
  type: "travel",
  travel_mode: "train",
  title: "Mumbai → Goa train",
  date: "2026-12-12",
  link: "https://www.irctc.co.in/nget/train-search",
};

function success(result: ShortlistResult) {
  if (!result.ok) {
    throw new Error(JSON.stringify(result.errors));
  }
  return result;
}

describe("shortlistItems", () => {
  it("adds every draft as shortlisted in one change with one history entry", () => {
    const trip = goa();
    const result = success(shortlistItems(trip, [FLIGHT, STAY, TRAIN], context()));
    const op = expectChanged(result.op, trip);
    expect(op.entry?.tool).toBe("price_search");
    expect(op.summary).toBe("Shortlisted 3 offers.");
    expect(op.summary).not.toContain(STAY.title);
    expect(result.entries.map((entry) => entry.duplicate)).toEqual([false, false, false]);
    expect(op.subject_id).toBe(result.entries[0]?.item_id);
    const items = op.trip.items;
    expect(items.map((entry) => entry.id)).toEqual(result.entries.map((entry) => entry.item_id));
    expect(items.every((entry) => entry.status === "shortlisted")).toBe(true);
    const [flight, stay, train] = items;
    expect(flight).toMatchObject({ type: "travel", travel_mode: "flight", date: "2026-12-12", time: "06:10", link: FLIGHT.link });
    expect(flight?.price).toBeUndefined();
    expect(flight?.payer_id).toBeUndefined();
    expect(flight?.split).toBeUndefined();
    // ADR-002 §3: a price brings the default equal split, as item_upsert does. No payer is set.
    expect(stay).toMatchObject({ type: "stay", price: STAY.price, split: { mode: "equal", members: ALL } });
    expect(stay?.travel_mode).toBeUndefined();
    expect(stay?.payer_id).toBeUndefined();
    expect(train).toMatchObject({ travel_mode: "train", title: "Mumbai → Goa train" });
    expect(train?.price).toBeUndefined();
  });

  it("says 1 offer for one new item", () => {
    const trip = goa();
    const op = expectChanged(success(shortlistItems(trip, [STAY], context())).op, trip);
    expect(op.summary).toBe("Shortlisted 1 offer.");
  });

  it("does not add a duplicate and returns the existing id (rule 6)", () => {
    const existing = item({ id: "itm_existing0001", type: "stay", title: STAY.title, date: STAY.date, status: "idea" });
    const trip = goa([existing]);
    const result = success(shortlistItems(trip, [STAY, FLIGHT], context()));
    expect(result.entries[0]).toEqual({ item_id: "itm_existing0001", duplicate: true });
    expect(result.entries[1]?.duplicate).toBe(false);
    const op = expectChanged(result.op, trip);
    expect(op.trip.items).toHaveLength(2);
    expect(op.summary).toBe("Shortlisted 1 offer.");
    expect(op.subject_id).toBe("itm_existing0001");
  });

  it("changes nothing when every draft is a duplicate, also inside one call", () => {
    const existing = item({ id: "itm_existing0001", type: "stay", title: STAY.title, date: STAY.date, status: "shortlisted" });
    const trip = goa([existing]);
    const result = success(shortlistItems(trip, [STAY, STAY], context()));
    const op = expectUnchanged(result.op, trip);
    expect(op.summary).toBe("Nothing added: every kept offer is already in the trip.");
    expect(result.entries).toEqual([
      { item_id: "itm_existing0001", duplicate: true },
      { item_id: "itm_existing0001", duplicate: true },
    ]);
    const twice = success(shortlistItems(goa(), [TRAIN, TRAIN], context()));
    expect(twice.entries[1]).toEqual({ item_id: twice.entries[0]?.item_id, duplicate: true });
  });

  it("adds again when the equal item is cancelled, or the mode, date or title differs", () => {
    const cancelled = item({ id: "itm_cancelled001", type: "travel", travel_mode: "train", title: TRAIN.title, date: TRAIN.date, status: "cancelled", cancelled_from: "idea" });
    const otherMode = item({ id: "itm_othermode001", type: "travel", travel_mode: "bus", title: TRAIN.title, date: TRAIN.date });
    const otherDate = item({ id: "itm_otherdate001", type: "travel", travel_mode: "train", title: TRAIN.title, date: "2026-12-13" });
    const otherTitle = item({ id: "itm_othertitl001", type: "travel", travel_mode: "train", title: "Other", date: TRAIN.date });
    const result = success(shortlistItems(goa([cancelled, otherMode, otherDate, otherTitle]), [TRAIN], context()));
    expect(result.entries[0]?.duplicate).toBe(false);
  });

  it("changes nothing for no drafts", () => {
    const trip = goa();
    const result = success(shortlistItems(trip, [], context()));
    expect(expectUnchanged(result.op, trip).subject_id).toBe(trip.id);
    expect(result.entries).toEqual([]);
  });

  it("fails and adds nothing when the trip is full", () => {
    const items = Array.from({ length: ITEMS_MAX - 1 }, (_, index) =>
      item({ id: `itm_${String(index).padStart(12, "0")}`, title: `Item ${String(index)}` }),
    );
    const trip = goa(items);
    expectFailure(shortlistItems(trip, [FLIGHT, STAY], context()) as never, "INVALID_INPUT", /at most/);
  });
});
