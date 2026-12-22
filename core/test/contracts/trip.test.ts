import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  HISTORY_MAX,
  ITEMS_MAX,
  ITEM_TYPES,
  MEMBERS_MAX,
  foldName,
  SCHEMA_VERSION,
  STATUSES,
  TRAVEL_MODES,
  historyEntrySchema,
  itemSchema,
  memberSchema,
  priceSchema,
  splitSchema,
  statusSchema,
  tripBodySchema,
  tripSchema,
} from "../../src/contracts/trip.js";

const AT = "2026-12-01T08:35:00.000Z";
const ASHA = "mem_asha0001";
const ROHAN = "mem_rohan001";
const MEERA = "mem_meera001";
const KABIR = "mem_kabir001";
const MEMBERS = [
  { id: ASHA, display_name: "Asha" },
  { id: ROHAN, display_name: "Rohan" },
  { id: MEERA, display_name: "Meera" },
  { id: KABIR, display_name: "Kabir" },
];
const ALL = [ASHA, ROHAN, MEERA, KABIR];

const logged = (amount: number, currency = "INR") => ({ amount_minor: amount, currency, source: "logged", logged_at: AT });

function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "itm_flights00001",
    type: "travel",
    title: "Flights",
    status: "idea",
    created_at: AT,
    updated_at: AT,
    ...overrides,
  };
}

const flights = item({
  travel_mode: "flight",
  status: "paid",
  price: logged(960000),
  payer_id: ASHA,
  split: { mode: "equal", members: ALL },
});
const hostel = item({
  id: "itm_hostel000001",
  type: "stay",
  title: "Anjuna hostel",
  status: "paid",
  price: logged(420000),
  payer_id: ROHAN,
  split: { mode: "equal", members: ALL },
});

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    name: "Goa trip",
    destination: "Goa",
    start: "2026-12-19",
    end: "2026-12-21",
    currency: "INR",
    members: MEMBERS,
    items: [flights, hostel],
    ...overrides,
  };
}

function trip(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: 1,
    id: "trp_goa4friends1",
    version: 3,
    ...body(),
    created_at: AT,
    updated_at: AT,
    history: [
      { version: 2, at: AT, tool: "item_status", summary: "Marked 'Flights' paid.", previous: body({ items: [] }) },
      { version: 3, at: AT, tool: "item_status", summary: "Marked 'Anjuna hostel' paid.", previous: body({ items: [flights] }) },
    ],
    ...overrides,
  };
}

const parses = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) => schema.safeParse(value).success;

describe("enums and limits", () => {
  it("match ADR-002 §1 and §3", () => {
    expect(SCHEMA_VERSION).toBe(1);
    expect(STATUSES).toEqual(["idea", "shortlisted", "pending", "booked", "paid", "cancelled"]);
    expect(ITEM_TYPES).toEqual(["travel", "stay", "reservation", "activity", "event", "other"]);
    expect(TRAVEL_MODES).toEqual(["flight", "train", "bus", "car", "ferry", "other"]);
    expect([MEMBERS_MAX, ITEMS_MAX, HISTORY_MAX]).toEqual([50, 500, 20]);
  });

  it.each(["done", "Paid", "", "refunded"])("Status rejects %j", (value) => {
    expect(parses(statusSchema, value)).toBe(false);
  });
});

describe("Member", () => {
  it("accepts an id and a display name only", () => {
    expect(parses(memberSchema, { id: ASHA, display_name: "Asha" })).toBe(true);
  });

  it.each([
    ["a phone field", { id: ASHA, display_name: "Asha", phone: "9999999999" }],
    ["an email field", { id: ASHA, display_name: "Asha", email: "a@example.com" }],
    ["a bad id", { id: "mem_x", display_name: "Asha" }],
    ["an empty name", { id: ASHA, display_name: " " }],
    ["a name with a control character", { id: ASHA, display_name: "As\u0007ha" }],
    ["a 121-character name", { id: ASHA, display_name: "a".repeat(121) }],
  ])("rejects %s", (_name, value) => {
    expect(parses(memberSchema, value)).toBe(false);
  });
});

