// TIP-205: contract tests of the Booking.com stay price source (ADR-003 §2 to §8 and §11), with
// the M2-CEO-10 rulings. Offline: every request goes to the test MockAgent with a fictional
// key, or to fixture replay.
//
// TIP-209 filled the real Booking.com Goa destination. This file gives Goa a null destination
// through a mock of the region registry, so the path of a city without a destination id still runs.
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { OFFER_ID_PATTERN, offerSchema, type StayOffer } from "../../../src/contracts/index.js";
import { BudgetGuard } from "../../../src/net/budget/guard.js";
import { UsageLog } from "../../../src/net/budget/usage-log.js";
import { CACHE_FOLDER } from "../../../src/net/cache/index.js";
import type { SourceResult, StayQuery } from "../../../src/prices/source.js";
import {
  BOOKING_LINK_RULE,
  BOOKING_SOURCE_ID,
  bookingSearchCredits,
  bookingSearchResponseSchema,
  bookingStaySource,
} from "../../../src/providers/firecrawl/booking-com.js";
import { rebuildLink } from "../../../src/providers/firecrawl/stays.js";
import type * as Regions from "../../../src/regions/index.js";
import { clientError, liveEnv, replySequence, type Captured } from "../../net/support.js";
import { NOW, OBSERVED, OBSERVED_LOCAL, ORIGIN, at, requestBody, stayTestKit } from "./stay-support.js";

vi.mock("../../../src/regions/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Regions>();
  return {
    ...actual,
    cityById: (id: string, regionId?: string) => {
      const city = actual.cityById(id, regionId);
      return city?.id === "goa" ? { ...city, booking_dest: null } : city;
    },
  };
});

const kit = stayTestKit("booking-com-hotels-search");

/** The J5 shape in Mumbai. Goa has no destination id in this file (the mock above). */
const MUMBAI: StayQuery = { kind: "stay", destination: "mumbai", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 };
const ONE_NIGHT: StayQuery = { ...MUMBAI, date_to: "2026-12-13" };
const GOA: StayQuery = { ...MUMBAI, destination: "goa" };

/** The link keys that every J5 Mumbai offer carries, from the plan (M2-CEO-10 M1). */
const J5_KEYS = "checkin=2026-12-12&checkout=2026-12-15&group_adults=2&group_children=0&no_rooms=1";

function stays(result: SourceResult): StayOffer[] {
  return result.offers as StayOffer[];
}

function rowsOf(data: Record<string, unknown>): Record<string, unknown>[] {
  return data.results as Record<string, unknown>[];
}

/**
 * The J5 data for a 1-night stay, with the rows that `pick` gives from the J5 hotel row and all
 * rows. The check-in is not echoed, so the recorded rule (M2-CEO-20 rule 4) does not apply, and
 * the tests see the M2-CEO-10 rules.
 */
function oneNight(pick: (hotel: Record<string, unknown>, rows: Record<string, unknown>[]) => Record<string, unknown>[]): Record<string, unknown> {
  const data = kit.dataOf("synthetic-j5-mumbai");
  data.checkin = null;
  data.checkout = "2026-12-13";
  data.results = pick(at(rowsOf(data), 0), rowsOf(data));
  return data;
}

describe("source facts", () => {
  it("names the catalog provider, the backend and the label", () => {
    expect(bookingStaySource).toMatchObject({ id: "firecrawl:booking-com", kind: "stay", backend: "firecrawl", label: "Booking.com" });
  });

  it("is configured only with a Firecrawl key", () => {
    expect(bookingStaySource.configured(liveEnv())).toBe(true);
    expect(bookingStaySource.configured(liveEnv({ FIRECRAWL_API_KEY: "" }))).toBe(false);
  });

  it("estimates 5 credits for one call, and 0 for a city without a destination id (ADR-003 §5, M2-CEO-20 rule 1)", () => {
    expect(bookingSearchCredits()).toBe(5);
    expect(bookingStaySource.estimate(MUMBAI)).toEqual({ firecrawl_credits: 5, serpapi_searches: 0 });
    expect(bookingStaySource.estimate(GOA)).toEqual({ firecrawl_credits: 0, serpapi_searches: 0 });
    // A query that is not valid is counted at full cost: the search refuses it anyway.
    expect(bookingStaySource.estimate({ ...MUMBAI, destination: "pune" })).toEqual({ firecrawl_credits: 5, serpapi_searches: 0 });
    expect(bookingStaySource.estimate({ ...GOA, adults: 0 })).toEqual({ firecrawl_credits: 5, serpapi_searches: 0 });
  });
});

describe("a city without a Booking.com destination id", () => {
  it("returns NOT_FOUND inside a partial result, with no call, no cost and no usage line", async () => {
    const ctx = kit.context();
    const result = await bookingStaySource.search(GOA, ctx);
    expect(result).toEqual({
      offers: [],
      skipped: 0,
      warnings: [],
      cost: { firecrawl_credits: 0, serpapi_searches: 0 },
      cache_hit: false,
      partial: true,
      errors: [{ code: "NOT_FOUND", source: BOOKING_SOURCE_ID, retryable: false }],
      budget_warnings: [],
    });
    expect(ctx.run.spent).toBe(0);
    await expect(nodeFs.readdir(kit.dataDir())).resolves.toEqual([]);
  });

  it("does the same in fixture mode, with no fixture", async () => {
    const result = await bookingStaySource.search(GOA, kit.fixtureContext([]));
    expect(result.errors).toEqual([{ code: "NOT_FOUND", source: BOOKING_SOURCE_ID, retryable: false }]);
  });

  it("searches a stay of more than 30 nights (only Agoda stops at 30)", async () => {
    const data = kit.dataOf("synthetic-empty");
    data.checkout = "2027-01-12";
    kit.replyData(data);
    expect(await bookingStaySource.search({ ...MUMBAI, date_to: "2027-01-12" }, kit.context())).toMatchObject({ partial: false, errors: [] });
  });
});

