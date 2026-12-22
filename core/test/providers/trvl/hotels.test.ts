// TIP-211: contract tests of the trvl stay source (ADR-003 §2, §3, §6, §8 and §11). Offline:
// an injected runner answers every call with a synthetic fixture. No test starts trvl.
import { describe, expect, it } from "vitest";
import { offerSchema, type StayOffer } from "../../../src/contracts/index.js";
import type { SourceResult, StayQuery } from "../../../src/prices/source.js";
import { TRVL_HOTELS_SOURCE_ID, createTrvlHotelsSource, hotelLink, trvlHotelsSource } from "../../../src/providers/trvl/hotels.js";
import { cityById } from "../../../src/regions/index.js";
import { loadTrvlFixture } from "../../support/fixtures.js";
import { at, context, exitWith, fakeRunner, outcomeOf, stdoutOf, trvlEnv, trvlFailure } from "./support.js";

const J5: StayQuery = { kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2, stay_type: "hostel" };
const ANY: StayQuery = { ...J5, stay_type: undefined };
const GOA_LINK = "https://www.google.com/travel/hotels?q=Goa%2C%20India";

function stays(result: SourceResult): StayOffer[] {
  return result.offers as StayOffer[];
}

/** The first J5 row in the trvl shape, with `patch` applied. */
function row(patch: Record<string, unknown> = {}): Record<string, unknown> {
  const rows = stdoutOf("hotels", "synthetic-j5-anjuna").hotels as Record<string, unknown>[];
  return { ...at(rows, 0), ...patch };
}

async function searchRows(rows: unknown[], query: StayQuery = J5): Promise<SourceResult> {
  return createTrvlHotelsSource(fakeRunner([exitWith({ success: true, hotels: rows })])).search(query, context());
}

describe("source facts", () => {
  it("names the source id, the backend and the label, and is off by default", () => {
    expect(trvlHotelsSource).toMatchObject({ id: "trvl:hotels", kind: "stay", backend: "trvl", label: "trvl" });
    expect(trvlHotelsSource.configured({})).toBe(false);
    expect(trvlHotelsSource.configured({ TIPSTER_TRVL_ENABLED: "true" })).toBe(true);
    expect(trvlHotelsSource.estimate(J5)).toEqual({ firecrawl_credits: 0, serpapi_searches: 0 });
  });
});

describe("gate (G1-3)", () => {
  it("is off by default and blocked in NODE_ENV test and in fixture mode, with no process", async () => {
    const deps = fakeRunner([]);
    const source = createTrvlHotelsSource(deps);
    await trvlFailure(source.search(J5, context(trvlEnv({ TIPSTER_TRVL_ENABLED: undefined }))), "AUTH_MISSING", "DISABLED");
    await trvlFailure(source.search(J5, context(trvlEnv({ NODE_ENV: "test" }))), "LIVE_CALL_BLOCKED", "LIVE_BLOCKED");
    await trvlFailure(source.search(J5, context(trvlEnv({ TIPSTER_FIXTURE_MODE: "1" }))), "LIVE_CALL_BLOCKED", "LIVE_BLOCKED");
    expect(deps.calls).toEqual([]);
  });
});

describe("the trvl call", () => {
  it("passes the fixed argument list of the fixture, with the city's stay query as the location", async () => {
    const deps = fakeRunner([outcomeOf("hotels", "synthetic-j5-anjuna")]);
    await createTrvlHotelsSource(deps).search(J5, context());
    expect(at(deps.calls, 0).args).toEqual(loadTrvlFixture("hotels", "synthetic-j5-anjuna").request.args);
  });

  it("adds the children, and leaves out the property type of an `any` search", async () => {
    const deps = fakeRunner([outcomeOf("hotels", "synthetic-no-results")]);
    await createTrvlHotelsSource(deps).search({ ...ANY, children_ages: [6, 9], currency: "EUR" }, context());
    expect(at(deps.calls, 0).args).toEqual([
      "hotels",
      "Goa, India",
      "--checkin",
      "2026-12-12",
      "--checkout",
      "2026-12-15",
      "--guests",
      "4",
      "--currency",
      "EUR",
      "--sort",
      "cheapest",
      "--enrich-rooms=false",
      "--format",
      "json",
      "--children",
      "2",
    ]);
  });
});