describe("Price", () => {
  it("accepts a logged price with logged_at", () => {
    expect(parses(priceSchema, logged(420000))).toBe(true);
  });

  it("accepts a fetched price with fetched_at and an optional provider", () => {
    const fetched = { amount_minor: 420000, currency: "INR", source: "fetched", fetched_at: AT };
    expect(parses(priceSchema, fetched)).toBe(true);
    expect(parses(priceSchema, { ...fetched, provider: "Booking.com" })).toBe(true);
  });

  it.each([
    ["fetched without fetched_at", { amount_minor: 1, currency: "INR", source: "fetched" }],
    ["fetched with logged_at", { amount_minor: 1, currency: "INR", source: "fetched", fetched_at: AT, logged_at: AT }],
    ["logged without logged_at", { amount_minor: 1, currency: "INR", source: "logged" }],
    ["logged with fetched_at", { amount_minor: 1, currency: "INR", source: "logged", logged_at: AT, fetched_at: AT }],
    ["logged with a provider", { amount_minor: 1, currency: "INR", source: "logged", logged_at: AT, provider: "x" }],
    ["an unknown source", { amount_minor: 1, currency: "INR", source: "guessed", logged_at: AT }],
    ["a float amount", { ...logged(1), amount_minor: 4200.5 }],
    ["a zero amount", logged(0)],
    ["a negative amount", logged(-5)],
    ["a 3-digit currency", logged(100, "KWD")],
  ])("rejects %s", (_name, value) => {
    expect(parses(priceSchema, value)).toBe(false);
  });
});

describe("Split", () => {
  it.each([
    ["equal", { mode: "equal", members: ALL }],
    ["shares", { mode: "shares", members: [ASHA, ROHAN, MEERA], shares: [2, 1, 1] }],
    ["one member", { mode: "shares", members: [ASHA], shares: [345000] }],
  ])("accepts %s", (_name, value) => {
    expect(parses(splitSchema, value)).toBe(true);
  });

  it.each([
    ["no members", { mode: "equal", members: [] }],
    ["duplicate members", { mode: "equal", members: [ASHA, ASHA] }],
    ["shares on equal", { mode: "equal", members: [ASHA], shares: [1] }],
    ["no shares on shares", { mode: "shares", members: [ASHA] }],
    ["too few shares", { mode: "shares", members: [ASHA, ROHAN], shares: [1] }],
    ["too many shares", { mode: "shares", members: [ASHA], shares: [1, 1] }],
    ["a zero share", { mode: "shares", members: [ASHA], shares: [0] }],
    ["a fractional share", { mode: "shares", members: [ASHA], shares: [1.5] }],
    ["a share over the limit", { mode: "shares", members: [ASHA], shares: [10_000_000_001] }],
    ["an unknown mode", { mode: "percent", members: [ASHA] }],
    ["51 members", { mode: "equal", members: Array.from({ length: 51 }, (_, i) => `mem_${String(i).padStart(8, "0")}`) }],
  ])("rejects %s", (_name, value) => {
    expect(parses(splitSchema, value)).toBe(false);
  });
});