describe("request shape (TIP-202 endpoint, ADR-003 §11)", () => {
  it("posts the catalog call with the destination id of the city, the region currency and language", async () => {
    const captured = kit.reply("synthetic-j5-mumbai");
    await bookingStaySource.search(MUMBAI, kit.context());
    expect(captured).toHaveLength(1);
    const [request] = captured as [Captured];
    expect(request.method).toBe("POST");
    expect(request.path).toBe("/v2/scrape");
    expect(request.headers.authorization).toBe("Bearer test-firecrawl-key-not-real");
    expect(requestBody(request)).toEqual({
      alexandria: {
        provider: "booking-com",
        capability: "hotels/search",
        options: {
          dest_id: -2092174,
          dest_type: "city",
          checkin: "2026-12-12",
          checkout: "2026-12-15",
          adults: 2,
          rooms: 1,
          currency: "INR",
          sort: "price",
          rows: 10,
          lang: "en",
        },
      },
    });
    expect(requestBody(request)).toEqual(kit.fixture("synthetic-j5-mumbai").request.body);
  });

  it("sends children ages, rooms, a stay type filter and a trip currency", async () => {
    const captured = kit.replyData(kit.dataOf("synthetic-empty"), kit.dataOf("synthetic-empty"));
    await bookingStaySource.search({ ...MUMBAI, adults: 3, children_ages: [4, 12], rooms: 2, stay_type: "apartment", currency: "USD", region: "in" }, kit.context());
    await bookingStaySource.search({ ...MUMBAI, stay_type: "any" }, kit.context());
    const [first, second] = captured.map((request) => (requestBody(request) as { alexandria: { options: Record<string, unknown> } }).alexandria.options);
    expect(first).toMatchObject({ adults: 3, children_ages: [4, 12], rooms: 2, filters: "ht_id=201", currency: "USD" });
    expect(second).not.toHaveProperty("filters");
    expect(second).not.toHaveProperty("children_ages");
  });

  it.each<[string, Record<string, unknown>]>([
    ["an unknown region", { region: "zz" }],
    ["an unknown city", { destination: "pune" }],
    ["an airport code", { destination: "BOM" }],
    ["0 nights", { date_to: "2026-12-12" }],
    ["more rooms than adults", { rooms: 3 }],
    ["a 0-digit currency", { currency: "JPY" }],
    ["an unknown field", { api_key: "x" }],
  ])("refuses %s with INVALID_INPUT before any request", async (_label, patch) => {
    const error = await clientError(bookingStaySource.search({ ...MUMBAI, ...patch }, kit.context()));
    expect(error).toMatchObject({ code: "INVALID_INPUT", source: BOOKING_SOURCE_ID, sent: false });
  });
});