describe("mapping (ADR-003 §3 and §11)", () => {
  it("maps the J5 hostel rows and drops the resort, the booking.com link, the monthly rent and the USD row", async () => {
    const deps = fakeRunner([outcomeOf("hotels", "synthetic-j5-anjuna")]);
    const result = await createTrvlHotelsSource(deps).search(J5, context());
    expect(result).toMatchObject({ skipped: 4, warnings: [], partial: false, errors: [], cost: { firecrawl_credits: 0, serpapi_searches: 0 } });
    const [first, second] = stays(result) as [StayOffer, StayOffer];
    expect(offerSchema.safeParse(first).success).toBe(true);
    expect(first).toMatchObject({
      kind: "stay",
      title: "Anjuna Beach Hostel",
      price: { amount_minor: 90000, currency: "INR", basis: "unknown", tax_included: true, raw_amount: 900 },
      source: { backend: "trvl", provider: "hotels", label: "trvl" },
      fetched_at: "2026-12-04T10:00:00.000Z",
      provider_time: null,
      freshness: "fresh",
      link: GOA_LINK,
      link_kind: "search",
      warnings: ["PRICE_BASIS_UNKNOWN", "PRICE_FROM", "TAX_UNVERIFIED", "LINK_NO_DATES"],
      text_flags: [],
      details: {
        check_in: "2026-12-12",
        check_out: "2026-12-15",
        nights: 3,
        adults: 2,
        rooms: 1,
        property_type: "hostel",
        free_cancellation: null,
        free_cancel_until: null,
        review_score: null,
      },
    });
    expect(second.title).toBe("Vagator Backpackers");
    expect(second.details.property_type).toBe("hostel");
    expect(second.warnings).toContain("STAY_TYPE_UNVERIFIED");
    const goa = cityById("goa");
    expect(goa).toBeDefined();
    if (goa !== undefined) {
      expect(hotelLink(goa)).toBe(GOA_LINK);
    }
  });

  it("replaces a name that looks like an instruction and keeps the flag", async () => {
    const deps = fakeRunner([outcomeOf("hotels", "synthetic-injection-name")]);
    const offer = at(stays(await createTrvlHotelsSource(deps).search(J5, context())), 0);
    expect(offer.title).toBe("Stay in Goa");
    expect(offer.text_flags).toContain("INSTRUCTION_LIKE");
  });

  it("maps each trvl property type in an `any` search", async () => {
    const types = ["hotel", "Hostel", "apartment", "vacation_rental", "bnb", "guesthouse", "resort", "villa", "castle", undefined];
    const rows = types.map((type, index) => row({ hotel_id: `/g/${String(index)}`, property_type: type }));
    const offers = stays(await searchRows(rows, ANY));
    expect(offers.map((offer) => offer.details.property_type)).toEqual(["hotel", "hostel", "apartment", "apartment", "guesthouse", "guesthouse", "other", "other", "other", "other"]);
    expect(offers.every((offer) => !offer.warnings.includes("STAY_TYPE_UNVERIFIED"))).toBe(true);
  });

  it("drops and counts rows that fail the row schema or the checks", async () => {
    const rows = [
      42,
      row({ price: -5 }),
      row({ currency: "inr" }),
      row({ booking_url: undefined }),
      row({ booking_url: "https://www.google.com/travel/flights" }),
      row({ booking_url: "https://www.google.com/travel/hotels/a/b" }),
      row({ property_type: "apartment" }),
      row({ name: "" }),
      row(),
    ];
    const result = await searchRows(rows);
    // The empty name gets the fallback title. The last row repeats the offer id of that row.
    expect(result.offers.map((offer) => offer.title)).toEqual(["Stay in Goa"]);
    expect(result.skipped).toBe(8);
  });

  it("uses the title in the offer id when trvl gives no hotel id", async () => {
    const result = await searchRows([row({ hotel_id: undefined }), row({ hotel_id: undefined, name: "Other Hostel" })]);
    expect(result.offers).toHaveLength(2);
  });

  it("drops a price above the contract limit", async () => {
    const result = await searchRows([row({ price: 1e12 })]);
    expect(result).toMatchObject({ offers: [], skipped: 1 });
  });

  it("gives NO_RESULTS for a valid empty search", async () => {
    const deps = fakeRunner([outcomeOf("hotels", "synthetic-no-results")]);
    expect(await createTrvlHotelsSource(deps).search(ANY, context())).toMatchObject({ offers: [], warnings: ["NO_RESULTS"], errors: [] });
  });
});

describe("errors that TIP-218 reads (ADR-003 §6)", () => {
  it("maps a changed shape to SCHEMA_DRIFT and success false to UPSTREAM_ERROR", async () => {
    await trvlFailure(createTrvlHotelsSource(fakeRunner([outcomeOf("hotels", "synthetic-schema-drift")])).search(ANY, context()), "SCHEMA_DRIFT", "BAD_OUTPUT");
    await trvlFailure(createTrvlHotelsSource(fakeRunner([exitWith({ success: false, hotels: null })])).search(ANY, context()), "UPSTREAM_ERROR", "PROVIDER_FAILED");
  });

  it("throws INVALID_INPUT for a bad query, an unknown region or an unknown city", async () => {
    const source = createTrvlHotelsSource(fakeRunner([]));
    for (const query of [{ ...J5, adults: 0 }, { ...J5, region: "xx" }, { ...J5, destination: "atlantis" }]) {
      const error = await source.search(query, context()).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ code: "INVALID_INPUT", source: TRVL_HOTELS_SOURCE_ID });
    }
  });

  it("does not serve more than 1 room: a partial NOT_FOUND, with no process", async () => {
    const deps = fakeRunner([]);
    const result = await createTrvlHotelsSource(deps).search({ ...J5, rooms: 2 }, context());
    expect(result).toMatchObject({ offers: [], partial: true, errors: [{ code: "NOT_FOUND", source: TRVL_HOTELS_SOURCE_ID, retryable: false }] });
    expect(deps.calls).toEqual([]);
  });
});
