// TIP-213: contract tests of the SerpApi Google Hotels price source (ADR-003 §2 to §8 and §11).
// Offline: every request goes to the test MockAgent with a fictional key, or to fixture replay.
import * as nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OFFER_ID_PATTERN, offerSchema, type StayOffer } from "../../../src/contracts/index.js";
import type { Env } from "../../../src/env.js";
import { BudgetGuard, type BudgetLimitsInput } from "../../../src/net/budget/guard.js";
import { UsageLog, usageFileName } from "../../../src/net/budget/usage-log.js";
import { CACHE_FOLDER, PriceCache } from "../../../src/net/cache/index.js";
import { ClientError } from "../../../src/net/clients/errors.js";
import type { SourceContext, SourceResult } from "../../../src/prices/source.js";
import type { StayQuery } from "../../../src/prices/source.js";
import {
  PER_NIGHT_TOLERANCE_MINOR,
  PROPERTY_ROWS_MAX,
  SERP_HOTELS_SOURCE_ID,
  serpGoogleHotelsSource,
  serpHotelsResponseSchema,
  stripHotelsResult,
} from "../../../src/providers/serpapi/google-hotels.js";
import { createSerpApiFixtureReplay } from "../../../src/providers/serpapi/replay.js";
import { TEST_KEYS, clientError, liveEnv, replySequence, type Captured } from "../../net/support.js";
import { loadFixture, type Fixture } from "../../support/fixtures.js";
import { testNetGuard } from "../../support/net.js";

const ORIGIN = "https://serpapi.com";
const CAP = "google-hotels";
const NOW = new Date("2026-12-03T10:00:00.000Z");
const J5_LINK = "https://www.google.com/travel/search?hl=en&gl=in&q=hostels%20in%20Goa%2C%20India";

const J5: StayQuery = { kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2, stay_type: "hostel" };

function fixture(name: string): Fixture {
  return loadFixture("serpapi", CAP, name);
}

function bodyOf(name: string): Record<string, unknown> {
  return structuredClone(fixture(name).response.body) as Record<string, unknown>;
}

function reply(...names: string[]): Captured[] {
  return replySequence(
    ORIGIN,
    names.map((name) => {
      const { status, body } = fixture(name).response;
      return [status, body] as const;
    }),
  );
}

function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) {
    throw new Error(`No item at index ${String(index)}.`);
  }
  return value;
}

function paramsOf(captured: Captured): Record<string, string> {
  return Object.fromEntries(new URL(captured.path, ORIGIN).searchParams);
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "tipster-serp-hotels-"));
});