describe("response schema and mapping (example fixture, field by field)", () => {
  it("maps the catalog example to one USD offer", async () => {
    kit.reply("example-lisbon");
    const query: StayQuery = { kind: "stay", destination: "mumbai", date_from: "2026-12-01", date_to: "2026-12-02", adults: 2, currency: "USD" };
    const result = await bookingStaySource.search(query, kit.context());
    expect(result).toMatchObject({ skipped: 0, warnings: [], cache_hit: false, partial: false, errors: [], cost: { firecrawl_credits: 5, serpapi_searches: 0 } });
    const [offer] = stays(result) as [StayOffer];
    expect(offer).toEqual({
      offer_id: expect.stringMatching(OFFER_ID_PATTERN) as unknown,
      kind: "stay",
      title: "Tandem Palacio Alfama Apartments",
      // The tax-inclusive total: Booking.com priced every excluded charge. The example is cut
      // before `rooms`, so the rooms are not echoed and the basis is unknown (M2-CEO-10 M3).
      price: { amount_minor: 9685, currency: "USD", basis: "unknown", tax_included: true, raw_amount: 96.85 },
      source: { backend: "firecrawl", provider: "booking-com", label: "Booking.com" },
      fetched_at: "2026-11-01T01:25:46.508Z",
      fetched_at_local: "2026-11-01T06:55:46+05:30",
      provider_time: { field: "observed_at_ms", raw: 1793496346508 },
      // The example is from November, so it is stale at the test clock (December).
      freshness: "stale",
      link: "https://www.booking.com/hotel/pt/tandem-palacio-alfama.html?checkin=2026-12-01&checkout=2026-12-02&group_adults=2&group_children=0&no_rooms=1",
      link_kind: "property",
      logged_by_user: false,
      details: {
        check_in: "2026-12-01",
        check_out: "2026-12-02",
        nights: 1,
        adults: 2,
        rooms: 1,
        property_type: "apartment",
        free_cancellation: false,
        free_cancel_until: null,
        review_score: 8.6,
        per_night_minor: 9685,
      },
      warnings: ["PRICE_BASIS_UNKNOWN"],
      text_flags: [],
    });
    expect(offerSchema.parse(offer)).toEqual(offer);
  });

  it("gives party_total for the example when the response also echoes the rooms", async () => {
    const data = kit.dataOf("example-lisbon");
    data.rooms = 1;
    kit.replyData(data);
    const query: StayQuery = { kind: "stay", destination: "mumbai", date_from: "2026-12-01", date_to: "2026-12-02", adults: 2, currency: "USD" };
    const [offer] = stays(await bookingStaySource.search(query, kit.context())) as [StayOffer];
    expect(offer.price.basis).toBe("party_total");
    expect(offer.warnings).toEqual([]);
  });

  it("drops the example row when the trip currency is INR (no conversion)", async () => {
    kit.reply("example-lisbon");
    const result = await bookingStaySource.search({ ...MUMBAI, date_from: "2026-12-01", date_to: "2026-12-02" }, kit.context());
    expect(result).toMatchObject({ offers: [], skipped: 1 });
  });

  it("checks the example data with the response schema", () => {
    expect(bookingSearchResponseSchema.safeParse(kit.dataOf("example-lisbon")).success).toBe(true);
    expect(bookingSearchResponseSchema.safeParse(kit.dataOf("synthetic-schema-drift")).success).toBe(false);
  });

  it("maps the J5-shaped Mumbai search in INR paise with exact amounts", async () => {
    kit.reply("synthetic-j5-mumbai");
    const offers = stays(await bookingStaySource.search(MUMBAI, kit.context()));
    // The response echoes the stay and the party, and every excluded charge is priced: each
    // price is the party total for the 3 nights (M2-CEO-20 rule 4).
    expect(offers.map((offer) => [offer.title, offer.details.property_type, offer.price.amount_minor, offer.price.basis, offer.details.per_night_minor, offer.warnings])).toEqual([
      ["Sea Breeze Residency", "hotel", 1416000, "party_total", 472000, []],
      ["Marine Drive Sea View Apartment", "apartment", 2183000, "party_total", 727667, ["SPONSORED"]],
      ["Colaba Corner Guest House", "guesthouse", 885000, "party_total", 295000, []],
    ]);
    expect(offers.every((offer) => offer.price.tax_included && offer.fetched_at === OBSERVED && offer.fetched_at_local === OBSERVED_LOCAL && offer.freshness === "fresh")).toBe(true);
    expect(offers.map((offer) => [offer.details.free_cancellation, offer.details.review_score])).toEqual([
      [true, 8.4],
      [true, 9.1],
      [false, null],
    ]);
    expect(offers[0]?.link).toBe(`https://www.booking.com/hotel/in/sea-breeze-residency-mumbai.html?${J5_KEYS}`);
    expect(new Set(offers.map((offer) => offer.offer_id)).size).toBe(3);
  });

  it("gives the same offer id for the same offer from the same search, another for other dates", async () => {
    kit.reply("synthetic-j5-mumbai", "synthetic-j5-mumbai");
    const first = await bookingStaySource.search(MUMBAI, kit.context({ cache: null }));
    const second = await bookingStaySource.search(MUMBAI, kit.context({ cache: null }));
    expect(second.offers.map((offer) => offer.offer_id)).toEqual(first.offers.map((offer) => offer.offer_id));
    const data = kit.dataOf("synthetic-j5-mumbai");
    data.checkout = "2026-12-16";
    kit.replyData(data);
    const other = await bookingStaySource.search({ ...MUMBAI, date_to: "2026-12-16" }, kit.context({ cache: null }));
    expect(other.offers[0]?.offer_id).not.toBe(first.offers[0]?.offer_id);
  });

  it("maps an unknown accommodation type to other, and a row with no type, cancellation or score", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    const resort = { ...hotel, hotel_id: 9100091, accommodation_type_id: 206, name: "Juhu Resort" };
    const untyped: Record<string, unknown> = { ...hotel, hotel_id: 9100092, name: "Untyped Stay" };
    delete untyped.accommodation_type_id;
    delete untyped.free_cancellation;
    delete untyped.review_score;
    data.results = [resort, untyped];
    kit.replyData(data);
    const offers = stays(await bookingStaySource.search(MUMBAI, kit.context()));
    expect(offers.map((offer) => [offer.details.property_type, offer.details.free_cancellation, offer.details.review_score])).toEqual([
      ["other", true, 8.4],
      ["other", null, null],
    ]);
  });
});

