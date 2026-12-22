// TIP-213: contract tests of the SerpApi Google Flights price source (ADR-003 §2 to §8 and §11).
// Offline: every request goes to the test MockAgent with a fictional key, or to fixture replay.
import * as nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OFFER_ID_PATTERN, offerSchema, type FlightOffer } from "../../../src/contracts/index.js";
import type { Env } from "../../../src/env.js";
import { BudgetGuard, type BudgetLimitsInput } from "../../../src/net/budget/guard.js";
import { UsageLog, usageFileName } from "../../../src/net/budget/usage-log.js";
import { CACHE_FOLDER, PriceCache } from "../../../src/net/cache/index.js";
import { ClientError } from "../../../src/net/clients/errors.js";
import type { FlightQuery, SourceContext, SourceResult } from "../../../src/prices/source.js";
import {
  FLIGHT_ROWS_MAX,
  SERP_FLIGHTS_SOURCE_ID,
  serpFlightsResponseSchema,
  serpGoogleFlightsSource,
  stripFlightsResult,
} from "../../../src/providers/serpapi/google-flights.js";
import { createSerpApiFixtureReplay } from "../../../src/providers/serpapi/replay.js";
import { TEST_KEYS, clientError, liveEnv, replySequence, type Captured } from "../../net/support.js";
import { loadFixture, type Fixture } from "../../support/fixtures.js";
import { testNetGuard } from "../../support/net.js";

const ORIGIN = "https://serpapi.com";
const CAP = "google-flights";
/** The test clock: 5 minutes after the synthetic processed_at (09:55Z). */
const NOW = new Date("2026-12-03T10:00:00.000Z");
const LINK = "https://www.google.com/travel/flights?hl=en&gl=in&curr=INR&tfs=TFS-REMOVED&tfu=EgIIAQ";

const J5_ONE_WAY: FlightQuery = { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const J5_ROUND: FlightQuery = { ...J5_ONE_WAY, date_to: "2026-12-15" };

function fixture(name: string): Fixture {
  return loadFixture("serpapi", CAP, name);
}

/** A copy of the response body of a fixture. */
function bodyOf(name: string): Record<string, unknown> {
  return structuredClone(fixture(name).response.body) as Record<string, unknown>;
}

/** Replies with the responses of the named fixtures, in order, and records the requests. */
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

/** The query parameters of a captured request. */
function paramsOf(captured: Captured): Record<string, string> {
  return Object.fromEntries(new URL(captured.path, ORIGIN).searchParams);
}

/** The query parameters of a fixture request URL. */
function fixtureParams(name: string): Record<string, string> {
  return Object.fromEntries(new URL(fixture(name).request.url).searchParams);
}

let dataDir: string;

beforeEach(async () => {
  dataDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "tipster-serp-flights-"));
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
  guard?: BudgetGuard;
  extra?: Partial<SourceContext>;
}