describe("Item", () => {
  it.each([
    ["a bare idea", item()],
    ["the J4 flights", flights],
    ["the J4 hostel", hostel],
    ["a dated, timed item with a place id, link and notes", item({ type: "reservation", travel_mode: undefined, date: "2026-12-20", time: "20:30", google_place_id: "ChIJ_abc-123", link: "https://example.com/x", notes: "Table for 4\nNear the window" })],
    ["a booked item with a price and no payer", item({ status: "booked", price: logged(100) })],
    ["a split with no payer", item({ split: { mode: "equal", members: [ASHA] } })],
    ["a cancelled item with no price", item({ status: "cancelled", cancelled_from: "idea" })],
    ["a cancelled item with a refund", item({ ...flights, status: "cancelled", cancelled_from: "paid", refunded_amount: 120000 })],
    ["a full refund", item({ ...flights, status: "cancelled", cancelled_from: "paid", refunded_amount: 960000 })],
    ["a zero refund", item({ ...flights, status: "cancelled", cancelled_from: "booked", refunded_amount: 0 })],
  ])("accepts %s", (_name, value) => {
    expect(parses(itemSchema, value)).toBe(true);
  });

  it.each([
    ["an unknown type", item({ type: "hotel" })],
    ["an unknown status", item({ status: "done" })],
    ["travel_mode on a stay", item({ type: "stay", travel_mode: "bus" })],
    ["an unknown travel_mode", item({ travel_mode: "rocket" })],
    ["a time with no date", item({ time: "10:00" })],
    ["a Google display name field", item({ google_name: "Some Cafe" })],
    ["a rating field", item({ rating: 4.5 })],
    ["a bad place id", item({ google_place_id: "a b" })],
    ["an http link", item({ link: "http://example.com" })],
    ["a title with a control character", item({ title: "Fli\u0000ghts" })],
    ["a 121-character title", item({ title: "t".repeat(121) })],
    ["a paid item with no price", item({ status: "paid", payer_id: ASHA, split: { mode: "equal", members: [ASHA] } })],
    ["a paid item with no payer", item({ status: "paid", price: logged(100) })],
    ["a payer with no split", item({ payer_id: ASHA })],
    ["cancelled with no cancelled_from", item({ status: "cancelled" })],
    ["cancelled_from on a paid item", item({ ...flights, cancelled_from: "booked" })],
    ["cancelled_from set to cancelled", item({ status: "cancelled", cancelled_from: "cancelled" })],
    ["a refund on an item that is not cancelled", item({ ...flights, refunded_amount: 0 })],
    ["a refund with no price", item({ status: "cancelled", cancelled_from: "booked", refunded_amount: 0 })],
    ["a refund above the price", item({ ...flights, status: "cancelled", cancelled_from: "paid", refunded_amount: 960001 })],
    ["a negative refund", item({ ...flights, status: "cancelled", cancelled_from: "paid", refunded_amount: -1 })],
    ["a fractional refund", item({ ...flights, status: "cancelled", cancelled_from: "paid", refunded_amount: 0.5 })],
    ["a bad timestamp", item({ created_at: "2026-12-01" })],
  ])("rejects %s", (_name, value) => {
    expect(parses(itemSchema, value)).toBe(false);
  });

  it("property: refunded_amount must be at most the price amount", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10_000_000_000 }), fc.integer({ min: 0, max: 10_000_000_000 }), (amount, refund) => {
        const value = item({
          status: "cancelled",
          cancelled_from: "paid",
          price: logged(amount),
          payer_id: ASHA,
          split: { mode: "equal", members: [ASHA] },
          refunded_amount: refund,
        });
        expect(parses(itemSchema, value)).toBe(refund <= amount);
      }),
    );
  });

  it("property: cancelled_from is present if and only if the status is cancelled", () => {
    const from = fc.option(fc.constantFrom("idea", "shortlisted", "pending", "booked", "paid"), { nil: undefined });
    fc.assert(
      fc.property(fc.constantFrom(...STATUSES), from, (status, cancelledFrom) => {
        const value = item({
          status,
          price: logged(100),
          payer_id: ASHA,
          split: { mode: "equal", members: [ASHA] },
          ...(cancelledFrom === undefined ? {} : { cancelled_from: cancelledFrom }),
        });
        expect(parses(itemSchema, value)).toBe((status === "cancelled") === (cancelledFrom !== undefined));
      }),
    );
  });
});

describe("HistoryEntry", () => {
  const entry = { version: 2, at: AT, tool: "item_status", summary: "Marked 'Flights' paid.", previous: body({ items: [] }) };

  it("accepts an entry with a body snapshot", () => {
    expect(parses(historyEntrySchema, entry)).toBe(true);
  });

  it.each([
    ["a summary over 200 characters", { ...entry, summary: "s".repeat(201) }],
    ["an empty tool", { ...entry, tool: "" }],
    ["a tool with a control character", { ...entry, tool: "item_status\n" }],
    ["a tool with a zero-width space", { ...entry, tool: "item​status" }],
    ["a tool made only of hidden characters", { ...entry, tool: "​⁠﻿" }],
    ["a summary with a control character", { ...entry, summary: "Marked\u0000 paid." }],
    ["a summary with a bidi override", { ...entry, summary: "Paid by ‮ahsA" }],
    ["a summary with a bidi isolate", { ...entry, summary: "Paid by ⁦Asha⁩" }],
    ["a summary with a line separator", { ...entry, summary: "Marked paid." }],
    ["a summary with a paragraph separator", { ...entry, summary: "Marked paid." }],
    ["a summary with a zero-width joiner", { ...entry, summary: "Ash‍a" }],
    ["a summary with a word joiner", { ...entry, summary: "Ash⁠a" }],
    ["a summary with a byte order mark", { ...entry, summary: "﻿Marked paid." }],
    ["a member name with a bidi override", { ...entry, previous: body({ items: [], members: [{ id: ASHA, display_name: "‮ahsA" }] }) }],
    ["version 0", { ...entry, version: 0 }],
    ["a nested history", { ...entry, previous: { ...body(), history: [] } }],
    ["a snapshot with an id", { ...entry, previous: { ...body(), id: "trp_goa4friends1" } }],
    ["a broken snapshot", { ...entry, previous: body({ end: "2026-12-18" }) }],
  ])("rejects %s", (_name, value) => {
    expect(parses(historyEntrySchema, value)).toBe(false);
  });
});

