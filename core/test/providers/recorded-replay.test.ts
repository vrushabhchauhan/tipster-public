// TIP-221 (M2-CEO-20 rule 9): the accuracy gate. Every fixture of kind "recorded" that the TIP-209
// prices phase wrote replays through its real price source in fixture mode. No test calls the
// network: a replay function gives each source the saved response of its call.
//
// The tests check the mapped offers: the count, INR, the price basis and the tax as M2-CEO-20
// says, links on the allow-list, and no stale offer at the time of the fixture. Where the TIP-210
// spot check (docs/notes/tip-210.md) names a stay or a flight, the mapped amount must equal the
// recorded amount in that table.
//
// The recorded Firecrawl fixtures have no request body (the recorder kept none), so this file
// replays them by provider and capability, and checks that the options of each call equal the
// query that the response echoes. So each call is the call that the recording made.
import * as nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { offerSchema, type FlightOffer, type Offer, type StayOffer } from "../../src/contracts/index.js";
import { BudgetGuard } from "../../src/net/budget/guard.js";
import { UsageLog } from "../../src/net/budget/usage-log.js";
import { ClientError } from "../../src/net/clients/errors.js";
import { firecrawlRetryWait } from "../../src/net/clients/firecrawl.js";
import type { FixtureReplay, FlightQuery, PriceSource, ReplayRequest, SourceContext, SourceResult, StayQuery } from "../../src/prices/source.js";
import { agodaStaySource } from "../../src/providers/firecrawl/agoda-com.js";
import { bookingStaySource } from "../../src/providers/firecrawl/booking-com.js";
import { googleFlightsSource } from "../../src/providers/firecrawl/flights-google-com.js";
import { serpGoogleFlightsSource } from "../../src/providers/serpapi/google-flights.js";
import { serpGoogleHotelsSource } from "../../src/providers/serpapi/google-hotels.js";
import { createSerpApiFixtureReplay } from "../../src/providers/serpapi/replay.js";
import { loadFixture, type Fixture } from "../support/fixtures.js";

const DATE = "2026-12-05";

/** The allowed link host and query keys of each source (ADR-003 §8 rule 5, M2-CEO-20 rule 7). */
const LINK_RULES: Readonly<Record<string, { host: string; keys: readonly string[] }>> = {
  "firecrawl:flights-google-com": { host: "www.google.com", keys: ["tfs", "hl", "gl", "curr"] },
  "firecrawl:booking-com": { host: "www.booking.com", keys: ["checkin", "checkout", "group_adults", "group_children", "no_rooms", "selected_currency", "lang"] },
  "firecrawl:agoda-com": { host: "www.agoda.com", keys: ["checkIn", "checkOut", "los", "adults", "children", "rooms"] },
  "serpapi:google_flights": { host: "www.google.com", keys: ["tfs", "tfu", "hl", "gl", "curr"] },
  "serpapi:google_hotels": { host: "www.google.com", keys: ["q", "hl", "gl"] },
};

const FLIGHT_CAP = "flights-google-com-flights-search-flights";
const BOOKING_CAP = "booking-com-hotels-search";
const AGODA_CAP = "agoda-com-hotels-search";

const R1_FLIGHT: FlightQuery = { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-19", date_to: "2026-12-22", adults: 2 };
const R2_FLIGHT: FlightQuery = { kind: "flight", origin: "bengaluru", destination: "mumbai", date_from: "2026-12-20", adults: 1 };
const R3_FLIGHT: FlightQuery = { kind: "flight", origin: "goa", destination: "bengaluru", date_from: "2026-12-21", adults: 2 };
const R3_FLIGHT_1ADULT: FlightQuery = { ...R3_FLIGHT, adults: 1 };
const R1_STAY: StayQuery = { kind: "stay", destination: "goa", date_from: "2026-12-19", date_to: "2026-12-22", adults: 2, stay_type: "hostel" };
const R2_STAY: StayQuery = { kind: "stay", destination: "mumbai", date_from: "2026-12-20", date_to: "2026-12-21", adults: 1, stay_type: "hotel" };
const R3_STAY: StayQuery = { kind: "stay", destination: "bengaluru", date_from: "2026-12-21", date_to: "2026-12-23", adults: 2 };

let dataDir = "";

beforeEach(async () => {
  dataDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "tipster-recorded-"));
});