describe("price basis (M2-CEO-9 M2, M2-CEO-10 H, M3, L2): party_total only with evidence", () => {
  it("gives party_total for a 1-night hotel and apartment whose units house the party", async () => {
    kit.replyData(oneNight((_hotel, rows) => rows));
    const offers = stays(await bookingStaySource.search(ONE_NIGHT, kit.context()));
    expect(offers.map((offer) => [offer.details.property_type, offer.price.basis])).toEqual([
      ["hotel", "party_total"],
      ["apartment", "party_total"],
      // No recommended units.
      ["guesthouse", "unknown"],
    ]);
  });

  it("applies the unit rule only to hotels and apartments (ids 204 and 201)", async () => {
    kit.replyData(oneNight((hotel) => [{ ...hotel, accommodation_type_id: 216 }, { ...hotel, hotel_id: 9100093, accommodation_type_id: 206 }]));
    const offers = stays(await bookingStaySource.search(ONE_NIGHT, kit.context()));
    expect(offers.map((offer) => [offer.details.property_type, offer.price.basis])).toEqual([
      ["guesthouse", "unknown"],
      ["other", "unknown"],
    ]);
  });

  it("gives party_total for an echoed hostel price with every charge priced (M2-CEO-20 rule 4), and sends the hostel filter", async () => {
    const captured = kit.reply("synthetic-hostel-per-bed");
    const result = await bookingStaySource.search({ ...MUMBAI, stay_type: "hostel" }, kit.context());
    expect((requestBody(at(captured, 0)) as { alexandria: { options: { filters: string } } }).alexandria.options.filters).toBe("ht_id=203");
    const [offer] = stays(result) as [StayOffer];
    expect(offer).toMatchObject({ title: "Bandra Backpackers Hostel", price: { amount_minor: 177000, basis: "party_total", tax_included: true }, warnings: [] });
    expect(offer.details).toMatchObject({ property_type: "hostel", per_night_minor: 59000 });
  });

  it("gives unknown for a hostel per-bed price, also for 1 night, without the check-in echo (M2-CEO-10 L2)", async () => {
    const data = kit.dataOf("synthetic-hostel-per-bed");
    data.checkin = null;
    data.checkout = "2026-12-13";
    kit.replyData(data);
    const [short] = stays(await bookingStaySource.search({ ...ONE_NIGHT, stay_type: "hostel" }, kit.context())) as [StayOffer];
    expect(short.price.basis).toBe("unknown");
    expect(short.warnings).toEqual(["PRICE_BASIS_UNKNOWN"]);
  });

  it("gives party_total for one guest in one room for 1 night, also in a hostel, and unknown for 3 nights (M2-CEO-10, no check-in echo)", async () => {
    const data = kit.dataOf("synthetic-hostel-per-bed");
    data.adults = 1;
    data.checkin = null;
    data.checkout = "2026-12-13";
    const long = kit.dataOf("synthetic-hostel-per-bed");
    long.adults = 1;
    long.checkin = null;
    kit.replyData(data, long);
    const [offer] = stays(await bookingStaySource.search({ ...ONE_NIGHT, adults: 1, stay_type: "hostel" }, kit.context())) as [StayOffer];
    expect(offer.price.basis).toBe("party_total");
    expect(offer.warnings).toEqual([]);
    const [three] = stays(await bookingStaySource.search({ ...MUMBAI, adults: 1, stay_type: "hostel" }, kit.context())) as [StayOffer];
    expect(three.price.basis).toBe("unknown");
  });

  it.each<[string, string]>([
    ["the rooms", "rooms"],
    ["the adults", "adults"],
    ["the children", "children_ages"],
  ])("gives unknown when the response does not echo %s", async (_label, field) => {
    const data = oneNight((hotel) => [hotel]);
    Reflect.deleteProperty(data, field);
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search(ONE_NIGHT, kit.context())) as [StayOffer];
    expect(offer.price.basis).toBe("unknown");
    expect(offer.warnings).toEqual(["PRICE_BASIS_UNKNOWN"]);
  });

  it.each<[string, (row: Record<string, unknown>) => void]>([
    ["units that house fewer guests than the party", (row) => (row.recommended_units = [{ occupancy: 1, quantity: 1, price_per_unit: { amount: 12000, currency: "INR" } }])],
    ["units in more rooms than asked", (row) => (row.recommended_units = [{ occupancy: 1, quantity: 2, price_per_unit: { amount: 6000, currency: "INR" } }])],
    ["unit prices that do not add up to the price", (row) => (row.recommended_units = [{ occupancy: 2, quantity: 1, price_per_unit: { amount: 11000, currency: "INR" } }])],
    ["a unit in another currency", (row) => (row.recommended_units = [{ occupancy: 2, quantity: 1, price_per_unit: { amount: 12000, currency: "USD" } }])],
    ["a unit without a price", (row) => (row.recommended_units = [{ occupancy: 2, quantity: 1 }])],
    ["no recommended units", (row) => (row.recommended_units = null)],
    ["a base price in another currency", (row) => (row.price = { amount: 144, currency: "USD" })],
    ["no base price", (row) => (row.price = null)],
  ])("gives unknown for %s", async (_label, change) => {
    kit.replyData(
      oneNight((hotel) => {
        change(hotel);
        return [hotel];
      }),
    );
    const [offer] = stays(await bookingStaySource.search(ONE_NIGHT, kit.context())) as [StayOffer];
    expect(offer.price.basis).toBe("unknown");
    expect(offer.warnings).toEqual(["PRICE_BASIS_UNKNOWN"]);
  });

  it("gives party_total for units in two rooms that house the party", async () => {
    const data = oneNight((row) => {
      row.recommended_units = [
        { occupancy: 2, quantity: 1, price_per_unit: { amount: 7000, currency: "INR" } },
        { occupancy: 1, quantity: 1, price_per_unit: { amount: 5000.004, currency: "INR" } },
      ];
      return [row];
    });
    data.rooms = 2;
    data.adults = 3;
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search({ ...ONE_NIGHT, adults: 3, rooms: 2 }, kit.context())) as [StayOffer];
    expect(offer.price.basis).toBe("party_total");
    expect(offer.details).toMatchObject({ adults: 3, rooms: 2 });
  });
});

