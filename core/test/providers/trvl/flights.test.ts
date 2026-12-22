// TIP-211: contract tests of the trvl flight source (ADR-003 §2, §3, §6, §8 and §11). Offline:
// an injected runner answers every call with a synthetic fixture. No test starts trvl.
import { describe, expect, it } from "vitest";
import { offerSchema, type FlightOffer } from "../../../src/contracts/index.js";
import type { FlightQuery, SourceResult } from "../../../src/prices/source.js";
import { TRVL_FIXED_ENV, TRVL_MAX_BYTES, TRVL_TIMEOUT_MS } from "../../../src/providers/trvl/common.js";
import { TRVL_FLIGHTS_SOURCE_ID, createTrvlFlightsSource, flightLink, trvlFlightsSource } from "../../../src/providers/trvl/flights.js";
import { TEST_KEYS } from "../../net/support.js";
import { loadTrvlFixture } from "../../support/fixtures.js";
import { at, context, exitWith, fakeRunner, outcomeOf, stdoutOf, trvlEnv, trvlFailure } from "./support.js";

const J5_ONE_WAY: FlightQuery = { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const J5_ROUND: FlightQuery = { ...J5_ONE_WAY, date_to: "2026-12-15" };
const DOCS: FlightQuery = { kind: "flight", origin: "HEL", destination: "BCN", date_from: "2027-07-01", adults: 1, currency: "EUR" };

function flights(result: SourceResult): FlightOffer[] {
  return result.offers as FlightOffer[];
}

/** One J5 outbound row in the trvl shape, with `patch` applied. */
function j5Row(patch: Record<string, unknown> = {}): Record<string, unknown> {
  const rows = stdoutOf("flights", "synthetic-j5-outbound").flights as Record<string, unknown>[];
  return { ...at(rows, 0), ...patch };
}

function leg(from: string, to: string, depart: string, arrive: string, number: string): Record<string, unknown> {
  return { departure_airport: { code: from }, arrival_airport: { code: to }, departure_time: depart, arrival_time: arrive, flight_number: number };
}

describe("source facts", () => {
  it("names the source id, the backend and the label", () => {
    expect(trvlFlightsSource).toMatchObject({ id: "trvl:flights", kind: "flight", backend: "trvl", label: "trvl" });
  });

  it("is configured only when the trvl setting is exactly true (off by default)", () => {
    expect(trvlFlightsSource.configured({})).toBe(false);
    expect(trvlFlightsSource.configured({ TIPSTER_TRVL_ENABLED: "false" })).toBe(false);
    expect(trvlFlightsSource.configured({ TIPSTER_TRVL_ENABLED: "TRUE" })).toBe(false);
    expect(trvlFlightsSource.configured({ TIPSTER_TRVL_ENABLED: "1" })).toBe(false);
    expect(trvlFlightsSource.configured({ TIPSTER_TRVL_ENABLED: "true" })).toBe(true);
  });

  it("costs no credits and no searches", () => {
    expect(trvlFlightsSource.estimate(J5_ROUND)).toEqual({ firecrawl_credits: 0, serpapi_searches: 0 });
  });
});

describe("gate (G1-3, plan threat T11)", () => {
  it("is off by default: AUTH_MISSING (DISABLED), and no process starts", async () => {
    const deps = fakeRunner([]);
    const env = trvlEnv({ TIPSTER_TRVL_ENABLED: undefined });
    await trvlFailure(createTrvlFlightsSource(deps).search(J5_ONE_WAY, context(env)), "AUTH_MISSING", "DISABLED");
    expect(deps.calls).toEqual([]);
  });

  it.each([
    ["no live switch", { TIPSTER_ALLOW_LIVE: undefined }],
    ["NODE_ENV test", { NODE_ENV: "test" }],
    ["fixture mode", { TIPSTER_FIXTURE_MODE: "1" }],
  ])("is blocked with %s: LIVE_CALL_BLOCKED, and no process starts", async (_label, extra) => {
    const deps = fakeRunner([]);
    await trvlFailure(createTrvlFlightsSource(deps).search(J5_ONE_WAY, context(trvlEnv(extra))), "LIVE_CALL_BLOCKED", "LIVE_BLOCKED");
    expect(deps.calls).toEqual([]);
  });

  it("runs with the setting on and the Live prices setting on", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-j5-outbound")]);
    const env = trvlEnv({ TIPSTER_ALLOW_LIVE: undefined, TIPSTER_LIVE_PRICES: "true" });
    const result = await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context(env));
    expect(deps.calls).toHaveLength(1);
    expect(result.offers).toHaveLength(3);
  });
});