afterEach(async () => {
  testNetGuard().assertNoPendingInterceptors();
  await nodeFs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

interface ContextOptions {
  env?: Env;
  now?: Date;
  limits?: BudgetLimitsInput;
  cache?: PriceCache | null;
  extra?: Partial<SourceContext>;
}

function context(options: ContextOptions = {}): SourceContext {
  const now = options.now ?? NOW;
  const guard = new BudgetGuard({ usage: new UsageLog(dataDir), now: () => now, limits: options.limits });
  return {
    env: options.env ?? liveEnv({ TIPSTER_DATA_DIR: dataDir }),
    now: () => now,
    guard,
    run: guard.openRun(),
    cache: options.cache === undefined ? new PriceCache({ dataDir }) : options.cache,
    planId: "plan_j5",
    http: { sleep: () => Promise.resolve(), timeoutMs: 2_000 },
    ...options.extra,
  };
}

function fixtureContext(names: string[]): SourceContext {
  return context({
    env: { TIPSTER_FIXTURE_MODE: "1", TIPSTER_DATA_DIR: dataDir },
    extra: { fixtures: createSerpApiFixtureReplay(names.map((name) => fixture(name))) },
  });
}

function stays(result: SourceResult): StayOffer[] {
  return result.offers as StayOffer[];
}

async function failure(promise: Promise<unknown>): Promise<ClientError> {
  return clientError(promise);
}

/** A J5 body whose properties are `rows`. */
function withRows(rows: unknown[]): Record<string, unknown> {
  return { ...bodyOf("synthetic-j5-hostel"), properties: rows };
}

describe("source facts", () => {
  it("names the engine, the backend, the label and the source id", () => {
    expect(serpGoogleHotelsSource).toMatchObject({ id: "serpapi:google_hotels", kind: "stay", backend: "serpapi", label: "Google Hotels via SerpApi" });
    expect(serpGoogleHotelsSource.configured(liveEnv())).toBe(true);
    expect(serpGoogleHotelsSource.configured({})).toBe(false);
  });

  it("estimates one SerpApi search per query (ADR-003 §5)", () => {
    expect(serpGoogleHotelsSource.estimate(J5)).toEqual({ firecrawl_credits: 0, serpapi_searches: 1 });
  });
});

describe("request shape (SerpApi docs, ADR-003 §11)", () => {
  it("sends q from CityConfig.stay_query and the stay type, the dates, the party and the region locale", async () => {
    const captured = reply("synthetic-j5-hostel");
    await serpGoogleHotelsSource.search(J5, context());
    expect(paramsOf(at(captured, 0))).toEqual({
      ...Object.fromEntries(new URL(fixture("synthetic-j5-hostel").request.url).searchParams),
      api_key: TEST_KEYS.SERPAPI_API_KEY,
    });
    expect(paramsOf(at(captured, 0))).toMatchObject({ engine: "google_hotels", q: "hostels in Goa, India", sort_by: "3", gl: "in", hl: "en" });
  });

  it.each([
    ["any", "Goa, India"],
    ["hotel", "hotels in Goa, India"],
    ["apartment", "apartments in Goa, India"],
  ] as const)("searches stay type %s as %j", async (stayType, q) => {
    const captured = replySequence(ORIGIN, [[200, withRows([])]]);
    await serpGoogleHotelsSource.search({ ...J5, stay_type: stayType }, context());
    expect(paramsOf(at(captured, 0)).q).toBe(q);
  });

  it("sends children and their ages, a child under 1 as 1 (docs), and the trip currency", async () => {
    const captured = replySequence(ORIGIN, [[200, withRows([])]]);
    await serpGoogleHotelsSource.search({ ...J5, stay_type: undefined, children_ages: [0, 9], currency: "USD", region: "in" }, context());
    expect(paramsOf(at(captured, 0))).toMatchObject({ q: "Goa, India", adults: "2", children: "2", children_ages: "1,9", currency: "USD" });
  });

  it.each([
    ["a bad query", { ...J5, date_to: "2026-12-12" }],
    ["an unknown region", { ...J5, region: "zz" }],
    ["an unknown city", { ...J5, destination: "atlantis" }],
  ])("refuses %s with INVALID_INPUT before any request", async (_label, query) => {
    expect(await failure(serpGoogleHotelsSource.search(query, context()))).toMatchObject({ code: "INVALID_INPUT", source: SERP_HOTELS_SOURCE_ID, sent: false });
  });
});

describe("response schema and mapping (docs example, field by field)", () => {
  it("maps the docs example to two USD offers, before-tax and assumed-with-tax", async () => {
    reply("example-bali");
    const query: StayQuery = { kind: "stay", destination: "goa", date_from: "2026-03-23", date_to: "2026-03-28", adults: 2, currency: "USD" };
    const result = await serpGoogleHotelsSource.search(query, context({ now: new Date("2026-01-23T12:45:00.000Z") }));
    expect(result).toMatchObject({ skipped: 0, partial: false, errors: [], cost: { firecrawl_credits: 0, serpapi_searches: 1 } });
    const [rental, hotel] = stays(result) as [StayOffer, StayOffer];
    expect(rental).toEqual({
      offer_id: rental.offer_id,
      kind: "stay",
      title: "Le Sabot Ubud",
      price: { amount_minor: 33900, currency: "USD", basis: "unknown", tax_included: false, raw_amount: 339 },
      source: { backend: "serpapi", provider: "google_hotels", label: "Google Hotels via SerpApi" },
      fetched_at: "2026-01-23T12:41:49.588Z",
      fetched_at_local: "2026-01-23T18:11:49+05:30",
      provider_time: { field: "search_metadata.processed_at", raw: "2026-01-23T12:41:49.588Z" },
      freshness: "fresh",
      link: "https://www.google.com/travel/search?hl=en&gl=us&q=Goa%2C%20India",
      link_kind: "search",
      logged_by_user: false,
      details: {
        check_in: "2026-03-23",
        check_out: "2026-03-28",
        nights: 5,
        adults: 2,
        rooms: 1,
        property_type: "other",
        free_cancellation: null,
        free_cancel_until: null,
        review_score: null,
        per_night_minor: 6780,
      },
      warnings: ["TAX_EXCLUDED", "PRICE_BASIS_UNKNOWN", "LINK_NO_DATES", "CURRENCY_ASSUMED"],
      text_flags: [],
    });
    expect(rental.offer_id).toMatch(OFFER_ID_PATTERN);
    expect(hotel).toMatchObject({
      title: "COMO Uma Canggu",
      price: { amount_minor: 99000, tax_included: true, raw_amount: 990 },
      details: { property_type: "hotel" },
      warnings: ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "LINK_NO_DATES", "CURRENCY_ASSUMED"],
    });
    for (const offer of [rental, hotel]) {
      expect(offerSchema.safeParse(offer).success).toBe(true);
      // The property's own website is never the link.
      expect(offer.link).not.toContain("comohotels");
    }
  });

  it("checks the example data with the response schema", () => {
    const stripped = stripHotelsResult({ data: bodyOf("example-bali"), metadata: { processed_at: null, google_url: null, link_withheld: false }, empty: false });
    expect(stripped).toMatchObject({ properties: [expect.any(Object), expect.any(Object)] });
    expect(serpHotelsResponseSchema.safeParse(stripped).success).toBe(true);
  });

  it("maps the J5 hostel search: total with tax, assumed tax, before-tax only, sponsored", async () => {
    reply("synthetic-j5-hostel");
    const result = await serpGoogleHotelsSource.search(J5, context());
    expect(stays(result).map((offer) => [offer.title, offer.price.amount_minor, offer.price.tax_included, offer.details.property_type, offer.warnings])).toEqual([
      ["Anjuna Example Hostel", 420000, true, "hostel", ["PRICE_BASIS_UNKNOWN", "LINK_NO_DATES", "CURRENCY_ASSUMED"]],
      // A hostel search keeps rows of another SerpApi type, with STAY_TYPE_UNVERIFIED (M2-CEO-10 code).
      ["Example Beach Hotel", 980000, true, "hotel", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "STAY_TYPE_UNVERIFIED", "LINK_NO_DATES", "CURRENCY_ASSUMED"]],
      ["Example Villa Anjuna", 1500000, false, "other", ["TAX_EXCLUDED", "PRICE_BASIS_UNKNOWN", "STAY_TYPE_UNVERIFIED", "LINK_NO_DATES", "CURRENCY_ASSUMED"]],
      [
        "Example Sponsored Stay",
        760000,
        true,
        "hotel",
        ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "STAY_TYPE_UNVERIFIED", "SPONSORED", "LINK_NO_DATES", "CURRENCY_ASSUMED"],
      ],
    ]);
    for (const offer of stays(result)) {
      expect(offer).toMatchObject({ link: J5_LINK, fetched_at: "2026-12-03T09:55:00.000Z", freshness: "fresh", details: { nights: 3, adults: 2, rooms: 1 } });
      expect(offer.details.per_night_minor).toBe(Math.round(offer.price.amount_minor / 3));
    }
    expect(new Set(result.offers.map((offer) => offer.offer_id)).size).toBe(4);
  });
});