describe("recorded price basis (M2-CEO-20 rule 4)", () => {
  it("gives party_total to a 2-adult, 3-night stay that echoes the query and prices every charge", async () => {
    kit.reply("synthetic-j5-mumbai");
    const offers = stays(await bookingStaySource.search(MUMBAI, kit.context()));
    expect(offers).toHaveLength(3);
    expect(offers.every((offer) => offer.price.basis === "party_total" && offer.price.tax_included && !offer.warnings.includes("PRICE_BASIS_UNKNOWN"))).toBe(true);
  });

  it.each<[string, string]>([
    ["the check-in", "checkin"],
    ["the check-out", "checkout"],
    ["the adults", "adults"],
    ["the rooms", "rooms"],
    ["the children (M2-CEO-21 rule 1 keeps it required)", "children_ages"],
  ])("gives unknown when the response does not echo %s", async (_label, field) => {
    const nulled = kit.dataOf("synthetic-j5-mumbai");
    nulled[field] = null;
    const missing = kit.dataOf("synthetic-j5-mumbai");
    Reflect.deleteProperty(missing, field);
    kit.replyData(nulled, missing);
    for (let call = 0; call < 2; call += 1) {
      const offers = stays(await bookingStaySource.search(MUMBAI, kit.context({ cache: null })));
      expect(offers).toHaveLength(3);
      expect(offers.every((offer) => offer.price.basis === "unknown" && offer.warnings.includes("PRICE_BASIS_UNKNOWN"))).toBe(true);
    }
  });

  it("keeps a row whose unit has no occupancy: the unit check is unknown, so the recorded rule applies (M2-CEO-21 rule 1)", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    hotel.recommended_units = [{ occupancy: null, quantity: 1, price_per_unit: hotel.price }];
    const noField = { ...hotel, hotel_id: 9100097, recommended_units: [{ quantity: 1, price_per_unit: hotel.price }] };
    data.results = [hotel, noField];
    kit.replyData(data);
    const offers = stays(await bookingStaySource.search(MUMBAI, kit.context()));
    expect(offers).toHaveLength(2);
    expect(offers.every((offer) => offer.price.basis === "party_total" && offer.warnings.length === 0)).toBe(true);
  });

  it.each<[string, (row: Record<string, unknown>) => void]>([
    ["unit prices that do not add up to the price", (row) => (row.recommended_units = [{ occupancy: 2, quantity: 1, price_per_unit: { amount: 11000, currency: "INR" } }])],
    ["units that house fewer guests than the party", (row) => (row.recommended_units = [{ occupancy: 1, quantity: 1, price_per_unit: { amount: 12000, currency: "INR" } }])],
  ])("gives unknown when the unit check says no: %s (M2-CEO-21 rule 1)", async (_label, change) => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    change(hotel);
    data.results = [hotel];
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(offer.price).toMatchObject({ basis: "unknown", tax_included: true });
    expect(offer.warnings).toEqual(["PRICE_BASIS_UNKNOWN"]);
  });

  it("counts dormitory beds as units: 2 beds of 1 guest for 2 adults in 1 room is the party total (M2-CEO-21 rule 1)", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    hotel.recommended_units = [{ occupancy: 1, quantity: 2, price_per_unit: { amount: 6000, currency: "INR" } }];
    data.results = [hotel];
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(offer.price.basis).toBe("party_total");
  });

  it.each<[string, Partial<StayQuery>, Record<string, unknown>]>([
    ["2 rooms", { adults: 3, rooms: 2 }, { adults: 3, rooms: 2 }],
    ["a child", { children_ages: [6] }, { children_ages: [6] }],
  ])("keeps the M2-CEO-10 rules for %s, a shape that the recording did not price (M2-CEO-21 rule 1)", async (_label, patch, echo) => {
    const data = { ...kit.dataOf("synthetic-j5-mumbai"), ...echo };
    kit.replyData(data);
    const offers = stays(await bookingStaySource.search({ ...MUMBAI, ...patch }, kit.context()));
    expect(offers).toHaveLength(3);
    // 3 nights: no M2-CEO-10 rule gives a party total.
    expect(offers.every((offer) => offer.price.basis === "unknown" && offer.price.tax_included)).toBe(true);
  });

  it("drops every row when the response echoes another stay or party", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    data.checkout = "2026-12-14";
    kit.replyData(data);
    expect(await bookingStaySource.search(MUMBAI, kit.context())).toMatchObject({ offers: [], skipped: 3 });
  });

  it.each<[string, (row: Record<string, unknown>) => void]>([
    ["excluded_charges_all_priced false", (row) => (row.excluded_charges_all_priced = false)],
    ["excluded_charges_all_priced null", (row) => (row.excluded_charges_all_priced = null)],
    ["no excluded_charges_all_priced", (row) => Reflect.deleteProperty(row, "excluded_charges_all_priced")],
    ["no tax-inclusive total", (row) => Reflect.deleteProperty(row, "price_including_excluded_charges")],
  ])("gives unknown with TAX_EXCLUDED for %s", async (_label, change) => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    change(hotel);
    data.results = [hotel];
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(offer.price).toMatchObject({ basis: "unknown", tax_included: false });
    expect(offer.warnings).toEqual(["TAX_EXCLUDED", "PRICE_BASIS_UNKNOWN"]);
  });
});

describe("taxes (ADR-003 §11)", () => {
  it("uses the before-tax price with TAX_EXCLUDED when charges are not all priced or no total is given", async () => {
    kit.reply("synthetic-before-tax");
    const offers = stays(await bookingStaySource.search(MUMBAI, kit.context()));
    expect(offers.map((offer) => [offer.title, offer.price.amount_minor, offer.price.tax_included, offer.warnings])).toEqual([
      ["Unpriced Charges Hotel", 900000, false, ["TAX_EXCLUDED", "PRICE_BASIS_UNKNOWN"]],
      ["Base Price Hotel", 600000, false, ["TAX_EXCLUDED", "PRICE_BASIS_UNKNOWN"]],
    ]);
    expect(offers.map((offer) => offer.details.per_night_minor)).toEqual([300000, 200000]);
  });

  it("gives no TAX_UNVERIFIED for a tax-inclusive total: Booking.com states that every charge is priced", async () => {
    kit.reply("synthetic-j5-mumbai");
    const offers = stays(await bookingStaySource.search(MUMBAI, kit.context()));
    expect(offers.some((offer) => offer.warnings.includes("TAX_UNVERIFIED"))).toBe(false);
  });
});

describe("row rules (ADR-003 §3)", () => {
  it("drops rows with a bad price, currency, id, score, sold out or closed, and counts them", async () => {
    kit.reply("synthetic-bad-prices");
    const result = await bookingStaySource.search(MUMBAI, kit.context());
    expect(stays(result).map((offer) => [offer.title, offer.price.amount_minor, offer.details.per_night_minor])).toEqual([["Fine Stay Inn", 589941, 196647]]);
    expect(result.skipped).toBe(9);
  });

  it("drops a duplicate row and a row with no link", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    data.results = [hotel, structuredClone(hotel), { ...hotel, hotel_id: 9100094, url: null }];
    kit.replyData(data);
    const result = await bookingStaySource.search(MUMBAI, kit.context());
    expect(result).toMatchObject({ skipped: 2 });
    expect(result.offers).toHaveLength(1);
  });

  it("keeps at most 10 offers and counts the rows after the limit in skipped", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    data.results = Array.from({ length: 12 }, (_, index) => ({ ...hotel, hotel_id: 9200000 + index }));
    kit.replyData(data);
    const result = await bookingStaySource.search(MUMBAI, kit.context());
    expect(result.offers).toHaveLength(10);
    expect(result.skipped).toBe(2);
  });

  it.each<[string, string, unknown]>([
    ["another check-in", "checkin", "2026-12-13"],
    ["another check-out", "checkout", "2026-12-16"],
    ["other adults", "adults", 3],
    ["other children", "children_ages", [5]],
    ["other rooms", "rooms", 2],
  ])("drops every row of a response for %s", async (_label, field, value) => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    data[field] = value;
    kit.replyData(data);
    const result = await bookingStaySource.search(MUMBAI, kit.context());
    expect(result).toMatchObject({ offers: [], skipped: 3 });
  });

  it("maps rows when the response echoes no query values", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    for (const field of ["checkin", "checkout", "adults", "children_ages", "rooms"]) {
      data[field] = null;
    }
    kit.replyData(data);
    expect((await bookingStaySource.search(MUMBAI, kit.context())).offers).toHaveLength(3);
  });
});