function context(options: ContextOptions = {}): SourceContext {
  const now = options.now ?? NOW;
  const guard = options.guard ?? new BudgetGuard({ usage: new UsageLog(dataDir), now: () => now, limits: options.limits });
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

async function usageLines(): Promise<Record<string, unknown>[]> {
  const text = await nodeFs.readFile(path.join(dataDir, usageFileName("2026-12")), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function flights(result: SourceResult): FlightOffer[] {
  return result.offers as FlightOffer[];
}

async function failure(promise: Promise<unknown>): Promise<ClientError> {
  return clientError(promise);
}

/** The outbound body with a distinct departure_token per row: tok-6e, tok-qp, tok-ai. */
function outboundWithTokens(): Record<string, unknown> {
  const body = bodyOf("synthetic-j5-outbound");
  const rows = [...(body.best_flights as Record<string, unknown>[]), ...(body.other_flights as Record<string, unknown>[])];
  for (const row of rows) {
    const legs = row.flights as { flight_number: string }[];
    row.departure_token = `tok-${at(legs, 0).flight_number.slice(0, 2).toLowerCase()}`;
  }
  return body;
}

describe("source facts", () => {
  it("names the engine, the backend, the tier label and the source id", () => {
    expect(serpGoogleFlightsSource).toMatchObject({ id: "serpapi:google_flights", kind: "flight", backend: "serpapi", label: "Google Flights via SerpApi" });
  });

  it("is configured only with a SerpApi key", () => {
    expect(serpGoogleFlightsSource.configured(liveEnv())).toBe(true);
    expect(serpGoogleFlightsSource.configured(liveEnv({ SERPAPI_API_KEY: " " }))).toBe(false);
  });

  it("estimates SerpApi searches, not credits: 1 one way, 2 for a round trip (ADR-003 §5)", () => {
    expect(serpGoogleFlightsSource.estimate(J5_ONE_WAY)).toEqual({ firecrawl_credits: 0, serpapi_searches: 1 });
    expect(serpGoogleFlightsSource.estimate(J5_ROUND)).toEqual({ firecrawl_credits: 0, serpapi_searches: 2 });
  });
});

describe("request shape (SerpApi docs, ADR-003 §11)", () => {
  it("sends a GET with IATA codes from CityConfig, the party, the cabin and the region locale", async () => {
    const captured = reply("synthetic-j5-one-way");
    await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(captured).toHaveLength(1);
    const [request] = captured as [Captured];
    expect(request.method).toBe("GET");
    expect(new URL(request.path, ORIGIN).pathname).toBe("/search");
    expect(paramsOf(request)).toEqual({ ...fixtureParams("synthetic-j5-one-way"), api_key: TEST_KEYS.SERPAPI_API_KEY });
    expect(paramsOf(request)).toMatchObject({ engine: "google_flights", departure_id: "BOM", arrival_id: "GOI", type: "2", gl: "in", hl: "en", currency: "INR" });
  });

  it("sends a round trip as type 1 with return_date, then the cheapest outbound's departure_token", async () => {
    const captured = replySequence(ORIGIN, [
      [200, outboundWithTokens()],
      [200, bodyOf("synthetic-j5-return")],
    ]);
    await serpGoogleFlightsSource.search(J5_ROUND, context());
    const [first, second] = captured.map(paramsOf) as [Record<string, string>, Record<string, string>];
    expect(first).toMatchObject({ type: "1", return_date: "2026-12-15" });
    expect(first.departure_token).toBeUndefined();
    expect(second).toEqual({ ...first, departure_token: "tok-qp" });
  });

  it("maps children ages, the cabin, the currency and IATA codes as given", async () => {
    const captured = replySequence(ORIGIN, [[200, { best_flights: [] }]]);
    await serpGoogleFlightsSource.search(
      { ...J5_ONE_WAY, origin: "DEL", destination: "BLR", adults: 2, children_ages: [1, 5, 12], cabin: "premium_economy", currency: "USD", region: "in" },
      context(),
    );
    expect(paramsOf(at(captured, 0))).toMatchObject({ departure_id: "DEL", arrival_id: "BLR", adults: "2", children: "2", infants_on_lap: "1", travel_class: "2", currency: "USD" });
  });

  it.each([
    ["a bad query", { ...J5_ONE_WAY, adults: 0 }],
    ["an unknown region", { ...J5_ONE_WAY, region: "zz" }],
    ["an unknown city", { ...J5_ONE_WAY, origin: "atlantis" }],
    ["the same airport at both ends", { ...J5_ONE_WAY, destination: "BOM" }],
  ])("refuses %s with INVALID_INPUT before any request", async (_label, query) => {
    const error = await failure(serpGoogleFlightsSource.search(query, context()));
    expect(error).toMatchObject({ code: "INVALID_INPUT", source: SERP_FLIGHTS_SOURCE_ID, sent: false });
  });
});

describe("response schema and mapping (docs example, field by field)", () => {
  const EXAMPLE_QUERY: FlightQuery = { kind: "flight", origin: "CDG", destination: "AUS", date_from: "2026-03-03", adults: 1, currency: "USD" };
  const EXAMPLE_NOW = new Date("2026-01-03T14:30:00.000Z");

  it("maps the docs example to three USD offers", async () => {
    reply("example-cdg-aus");
    const result = await serpGoogleFlightsSource.search(EXAMPLE_QUERY, context({ now: EXAMPLE_NOW }));
    expect(result).toMatchObject({ skipped: 0, warnings: [], partial: false, errors: [], cache_hit: false, cost: { firecrawl_credits: 0, serpapi_searches: 1 } });
    const offers = flights(result);
    expect(offers.map((offer) => [offer.title, offer.price.amount_minor, offer.details.flight_numbers, offer.details.stops, offer.details.duration_min])).toEqual([
      ["British Airways · BA 301 +1 CDG→AUS 10:10", 52000, ["BA301", "BA191"], 1, 820],
      ["British Airways, American · BA 303 +2 CDG→AUS 11:55", 52500, ["BA303", "BA193", "AA3242"], 2, 1030],
      ["British Airways · BA 319 +1 CDG→AUS 20:35", 53800, ["BA319", "BA191"], 1, 1635],
    ]);
    const [first] = offers as [FlightOffer];
    expect(first).toEqual({
      offer_id: first.offer_id,
      kind: "flight",
      title: "British Airways · BA 301 +1 CDG→AUS 10:10",
      price: { amount_minor: 52000, currency: "USD", basis: "party_total", tax_included: true, raw_amount: 520 },
      source: { backend: "serpapi", provider: "google_flights", label: "Google Flights via SerpApi" },
      fetched_at: "2026-01-03T14:23:44.000Z",
      fetched_at_local: "2026-01-03T19:53:44+05:30",
      provider_time: { field: "search_metadata.processed_at", raw: "2026-01-03 14:23:44 UTC" },
      freshness: "fresh",
      link: "https://www.google.com/travel/flights?hl=en&gl=us&curr=USD&tfs=TFS-REMOVED&tfu=EgIIAQ",
      link_kind: "search",
      logged_by_user: false,
      details: {
        direction: "one_way",
        origin: "CDG",
        destination: "AUS",
        depart_local: "2026-03-03T10:10",
        arrive_local: "2026-03-03T16:50",
        stops: 1,
        duration_min: 820,
        carriers: ["BA"],
        flight_numbers: ["BA301", "BA191"],
        cabin: "economy",
      },
      warnings: ["TAX_UNVERIFIED", "CURRENCY_ASSUMED"],
      text_flags: [],
    });
    expect(first.offer_id).toMatch(OFFER_ID_PATTERN);
    expect(at(offers, 1).details.carriers).toEqual(["BA", "AA"]);
    expect(at(offers, 2).details.arrive_local).toBe("2026-03-04T16:50");
    for (const offer of offers) {
      expect(offerSchema.safeParse(offer).success).toBe(true);
    }
  });

  it("checks the example data with the response schema", () => {
    const body = bodyOf("example-cdg-aus");
    const stripped = stripFlightsResult({ data: body, metadata: { processed_at: null, google_url: null, link_withheld: false }, empty: false });
    expect(stripped?.best_flights).toHaveLength(2);
    expect(serpFlightsResponseSchema.safeParse(stripped).success).toBe(true);
  });

  it("maps the J5 one-way search in INR paise, best flights first", async () => {
    reply("synthetic-j5-one-way");
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(flights(result).map((offer) => [offer.title, offer.price.amount_minor, offer.price.basis, offer.warnings, offer.link, offer.freshness])).toEqual([
      ["IndiGo · 6E 5341 BOM→GOI 06:10", 919800, "unknown", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CURRENCY_ASSUMED"], LINK, "fresh"],
      ["Akasa Air · QP 1101 BOM→GOI 13:05", 864300, "unknown", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CURRENCY_ASSUMED"], LINK, "fresh"],
      ["Air India · AI 2621 BOM→GOI 08:40", 1045000, "unknown", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CURRENCY_ASSUMED"], LINK, "fresh"],
    ]);
    expect(at(result.offers, 0)).toMatchObject({ fetched_at: "2026-12-03T09:55:00.000Z", fetched_at_local: "2026-12-03T15:25:00+05:30" });
  });

  it("gives the same offer id for the same offer from the same search", async () => {
    reply("synthetic-j5-one-way", "synthetic-j5-one-way");
    const first = await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ cache: null }));
    const second = await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ cache: null }));
    expect(second.offers.map((offer) => offer.offer_id)).toEqual(first.offers.map((offer) => offer.offer_id));
  });

  it("accepts a response with only other_flights, and a row with a flight number without a space", async () => {
    const body = bodyOf("synthetic-j5-one-way");
    const rows = body.best_flights as { flights: { flight_number: string }[] }[];
    at(at(rows, 0).flights, 0).flight_number = "6E5341";
    body.other_flights = rows;
    delete body.best_flights;
    replySequence(ORIGIN, [[200, body]]);
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(flights(result).map((offer) => offer.details.flight_numbers)).toEqual([["6E5341"], ["QP1101"]]);
  });
});