describe("the trvl call", () => {
  it("passes the fixed argument list of the fixture, the time limit and the size limit", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-j5-outbound")]);
    await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context());
    const call = at(deps.calls, 0);
    expect(call.args).toEqual(loadTrvlFixture("flights", "synthetic-j5-outbound").request.args);
    expect(call.timeoutMs).toBe(30_000);
    expect(call.maxBytes).toBe(TRVL_MAX_BYTES);
    expect(TRVL_TIMEOUT_MS).toBe(30_000);
  });

  it("turns telemetry and browser access off, passes PATH and HOME, and passes no Tipster key", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-j5-outbound")]);
    await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context(trvlEnv({ TMP: "" })));
    const { env } = at(deps.calls, 0);
    expect(env).toEqual({ PATH: "/usr/local/bin", HOME: "/home/tester", ...TRVL_FIXED_ENV });
    expect(env).toMatchObject({ TRVL_NO_TELEMETRY: "1", NO_TELEMETRY: "1", DO_NOT_TRACK: "1", TRVL_NO_BROWSER_COOKIES: "1", TRVL_NO_TIER2_CDP: "1" });
    for (const value of Object.values(TEST_KEYS)) {
      expect(Object.values(env)).not.toContain(value);
    }
    expect(Object.keys(env)).not.toContain("TIPSTER_TRVL_ENABLED");
  });

  it("asks for the cabin and the currency of the query", async () => {
    const deps = fakeRunner([exitWith({ success: true, flights: [] })]);
    await createTrvlFlightsSource(deps).search({ ...J5_ONE_WAY, cabin: "business", currency: "USD", origin: "BOM", destination: "GOI" }, context());
    expect(at(deps.calls, 0).args).toEqual(["flights", "BOM", "GOI", "2026-12-12", "--format", "json", "--adults", "2", "--cabin", "business", "--currency", "USD", "--sort", "cheapest"]);
  });
});