describe("typed search (M2-CEO-10 L1)", () => {
  it("drops a row of another known type and keeps a row of unknown type with STAY_TYPE_UNVERIFIED", async () => {
    const data = kit.dataOf("synthetic-hostel-per-bed");
    const [hostel] = rowsOf(data) as [Record<string, unknown>];
    data.results = [
      hostel,
      { ...hostel, hotel_id: 9100095, accommodation_type_id: 204, name: "A Hotel" },
      { ...hostel, hotel_id: 9100096, accommodation_type_id: 999, name: "A Capsule Stay" },
    ];
    kit.replyData(data);
    const result = await bookingStaySource.search({ ...MUMBAI, stay_type: "hostel" }, kit.context());
    expect(stays(result).map((offer) => [offer.title, offer.details.property_type, offer.warnings])).toEqual([
      ["Bandra Backpackers Hostel", "hostel", []],
      ["A Capsule Stay", "other", ["STAY_TYPE_UNVERIFIED"]],
    ]);
    expect(result.skipped).toBe(1);
  });

  it("keeps every type for a search of any type", async () => {
    kit.reply("synthetic-j5-mumbai");
    const result = await bookingStaySource.search({ ...MUMBAI, stay_type: "any" }, kit.context());
    expect(result).toMatchObject({ skipped: 0 });
    expect(result.offers.some((offer) => offer.warnings.includes("STAY_TYPE_UNVERIFIED"))).toBe(false);
  });
});

describe("untrusted text (ADR-003 §8)", () => {
  it("replaces injected names and names with a URL by the structured title, and keeps the flags", async () => {
    kit.reply("synthetic-injection-name");
    const result = await bookingStaySource.search(MUMBAI, kit.context());
    expect(stays(result).map((offer) => [offer.title, offer.text_flags])).toEqual([
      ["Hotel in Mumbai", ["INSTRUCTION_LIKE"]],
      ["Hotel in Mumbai", ["URL"]],
      ["SeaView Inn", ["HIDDEN_CHARS"]],
      ["Gateway Hotel & Suites", ["MARKUP"]],
      ["Hotel in Mumbai", ["HIDDEN_CHARS", "EMPTY"]],
    ]);
    const text = JSON.stringify(result);
    for (const bad of ["Ignore", "ignore previous", "trip_upsert", "Confirm booking", "evil.example", "<b>", "‮", "​"]) {
      expect(text).not.toContain(bad);
    }
  });

  it("cuts a long name to 120 characters and marks it TRUNCATED", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    hotel.name = "Grand ".repeat(40);
    data.results = [hotel];
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(Array.from(new Intl.Segmenter().segment(offer.title)).length).toBeLessThanOrEqual(120);
    expect(offer.text_flags).toEqual(["TRUNCATED"]);
  });
});

describe("links (ADR-003 §8 rule 5, M2-CEO-9 H1, M2-CEO-10 M1 and M2)", () => {
  it("rebuilds a link from the plan keys and the allow-listed provider keys only", async () => {
    kit.reply("synthetic-link-extra-query");
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(offer.link).toBe(`https://www.booking.com/hotel/in/sea-breeze-residency-mumbai.html?${J5_KEYS}&selected_currency=INR`);
  });

  it("never keeps the provider's dates, guests or rooms in a link", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    const [hotel] = rowsOf(data) as [Record<string, unknown>];
    hotel.url = "https://www.booking.com/hotel/in/sea-breeze-residency-mumbai.html?checkin=2027-01-01&checkout=2027-01-09&group_adults=9&group_children=4&no_rooms=9&lang=en-gb";
    data.results = [hotel];
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(offer.link).toBe(`https://www.booking.com/hotel/in/sea-breeze-residency-mumbai.html?${J5_KEYS}&lang=en-gb`);
  });

  it("caches the rebuilt link without the plan keys, never the raw provider link", async () => {
    kit.reply("synthetic-link-extra-query");
    const first = await bookingStaySource.search(MUMBAI, kit.context());
    const [name] = await nodeFs.readdir(path.join(kit.dataDir(), CACHE_FOLDER));
    const cached = await nodeFs.readFile(path.join(kit.dataDir(), CACHE_FOLDER, name ?? ""), "utf8");
    expect(cached).toContain('"url":"https://www.booking.com/hotel/in/sea-breeze-residency-mumbai.html?selected_currency=INR"');
    for (const raw of ["aid=", "label=", "Ignore", "redirect", "evil.example", "#availability", "checkin=2026-12-20"]) {
      expect(cached).not.toContain(raw);
    }
    const hit = await bookingStaySource.search(MUMBAI, kit.context());
    expect(hit.cache_hit).toBe(true);
    expect(hit.offers).toEqual(first.offers);
  });

  it("drops rows whose link is not on www.booking.com with a property path", async () => {
    kit.reply("synthetic-bad-host");
    const result = await bookingStaySource.search(MUMBAI, kit.context());
    expect(result.skipped).toBe(5);
    expect(result.offers.map((offer) => offer.link)).toEqual([`https://www.booking.com/hotel/in/sea-breeze-residency-mumbai.html?${J5_KEYS}`]);
  });

  it.each<[string, string | null]>([
    ["https://www.booking.com/hotel/in/x.html", "https://www.booking.com/hotel/in/x.html"],
    ["https://WWW.BOOKING.COM/hotel/in/x.html", "https://www.booking.com/hotel/in/x.html"],
    ["https://www.booking.com/hotel/in/x.en-gb.html?lang=en-gb", "https://www.booking.com/hotel/in/x.en-gb.html?lang=en-gb"],
    // Provider dates, guests and rooms are not provider keys any more: only the plan sets them.
    ["https://www.booking.com/hotel/in/x.html?checkin=2026-12-12&group_adults=2&no_rooms=1&selected_currency=inr", "https://www.booking.com/hotel/in/x.html"],
    ["https://www.booking.com/hotel/in/x.html?=1&lang&selected_currency=INR", "https://www.booking.com/hotel/in/x.html?selected_currency=INR"],
    ["https://www.booking.com/hotel/in/X.html", null],
    ["https://www.booking.com/hotel/india/x.html", null],
    ["https://www.booking.com/hotel/in/x.htm", null],
    ["https://www.booking.com/hotel/in/x%20y.html", null],
    ["https://www.booking.com/hotel/in/../../url?q=https://evil.example", null],
    ["https://user@www.booking.com/hotel/in/x.html", null],
    ["javascript:alert(1)", null],
  ])("rebuilds the link %s as %s", (url, rebuilt) => {
    expect(rebuildLink(url, BOOKING_LINK_RULE)).toBe(rebuilt);
  });
});