describe("round trip (ADR-003 §1: the return search needs the outbound departure_token)", () => {
  it("prices the cheapest outbound by default, labels the prices, and never outputs a token", async () => {
    reply("synthetic-j5-outbound", "synthetic-j5-return");
    const result = await serpGoogleFlightsSource.search(J5_ROUND, context());
    const offers = flights(result);
    expect(offers.map((offer) => offer.details.direction)).toEqual(["outbound", "outbound", "outbound", "return", "return"]);
    expect(offers.slice(0, 3).every((offer) => offer.warnings.join() === "TAX_UNVERIFIED,PRICE_FROM,PRICE_BASIS_UNKNOWN,PRICE_COVERS_ROUND_TRIP,CURRENCY_ASSUMED")).toBe(true);
    expect(offers.slice(3).map((offer) => [offer.title, offer.price.amount_minor, offer.price.basis, offer.warnings])).toEqual([
      ["Akasa Air · QP 1102 GOI→BOM 15:00", 1725000, "unknown", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "PRICE_COVERS_ROUND_TRIP", "CURRENCY_ASSUMED"]],
      ["IndiGo · 6E 6012 GOI→BOM 19:30", 1890000, "unknown", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "PRICE_COVERS_ROUND_TRIP", "CURRENCY_ASSUMED"]],
    ]);
    expect(result).toMatchObject({ partial: false, errors: [], warnings: [], cost: { firecrawl_credits: 0, serpapi_searches: 2 }, cache_hit: false });
    expect(new Set(offers.map((offer) => offer.offer_id)).size).toBe(5);
    expect(JSON.stringify(result)).not.toContain("token");
  });

  it("searches the returns of a named outbound; the outbound comes from the cache", async () => {
    replySequence(ORIGIN, [
      [200, outboundWithTokens()],
      [200, bodyOf("synthetic-j5-return")],
    ]);
    const first = await serpGoogleFlightsSource.search(J5_ROUND, context());
    const indigo = at(flights(first).filter((offer) => offer.title.startsWith("IndiGo · 6E 5341")), 0);
    const captured = reply("synthetic-j5-return");
    const second = await serpGoogleFlightsSource.search({ ...J5_ROUND, outbound_offer_id: indigo.offer_id }, context());
    expect(captured).toHaveLength(1);
    expect(paramsOf(at(captured, 0)).departure_token).toBe("tok-6e");
    expect(second).toMatchObject({ cache_hit: false, cost: { serpapi_searches: 1 } });
    // Return offer ids depend on the chosen outbound.
    expect(second.offers.slice(3).map((offer) => offer.offer_id)).not.toEqual(first.offers.slice(3).map((offer) => offer.offer_id));
    expect(JSON.stringify([first, second])).not.toContain("tok-");
  });

  it("gives a partial NOT_FOUND result for an outbound id that the search does not have", async () => {
    const captured = reply("synthetic-j5-outbound");
    const result = await serpGoogleFlightsSource.search({ ...J5_ROUND, outbound_offer_id: "ofr_000000000000" }, context());
    expect(captured).toHaveLength(1);
    expect(result).toMatchObject({ partial: true, errors: [{ code: "NOT_FOUND", source: SERP_FLIGHTS_SOURCE_ID, retryable: false }] });
    expect(result.offers).toHaveLength(3);
  });

  it("makes no return search when no outbound has a token, and says so", async () => {
    const body = bodyOf("synthetic-j5-outbound");
    for (const row of [...(body.best_flights as Record<string, unknown>[]), ...(body.other_flights as Record<string, unknown>[])]) {
      delete row.departure_token;
    }
    const captured = replySequence(ORIGIN, [[200, body]]);
    const result = await serpGoogleFlightsSource.search(J5_ROUND, context());
    expect(captured).toHaveLength(1);
    expect(result).toMatchObject({ partial: false, errors: [], warnings: ["RETURNS_NOT_SEARCHED"] });
    expect(result.offers).toHaveLength(3);
  });

  it("keeps the outbound offers when the return search fails after retries (partial UPSTREAM_ERROR)", async () => {
    const captured = replySequence(ORIGIN, [
      [200, bodyOf("synthetic-j5-outbound")],
      [500, { error: "boom" }],
      [500, { error: "boom" }],
      [500, { error: "boom" }],
    ]);
    const result = await serpGoogleFlightsSource.search(J5_ROUND, context());
    expect(captured).toHaveLength(4);
    expect(result).toMatchObject({ partial: true, errors: [{ code: "UPSTREAM_ERROR", source: SERP_FLIGHTS_SOURCE_ID, retryable: true }] });
    expect(result.offers).toHaveLength(3);
    // Every attempt that left counts as one search (ADR-003 §5 rule 5).
    expect(result.cost.serpapi_searches).toBe(4);
  });

  it("throws an unexpected error of the return search on, not as UPSTREAM_ERROR (TIP-212, M2-CEO-17)", async () => {
    reply("synthetic-j5-outbound");
    const guard = new BudgetGuard({ usage: new UsageLog(dataDir), now: () => NOW });
    let calls = 0;
    const real = guard.run.bind(guard);
    guard.run = ((request, call, onSettled) => {
      calls += 1;
      return calls === 1 ? real(request, call, onSettled) : Promise.reject(new TypeError("unexpected"));
    });
    const ctx = context({ guard });
    // A code bug stops the chain (M2-CEO-17). The run budget still shows the settled outbound.
    await expect(serpGoogleFlightsSource.search(J5_ROUND, ctx)).rejects.toThrow("unexpected");
    expect(ctx.run).toMatchObject({ searches: 1 });
  });
});