describe("TripBody and Trip", () => {
  it("accepts the J4 trip and returns the branded id", () => {
    const parsed = tripSchema.parse(trip());
    expect(parsed.id).toBe("trp_goa4friends1");
    expect(parsed.items).toHaveLength(2);
    expect(parses(tripBodySchema, body())).toBe(true);
  });

  it("accepts a new empty trip and a one-day trip", () => {
    expect(parses(tripSchema, trip({ version: 1, members: [], items: [], history: [], start: "2026-12-19", end: "2026-12-19" }))).toBe(true);
  });

  it("accepts a trip with no destination and no dates (M1-CEO-24)", () => {
    const undated = { destination: undefined, start: undefined, end: undefined };
    expect(parses(tripSchema, trip(undated))).toBe(true);
    expect(parses(tripBodySchema, body(undated))).toBe(true);
    expect(parses(tripBodySchema, body({ destination: undefined }))).toBe(true);
    expect(parses(tripBodySchema, body({ start: undefined, end: undefined }))).toBe(true);
  });

  it("rejects a start without an end and an end without a start (M1-CEO-24)", () => {
    const message = "start and end must both be set or both be absent.";
    const startOnly = tripBodySchema.safeParse(body({ end: undefined }));
    const endOnly = tripBodySchema.safeParse(body({ start: undefined }));
    expect(startOnly.error?.issues[0]).toMatchObject({ path: ["end"], message });
    expect(endOnly.error?.issues[0]).toMatchObject({ path: ["end"], message });
  });

  it.each([
    ["schema_version 2", { schema_version: 2 }],
    ["a bad trip id", { id: "trp_ABC" }],
    ["a path in the id", { id: "../x" }],
    ["version 0", { version: 0 }],
    ["end before start", { end: "2026-12-18" }],
    ["a 0-digit currency", { currency: "JPY" }],
    ["an unknown key", { owner: "Asha" }],
    ["a missing history", { history: undefined }],
    ["duplicate member ids", { members: [...MEMBERS, { id: ASHA, display_name: "Asha 2" }] }],
    ["duplicate names after trim and case folding", { members: [...MEMBERS, { id: "mem_asha0002", display_name: " ASHA " }] }],
    ["duplicate item ids", { items: [flights, { ...hostel, id: flights.id }] }],
    ["a payer who is not a member", { items: [{ ...flights, payer_id: "mem_ghost001", split: { mode: "equal", members: [ASHA] } }] }],
    ["a split member who is not a member", { items: [{ ...flights, split: { mode: "equal", members: [ASHA, "mem_ghost001"] } }] }],
    ["a split out of member order", { items: [{ ...flights, split: { mode: "equal", members: [ROHAN, ASHA] } }] }],
    ["51 members", { members: Array.from({ length: 51 }, (_, i) => ({ id: `mem_${String(i).padStart(8, "0")}`, display_name: `M${String(i)}` })), items: [] }],
    ["history versions out of order", { history: [...(trip().history as unknown[])].reverse() }],
    ["a history version above the trip version", { version: 2 }],
    ["21 history entries", { version: 30, history: Array.from({ length: 21 }, (_, i) => ({ version: i + 2, at: AT, tool: "trip_upsert", summary: "x", previous: body() })) }],
  ])("rejects %s", (_name, change) => {
    expect(parses(tripSchema, trip(change))).toBe(false);
  });

  it("rejects 501 items", () => {
    const items = Array.from({ length: 501 }, (_, i) => item({ id: `itm_${String(i).padStart(12, "0")}` }));
    expect(parses(tripBodySchema, body({ items }))).toBe(false);
    expect(parses(tripBodySchema, body({ items: items.slice(0, 500) }))).toBe(true);
  });

  it("reports the path of a reference error", () => {
    const result = tripSchema.safeParse(trip({ items: [{ ...flights, payer_id: "mem_ghost001" }] }));
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join("."))).toContain("items.0.payer_id");
  });
});

describe("foldName (M1-CEO-10)", () => {
  const NFC = "Zoë";
  const NFD = "Zoë";

  it("folds the NFC and NFD forms of a name to the same value", () => {
    expect(NFC).not.toBe(NFD);
    expect(foldName(NFC)).toBe(foldName(NFD));
    expect(foldName(` ${NFD.toUpperCase()} `)).toBe("zoë");
  });

  it("trims and lower-cases", () => {
    expect(foldName("  ASHA ")).toBe("asha");
  });

  it("makes the trip schema reject NFC and NFD spellings of one name", () => {
    const zoe = (id: string, name: string) => ({ id, display_name: name });
    expect(parses(tripSchema, trip({ members: [...MEMBERS, zoe("mem_zoe00001", NFC)] }))).toBe(true);
    expect(parses(tripSchema, trip({ members: [...MEMBERS, zoe("mem_zoe00001", NFC), zoe("mem_zoe00002", NFD)] }))).toBe(false);
  });
});