afterEach(async () => {
  await nodeFs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

/** A recorded fixture. The test fails when it is not of kind "recorded". */
function recorded(provider: "firecrawl" | "serpapi", capability: string, step: string): Fixture {
  const fixture = loadFixture(provider, capability, `recorded-${DATE}-${step}`);
  expect(fixture.header.kind).toBe("recorded");
  return fixture;
}

/** The provider data inside a Firecrawl wrapper. */
function firecrawlData(fixture: Fixture): Record<string, unknown> {
  const body = fixture.response.body as { data: { alexandria: [{ data: Record<string, unknown> }] } };
  return body.data.alexandria[0].data;
}

/** A fixture-mode context at `now`, with `fixtures` as the replay. */
function context(now: Date, fixtures: FixtureReplay): SourceContext {
  const guard = new BudgetGuard({ usage: new UsageLog(dataDir), now: () => now });
  return {
    env: { TIPSTER_FIXTURE_MODE: "1", TIPSTER_DATA_DIR: dataDir },
    now: () => now,
    guard,
    run: guard.openRun(),
    cache: null,
    planId: "plan_recorded",
    fixtures,
  };
}

/** Lower case for text, so `REGION` (echoed) equals `region` (sent). */
function same(sent: unknown, echoed: unknown): boolean {
  return typeof sent === "string" && typeof echoed === "string" ? sent.toLowerCase() === echoed.toLowerCase() : JSON.stringify(sent) === JSON.stringify(echoed);
}

/**
 * A replay of recorded Firecrawl responses. `pick` gives the response of a call and the query
 * that it echoes. Every option that the source sends must equal the echoed value.
 */
function firecrawlReplay(pick: (request: ReplayRequest) => { response: { status: number; body: unknown }; echoed: Record<string, unknown> } | undefined): {
  replay: FixtureReplay;
  calls: ReplayRequest[];
} {
  const calls: ReplayRequest[] = [];
  const replay: FixtureReplay = (request) => {
    if (request.backend !== "firecrawl") {
      return undefined;
    }
    calls.push(request);
    const found = pick(request);
    if (found === undefined) {
      return undefined;
    }
    for (const [name, value] of Object.entries(request.options)) {
      expect({ name, same: same(value, found.echoed[name]) }).toEqual({ name, same: true });
    }
    return found.response;
  };
  return { replay, calls };
}

/** One recorded Firecrawl response for one provider and capability, checked against its echo. */
function oneFirecrawl(fixture: Fixture, provider: string, capability: string, echoed: Record<string, unknown>) {
  return firecrawlReplay((request) => (request.provider === provider && request.capability === capability ? { response: fixture.response, echoed } : undefined));
}

/** Checks what every recorded offer must hold (M2-CEO-20 rule 9). */
function checkOffers(result: SourceResult, sourceId: string, now: Date): void {
  const rule = LINK_RULES[sourceId];
  expect(rule).toBeDefined();
  for (const offer of result.offers) {
    expect(offerSchema.parse(offer)).toEqual(offer);
    expect(offer.price.currency).toBe("INR");
    expect(`${offer.source.backend}:${offer.source.provider}`).toBe(sourceId);
    // No offer is stale at the fixture's own time. Each is fresh: age 0 to 30 minutes.
    expect(offer.freshness).toBe("fresh");
    expect(Date.parse(offer.fetched_at)).toBeLessThanOrEqual(now.getTime());
    const link = new URL(offer.link);
    expect(link.protocol).toBe("https:");
    expect(link.host).toBe(rule?.host);
    expect(link.hash).toBe("");
    for (const key of link.searchParams.keys()) {
      expect(rule?.keys).toContain(key);
    }
    expect(offer.link).not.toMatch(/utm_|OPAQUE-REMOVED|api_key/u);
    // party_total and PRICE_BASIS_UNKNOWN never come together.
    expect(offer.warnings.includes("PRICE_BASIS_UNKNOWN")).toBe(offer.price.basis !== "party_total");
    expect(offer.warnings.includes("TAX_EXCLUDED")).toBe(!offer.price.tax_included);
  }
}

/** The amount in rupees of each offer, by title. */
function amountsByTitle(offers: readonly Offer[]): Map<string, number> {
  return new Map(offers.map((offer) => [offer.title, offer.price.amount_minor / 100]));
}

describe("recorded Google Flights through Firecrawl (M2-CEO-20 rules 1, 2 and 7)", () => {
  it.each<[string, FlightQuery]>([
    ["r2-flights-flights-google-com", R2_FLIGHT],
    ["r3-flights-flights-google-com", R3_FLIGHT],
    ["r3-flights-1adult-flights-google-com", R3_FLIGHT_1ADULT],
  ])("maps %s: 9 one-way offers, each the party total with TAX_UNVERIFIED", async (step, query) => {
    const fixture = recorded("firecrawl", FLIGHT_CAP, step);
    const data = firecrawlData(fixture);
    expect(data.price_scope).toBe("one_way_total");
    const now = new Date(data.observed_at_ms as number);
    const { replay, calls } = oneFirecrawl(fixture, "flights-google-com", "flights/search_flights", data.query as Record<string, unknown>);
    const result = await googleFlightsSource.search(query, context(now, replay));
    expect(calls).toHaveLength(1);
    // Each response has 10 rows. One row has no price (null), so it is dropped and counted.
    expect(result).toMatchObject({ skipped: 1, partial: false, errors: [], warnings: [], cost: { firecrawl_credits: 0, serpapi_searches: 0 } });
    expect(result.offers).toHaveLength(9);
    checkOffers(result, "firecrawl:flights-google-com", now);
    for (const offer of result.offers as FlightOffer[]) {
      expect(offer.price).toMatchObject({ basis: "party_total", tax_included: true });
      expect(offer.warnings).toEqual(["TAX_UNVERIFIED"]);
      expect(offer.details.direction).toBe("one_way");
    }
  });

  it("matches the spot check: IndiGo at 23:30, Bengaluru to Mumbai, recorded at ₹5,790", async () => {
    const fixture = recorded("firecrawl", FLIGHT_CAP, "r2-flights-flights-google-com");
    const data = firecrawlData(fixture);
    const now = new Date(data.observed_at_ms as number);
    const { replay } = oneFirecrawl(fixture, "flights-google-com", "flights/search_flights", data.query as Record<string, unknown>);
    const offers = (await googleFlightsSource.search(R2_FLIGHT, context(now, replay))).offers as FlightOffer[];
    const indigo = offers.filter((offer) => offer.details.carriers.join() === "6E" && offer.details.depart_local.endsWith("T23:30"));
    expect(indigo).toHaveLength(1);
    expect(indigo[0]?.price.amount_minor).toBe(579_000);
  });

  it("prices 2 adults at 2.00 times 1 adult for the same flights (the r3 party check)", async () => {
    const amounts = async (step: string, query: FlightQuery): Promise<Map<string, number>> => {
      const fixture = recorded("firecrawl", FLIGHT_CAP, step);
      const data = firecrawlData(fixture);
      const { replay } = oneFirecrawl(fixture, "flights-google-com", "flights/search_flights", data.query as Record<string, unknown>);
      const offers = (await googleFlightsSource.search(query, context(new Date(data.observed_at_ms as number), replay))).offers as FlightOffer[];
      return new Map(offers.map((offer) => [`${offer.details.flight_numbers.join("+")}@${offer.details.depart_local}`, offer.price.amount_minor]));
    };
    const two = await amounts("r3-flights-flights-google-com", R3_FLIGHT);
    const one = await amounts("r3-flights-1adult-flights-google-com", R3_FLIGHT_1ADULT);
    const both = [...two.keys()].filter((key) => one.has(key));
    expect(both.length).toBeGreaterThanOrEqual(5);
    for (const key of both) {
      expect(two.get(key)).toBe(2 * (one.get(key) ?? 0));
    }
  });

  it("maps the r1 return list: 10 round-trip totals for the party, with PRICE_COVERS_ROUND_TRIP", async () => {
    const fixture = recorded("firecrawl", FLIGHT_CAP, "r1-flights-flights-google-com");
    const data = firecrawlData(fixture);
    // The recorder kept the last call of the round trip only: the return list (stage `return`).
    expect([data.stage, data.price_scope]).toEqual(["return", "round_trip_total"]);
    const echoed = data.query as Record<string, unknown>;
    const now = new Date(data.observed_at_ms as number);
    // The outbound call is built here from the outbound that the recording chose (the echoed
    // `selected_outbound` row). Its price is not recorded, so no test reads it.
    const chosen = data.selected_outbound as Record<string, unknown>;
    const outbound = {
      success: true,
      data: {
        alexandria: [
          {
            success: true,
            data: {
              flights: [{ ...chosen, price: { amount: 1, currency: "INR" } }],
              search_url: data.search_url,
              observed_at_ms: data.observed_at_ms,
              price_scope: "round_trip_from",
              stage: "outbound",
            },
          },
        ],
      },
    };
    const outboundEcho = Object.fromEntries(Object.entries(echoed).filter(([name]) => name !== "selected_outbound"));
    const { replay, calls } = firecrawlReplay((request) =>
      request.options.selected_outbound === undefined ? { response: { status: 200, body: outbound }, echoed: outboundEcho } : { response: fixture.response, echoed },
    );
    const result = await googleFlightsSource.search(R1_FLIGHT, context(now, replay));
    expect(calls).toHaveLength(2);
    expect(calls[1]?.options.selected_outbound).toEqual(chosen.selection);
    const returns = (result.offers as FlightOffer[]).filter((offer) => offer.details.direction === "return");
    expect(returns).toHaveLength(10);
    checkOffers(result, "firecrawl:flights-google-com", now);
    for (const offer of returns) {
      expect(offer.price).toMatchObject({ basis: "party_total", tax_included: true });
      expect(offer.warnings).toEqual(["TAX_UNVERIFIED", "PRICE_COVERS_ROUND_TRIP"]);
      expect([offer.details.origin, offer.details.destination]).toEqual(["GOI", "BOM"]);
    }
    // The outbound offer is a starting price: it keeps PRICE_FROM and the unknown basis.
    const [first] = (result.offers as FlightOffer[]).filter((offer) => offer.details.direction === "outbound");
    expect(first?.price.basis).toBe("unknown");
    expect(first?.warnings).toContain("PRICE_FROM");
  });

  it("states 5 credits in every answered recorded call (M2-CEO-20 rule 1)", () => {
    for (const [capability, steps] of [
      [FLIGHT_CAP, ["r1-flights-flights-google-com", "r2-flights-flights-google-com", "r3-flights-flights-google-com", "r3-flights-1adult-flights-google-com"]],
      [BOOKING_CAP, ["r1-stay-booking-com", "r2-stay-booking-com", "r3-stay-booking-com"]],
      [AGODA_CAP, ["r1-stay-agoda-com", "r2-stay-agoda-com"]],
    ] as const) {
      for (const step of steps) {
        const body = recorded("firecrawl", capability, step).response.body as { data: { alexandria: [{ creditsCost: number }] } };
        expect(body.data.alexandria[0].creditsCost).toBe(5);
      }
    }
  });
});

describe("recorded Booking.com stays (M2-CEO-20 rule 4)", () => {
  /** The spot check amounts (docs/notes/tip-210.md), in rupees, by stay name. */
  const SPOT_CHECK: Readonly<Record<string, Readonly<Record<string, number>>>> = {
    "r1-stay-booking-com": { "People 's Hostel": 1927.8, "Art Tribe House": 2850.75, "Cosmic Art Base": 3402 },
    "r2-stay-booking-com": { "Shri Laxmi Lodge": 525, "Hotel BKC Fortune": 580.13, "Hotel firdous": 630, "PG Mahira Dormitory": 388.5 },
    "r3-stay-booking-com": { "City walk dormitory": 1138.2, "Greens Residency": 1264.41, "Hi Bengaluru": 1467.9 },
  };

  // Each response has 10 rows, and every row maps. A unit with `occupancy` null makes the unit
  // check unknown, not a dropped row (1 row in r1, 3 in r2, 3 in r3, M2-CEO-21 rule 1).
  it.each<[string, StayQuery, number]>([
    ["r1-stay-booking-com", R1_STAY, 10],
    ["r2-stay-booking-com", R2_STAY, 10],
    ["r3-stay-booking-com", R3_STAY, 10],
  ])("maps %s: every offer is the party total for the stay, with the tax included", async (step, query, count) => {
    const fixture = recorded("firecrawl", BOOKING_CAP, step);
    const data = firecrawlData(fixture);
    const now = new Date(data.observed_at_ms as number);
    const { replay, calls } = oneFirecrawl(fixture, "booking-com", "hotels/search", data);
    const result = await bookingStaySource.search(query, context(now, replay));
    expect(calls).toHaveLength(1);
    expect(result).toMatchObject({ partial: false, errors: [], warnings: [], skipped: 10 - count });
    expect(result.offers).toHaveLength(count);
    checkOffers(result, "firecrawl:booking-com", now);
    for (const offer of result.offers as StayOffer[]) {
      expect(offer.price).toMatchObject({ basis: "party_total", tax_included: true });
      expect(offer.warnings).not.toContain("TAX_UNVERIFIED");
      expect(offer.details).toMatchObject({ check_in: query.date_from, check_out: query.date_to, adults: query.adults, rooms: 1 });
    }
    // The spot check: the mapped amount equals the recorded amount of the table.
    const amounts = amountsByTitle(result.offers);
    for (const [name, rupees] of Object.entries(SPOT_CHECK[step] ?? {})) {
      expect({ name, amount: amounts.get(name) }).toEqual({ name, amount: rupees });
    }
  });
});

describe("recorded Agoda stays (M2-CEO-20 rules 5 and 8)", () => {
  it("maps r1 (2 adults, 3 nights): total_inclusive with the tax included, the basis unknown", async () => {
    const fixture = recorded("firecrawl", AGODA_CAP, "r1-stay-agoda-com");
    const data = firecrawlData(fixture);
    const now = new Date(data.observed_at_ms as number);
    const { replay } = oneFirecrawl(fixture, "agoda-com", "hotels/search", data);
    const result = await agodaStaySource.search(R1_STAY, context(now, replay));
    checkOffers(result, "firecrawl:agoda-com", now);
    // A hostel search keeps the rows of an unknown type (SingleRoom) with STAY_TYPE_UNVERIFIED and
    // drops the rows of a known other type (Hotel) and the sold-out row.
    expect(result.offers).toHaveLength(3);
    expect(result.skipped).toBe(8);
    for (const offer of result.offers as StayOffer[]) {
      expect(offer.price).toMatchObject({ basis: "unknown", tax_included: true });
      expect(offer.warnings).toEqual(["PRICE_BASIS_UNKNOWN", "STAY_TYPE_UNVERIFIED"]);
    }
    expect(amountsByTitle(result.offers).get("The Cansaulim Beach Nest | 5mins drive to Beach | Colva")).toBe(2502.87);
  });

  it("maps r2 (1 adult, 1 night): total_inclusive with the tax included, the party total (M2-CEO-10)", async () => {
    const fixture = recorded("firecrawl", AGODA_CAP, "r2-stay-agoda-com");
    const data = firecrawlData(fixture);
    const now = new Date(data.observed_at_ms as number);
    const { replay } = oneFirecrawl(fixture, "agoda-com", "hotels/search", data);
    const result = await agodaStaySource.search(R2_STAY, context(now, replay));
    checkOffers(result, "firecrawl:agoda-com", now);
    // 11 rows: 3 not available and 1 sold out are dropped.
    expect(result.offers).toHaveLength(7);
    expect(result.skipped).toBe(4);
    for (const offer of result.offers as StayOffer[]) {
      expect(offer.price).toMatchObject({ basis: "party_total", tax_included: true });
      expect(offer.warnings).not.toContain("TAX_UNVERIFIED");
    }
  });

  it("maps the r3 429 to RATE_LIMITED, and its retry_after_seconds of 15 stops the retries", async () => {
    const fixture = recorded("firecrawl", AGODA_CAP, "r3-stay-agoda-com");
    expect(fixture.response.status).toBe(429);
    const { replay } = firecrawlReplay((request) => (request.provider === "agoda-com" ? { response: fixture.response, echoed: request.options } : undefined));
    const error: unknown = await agodaStaySource.search(R3_STAY, context(new Date("2026-12-05T10:31:00.000Z"), replay)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({ code: "RATE_LIMITED", httpStatus: 429 });
    expect(firecrawlRetryWait(429, fixture.response.body, 1_000)).toBeNull();
  });
});

describe("recorded SerpApi searches (M2-CEO-20 rules 3, 6 and 7)", () => {
  const FLIGHTS = "google-flights";
  const HOTELS = "google-hotels";

  /** The time of `processed_at` in a SerpApi fixture. */
  function processedAt(fixture: Fixture): Date {
    const raw = (fixture.response.body as { search_metadata: { processed_at: string } }).search_metadata.processed_at;
    return new Date(raw.replace(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/u, "$1T$2Z"));
  }

  async function run<Q extends FlightQuery | StayQuery>(source: PriceSource<Q>, query: Q, fixtures: Fixture[]): Promise<{ result: SourceResult; now: Date }> {
    const now = new Date(Math.max(...fixtures.map((fixture) => processedAt(fixture).getTime())));
    const result = await source.search(query, context(now, createSerpApiFixtureReplay(fixtures)));
    return { result, now };
  }

  it.each<[string, FlightQuery, number]>([
    // Every row with a price maps: r2 has 32 rows (1 without a price), r3 11 (1 without a price).
    ["r2-flights-serp-google-flights", R2_FLIGHT, 31],
    ["r3-flights-1adult-serp-google-flights", R3_FLIGHT_1ADULT, 11],
    ["r3-flights-serp-google-flights", R3_FLIGHT, 10],
  ])("maps %s: one way, the basis is party_total for 1 or 2 adults with the echo (M2-CEO-22 rule 2)", async (step, query, count) => {
    const fixture = recorded("serpapi", FLIGHTS, step);
    // The response echoes the asked party as numbers, with 0 children.
    expect((fixture.response.body as { search_parameters: unknown }).search_parameters).toMatchObject({ adults: query.adults, children: 0 });
    const { result, now } = await run(serpGoogleFlightsSource, query, [fixture]);
    expect(result).toMatchObject({ partial: false, errors: [] });
    expect(result.offers).toHaveLength(count);
    checkOffers(result, "serpapi:google_flights", now);
    for (const offer of result.offers as FlightOffer[]) {
      expect(offer.price).toMatchObject({ basis: "party_total", tax_included: true });
      expect(offer.details.depart_local.slice(0, 10)).toBe(query.date_from);
      expect(offer.warnings).toContain("TAX_UNVERIFIED");
      expect(offer.warnings).not.toContain("PRICE_BASIS_UNKNOWN");
      // The recorded link keeps tfu (rule 7).
      expect(new URL(offer.link).searchParams.get("tfu")).toBe("EgIIAQ");
    }
  });

  // TIP-222: the recorder report printed 1.25 for this check. The responses give 2.00.
  it("prices 2 adults at 2.00 times 1 adult for each of the 10 shared r3 flights (M2-CEO-22 rule 1)", async () => {
    const amounts = async (step: string, query: FlightQuery): Promise<Map<string, number>> => {
      const { result } = await run(serpGoogleFlightsSource, query, [recorded("serpapi", FLIGHTS, step)]);
      return new Map((result.offers as FlightOffer[]).map((offer) => [offer.details.flight_numbers.join("+"), offer.price.amount_minor]));
    };
    const two = await amounts("r3-flights-serp-google-flights", R3_FLIGHT);
    const one = await amounts("r3-flights-1adult-serp-google-flights", R3_FLIGHT_1ADULT);
    const shared = [...two.keys()].filter((key) => one.has(key));
    expect(shared).toHaveLength(10);
    expect(shared.map((key) => (two.get(key) ?? 0) / (one.get(key) ?? 1))).toEqual(Array.from({ length: 10 }, () => 2));
  });

  it("keeps unknown for the r3 2-adult search when the echo is missing or names another party (strict echo)", async () => {
    const base = recorded("serpapi", FLIGHTS, "r3-flights-serp-google-flights");
    for (const params of [undefined, { adults: 1, children: 0 }, { adults: 2, children: 1 }, { adults: "2", children: "0" }]) {
      const fixture = structuredClone(base);
      const body = fixture.response.body as Record<string, unknown>;
      body.search_parameters = params === undefined ? undefined : { ...(body.search_parameters as Record<string, unknown>), ...params };
      const { result } = await run(serpGoogleFlightsSource, R3_FLIGHT, [fixture]);
      expect(result.offers).toHaveLength(10);
      expect(result.offers.every((offer) => offer.price.basis === "unknown" && offer.warnings.includes("PRICE_BASIS_UNKNOWN"))).toBe(true);
    }
  });

  it("maps the r1 round trip: outbound offers stay unknown, return offers are party_total (M2-CEO-22 rule 2)", async () => {
    const fixtures = [recorded("serpapi", FLIGHTS, "r1-flights-serp-google-flights-outbound"), recorded("serpapi", FLIGHTS, "r1-flights-serp-google-flights-return")];
    const { result, now } = await run(serpGoogleFlightsSource, R1_FLIGHT, fixtures);
    expect(result).toMatchObject({ partial: false, errors: [] });
    checkOffers(result, "serpapi:google_flights", now);
    const offers = result.offers as FlightOffer[];
    const outbound = offers.filter((offer) => offer.details.direction === "outbound");
    const returns = offers.filter((offer) => offer.details.direction === "return");
    expect(outbound).toHaveLength(17);
    expect(returns).toHaveLength(14);
    for (const offer of outbound) {
      expect(offer.price.basis).toBe("unknown");
      expect(offer.warnings).toEqual(expect.arrayContaining(["PRICE_FROM", "PRICE_BASIS_UNKNOWN", "PRICE_COVERS_ROUND_TRIP"]));
    }
    for (const offer of returns) {
      expect(offer.price.basis).toBe("party_total");
      expect(offer.details.depart_local.slice(0, 10)).toBe(R1_FLIGHT.date_to);
      expect(offer.warnings).toContain("PRICE_COVERS_ROUND_TRIP");
      expect(offer.warnings).not.toContain("PRICE_BASIS_UNKNOWN");
    }
  });

  it("gives the same r1 return totals as the recorded Firecrawl round_trip_total for the same flights", async () => {
    const fixtures = [recorded("serpapi", FLIGHTS, "r1-flights-serp-google-flights-outbound"), recorded("serpapi", FLIGHTS, "r1-flights-serp-google-flights-return")];
    const { result } = await run(serpGoogleFlightsSource, R1_FLIGHT, fixtures);
    const serp = new Map((result.offers as FlightOffer[]).filter((offer) => offer.details.direction === "return").map((offer) => [offer.details.flight_numbers.join("+"), offer.price.amount_minor]));
    const fire = firecrawlData(recorded("firecrawl", FLIGHT_CAP, "r1-flights-flights-google-com"));
    expect(fire.price_scope).toBe("round_trip_total");
    const rows = fire.flights as { segments: { airline: string; flight_number: string }[]; price: { amount: number } }[];
    const pairs = rows.flatMap((row) => {
      const amount = serp.get(row.segments.map((segment) => `${segment.airline}${segment.flight_number}`).join("+"));
      return amount === undefined ? [] : [[amount, Math.round(row.price.amount * 100)]];
    });
    expect(pairs.length).toBe(10);
    expect(pairs.every(([serpAmount, fireAmount]) => serpAmount === fireAmount)).toBe(true);
  });

  it("maps r1 hotels: a valid empty search with NO_RESULTS", async () => {
    const { result } = await run(serpGoogleHotelsSource, R1_STAY, [recorded("serpapi", HOTELS, "r1-stay-serp-google-hotels")]);
    expect(result).toMatchObject({ offers: [], partial: false, errors: [], warnings: ["NO_RESULTS"] });
  });

  // M2-CEO-11: party_total only for 1 guest in 1 room whose total is nights × the per-night
  // amount, never for 2 adults. In r2 (1 adult, 1 night), 17 of 18 offers meet it.
  it.each<[string, StayQuery, number, number]>([
    ["r2-stay-serp-google-hotels", R2_STAY, 18, 17],
    ["r3-stay-serp-google-hotels", R3_STAY, 18, 0],
  ])("maps %s with the M2-CEO-11 basis rules (rule 6) and the q, hl, gl link (rule 7)", async (step, query, count, totals) => {
    const { result, now } = await run(serpGoogleHotelsSource, query, [recorded("serpapi", HOTELS, step)]);
    expect(result).toMatchObject({ partial: false, errors: [], skipped: 0 });
    expect(result.offers).toHaveLength(count);
    expect(result.offers.filter((offer) => offer.price.basis === "party_total")).toHaveLength(totals);
    checkOffers(result, "serpapi:google_hotels", now);
    for (const offer of result.offers as StayOffer[]) {
      expect([...new URL(offer.link).searchParams.keys()]).toEqual(["hl", "gl", "q"]);
      expect(offer.warnings).toEqual(expect.arrayContaining(["LINK_NO_DATES", "CURRENCY_ASSUMED"]));
    }
  });
});