describe("mapping (ADR-003 §3 and §11)", () => {
  it("maps the docs example field by field", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-docs-hel-bcn")]);
    const result = await createTrvlFlightsSource(deps).search(DOCS, context());
    expect(result).toMatchObject({ skipped: 0, warnings: [], cost: { firecrawl_credits: 0, serpapi_searches: 0 }, cache_hit: false, partial: false, errors: [], budget_warnings: [] });
    const offer = at(flights(result), 0);
    expect(offerSchema.safeParse(offer).success).toBe(true);
    expect(offer).toMatchObject({
      kind: "flight",
      title: "Norwegian · D8 2900 HEL→BCN 06:10",
      price: { amount_minor: 11300, currency: "EUR", basis: "unknown", tax_included: true, raw_amount: 113 },
      source: { backend: "trvl", provider: "flights", label: "trvl" },
      fetched_at: "2026-12-04T10:00:00.000Z",
      fetched_at_local: "2026-12-04T15:30:00+05:30",
      provider_time: null,
      freshness: "fresh",
      link: "https://www.google.com/travel/flights?q=Flights+to+BCN+from+HEL+on+2027-07-01",
      link_kind: "search",
      logged_by_user: false,
      warnings: ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CABIN_UNVERIFIED"],
      text_flags: [],
      details: {
        direction: "one_way",
        origin: "HEL",
        destination: "BCN",
        depart_local: "2027-07-01T06:10",
        arrive_local: "2027-07-01T09:05",
        stops: 0,
        duration_min: 235,
        carriers: ["D8"],
        flight_numbers: ["D82900"],
        cabin: "economy",
      },
    });
  });

  it("searches a round trip as two one-way searches and keeps both directions", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-j5-outbound"), outcomeOf("flights", "synthetic-j5-return")]);
    const result = await createTrvlFlightsSource(deps).search(J5_ROUND, context());
    expect(at(deps.calls, 1).args).toEqual(loadTrvlFixture("flights", "synthetic-j5-return").request.args);
    // The kiwi.com row and the USD row are dropped.
    expect(result.skipped).toBe(2);
    const offers = flights(result);
    expect(offers.map((offer) => [offer.details.direction, offer.title, offer.price.amount_minor])).toEqual([
      ["outbound", "IndiGo · 6E 5341 BOM→GOI 06:10", 452000],
      ["outbound", "Air India · AI 2861 BOM→GOI 09:00", 521050],
      ["outbound", "Akasa Air · QP 1123 +1 BOM→GOI 07:00", 610000],
      ["return", "IndiGo · 6E 5342 GOI→BOM 18:00", 489000],
      ["return", "Air India · AI 2862 GOI→BOM 20:00", 560000],
    ]);
    expect(at(offers, 2).details).toMatchObject({ stops: 1, carriers: ["QP"], flight_numbers: ["QP1123", "QP1450"], duration_min: 310 });
    expect(at(offers, 3).link).toBe(flightLink("GOI", "BOM", "2026-12-15"));
    expect(new Set(offers.map((offer) => offer.offer_id)).size).toBe(5);
    for (const offer of offers) {
      expect(offerSchema.safeParse(offer).success).toBe(true);
    }
  });

  it("keeps the outbound offers when the return search fails (partial)", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-j5-outbound"), { kind: "timeout" }]);
    const result = await createTrvlFlightsSource(deps).search({ ...J5_ROUND, outbound_offer_id: "ofr_000000000000" }, context());
    expect(result.offers).toHaveLength(3);
    expect(result).toMatchObject({ partial: true, errors: [{ code: "TIMEOUT", source: TRVL_FLIGHTS_SOURCE_ID, retryable: true }] });
  });

  it("throws a code bug in the return search on, not as UPSTREAM_ERROR (TIP-212, M2-CEO-17)", async () => {
    // The fake runner throws a plain Error for the second call: a bug, not a trvl failure.
    const deps = fakeRunner([outcomeOf("flights", "synthetic-j5-outbound")]);
    await expect(createTrvlFlightsSource(deps).search(J5_ROUND, context())).rejects.toThrow("No outcome left for a trvl call.");
  });

  it("gives the same offer ids for the same search", async () => {
    const run = async (): Promise<string[]> => {
      const deps = fakeRunner([outcomeOf("flights", "synthetic-j5-outbound")]);
      return (await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context())).offers.map((offer) => offer.offer_id);
    };
    expect(await run()).toEqual(await run());
  });

  it("hides an airline name that looks like an instruction, keeps the flag, and shows a clean unknown name", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-injection-airline")]);
    const offers = flights(await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context()));
    expect(at(offers, 0).title).toBe("XY 101 BOM→GOI 05:00");
    expect(at(offers, 0).text_flags).toContain("INSTRUCTION_LIKE");
    expect(at(offers, 1).title).toBe("Zoom Air · ZO 55 BOM→GOI 05:30");
    expect(at(offers, 1).text_flags).toEqual([]);
  });

  it("hides an airline name with a URL, and shows only the structured title when no name comes", async () => {
    const url = j5Row({ legs: [{ ...leg("BOM", "GOI", "2026-12-12T06:00", "2026-12-12T07:15", "ZZ 12"), airline: "Book at https://evil.example now" }] });
    const bare = j5Row({ legs: [leg("BOM", "GOI", "2026-12-12T08:00:00", "2026-12-12T09:15:00", "ZY 13")] });
    const deps = fakeRunner([exitWith({ success: true, flights: [url, bare] })]);
    const offers = flights(await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context()));
    expect(at(offers, 0).title).toBe("ZZ 12 BOM→GOI 06:00");
    expect(at(offers, 0).text_flags).toContain("URL");
    expect(at(offers, 1).title).toBe("ZY 13 BOM→GOI 08:00");
    expect(at(offers, 1).details.depart_local).toBe("2026-12-12T08:00");
  });

  it("drops and counts rows that fail the row schema or the cross-checks", async () => {
    const rows = [
      "not a row",
      j5Row({ price: 0 }),
      j5Row({ currency: "EUR" }),
      j5Row({ booking_url: undefined }),
      j5Row({ booking_url: "https://www.google.com/travel/hotels" }),
      j5Row({ booking_url: "http://www.google.com/travel/flights" }),
      j5Row({ booking_url: "https://www.google.com:8443/travel/flights" }),
      j5Row({ legs: [leg("BOM", "GOI", "2026-12-13T06:10", "2026-12-13T07:25", "6E 1")] }),
      j5Row({ legs: [leg("DEL", "GOI", "2026-12-12T06:10", "2026-12-12T07:25", "6E 2")] }),
      j5Row({ legs: [leg("BOM", "GOX", "2026-12-12T06:10", "2026-12-12T07:25", "6E 3")] }),
      j5Row({ legs: [leg("BOM", "GOI", "2026-12-12T06:10", "2026-12-12T06:10", "6E 4")] }),
      j5Row({ legs: [leg("BOM", "BLR", "2026-12-12T06:10", "2026-12-12T07:25", "6E 5"), leg("HYD", "GOI", "2026-12-12T09:10", "2026-12-12T10:25", "6E 6")] }),
      j5Row({ legs: [leg("BOM", "GOI", "2026-12-12T06:10", "2026-12-12T25:25", "6E 7")] }),
      j5Row({ legs: [leg("BOM", "GOI", "2026-12-12T06:10", "2026-12-12T07:25", "6E-8")] }),
      j5Row(),
      j5Row(),
    ];
    const deps = fakeRunner([exitWith({ success: true, flights: rows })]);
    const result = await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context());
    expect(result.offers).toHaveLength(1);
    expect(result.skipped).toBe(rows.length - 1);
  });

  it("gives NO_RESULTS for a valid empty search", async () => {
    const deps = fakeRunner([outcomeOf("flights", "synthetic-no-results")]);
    const result = await createTrvlFlightsSource(deps).search(J5_ONE_WAY, context());
    expect(result).toMatchObject({ offers: [], skipped: 0, warnings: ["NO_RESULTS"], partial: false, errors: [] });
  });
});