describe("fallback triggers (ADR-003 §6): each one is thrown with its code", () => {
  it("T1 AUTH_MISSING: no key, no request, no usage line, cost 0", async () => {
    const error = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context({ env: liveEnv({ SERPAPI_API_KEY: "", TIPSTER_DATA_DIR: dataDir }) })));
    expect(error).toMatchObject({ code: "AUTH_MISSING", source: SERP_FLIGHTS_SOURCE_ID, sent: false, retryable: false });
    await expect(nodeFs.readdir(dataDir)).resolves.toEqual([]);
  });

  it("T2 BUDGET_EXCEEDED: the guard's monthly cap refuses before any request", async () => {
    const error = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context({ limits: { serpapiMonthlyMax: 0 } })));
    expect(error).toMatchObject({ code: "BUDGET_EXCEEDED", sent: false });
    expect((await usageLines()).map((line) => [line.outcome, line.searches, line.sent])).toEqual([["BUDGET_EXCEEDED", 0, false]]);
  });

  it("T2 BUDGET_EXCEEDED: the per-plan cap refuses the return search, and the outbound offers return", async () => {
    const captured = reply("synthetic-j5-outbound");
    const result = await serpGoogleFlightsSource.search(J5_ROUND, context({ limits: { serpapiPerPlan: 1 } }));
    expect(captured).toHaveLength(1);
    expect(result).toMatchObject({ partial: true, errors: [{ code: "BUDGET_EXCEEDED", retryable: false }], cost: { serpapi_searches: 1 } });
    expect(result.offers).toHaveLength(3);
  });

  it("T2 BUDGET_EXCEEDED: SerpApi's 'run out of searches' 429, not retried", async () => {
    const captured = reply("synthetic-http-429-out-of-searches");
    const error = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()));
    expect(error).toMatchObject({ code: "BUDGET_EXCEEDED", httpStatus: 429, retryable: false });
    expect(captured).toHaveLength(1);
  });

  it("T3 AUTH_FAILED: HTTP 401", async () => {
    reply("synthetic-http-401");
    expect(await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()))).toMatchObject({ code: "AUTH_FAILED", httpStatus: 401, retryable: false });
  });

  it("T3 RATE_LIMITED: the hourly 429 after two retries", async () => {
    const captured = reply("synthetic-http-429-hourly", "synthetic-http-429-hourly", "synthetic-http-429-hourly");
    const error = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()));
    expect(error).toMatchObject({ code: "RATE_LIMITED", retryable: true, attempts: 3 });
    expect(captured).toHaveLength(3);
    expect((await usageLines()).map((line) => [line.outcome, line.searches])).toEqual([["RATE_LIMITED", 3]]);
  });

  it("T3 UPSTREAM_ERROR: HTTP 500 after two retries, and an error field in a 200 response", async () => {
    reply("synthetic-http-500", "synthetic-http-500", "synthetic-http-500");
    expect((await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()))).code).toBe("UPSTREAM_ERROR");
    reply("synthetic-error-body");
    expect((await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()))).code).toBe("UPSTREAM_ERROR");
  });

  it("T3 TIMEOUT: no answer within the time limit", async () => {
    testNetGuard().get(ORIGIN).intercept({ path: () => true }).reply(200, {}).delay(500);
    const error = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context({ extra: { http: { sleep: () => Promise.resolve(), timeoutMs: 50 } } })));
    expect(error).toMatchObject({ code: "TIMEOUT", retryable: true });
  });

  it.each([
    ["the drift fixture", null],
    ["a body with neither row list", {}],
    ["too many rows", { best_flights: Array.from({ length: FLIGHT_ROWS_MAX + 1 }, () => ({})) }],
  ])("T3 SCHEMA_DRIFT: %s, logged and not cached", async (_label, body) => {
    if (body === null) {
      reply("synthetic-schema-drift");
    } else {
      replySequence(ORIGIN, [[200, body]]);
    }
    const error = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()));
    expect(error).toMatchObject({ code: "SCHEMA_DRIFT", source: SERP_FLIGHTS_SOURCE_ID, sent: true, retryable: false });
    expect((await usageLines()).map((line) => [line.outcome, line.searches])).toEqual([["SCHEMA_DRIFT", 1]]);
    await expect(nodeFs.readdir(path.join(dataDir, CACHE_FOLDER))).rejects.toThrow();
  });

  it("not a trigger: an empty row list is a valid empty result; the closed live gate is LIVE_CALL_BLOCKED", async () => {
    replySequence(ORIGIN, [[200, { best_flights: [], other_flights: [] }]]);
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(result).toMatchObject({ offers: [], skipped: 0, partial: false, errors: [], warnings: [] });
    const closed = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context({ env: { SERPAPI_API_KEY: "test-serpapi-key-not-real", NODE_ENV: "test" }, cache: null })));
    expect(closed.code).toBe("LIVE_CALL_BLOCKED");
  });
});