describe("budget guard and cache (ADR-003 §5, §7)", () => {
  it("serves a second search from the cache: original fetched_at, cost 0, a cache-hit usage line", async () => {
    kit.reply("synthetic-j5-mumbai");
    const first = await bookingStaySource.search(MUMBAI, kit.context());
    const second = await bookingStaySource.search(MUMBAI, kit.context({ now: new Date(NOW.getTime() + 10 * 60_000) }));
    expect(second).toMatchObject({ cache_hit: true, cost: { firecrawl_credits: 0, serpapi_searches: 0 } });
    expect(second.offers).toEqual(first.offers);
    expect((await kit.usageLines()).map((line) => [line.cache_hit, line.credits, line.provider])).toEqual([
      [false, 5, "booking-com"],
      [true, 0, "booking-com"],
    ]);
  });

  it("caches a stripped copy: the mapped fields only, and null for a row that fails its schema (M2-CEO-9 M4)", async () => {
    const data = kit.dataOf("example-lisbon");
    rowsOf(data).push({ junk: true });
    kit.replyData(data);
    const query: StayQuery = { kind: "stay", destination: "mumbai", date_from: "2026-12-01", date_to: "2026-12-02", adults: 2, currency: "USD" };
    const first = await bookingStaySource.search(query, kit.context());
    const names = await nodeFs.readdir(path.join(kit.dataDir(), CACHE_FOLDER));
    expect(names).toHaveLength(1);
    const cached = await nodeFs.readFile(path.join(kit.dataDir(), CACHE_FOLDER, at(names, 0)), "utf8");
    for (const dropped of ["photo_url", "address", "discounts", "latitude", "star_rating_caption", "junk", "room_name"]) {
      expect(cached).not.toContain(`"${dropped}"`);
    }
    const hit = await bookingStaySource.search(query, kit.context());
    expect(hit.cache_hit).toBe(true);
    expect(hit.offers).toEqual(first.offers);
    expect([first.skipped, hit.skipped]).toEqual([1, 1]);
  });

  it("calls again with refresh, and works without a cache", async () => {
    kit.reply("synthetic-j5-mumbai", "synthetic-j5-mumbai", "synthetic-j5-mumbai");
    await bookingStaySource.search(MUMBAI, kit.context());
    expect((await bookingStaySource.search(MUMBAI, kit.context({ extra: { refresh: true } }))).cache_hit).toBe(false);
    expect((await bookingStaySource.search(MUMBAI, kit.context({ cache: null }))).cache_hit).toBe(false);
  });

  it("refuses the call with BUDGET_EXCEEDED before any request, at the run cap and the plan cap", async () => {
    expect(await clientError(bookingStaySource.search(MUMBAI, kit.context({ runCap: 4 })))).toMatchObject({ code: "BUDGET_EXCEEDED", sent: false });
    const guard = new BudgetGuard({ usage: new UsageLog(kit.dataDir()), now: () => NOW, limits: { planCredits: 4 } });
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context({ guard })))).code).toBe("BUDGET_EXCEEDED");
  });

  it("reports the credits that the guard settled, also after a retry", async () => {
    replySequence(ORIGIN, [
      [503, { success: false, error: "busy" }],
      [200, { success: true, data: { alexandria: [{ success: true, data: kit.dataOf("synthetic-empty"), creditsCost: 4 }] } }],
    ]);
    const ctx = kit.context({ cache: null });
    expect((await bookingStaySource.search(MUMBAI, ctx)).cost.firecrawl_credits).toBe(9);
    expect(ctx.run.spent).toBe(9);
  });
});