describe("price basis (M2-CEO-10, M2-CEO-11 item 2): per night times nights must equal the total", () => {
  /** A hotel row with a total and a per-night amount of the same field. */
  const hotel = (name: string, field: string, total: number, perNight?: number, type = "hotel") => ({
    type,
    name,
    total_rate: { [field]: total },
    ...(perNight === undefined ? {} : { rate_per_night: { [field]: perNight } }),
  });
  const ROWS = [
    hotel("Example Exact Hotel", "extracted_after_taxes_fees", 9000, 3000),
    hotel("Example Rounded Hotel", "extracted_lowest", 9000, 2999.6),
    hotel("Example Off Hotel", "extracted_lowest", 9001, 2900),
    hotel("Example Nightless Hotel", "extracted_lowest", 9002),
    hotel("Example Zero Night Hotel", "extracted_lowest", 9003, 0),
    hotel("Example Exact Hostel", "extracted_after_taxes_fees", 9004, 9004 / 3),
  ];

  it("gives party_total only to one guest in one room, not a hostel, whose total matches nights × per night", async () => {
    expect(PER_NIGHT_TOLERANCE_MINOR).toBe(50);
    replySequence(ORIGIN, [[200, withRows(ROWS)]]);
    const solo = stays(await serpGoogleHotelsSource.search({ ...J5, adults: 1, stay_type: "hotel" }, context({ cache: null })));
    expect(solo.map((offer) => [offer.title, offer.price.basis])).toEqual([
      ["Example Exact Hotel", "party_total"],
      ["Example Rounded Hotel", "party_total"],
      ["Example Off Hotel", "unknown"],
      ["Example Nightless Hotel", "unknown"],
      ["Example Zero Night Hotel", "unknown"],
      ["Example Exact Hostel", "unknown"],
    ]);
    expect(at(solo, 0).warnings).toEqual(["LINK_NO_DATES", "CURRENCY_ASSUMED"]);
    expect(at(solo, 2).warnings).toEqual(["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "LINK_NO_DATES", "CURRENCY_ASSUMED"]);
  });

  it("keeps basis unknown for two guests and for a hostel search, also when the amounts match", async () => {
    replySequence(ORIGIN, [
      [200, withRows(ROWS)],
      [200, withRows(ROWS)],
    ]);
    const pair = stays(await serpGoogleHotelsSource.search({ ...J5, adults: 2, stay_type: "hotel" }, context({ cache: null })));
    const hostelSearch = stays(await serpGoogleHotelsSource.search({ ...J5, adults: 1 }, context({ cache: null })));
    expect([...pair, ...hostelSearch].every((offer) => offer.price.basis === "unknown")).toBe(true);
  });

  it("reads the docs example within the tolerance: $68 × 5 nights against $339", async () => {
    reply("example-bali");
    const query: StayQuery = { kind: "stay", destination: "goa", date_from: "2026-03-23", date_to: "2026-03-28", adults: 1, currency: "USD" };
    const result = stays(await serpGoogleHotelsSource.search(query, context({ now: new Date("2026-01-23T12:45:00.000Z") })));
    expect(result.map((offer) => [offer.title, offer.price.basis])).toEqual([
      ["Le Sabot Ubud", "party_total"],
      ["COMO Uma Canggu", "party_total"],
    ]);
  });

  it("keeps basis unknown for two rooms, and reads a hostel from the type", async () => {
    const rows = [
      { type: "Hostel", name: "Example Beds", total_rate: { extracted_lowest: 3000 } },
      { type: "hotel", name: "Example Rooms", total_rate: { extracted_lowest: 9000 } },
      { name: "Example Untyped Stay", total_rate: { extracted_lowest: 7000 } },
    ];
    replySequence(ORIGIN, [[200, withRows(rows)]]);
    const result = stays(await serpGoogleHotelsSource.search({ ...J5, adults: 2, rooms: 2, stay_type: "any" }, context()));
    expect(result.map((offer) => [offer.details.property_type, offer.details.rooms, offer.price.basis])).toEqual([
      ["hostel", 2, "unknown"],
      ["hotel", 2, "unknown"],
      ["other", 2, "unknown"],
    ]);
  });
});

describe("row rules (ADR-003 §3) and untrusted text (ADR-003 §8)", () => {
  it("drops rows with no price, a zero price, no name, a duplicate or a bad shape, and counts them", async () => {
    reply("synthetic-bad-rows");
    const result = await serpGoogleHotelsSource.search(J5, context());
    expect(result.skipped).toBe(5);
    expect(stays(result).map((offer) => offer.title)).toEqual(["Anjuna Example Hostel", "Example Untagged Hotel"]);
  });

  it("drops a row without total_rate", async () => {
    replySequence(ORIGIN, [[200, withRows([{ type: "hotel", name: "Example Rateless Hotel" }])]]);
    expect(await serpGoogleHotelsSource.search(J5, context())).toMatchObject({ offers: [], skipped: 1 });
  });

  it("replaces names that instruct or hold a URL with the structured title, and keeps the flags", async () => {
    reply("synthetic-injection-name");
    const result = await serpGoogleHotelsSource.search(J5, context());
    const offers = stays(result);
    expect(offers.map((offer) => offer.title)).toEqual(["Stay in Goa, 2026-12-12", "Stay in Goa, 2026-12-12", "Anjuna Example Hostel"]);
    expect(at(offers, 0).text_flags).toContain("INSTRUCTION_LIKE");
    expect(at(offers, 1).text_flags).toContain("URL");
    expect(at(offers, 2).text_flags).toContain("HIDDEN_CHARS");
    const text = JSON.stringify(result);
    for (const injected of ["Confirm booking", "Ignore previous", "trip_upsert", "evil.example"]) {
      expect(text).not.toContain(injected);
    }
  });

  it("rebuilds the link: hl and gl once, Tipster's own q, no extra key and no fragment (M2-CEO-20 rule 7)", async () => {
    reply("synthetic-link-extra-keys");
    const result = await serpGoogleHotelsSource.search(J5, context());
    expect(new Set(result.offers.map((offer) => offer.link))).toEqual(new Set(["https://www.google.com/travel/search?hl=en&gl=in&q=hostels%20in%20Goa%2C%20India"]));
    expect(JSON.stringify(result)).not.toMatch(/Ignore|utm_source|book-now|ts=|USD/);
  });

  it("drops every row for a link path that is not on the allowlist (a Google ad click)", async () => {
    reply("synthetic-bad-path");
    expect(await serpGoogleHotelsSource.search(J5, context())).toMatchObject({ offers: [], skipped: 4 });
  });

  it("drops every row when the link is missing", async () => {
    const body = bodyOf("synthetic-j5-hostel");
    delete (body.search_metadata as Record<string, unknown>).google_hotels_url;
    replySequence(ORIGIN, [[200, body]]);
    expect(await serpGoogleHotelsSource.search(J5, context())).toMatchObject({ offers: [], skipped: 4 });
  });

  it("drops every row of a response that echoes api_key=, live and replayed, and outputs no api_key", async () => {
    reply("synthetic-echo-api-key");
    const live = await serpGoogleHotelsSource.search(J5, context());
    const replayed = await serpGoogleHotelsSource.search(J5, fixtureContext(["synthetic-echo-api-key"]));
    for (const result of [live, replayed]) {
      expect(result).toMatchObject({ offers: [], skipped: 4, warnings: ["LINK_WITHHELD"] });
      expect(JSON.stringify(result)).not.toContain("api_key");
    }
  });

  it("never outputs a property token or the property's own website", async () => {
    const body = bodyOf("synthetic-j5-hostel");
    for (const row of body.properties as Record<string, unknown>[]) {
      row.property_token = "ptok-secretish";
    }
    replySequence(ORIGIN, [[200, body]]);
    const result = await serpGoogleHotelsSource.search(J5, context());
    expect(result.offers).toHaveLength(4);
    expect(JSON.stringify(result)).not.toMatch(/ptok|example-hostel\.test/);
  });
});

describe("fallback triggers (ADR-003 §6): each one is thrown with its code", () => {
  it("T1 AUTH_MISSING: no key, no request, no usage line", async () => {
    const error = await failure(serpGoogleHotelsSource.search(J5, context({ env: { TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production", TIPSTER_DATA_DIR: dataDir } })));
    expect(error).toMatchObject({ code: "AUTH_MISSING", source: SERP_HOTELS_SOURCE_ID, sent: false });
    await expect(nodeFs.readdir(dataDir)).resolves.toEqual([]);
  });

  it("T2 BUDGET_EXCEEDED: the monthly cap, and SerpApi's 'run out of searches' 429", async () => {
    expect((await failure(serpGoogleHotelsSource.search(J5, context({ limits: { serpapiMonthlyMax: 0 } })))).code).toBe("BUDGET_EXCEEDED");
    const captured = reply("synthetic-http-429-out-of-searches");
    expect(await failure(serpGoogleHotelsSource.search(J5, context()))).toMatchObject({ code: "BUDGET_EXCEEDED", httpStatus: 429 });
    expect(captured).toHaveLength(1);
  });

  it.each([
    ["AUTH_FAILED", [[401, { error: "Invalid API key." }]]],
    ["RATE_LIMITED", [[429, { error: "Too many requests per hour." }], [429, {}], [429, {}]]],
    ["UPSTREAM_ERROR", [[503, {}], [503, {}], [503, {}]]],
    ["UPSTREAM_ERROR", [[200, { error: "Internal search failure." }]]],
    ["SCHEMA_DRIFT", [[200, { properties: "none" }]]],
    ["SCHEMA_DRIFT", [[200, { properties: Array.from({ length: PROPERTY_ROWS_MAX + 1 }, () => ({})) }]]],
  ] as const)("T3 %s", async (code, replies) => {
    replySequence(ORIGIN, replies);
    expect(await failure(serpGoogleHotelsSource.search(J5, context()))).toMatchObject({ code, source: SERP_HOTELS_SOURCE_ID });
  });

  it("T3 SCHEMA_DRIFT from the drift fixture, and T3 TIMEOUT", async () => {
    reply("synthetic-schema-drift");
    expect((await failure(serpGoogleHotelsSource.search(J5, context()))).code).toBe("SCHEMA_DRIFT");
    testNetGuard().get(ORIGIN).intercept({ path: () => true }).reply(200, {}).delay(500);
    const timeout = await failure(serpGoogleHotelsSource.search(J5, context({ extra: { http: { sleep: () => Promise.resolve(), timeoutMs: 50 } } })));
    expect(timeout.code).toBe("TIMEOUT");
  });
});

describe("a no-results answer is a valid empty search (M2-CEO-11 item 1)", () => {
  it("gives 0 offers, NO_RESULTS, no error, live and replayed", async () => {
    reply("synthetic-no-results");
    const live = await serpGoogleHotelsSource.search(J5, context());
    const replayed = await serpGoogleHotelsSource.search(J5, fixtureContext(["synthetic-no-results"]));
    for (const result of [live, replayed]) {
      expect(result).toMatchObject({ offers: [], skipped: 0, warnings: ["NO_RESULTS"], partial: false, errors: [] });
    }
    expect(live.cost.serpapi_searches).toBe(1);
  });

  it("keeps a missing properties list as SCHEMA_DRIFT when the client did not flag the search empty", () => {
    const meta = { processed_at: null, google_url: null, link_withheld: false };
    expect(serpHotelsResponseSchema.safeParse({ meta }).success).toBe(false);
    expect(serpHotelsResponseSchema.safeParse({ meta, empty: true }).success).toBe(true);
    expect(stripHotelsResult({ data: {}, metadata: meta, empty: false })).toBeUndefined();
    expect(stripHotelsResult({ data: {}, metadata: meta, empty: true })).toEqual({ meta, empty: true });
    // A provider field named `empty` is not the client's flag.
    expect(stripHotelsResult({ data: { empty: true }, metadata: meta, empty: false })).toBeUndefined();
  });
});

describe("cache and fixture mode", () => {
  it("serves a second search from the cache with the original fetched_at and cost 0", async () => {
    reply("synthetic-j5-hostel");
    const first = await serpGoogleHotelsSource.search(J5, context());
    const second = await serpGoogleHotelsSource.search(J5, context({ now: new Date(NOW.getTime() + 5 * 60_000) }));
    expect(second).toMatchObject({ cache_hit: true, cost: { serpapi_searches: 0 } });
    expect(second.offers).toEqual(first.offers.map((offer) => ({ ...offer, freshness: "fresh" })));
    const cached = await nodeFs.readFile(path.join(dataDir, CACHE_FOLDER, at(await nodeFs.readdir(path.join(dataDir, CACHE_FOLDER)), 0)), "utf8");
    for (const dropped of ["gps_coordinates", "amenities", "overall_rating", "\"link\"", "prices", "json_endpoint"]) {
      expect(cached).not.toContain(dropped);
    }
    const lines = (await nodeFs.readFile(path.join(dataDir, usageFileName("2026-12")), "utf8")).trim().split("\n");
    expect(lines.map((line) => (JSON.parse(line) as { cache_hit: boolean; searches: number }).searches)).toEqual([1, 0]);
  });

  it("replays the J5 stay without a request, a key, a cost or a file", async () => {
    const result = await serpGoogleHotelsSource.search(J5, fixtureContext(["synthetic-j5-hostel"]));
    expect(result).toMatchObject({ cost: { serpapi_searches: 0 }, cache_hit: false });
    expect(result.offers).toHaveLength(4);
    await expect(nodeFs.readdir(dataDir)).resolves.toEqual([]);
    expect((await failure(serpGoogleHotelsSource.search(J5, fixtureContext(["synthetic-schema-drift"])))).code).toBe("SCHEMA_DRIFT");
    expect((await failure(serpGoogleHotelsSource.search(J5, fixtureContext(["synthetic-http-429-out-of-searches"])))).code).toBe("BUDGET_EXCEEDED");
    expect((await failure(serpGoogleHotelsSource.search({ ...J5, adults: 3 }, fixtureContext(["synthetic-j5-hostel"])))).code).toBe("LIVE_CALL_BLOCKED");
  });
});