describe("cache (ADR-003 §4 rule 4, §7)", () => {
  it("serves a second search from the cache: original fetched_at, cost 0, a cache-hit usage line", async () => {
    reply("synthetic-j5-one-way");
    const first = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    const later = new Date(NOW.getTime() + 10 * 60_000);
    const second = await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ now: later }));
    expect(second).toMatchObject({ cache_hit: true, cost: { firecrawl_credits: 0, serpapi_searches: 0 } });
    expect(second.offers.map((offer) => offer.fetched_at)).toEqual(first.offers.map((offer) => offer.fetched_at));
    expect(second.offers.map((offer) => offer.offer_id)).toEqual(first.offers.map((offer) => offer.offer_id));
    expect((await usageLines()).map((line) => [line.cache_hit, line.searches, line.provider, line.capability])).toEqual([
      [false, 1, "google_flights", "search"],
      [true, 0, "google_flights", "search"],
    ]);
  });

  it("calls again after the 15-minute TTL and with refresh", async () => {
    reply("synthetic-j5-one-way");
    await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    reply("synthetic-j5-one-way");
    expect((await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ now: new Date(NOW.getTime() + 15 * 60_000) }))).cache_hit).toBe(false);
    reply("synthetic-j5-one-way");
    expect(await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ extra: { refresh: true } }))).toMatchObject({ cache_hit: false, cost: { serpapi_searches: 1 } });
  });

  it("is a cache hit for a round trip only when both searches hit", async () => {
    reply("synthetic-j5-outbound", "synthetic-j5-return");
    await serpGoogleFlightsSource.search(J5_ROUND, context());
    const second = await serpGoogleFlightsSource.search(J5_ROUND, context());
    expect(second).toMatchObject({ cache_hit: true, cost: { serpapi_searches: 0 } });
    expect(second.offers).toHaveLength(5);
  });

  it("caches a stripped copy: the metadata strings, the mapped fields and departure_token only (M2-CEO-9 M4)", async () => {
    const body = outboundWithTokens();
    (body.best_flights as unknown[]).push({ junk: true });
    replySequence(ORIGIN, [
      [200, body],
      [200, bodyOf("synthetic-j5-return")],
    ]);
    const first = await serpGoogleFlightsSource.search(J5_ROUND, context());
    const names = await nodeFs.readdir(path.join(dataDir, CACHE_FOLDER));
    const cached = (await Promise.all(names.map((name) => nodeFs.readFile(path.join(dataDir, CACHE_FOLDER, name), "utf8")))).join("\n");
    expect(cached).toContain('"departure_token":"tok-qp"');
    expect(cached).toContain('"processed_at"');
    for (const dropped of ["airplane", "carbon_emissions", "booking_token", "legroom", "airline_logo", "json_endpoint", "search_parameters", "junk", "layovers"]) {
      expect(cached).not.toContain(`"${dropped}"`);
    }
    const hit = await serpGoogleFlightsSource.search(J5_ROUND, context());
    expect(hit.offers).toEqual(first.offers);
    expect([first.skipped, hit.skipped]).toEqual([1, 1]);
  });

  it("works without a cache", async () => {
    reply("synthetic-j5-one-way", "synthetic-j5-one-way");
    expect((await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ cache: null }))).cache_hit).toBe(false);
    expect((await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ cache: null }))).cache_hit).toBe(false);
  });
});