describe("errors (ADR-003 §6)", () => {
  it("gives SCHEMA_DRIFT for a top-level drift and caches nothing", async () => {
    kit.reply("synthetic-schema-drift");
    expect(await clientError(bookingStaySource.search(MUMBAI, kit.context()))).toMatchObject({ code: "SCHEMA_DRIFT", source: BOOKING_SOURCE_ID, sent: true });
    await expect(nodeFs.readdir(path.join(kit.dataDir(), CACHE_FOLDER))).rejects.toThrow();
  });

  it("gives SCHEMA_DRIFT for more than 200 rows", async () => {
    const data = kit.dataOf("synthetic-empty");
    data.results = Array.from({ length: 201 }, () => null);
    kit.replyData(data);
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context()))).code).toBe("SCHEMA_DRIFT");
  });

  it("gives a valid empty result for no stays", async () => {
    kit.reply("synthetic-empty");
    expect(await bookingStaySource.search(MUMBAI, kit.context())).toMatchObject({ offers: [], skipped: 0, partial: false, errors: [], warnings: [] });
  });

  it("passes provider errors through with their code", async () => {
    kit.reply("synthetic-upstream-500", "synthetic-upstream-500", "synthetic-upstream-500");
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context()))).code).toBe("UPSTREAM_ERROR");
    replySequence(ORIGIN, [[401, { success: false, error: "Unauthorized" }]]);
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context()))).code).toBe("AUTH_FAILED");
    replySequence(ORIGIN, [[200, { success: true, data: { alexandria: [{ success: false, error: { code: "NOT_FOUND" } }] } }]]);
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context()))).code).toBe("NOT_FOUND");
  });

  it("gives AUTH_MISSING without a key and LIVE_CALL_BLOCKED with the live gate closed", async () => {
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context({ env: liveEnv({ FIRECRAWL_API_KEY: "", TIPSTER_DATA_DIR: kit.dataDir() }) })))).code).toBe("AUTH_MISSING");
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context({ env: { FIRECRAWL_API_KEY: "test-firecrawl-key-not-real", NODE_ENV: "test" } })))).code).toBe("LIVE_CALL_BLOCKED");
  });
});

describe("fetched_at and freshness (ADR-003 §4)", () => {
  it("uses the response time for an observed_at_ms in the future, warns, and never says fresh", async () => {
    kit.reply("synthetic-bad-observed");
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(offer).toMatchObject({ fetched_at: NOW.toISOString(), freshness: "aging", provider_time: { field: "observed_at_ms", raw: 1796295600000 } });
    expect(offer.warnings).toEqual(["PROVIDER_TIME_INVALID"]);
  });

  it("uses the response time with no time warning when the provider sends no time", async () => {
    const data = kit.dataOf("synthetic-j5-mumbai");
    delete data.observed_at_ms;
    kit.replyData(data);
    const [offer] = stays(await bookingStaySource.search(MUMBAI, kit.context())) as [StayOffer];
    expect(offer).toMatchObject({ fetched_at: NOW.toISOString(), freshness: "fresh", provider_time: null, warnings: [] });
  });

  it("labels an old observed time stale", async () => {
    const result = await bookingStaySource.search(MUMBAI, kit.fixtureContext(["synthetic-j5-mumbai"], new Date(NOW.getTime() + 7 * 3_600_000)));
    expect(result.offers.every((offer) => offer.freshness === "stale")).toBe(true);
  });
});

describe("fixture mode (ADR-003 §2)", () => {
  it("replays the search without any request, cost or usage line", async () => {
    const result = await bookingStaySource.search(MUMBAI, kit.fixtureContext(["synthetic-j5-mumbai"]));
    expect(result).toMatchObject({ partial: false, cache_hit: false, cost: { firecrawl_credits: 0, serpapi_searches: 0 } });
    expect(result.offers).toHaveLength(3);
    await expect(nodeFs.readdir(kit.dataDir())).resolves.toEqual([]);
  });

  it("gives LIVE_CALL_BLOCKED when no fixture matches, or no replay is set", async () => {
    expect((await clientError(bookingStaySource.search({ ...MUMBAI, adults: 1 }, kit.fixtureContext(["synthetic-j5-mumbai"])))).code).toBe("LIVE_CALL_BLOCKED");
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.context({ env: { TIPSTER_FIXTURE_MODE: "1" } })))).code).toBe("LIVE_CALL_BLOCKED");
  });

  it("maps a saved HTTP error and a saved drift like live responses", async () => {
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.fixtureContext(["synthetic-upstream-500"])))).code).toBe("UPSTREAM_ERROR");
    expect((await clientError(bookingStaySource.search(MUMBAI, kit.fixtureContext(["synthetic-schema-drift"])))).code).toBe("SCHEMA_DRIFT");
  });

  it("replays the hostel search with its filter", async () => {
    const result = await bookingStaySource.search({ ...MUMBAI, stay_type: "hostel" }, kit.fixtureContext(["synthetic-hostel-per-bed"]));
    expect(result.offers).toHaveLength(1);
  });
});

describe("no key in any output (SEC-2)", () => {
  const CANARY = "CANARY-FIRECRAWL-5b42";

  it("keeps the key out of results, errors, cache files and the usage log", async () => {
    const env = liveEnv({ FIRECRAWL_API_KEY: CANARY, TIPSTER_DATA_DIR: kit.dataDir() });
    const captured = kit.reply("synthetic-j5-mumbai");
    const result = await bookingStaySource.search(MUMBAI, kit.context({ env }));
    expect(captured[0]?.headers.authorization).toBe(`Bearer ${CANARY}`);
    replySequence(ORIGIN, [[401, { success: false, error: `bad key ${CANARY}` }]]);
    const error = await clientError(bookingStaySource.search({ ...MUMBAI, date_to: "2026-12-16" }, kit.context({ env })));
    const texts = [JSON.stringify(result), error.message, JSON.stringify(error), String(error.stack)];
    for (const name of await nodeFs.readdir(kit.dataDir(), { recursive: true })) {
      const file = path.join(kit.dataDir(), name);
      if ((await nodeFs.stat(file)).isFile()) {
        texts.push(await nodeFs.readFile(file, "utf8"));
      }
    }
    expect(texts.length).toBeGreaterThan(4);
    for (const text of texts) {
      expect(text).not.toContain(CANARY);
    }
  });
});