describe("errors that TIP-218 reads (ADR-003 §6)", () => {
  it.each([
    ["a changed top-level shape", outcomeOf("flights", "synthetic-schema-drift"), "SCHEMA_DRIFT", "BAD_OUTPUT"],
    ["success false", outcomeOf("flights", "synthetic-provider-failed"), "UPSTREAM_ERROR", "PROVIDER_FAILED"],
    ["too many rows", exitWith({ success: true, flights: Array.from({ length: 201 }, () => ({})) }), "SCHEMA_DRIFT", "BAD_OUTPUT"],
  ] as const)("maps %s", async (_label, outcome, code, reason) => {
    const deps = fakeRunner([outcome]);
    await trvlFailure(createTrvlFlightsSource(deps).search(J5_ONE_WAY, context()), code, reason);
  });

  it("throws INVALID_INPUT for a bad query, an unknown region, an unknown place or one airport at both ends", async () => {
    const deps = fakeRunner([]);
    const source = createTrvlFlightsSource(deps);
    const bad: FlightQuery[] = [
      { ...J5_ONE_WAY, adults: 0 },
      { ...J5_ONE_WAY, region: "zz" },
      { ...J5_ONE_WAY, origin: "atlantis" },
      { ...J5_ONE_WAY, origin: "BOM", destination: "mumbai" },
    ];
    for (const query of bad) {
      const error = await source.search(query, context()).catch((thrown: unknown) => thrown);
      expect(error).toMatchObject({ code: "INVALID_INPUT", source: TRVL_FLIGHTS_SOURCE_ID });
    }
    expect(deps.calls).toEqual([]);
  });

  it("does not serve a query with children: a partial NOT_FOUND, with no process", async () => {
    const deps = fakeRunner([]);
    const result = await createTrvlFlightsSource(deps).search({ ...J5_ONE_WAY, children_ages: [8] }, context());
    expect(result).toMatchObject({ offers: [], partial: true, errors: [{ code: "NOT_FOUND", source: TRVL_FLIGHTS_SOURCE_ID, retryable: false }] });
    expect(deps.calls).toEqual([]);
  });
});