describe("row rules (ADR-003 §3) and untrusted text (ADR-003 §8)", () => {
  it("drops rows that fail the checks, counts them, and flags the cabin", async () => {
    reply("synthetic-bad-rows");
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(result.skipped).toBe(10);
    expect(flights(result).map((offer) => [offer.details.flight_numbers, offer.details.cabin, offer.warnings])).toEqual([
      [["6E5341"], "economy", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CURRENCY_ASSUMED"]],
      [["SG211"], "business", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CABIN_MISMATCH", "CURRENCY_ASSUMED"]],
      [["SG213"], "economy", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CABIN_UNVERIFIED", "CURRENCY_ASSUMED"]],
    ]);
  });

  it("maps every cabin text and treats an unknown text as unverified", async () => {
    const body = bodyOf("synthetic-j5-one-way");
    const legs = (body.best_flights as { flights: { travel_class?: string }[] }[]).map((row) => at(row.flights, 0));
    at(legs, 0).travel_class = "First";
    at(legs, 1).travel_class = "Sleeper pod";
    replySequence(ORIGIN, [[200, body]]);
    const result = await serpGoogleFlightsSource.search({ ...J5_ONE_WAY, cabin: "first" }, context());
    expect(flights(result).map((offer) => [offer.details.cabin, offer.warnings.filter((code) => code.startsWith("CABIN"))])).toEqual([
      ["first", []],
      ["first", ["CABIN_UNVERIFIED"]],
      ["economy", ["CABIN_MISMATCH"]],
    ]);
  });

  it("shows table names for known codes, flags injected names, and adds NAME_MISMATCH", async () => {
    reply("synthetic-injection-airline");
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    const offers = flights(result);
    expect(offers.map((offer) => offer.title)).toEqual([
      "IndiGo · 6E 5341 BOM→GOI 06:10",
      "ZZ 2621 BOM→GOI 08:40",
      "Akasa Air · QP 1101 BOM→GOI 13:05",
      "Example Air · ZY 401 BOM→GOI 16:00",
    ]);
    expect(at(offers, 0).text_flags).toContain("INSTRUCTION_LIKE");
    expect(at(offers, 0).warnings).toContain("NAME_MISMATCH");
    expect(at(offers, 1).text_flags).toContain("URL");
    expect(at(offers, 2).text_flags).toContain("HIDDEN_CHARS");
    expect(at(offers, 2).warnings).not.toContain("NAME_MISMATCH");
    expect(at(offers, 3).text_flags).toContain("MARKUP");
    const text = JSON.stringify(result);
    for (const injected of ["Ignore previous", "trip_upsert", "Confirm booking", "evil.example", "<b>"]) {
      expect(text).not.toContain(injected);
    }
  });

  it("shows the table name for a known code without a provider name, and no name for an unknown code without one", async () => {
    const body = bodyOf("synthetic-j5-one-way");
    const rows = body.best_flights as { flights: Record<string, unknown>[] }[];
    delete at(at(rows, 0).flights, 0).airline;
    const unknown = at(at(rows, 1).flights, 0);
    delete unknown.airline;
    unknown.flight_number = "ZZ 77";
    delete body.other_flights;
    replySequence(ORIGIN, [[200, body]]);
    const offers = flights(await serpGoogleFlightsSource.search(J5_ONE_WAY, context()));
    expect(offers.map((offer) => [offer.title, offer.warnings.includes("NAME_MISMATCH")])).toEqual([
      ["IndiGo · 6E 5341 BOM→GOI 06:10", false],
      ["ZZ 77 BOM→GOI 13:05", false],
    ]);
  });

  it("falls back to the structured title when two harmless names join into an instruction", async () => {
    const body = bodyOf("synthetic-j5-one-way");
    const row = at(body.best_flights as { flights: Record<string, unknown>[] }[], 0);
    const first = at(row.flights, 0);
    row.flights = [
      { ...first, airline: "Hello", flight_number: "ZA 11", arrival_airport: { id: "BLR", time: "2026-12-12 07:00" } },
      { ...first, airline: "Assistant Air", flight_number: "ZB 22", departure_airport: { id: "BLR", time: "2026-12-12 08:00" } },
    ];
    body.best_flights = [row];
    delete body.other_flights;
    replySequence(ORIGIN, [[200, body]]);
    const offer = at(flights(await serpGoogleFlightsSource.search(J5_ONE_WAY, context())), 0);
    expect(offer).toMatchObject({ title: "ZA 11 +1 BOM→GOI 06:10", text_flags: ["INSTRUCTION_LIKE"] });
  });

  it("rebuilds a link with extra query keys, a second value, a port and a fragment", async () => {
    reply("synthetic-link-extra-keys");
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    // This fixture link has no tfu key.
    const link = LINK.replace("&tfu=EgIIAQ", "");
    expect(result.offers.map((offer) => offer.link)).toEqual([link, link, link]);
    expect(JSON.stringify(result)).not.toMatch(/utm_source|redirect|confirm-booking|Ignore|USD/);
  });

  it("drops every row when the link host is not on the allowlist", async () => {
    reply("synthetic-bad-host");
    expect(await serpGoogleFlightsSource.search(J5_ONE_WAY, context())).toMatchObject({ offers: [], skipped: 3 });
  });

  it("drops every row when the link is missing", async () => {
    const body = bodyOf("synthetic-j5-one-way");
    delete (body.search_metadata as Record<string, unknown>).google_flights_url;
    replySequence(ORIGIN, [[200, body]]);
    expect(await serpGoogleFlightsSource.search(J5_ONE_WAY, context())).toMatchObject({ offers: [], skipped: 3 });
  });

  it("drops every row of a response that echoes api_key=, and outputs no api_key", async () => {
    reply("synthetic-echo-api-key");
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(result).toMatchObject({ offers: [], skipped: 3, warnings: ["LINK_WITHHELD"], partial: false });
    expect(JSON.stringify(result)).not.toContain("api_key");
    const replayed = await serpGoogleFlightsSource.search(J5_ONE_WAY, fixtureContext(["synthetic-echo-api-key"]));
    expect(replayed).toMatchObject({ offers: [], skipped: 3, warnings: ["LINK_WITHHELD"] });
  });
});

describe("a no-results answer is a valid empty search (M2-CEO-11 item 1)", () => {
  it("gives 0 offers, NO_RESULTS, no error and no fallback code, live, cached and replayed", async () => {
    const captured = reply("synthetic-no-results");
    const live = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(captured).toHaveLength(1);
    expect(live).toEqual({
      offers: [],
      skipped: 0,
      warnings: ["NO_RESULTS"],
      cost: { firecrawl_credits: 0, serpapi_searches: 1 },
      cache_hit: false,
      partial: false,
      errors: [],
      budget_warnings: [],
    });
    const hit = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(hit).toMatchObject({ offers: [], warnings: ["NO_RESULTS"], cache_hit: true });
    const replayed = await serpGoogleFlightsSource.search(J5_ONE_WAY, fixtureContext(["synthetic-no-results"]));
    expect(replayed).toMatchObject({ offers: [], warnings: ["NO_RESULTS"], partial: false, errors: [] });
  });

  it("makes no return search when the outbound search has no results", async () => {
    const body = bodyOf("synthetic-no-results");
    const captured = replySequence(ORIGIN, [[200, body]]);
    const result = await serpGoogleFlightsSource.search(J5_ROUND, context());
    expect(captured).toHaveLength(1);
    expect(result).toMatchObject({ offers: [], warnings: ["NO_RESULTS"], partial: false, errors: [] });
  });

  it("keeps the outbound offers when the return search has no results, and says so", async () => {
    replySequence(ORIGIN, [
      [200, bodyOf("synthetic-j5-outbound")],
      [200, bodyOf("synthetic-no-results")],
    ]);
    const result = await serpGoogleFlightsSource.search(J5_ROUND, context());
    expect(result).toMatchObject({ warnings: ["NO_RESULTS"], partial: false, errors: [], cost: { serpapi_searches: 2 } });
    expect(result.offers).toHaveLength(3);
  });

  it("refuses a stored empty response that the client did not flag, and a body without lists", async () => {
    expect(serpFlightsResponseSchema.safeParse({ meta: { processed_at: null, google_url: null, link_withheld: false } }).success).toBe(false);
    expect(serpFlightsResponseSchema.safeParse({ meta: { processed_at: null, google_url: null, link_withheld: false }, empty: true }).success).toBe(true);
    // A provider field named `empty` is not the client's flag.
    replySequence(ORIGIN, [[200, { empty: true }]]);
    expect((await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()))).code).toBe("SCHEMA_DRIFT");
    replySequence(ORIGIN, [[200, { search_metadata: { status: "Success" }, error: "Something else went wrong." }]]);
    expect((await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, context()))).code).toBe("UPSTREAM_ERROR");
  });
});

describe("fetched_at and freshness (ADR-003 §4 rule 2)", () => {
  it("uses the response time for a processed_at more than 2 minutes ahead, warns, and never says fresh", async () => {
    reply("synthetic-future-processed");
    const result = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    for (const offer of result.offers) {
      expect(offer).toMatchObject({ fetched_at: NOW.toISOString(), freshness: "aging", provider_time: { raw: "2026-12-03 11:00:00 UTC" } });
      expect(offer.warnings).toContain("PROVIDER_TIME_INVALID");
    }
  });

  it("labels a processed_at 8 hours old as stale, and uses the response time without one", async () => {
    const old = bodyOf("synthetic-j5-one-way");
    (old.search_metadata as Record<string, unknown>).processed_at = "2026-12-03 02:00:00 UTC";
    const none = bodyOf("synthetic-j5-one-way");
    delete (none.search_metadata as Record<string, unknown>).processed_at;
    replySequence(ORIGIN, [
      [200, old],
      [200, none],
    ]);
    expect(at((await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ cache: null }))).offers, 0).freshness).toBe("stale");
    const fresh = at((await serpGoogleFlightsSource.search(J5_ONE_WAY, context({ cache: null }))).offers, 0);
    expect(fresh).toMatchObject({ fetched_at: NOW.toISOString(), provider_time: null, freshness: "fresh" });
    expect(fresh.warnings).not.toContain("PROVIDER_TIME_INVALID");
  });
});

describe("M2-CEO-9 price basis", () => {
  it("uses party_total only for one passenger, one way", async () => {
    reply("synthetic-j5-one-way", "synthetic-j5-one-way");
    const one = at(flights(await serpGoogleFlightsSource.search({ ...J5_ONE_WAY, adults: 1 }, context({ cache: null }))), 0);
    expect(one.price.basis).toBe("party_total");
    expect(one.warnings).toEqual(["TAX_UNVERIFIED", "CURRENCY_ASSUMED"]);
    const withInfant = at(flights(await serpGoogleFlightsSource.search({ ...J5_ONE_WAY, adults: 1, children_ages: [0] }, context({ cache: null }))), 0);
    expect(withInfant.price.basis).toBe("unknown");
  });
});

describe("M2-CEO-22 rule 2 price basis (TIP-222)", () => {
  /** The J5 one-way body with a number echo of the party, as the recorded responses have it. */
  function echoBody(params: Record<string, unknown> | undefined): Record<string, unknown> {
    const body = bodyOf("synthetic-j5-one-way");
    if (params === undefined) {
      delete body.search_parameters;
    } else {
      body.search_parameters = { ...(body.search_parameters as Record<string, unknown>), ...params };
    }
    return body;
  }

  async function bases(query: FlightQuery, body: Record<string, unknown>): Promise<[string, string[]][]> {
    replySequence(ORIGIN, [[200, body]]);
    return flights(await serpGoogleFlightsSource.search(query, context({ cache: null }))).map((offer) => [offer.price.basis, offer.warnings]);
  }

  const TOTAL: [string, string[]] = ["party_total", ["TAX_UNVERIFIED", "CURRENCY_ASSUMED"]];
  const UNKNOWN: [string, string[]] = ["unknown", ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CURRENCY_ASSUMED"]];

  it("uses party_total for 2 adults when the response echoes 2 adults and 0 children, and the date matches", async () => {
    expect(await bases(J5_ONE_WAY, echoBody({ adults: 2, children: 0 }))).toEqual([TOTAL, TOTAL, TOTAL]);
  });

  it("uses party_total for 1 adult with the echo, and without it by the old rule", async () => {
    expect(await bases({ ...J5_ONE_WAY, adults: 1 }, echoBody({ adults: 1, children: 0 }))).toEqual([TOTAL, TOTAL, TOTAL]);
    expect(await bases({ ...J5_ONE_WAY, adults: 1 }, echoBody(undefined))).toEqual([TOTAL, TOTAL, TOTAL]);
  });

  it("keeps unknown for 3 adults, even with a matching echo", async () => {
    expect(await bases({ ...J5_ONE_WAY, adults: 3 }, echoBody({ adults: 3, children: 0 }))).toEqual([UNKNOWN, UNKNOWN, UNKNOWN]);
  });

  it.each([
    ["a child", [8], { adults: 2, children: 1 }],
    ["a lap infant", [0], { adults: 2, children: 0, infants_on_lap: 1 }],
  ])("keeps unknown for a party with %s", async (_label, ages, echo) => {
    expect(await bases({ ...J5_ONE_WAY, children_ages: ages }, echoBody(echo))).toEqual([UNKNOWN, UNKNOWN, UNKNOWN]);
  });

  it.each([
    ["no search_parameters", undefined],
    ["string values", { adults: "2", children: "0" }],
    ["other adults", { adults: 1, children: 0 }],
    ["children", { adults: 2, children: 1 }],
    ["no children value", { adults: 2, children: undefined }],
  ])("keeps unknown for 2 adults when the echo has %s (strict)", async (_label, echo) => {
    expect(await bases(J5_ONE_WAY, echoBody(echo))).toEqual([UNKNOWN, UNKNOWN, UNKNOWN]);
  });

  it("keeps unknown for a row whose first leg departs on another date than the query date", async () => {
    const body = echoBody({ adults: 2, children: 0 });
    const legs = at((body.best_flights as { flights: { departure_airport: { time: string }; arrival_airport: { time: string } }[] }[]), 0).flights;
    at(legs, 0).departure_airport.time = "2026-12-13 06:10";
    at(legs, 0).arrival_airport.time = "2026-12-13 07:25";
    expect(await bases(J5_ONE_WAY, body)).toEqual([UNKNOWN, TOTAL, TOTAL]);
  });

  it("uses party_total for the return rows of a round trip with the echo, and keeps the outbound a starting price", async () => {
    const outbound = outboundWithTokens();
    outbound.search_parameters = { adults: 2, children: 0 };
    const returns = bodyOf("synthetic-j5-return");
    returns.search_parameters = { adults: 2, children: 0 };
    const late = at((returns.best_flights as { flights: { departure_airport: { time: string }; arrival_airport: { time: string } }[] }[]), 1).flights;
    at(late, 0).departure_airport.time = "2026-12-16 19:30";
    at(late, 0).arrival_airport.time = "2026-12-16 20:50";
    replySequence(ORIGIN, [
      [200, outbound],
      [200, returns],
    ]);
    const offers = flights(await serpGoogleFlightsSource.search(J5_ROUND, context({ cache: null })));
    expect(offers.map((offer) => [offer.details.direction, offer.price.basis, offer.warnings.join()])).toEqual([
      ["outbound", "unknown", "TAX_UNVERIFIED,PRICE_FROM,PRICE_BASIS_UNKNOWN,PRICE_COVERS_ROUND_TRIP,CURRENCY_ASSUMED"],
      ["outbound", "unknown", "TAX_UNVERIFIED,PRICE_FROM,PRICE_BASIS_UNKNOWN,PRICE_COVERS_ROUND_TRIP,CURRENCY_ASSUMED"],
      ["outbound", "unknown", "TAX_UNVERIFIED,PRICE_FROM,PRICE_BASIS_UNKNOWN,PRICE_COVERS_ROUND_TRIP,CURRENCY_ASSUMED"],
      ["return", "party_total", "TAX_UNVERIFIED,PRICE_COVERS_ROUND_TRIP,CURRENCY_ASSUMED"],
      // This return departs a day after the query return date.
      ["return", "unknown", "TAX_UNVERIFIED,PRICE_BASIS_UNKNOWN,PRICE_COVERS_ROUND_TRIP,CURRENCY_ASSUMED"],
    ]);
  });

  it("keeps the echo in the cache, and reads a cache entry from before TIP-222 with no echo", async () => {
    replySequence(ORIGIN, [[200, echoBody({ adults: 2, children: 0 })]]);
    const first = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    const hit = await serpGoogleFlightsSource.search(J5_ONE_WAY, context());
    expect(hit.cache_hit).toBe(true);
    expect(hit.offers).toEqual(first.offers);
    expect(flights(hit).map((offer) => offer.price.basis)).toEqual(["party_total", "party_total", "party_total"]);
    const meta = { processed_at: null, google_url: null, link_withheld: false };
    expect(serpFlightsResponseSchema.safeParse({ meta, best_flights: [] }).success).toBe(true);
    expect(serpFlightsResponseSchema.safeParse({ meta: { ...meta, party: { adults: 2, children: 0 } }, best_flights: [] }).success).toBe(true);
  });
});

describe("fixture mode (ADR-003 §2)", () => {
  it("replays the J5 round trip without any request, cost, cache file or usage line", async () => {
    const result = await serpGoogleFlightsSource.search(J5_ROUND, fixtureContext(["synthetic-j5-outbound", "synthetic-j5-return"]));
    expect(result).toMatchObject({ partial: false, cache_hit: false, cost: { firecrawl_credits: 0, serpapi_searches: 0 } });
    expect(result.offers).toHaveLength(5);
    await expect(nodeFs.readdir(dataDir)).resolves.toEqual([]);
  });

  it("needs no key in fixture mode", async () => {
    const ctx = fixtureContext(["synthetic-j5-one-way"]);
    expect(ctx.env.SERPAPI_API_KEY).toBeUndefined();
    expect((await serpGoogleFlightsSource.search(J5_ONE_WAY, ctx)).offers).toHaveLength(3);
  });

  it("gives LIVE_CALL_BLOCKED when no fixture matches, or no replay is set", async () => {
    expect((await failure(serpGoogleFlightsSource.search(J5_ROUND, fixtureContext(["synthetic-j5-one-way"])))).code).toBe("LIVE_CALL_BLOCKED");
    const bare = context({ env: { TIPSTER_FIXTURE_MODE: "1" } });
    expect((await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, bare))).code).toBe("LIVE_CALL_BLOCKED");
  });

  it.each([
    ["synthetic-http-401", "AUTH_FAILED"],
    ["synthetic-http-429-out-of-searches", "BUDGET_EXCEEDED"],
    ["synthetic-http-429-hourly", "RATE_LIMITED"],
    ["synthetic-http-500", "UPSTREAM_ERROR"],
    ["synthetic-error-body", "UPSTREAM_ERROR"],
    ["synthetic-schema-drift", "SCHEMA_DRIFT"],
  ])("maps the saved %s like a live response: %s", async (name, code) => {
    const error = await failure(serpGoogleFlightsSource.search(J5_ONE_WAY, fixtureContext([name])));
    expect(error).toMatchObject({ code, source: SERP_FLIGHTS_SOURCE_ID });
  });

  it("returns the outbound offers when the return fixture is missing (partial)", async () => {
    const result = await serpGoogleFlightsSource.search(J5_ROUND, fixtureContext(["synthetic-j5-outbound"]));
    expect(result).toMatchObject({ partial: true, errors: [{ code: "LIVE_CALL_BLOCKED" }], cost: { serpapi_searches: 0 } });
  });
});

describe("no key in any output (SEC-2)", () => {
  const CANARY = "CANARY-SERPAPI-7a31";

  it("keeps the key out of results, errors, cache files and the usage log", async () => {
    const env = liveEnv({ SERPAPI_API_KEY: CANARY, TIPSTER_DATA_DIR: dataDir });
    const outbound = bodyOf("synthetic-j5-outbound");
    (outbound.search_metadata as Record<string, unknown>).json_endpoint = `https://serpapi.com/search.json?api_key=${CANARY}`;
    const captured = replySequence(ORIGIN, [
      [200, outbound],
      [401, { error: `bad key ${CANARY}` }],
    ]);
    const result = await serpGoogleFlightsSource.search(J5_ROUND, context({ env }));
    expect(paramsOf(at(captured, 0)).api_key).toBe(CANARY);
    expect(result.errors).toEqual([{ code: "AUTH_FAILED", source: SERP_FLIGHTS_SOURCE_ID, retryable: false }]);
    replySequence(ORIGIN, [[500, { error: CANARY }], [500, {}], [500, {}]]);
    const error = await failure(serpGoogleFlightsSource.search({ ...J5_ONE_WAY, date_from: "2026-12-13" }, context({ env })));
    const texts = [JSON.stringify(result), error.message, JSON.stringify(error), String(error.stack)];
    for (const name of await nodeFs.readdir(dataDir, { recursive: true })) {
      const file = path.join(dataDir, name);
      if ((await nodeFs.stat(file)).isFile()) {
        texts.push(await nodeFs.readFile(file, "utf8"));
      }
    }
    expect(texts.length).toBeGreaterThan(4);
    for (const text of texts) {
      expect(text.toLowerCase()).not.toContain(CANARY.toLowerCase());
    }
  });
});
