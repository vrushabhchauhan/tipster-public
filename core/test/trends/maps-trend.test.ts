/**
 * TIP-317: the Maps rating trend run (items 10 to 17). Most tests use a fake Maps client with
 * synthetic rows (maps-support.ts). The cache test and the end-to-end test run the real Maps
 * source on the MockAgent (fictional key) and on fixture replay.
 */
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { CACHE_FOLDER } from "../../src/net/cache/index.js";
import { createFixtureReplay } from "../../src/providers/firecrawl/replay.js";
import { cleanMapsName, greatCircleMeters } from "../../src/providers/firecrawl/firecrawl-maps.js";
import {
  MAPS_CALLS_MAX,
  MAPS_RUN_CREDITS_MAX,
  MAPS_TREND_SOURCE,
  PAIRING_DISTANCE_M,
  mapsTrendSchema,
  withinPairingDistance,
  mapsTrends,
  pairingOf,
  scoreCandidate,
  trendCandidateSchema,
  type MapsTarget,
  type MapsTrendInput,
} from "../../src/trends/index.js";
import type { ErrorCode } from "../../src/contracts/errors.js";
import { loadFixture } from "../support/fixtures.js";
import { stayTestKit } from "../providers/firecrawl/stay-support.js";
import { ORIGIN, fakeContext, fakeMaps, feature, goa, north, placeId, row, target, trendOf, type FakeScript } from "./maps-support.js";
import { place } from "./support.js";

const kit = stayTestKit("firecrawl-maps-businesses-search");

/** Runs `input` with a fake Maps client. */
async function runFake(input: Omit<MapsTrendInput, "city"> & { city?: MapsTrendInput["city"] }, script: FakeScript, controller?: AbortController) {
  const fake = fakeMaps(script, controller);
  const result = await mapsTrends({ city: goa(), ...input }, { ctx: fakeContext(fake.controller), maps: fake.maps });
  return { result, calls: fake.calls, controller: fake.controller };
}

const INVALID = { trends: [], calls: 0, credits_used: 0, unpaired: 0, errors: [{ code: "INVALID_INPUT", source: MAPS_TREND_SOURCE, retryable: false }], partial: true };

describe("input (item 10)", () => {
  it.each<[string, unknown]>([
    ["11 targets", { categories: [], targets: Array.from({ length: 11 }, (_v, n) => target(n)) }],
    ["3 categories", { categories: ["cafes", "bars", "pubs"], targets: [target(1)] }],
    ["a category with an operator", { categories: ["cafes OR bars;"], targets: [target(1)] }],
    ["a category twice", { categories: ["cafes", "cafes"], targets: [target(1)] }],
    ["a place id twice", { categories: [], targets: [target(1), target(1, { name: "Other" })] }],
    ["a bad place id", { categories: [], targets: [target(1, { google_place_id: "ChIJ bad/id" })] }],
    ["an empty name", { categories: [], targets: [target(1, { name: "" })] }],
    ["a name over 1000 characters", { categories: [], targets: [target(1, { name: "a".repeat(1001) })] }],
    ["a latitude out of range", { categories: [], targets: [target(1, { location: { latitude: 91, longitude: 73.8 } })] }],
    ["a longitude that is not finite", { categories: [], targets: [target(1, { location: { latitude: 15, longitude: Number.POSITIVE_INFINITY } })] }],
    ["a location with an extra field", { categories: [], targets: [target(1, { location: { ...ORIGIN, altitude: 3 } as MapsTarget["location"] })] }],
    ["a target with an extra field", { categories: [], targets: [{ ...target(1), address: "x" }] }],
    ["a city that fails CityConfig", { city: { ...goa(), sources: [] }, categories: [], targets: [target(1)] }],
    ["a city of an unknown region", { city: { ...goa(), region: "zz" }, categories: [], targets: [target(1)] }],
  ])("refuses %s with INVALID_INPUT and makes no call", async (_label, input) => {
    const { result, calls } = await runFake(input as MapsTrendInput, {});
    expect(result).toEqual(INVALID);
    expect(calls).toEqual([]);
  });

  it("refuses an input that is not an object", async () => {
    const fake = fakeMaps({});
    expect(await mapsTrends(null as unknown as MapsTrendInput, { ctx: fakeContext(fake.controller), maps: fake.maps })).toEqual(INVALID);
    expect(fake.calls).toEqual([]);
  });

  it("accepts no category and no target: no call", async () => {
    const { result, calls } = await runFake({ categories: [], targets: [] }, {});
    expect(result).toEqual({ trends: [], calls: 0, credits_used: 0, unpaired: 0, errors: [], partial: false });
    expect(calls).toEqual([]);
  });
});

describe("call order and caps (item 11)", () => {
  it("runs the category searches, then the pairing, then the name searches in target order, then the trends", async () => {
    const { result, calls } = await runFake(
      { categories: ["cafes", "bars"], targets: [target(1), target(2), target(3), target(4)] },
      {
        category: (category) => (category === "cafes" ? [row(1)] : [row(2), row(1)]),
        name: (name) => (name === "Place 3 Zeta" ? [row(3)] : []),
        trend: (featureId) => trendOf(featureId === feature(2) ? 5 : 1),
      },
    );
    expect(calls).toEqual([
      { kind: "category", value: "cafes" },
      { kind: "category", value: "bars" },
      { kind: "name", value: "Place 3 Zeta" },
      { kind: "name", value: "Place 4 Zeta" },
      { kind: "trend", value: feature(1) },
      { kind: "trend", value: feature(2) },
      { kind: "trend", value: feature(3) },
    ]);
    expect(result).toEqual({
      trends: [
        { google_place_id: placeId(1), feature_id: feature(1), pairing: "place_id", maps_trend: trendOf(1) },
        { google_place_id: placeId(2), feature_id: feature(2), pairing: "place_id", maps_trend: trendOf(5) },
        { google_place_id: placeId(3), feature_id: feature(3), pairing: "place_id", maps_trend: trendOf(1) },
        { google_place_id: placeId(4), feature_id: null, pairing: null, maps_trend: null },
      ],
      calls: 7,
      credits_used: 70,
      unpaired: 1,
      errors: [],
      partial: false,
    });
  });

  it("makes at most 5 name searches, for the first unpaired targets in order", async () => {
    const targets = Array.from({ length: 7 }, (_v, n) => target(n + 1));
    const { result, calls } = await runFake({ categories: [], targets }, {});
    expect(calls.map((call) => call.value)).toEqual(targets.slice(0, 5).map((item) => item.name));
    expect(result).toMatchObject({ calls: 5, credits_used: 50, unpaired: 7, errors: [], partial: false });
  });

  it("makes at most 17 calls and spends at most 170 credits: 2 category searches, 5 name searches and 10 trends", async () => {
    const targets = Array.from({ length: 10 }, (_v, n) => target(n + 1));
    const { result, calls } = await runFake(
      { categories: ["cafes", "bars"], targets },
      { category: (category) => (category === "cafes" ? [row(1), row(2), row(3)] : [row(4), row(5)]), name: (name) => [row(Number(name.split(" ")[1]))] },
    );
    expect(calls.map((call) => call.kind)).toEqual([...Array<string>(2).fill("category"), ...Array<string>(5).fill("name"), ...Array<string>(10).fill("trend")]);
    expect(result).toMatchObject({ calls: MAPS_CALLS_MAX, credits_used: MAPS_RUN_CREDITS_MAX, unpaired: 0, errors: [], partial: false });
    expect(MAPS_CALLS_MAX).toBe(17);
    expect(result.trends.every((entry) => entry.maps_trend !== null)).toBe(true);
  });

  it("stops before a call that could pass 170 credits, with BUDGET_EXCEEDED once", async () => {
    const targets = Array.from({ length: 10 }, (_v, n) => target(n + 1));
    const { result, calls } = await runFake(
      { categories: ["cafes", "bars"], targets },
      { credits: 15, category: (category) => (category === "cafes" ? [row(1), row(2), row(3)] : [row(4), row(5)]), name: (name) => [row(Number(name.split(" ")[1]))] },
    );
    // 11 calls cost 165 credits. A 12th call could cost 10 more, which passes 170.
    expect(calls).toHaveLength(11);
    expect(result).toMatchObject({ calls: 11, credits_used: 165, errors: [{ code: "BUDGET_EXCEEDED", source: MAPS_TREND_SOURCE, retryable: false }], partial: true });
    expect(result.trends.map((entry) => entry.maps_trend !== null)).toEqual([true, true, true, true, false, false, false, false, false, false]);
    expect(result.trends.every((entry) => entry.feature_id !== null)).toBe(true);
  });

  it("counts a cache hit as no call and no credit", async () => {
    const { result, calls } = await runFake({ categories: ["cafes"], targets: [target(1)] }, { cacheHit: true, category: () => [row(1)] });
    expect(calls).toHaveLength(2);
    expect(result).toMatchObject({ calls: 0, credits_used: 0, unpaired: 0 });
  });
});

describe("pairing (item 12)", () => {
  const named = (n: number, name: string, metres: number, overrides = {}) => row(n, { place_id: null, name, ...north(metres), ...overrides });
  const zorbo = target(1, { name: "Zorbo Quill Fennel" });

  it("pairs by place id first (path A), even when a path B row is nearer", () => {
    expect(pairingOf(zorbo, [named(5, "Zorbo Quill Fennel", 0), row(1, { name: null, ...north(5_000) })])).toEqual({ feature_id: feature(1), pairing: "place_id" });
    expect(pairingOf(zorbo, [row(1, { name: "A" }), row(2, { place_id: placeId(1) })])).toEqual({ feature_id: feature(1), pairing: "place_id" });
  });

  it("pairs by name and coordinates (path B) at 150 m or less, and not beyond", () => {
    expect(greatCircleMeters(ORIGIN, north(149))).toBeLessThan(PAIRING_DISTANCE_M);
    expect(greatCircleMeters(ORIGIN, north(151))).toBeGreaterThan(PAIRING_DISTANCE_M);
    expect(pairingOf(zorbo, [named(5, "Zorbo Quill Fennel", 149)])).toEqual({ feature_id: feature(5), pairing: "name_coordinates" });
    expect(pairingOf(zorbo, [named(5, "Zorbo Quill Fennel", 151)])).toBeNull();
  });

  it("uses the TIP-307 name rule: place words drop out, a subset matches, other names do not", () => {
    expect(pairingOf(target(1, { name: "Zorbo Quill Cafe" }), [named(5, "Zorbo Quill", 10)])).toMatchObject({ pairing: "name_coordinates" });
    expect(pairingOf(target(1, { name: '<untrusted source="google_places:places">Zorbo &amp; Quill</untrusted>' }), [named(5, "Zorbo & Quill", 10)])).toMatchObject({ pairing: "name_coordinates" });
    expect(pairingOf(zorbo, [named(5, "Mango Tree", 10)])).toBeNull();
    expect(pairingOf(zorbo, [named(5, "Cafe", 10)])).toBeNull();
    expect(pairingOf(zorbo, [row(5, { place_id: null, name: null })])).toBeNull();
    expect(pairingOf(zorbo, [])).toBeNull();
  });

  it("takes the nearest path B row, then the better name score, then the earlier row", () => {
    expect(pairingOf(zorbo, [named(5, "Zorbo Quill Fennel", 100), named(6, "Zorbo Quill Fennel Wix", 50)])?.feature_id).toBe(feature(6));
    expect(pairingOf(zorbo, [named(5, "Zorbo Quill Fennel Wix", 20), named(6, "Zorbo Quill Fennel", 20)])?.feature_id).toBe(feature(6));
    expect(pairingOf(zorbo, [named(5, "Zorbo Quill Fennel", 20), named(6, "Zorbo Quill Fennel", 20)])?.feature_id).toBe(feature(5));
  });

  it("records the pairing path of each target in a run, and a name search gets the plain name", async () => {
    const wrapped = '<untrusted source="google_places:places">Zorbo &amp; Quill</untrusted>';
    const { result, calls } = await runFake(
      { categories: ["cafes"], targets: [target(1), target(2, { name: "Zorbo Quill Fennel", location: north(0) }), target(3, { name: wrapped, location: north(0) })] },
      { category: () => [row(1, { ...north(2_000) }), named(7, "Zorbo Quill Fennel", 30)], name: () => [named(8, "Zorbo & Quill", 40)] },
    );
    expect(calls.find((call) => call.kind === "name")).toEqual({ kind: "name", value: "Zorbo & Quill" });
    expect(result.trends.map((entry) => [entry.feature_id, entry.pairing])).toEqual([
      [feature(1), "place_id"],
      [feature(7), "name_coordinates"],
      [feature(8), "name_coordinates"],
    ]);
  });
});

describe("path A before path B, and no path B on another target's place id (item 23, R1)", () => {
  const fennel = (n: number, metres: number) => target(n, { name: "Zorbo Quill Fennel", location: north(metres) });
  const fennelRow = (n: number, metres: number, overrides = {}) => row(n, { name: "Zorbo Quill Fennel", ...north(metres), ...overrides });

  it("pairs target 2 by place_id and leaves target 1 unpaired on the R1 input", async () => {
    const { result, calls } = await runFake({ categories: ["cafes"], targets: [fennel(1, 0), fennel(2, 100)] }, { category: () => [fennelRow(2, 100)] });
    expect(result.trends.map((entry) => [entry.google_place_id, entry.feature_id, entry.pairing])).toEqual([
      [placeId(1), null, null],
      [placeId(2), feature(2), "place_id"],
    ]);
    expect(calls.map((call) => call.kind)).toEqual(["category", "name", "trend"]);
    expect(result.unpaired).toBe(1);
  });

  it("applies the same rules to the rows of a name search", async () => {
    const { result, calls } = await runFake({ categories: [], targets: [fennel(1, 0), fennel(2, 100)] }, { name: () => [fennelRow(2, 100)] });
    // Target 1 searches first and gets row 2, which names target 2: no path B. Target 2 then pairs by place_id.
    expect(calls.map((call) => call.kind)).toEqual(["name", "name", "trend"]);
    expect(result.trends.map((entry) => [entry.feature_id, entry.pairing])).toEqual([
      [null, null],
      [feature(2), "place_id"],
    ]);
  });

  it("runs path A for every target before path B of any target", async () => {
    // Target 1 is nearest to row 7 by name, but row 7 carries target 2's place id. Target 1 gets row 8 by path B.
    const { result } = await runFake(
      { categories: ["cafes"], targets: [fennel(1, 0), fennel(2, 50)] },
      { category: () => [fennelRow(7, 10, { place_id: placeId(2) }), fennelRow(8, 120, { place_id: null })] },
    );
    expect(result.trends.map((entry) => [entry.feature_id, entry.pairing])).toEqual([
      [feature(8), "name_coordinates"],
      [feature(7), "place_id"],
    ]);
  });

  it("still pairs by path B a row whose place_id names no target of the run", () => {
    const run = new Set([placeId(1), placeId(2)]);
    expect(pairingOf(fennel(1, 0), [fennelRow(9, 10, { place_id: placeId(99) })], run)).toEqual({ feature_id: feature(9), pairing: "name_coordinates" });
    expect(pairingOf(fennel(1, 0), [fennelRow(9, 10, { place_id: placeId(2) })], run)).toBeNull();
  });
});

describe("the 150 m limit at the cap (item 25, R3)", () => {
  it("pairs at exactly 150 m and not just over it", () => {
    expect(PAIRING_DISTANCE_M).toBe(150);
    expect(withinPairingDistance(150)).toBe(true);
    expect(withinPairingDistance(150.000001)).toBe(false);
    expect(withinPairingDistance(0)).toBe(true);
  });

  it("pairs a row 149.99 m away and not one 150.01 m away", () => {
    const zorbo = target(1, { name: "Zorbo Quill Fennel" });
    const at = (metres: number) => row(5, { place_id: null, name: "Zorbo Quill Fennel", ...north(metres) });
    expect(greatCircleMeters(ORIGIN, north(149.99))).toBeLessThanOrEqual(150);
    expect(greatCircleMeters(ORIGIN, north(150.01))).toBeGreaterThan(150);
    expect(pairingOf(zorbo, [at(149.99)])).toEqual({ feature_id: feature(5), pairing: "name_coordinates" });
    expect(pairingOf(zorbo, [at(150.01)])).toBeNull();
  });
});

describe("a name that is empty after cleaning (item 26, R4)", () => {
  const EMPTY = "​<b></b>";

  it("does not fail the run: the target can pair by path A, and gets no path B and no name search", async () => {
    const targets = [target(1, { name: EMPTY }), target(2, { name: EMPTY, location: north(5) }), ...Array.from({ length: 5 }, (_v, n) => target(n + 3))];
    const { result, calls } = await runFake({ categories: ["cafes"], targets }, { category: () => [row(1), row(9, { place_id: null, name: "Zorbo", ...north(5) })] });
    expect(result.errors).toEqual([]);
    expect(result.trends[0]).toMatchObject({ feature_id: feature(1), pairing: "place_id" });
    expect(result.trends[1]).toEqual({ google_place_id: placeId(2), feature_id: null, pairing: null, maps_trend: null });
    // The 5 name searches go to targets 3 to 7. Target 2 is skipped and does not use one.
    expect(calls.filter((call) => call.kind === "name").map((call) => call.value)).toEqual(targets.slice(2).map((item) => item.name));
    expect(result.unpaired).toBe(6);
  });

  it("gives no path B pairing to a target whose name is empty after cleaning", () => {
    expect(pairingOf(target(2, { name: EMPTY }), [row(9, { place_id: null, name: "Zorbo" })])).toBeNull();
  });

  it("gives no path B pairing to a name that cleans to empty but whose raw words match the row (item 30, R5)", async () => {
    // The raw URL still holds the words "zorbo" and "quill". Only the empty-name rule stops path B.
    const url = target(2, { name: "https://zorbo-quill.example/" });
    const zorbo = row(9, { place_id: null, name: "Zorbo Quill" });
    expect(pairingOf(url, [zorbo])).toBeNull();
    expect(pairingOf({ ...url, name: "Zorbo Quill" }, [zorbo])).toEqual({ feature_id: feature(9), pairing: "name_coordinates" });
    const { result, calls } = await runFake({ categories: ["cafes"], targets: [url] }, { category: () => [zorbo] });
    expect(result.trends[0]).toEqual({ google_place_id: placeId(2), feature_id: null, pairing: null, maps_trend: null });
    expect(calls.map((call) => call.kind)).toEqual(["category"]);
  });
});

describe("masked names (item 29, RT-3)", () => {
  it("sends a name search with the phone numbers and @handles of the target name masked", async () => {
    const raw = "Cafe Lua https://evil.example/x?token=abc +91 98765 43210 @private_handle";
    const { calls } = await runFake({ categories: [], targets: [target(1, { name: raw })] }, {});
    expect(calls).toEqual([{ kind: "name", value: cleanMapsName(raw) }]);
    expect(JSON.stringify(calls)).not.toMatch(/98765|private_handle|evil\.example/u);
  });
});

describe("one feature id per target (items 13 and 14)", () => {
  it("leaves a later target that would take a paired feature id unpaired, with no trend, also after its name search", async () => {
    const { result, calls } = await runFake(
      { categories: ["cafes"], targets: [target(1), target(2, { name: "Place 1 Zeta" })] },
      { category: () => [row(1)], name: () => [row(1)] },
    );
    expect(calls.map((call) => call.kind)).toEqual(["category", "name", "trend"]);
    expect(result.trends[1]).toEqual({ google_place_id: placeId(2), feature_id: null, pairing: null, maps_trend: null });
    expect(result.unpaired).toBe(1);
  });
});

describe("errors (item 16)", () => {
  const STOP: ErrorCode[] = ["LIVE_CALL_BLOCKED", "AUTH_MISSING", "AUTH_FAILED", "BUDGET_EXCEEDED"];
  const OTHER: ErrorCode[] = ["RATE_LIMITED", "UPSTREAM_ERROR", "TIMEOUT", "SCHEMA_DRIFT", "NOT_FOUND", "STORAGE_ERROR"];

  it.each(STOP)("stops every further call after %s", async (code) => {
    const { result, calls } = await runFake({ categories: ["cafes", "bars"], targets: [target(1), target(2)] }, { category: () => code });
    expect(calls).toEqual([{ kind: "category", value: "cafes" }]);
    expect(result).toMatchObject({ calls: 1, unpaired: 2, partial: true });
    expect(result.errors).toEqual([{ code, source: "firecrawl:firecrawl-maps", retryable: false }]);
  });

  it.each(OTHER)("lets %s affect only its own call: a failed name search leaves its target unpaired, a failed trend leaves it null", async (code) => {
    const { result, calls } = await runFake(
      { categories: ["cafes", "bars"], targets: [target(1), target(2), target(3)] },
      {
        category: (category) => (category === "cafes" ? code : [row(1), row(3)]),
        name: () => code,
        trend: (featureId) => (featureId === feature(1) ? code : trendOf(4)),
      },
    );
    expect(calls.map((call) => call.kind)).toEqual(["category", "category", "name", "trend", "trend"]);
    expect(result.trends).toEqual([
      { google_place_id: placeId(1), feature_id: feature(1), pairing: "place_id", maps_trend: null },
      { google_place_id: placeId(2), feature_id: null, pairing: null, maps_trend: null },
      { google_place_id: placeId(3), feature_id: feature(3), pairing: "place_id", maps_trend: trendOf(4) },
    ]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe(code);
    expect(result).toMatchObject({ calls: 5, unpaired: 1, partial: true });
  });

  it("does not count a call that sent nothing", async () => {
    const { result } = await runFake({ categories: ["cafes"], targets: [] }, { unsent: true, category: () => "LIVE_CALL_BLOCKED" });
    expect(result).toMatchObject({ calls: 0, errors: [{ code: "LIVE_CALL_BLOCKED" }] });
  });

  it("returns at once after an abort before the run, with TIMEOUT once", async () => {
    const controller = new AbortController();
    controller.abort();
    const { result, calls } = await runFake({ categories: ["cafes", "bars"], targets: [target(1), target(2)] }, {}, controller);
    expect(calls).toEqual([]);
    expect(result).toMatchObject({ calls: 0, unpaired: 2, errors: [{ code: "TIMEOUT", source: MAPS_TREND_SOURCE, retryable: true }], partial: true });
  });

  it("stops further calls after an abort during the run, with TIMEOUT once", async () => {
    const { result, calls } = await runFake(
      { categories: ["cafes", "bars"], targets: [target(1), target(2)] },
      {
        category: () => (controller) => {
          controller.abort();
          return [row(1)];
        },
      },
    );
    expect(calls).toHaveLength(1);
    expect(result.trends[0]).toEqual({ google_place_id: placeId(1), feature_id: feature(1), pairing: "place_id", maps_trend: null });
    expect(result.errors).toEqual([{ code: "TIMEOUT", source: MAPS_TREND_SOURCE, retryable: true }]);
  });

  it("adds no TIMEOUT when a stop code stopped the run before the abort", async () => {
    const { result } = await runFake(
      { categories: ["cafes", "bars"], targets: [target(1)] },
      {
        category: () => (controller) => {
          controller.abort();
          return "AUTH_FAILED";
        },
      },
    );
    expect(result.errors.map((error) => error.code)).toEqual(["AUTH_FAILED"]);
  });

  it("records each code once, with the source of its first occurrence", async () => {
    const { result } = await runFake({ categories: ["cafes", "bars"], targets: [target(1)] }, { category: () => "RATE_LIMITED", name: () => "RATE_LIMITED" });
    expect(result.errors).toEqual([{ code: "RATE_LIMITED", source: "firecrawl:firecrawl-maps", retryable: true }]);
  });

  it("throws a value that has no Tipster code: that is a code bug", async () => {
    await expect(runFake({ categories: ["cafes"], targets: [] }, { category: () => new TypeError("bug") })).rejects.toThrow(TypeError);
  });
});

describe("output (item 17)", () => {
  it("holds ids, the pairing and the counts only: no Maps name, and each trend passes mapsTrendSchema", async () => {
    const { result } = await runFake(
      { categories: ["cafes"], targets: [target(1), target(2, { name: "Zorbo Quill", location: north(0) })] },
      { category: () => [row(1, { name: "Secret Maps Name" }), row(9, { place_id: null, name: "Zorbo Quill" })], trend: () => ({ months: [{ month: "2026-11", ratings: 3 }], complete_from: "2026-11" }) },
    );
    expect(Object.keys(result).sort()).toEqual(["calls", "credits_used", "errors", "partial", "trends", "unpaired"]);
    for (const entry of result.trends) {
      expect(Object.keys(entry).sort()).toEqual(["feature_id", "google_place_id", "maps_trend", "pairing"]);
      expect(mapsTrendSchema.safeParse(entry.maps_trend).success).toBe(true);
    }
    expect(JSON.stringify(result)).not.toMatch(/Secret Maps Name|Zorbo/u);
  });
});

describe("the real Maps source (items 15, 17 and 18)", () => {
  const GOA_TARGETS: MapsTarget[] = [
    { google_place_id: "ChIJsynGoaCafeLua0001", name: "Cafe Lua", location: { latitude: 15.5502, longitude: 73.7532 } },
    { google_place_id: "ChIJsynGoaBeanTheory1", name: "Bean Theory Coffee", location: { latitude: 15.6013, longitude: 73.7403 } },
    { google_place_id: "ChIJsynGoaSunset00005", name: "Sunset Shack", location: { latitude: 15.2914, longitude: 73.9128 } },
    { google_place_id: "ChIJsynGoaNowhere0001", name: "Nowhere Bistro", location: { latitude: 15.4, longitude: 73.9 } },
  ];

  it("runs a Goa trend on fixture replay: both pairing paths, a name search, an empty name search and three trends", async () => {
    const trendFixtures = ["synthetic-goa-cafe-lua-full", "synthetic-goa-bean-theory", "synthetic-goa-sunset-shack-summary"].map((name) => loadFixture("firecrawl", "firecrawl-maps-businesses-rating-trend", name));
    const searchFixtures = ["synthetic-goa-cafes", "synthetic-goa-bars", "synthetic-goa-name-sunset-shack", "synthetic-goa-name-nowhere-bistro"].map((name) => kit.fixture(name));
    const ctx = kit.context({
      env: { TIPSTER_FIXTURE_MODE: "1", TIPSTER_DATA_DIR: kit.dataDir() },
      extra: { fixtures: createFixtureReplay([...searchFixtures, ...trendFixtures]) },
    });
    const result = await mapsTrends({ city: goa(), categories: ["cafes", "bars"], targets: GOA_TARGETS }, { ctx });
    expect(result).toEqual({
      trends: [
        {
          google_place_id: "ChIJsynGoaCafeLua0001",
          feature_id: "0x3bbfc0aa00000001:0x1a2b3c4d00000001",
          pairing: "place_id",
          maps_trend: {
            months: [
              { month: "2026-12", ratings: 9 },
              { month: "2026-11", ratings: 41 },
            ],
            complete_from: "2026-11",
          },
        },
        {
          google_place_id: "ChIJsynGoaBeanTheory1",
          feature_id: "0x3bbfc0aa00000003:0x1a2b3c4d00000003",
          pairing: "name_coordinates",
          maps_trend: {
            months: [
              { month: "2026-11", ratings: 7 },
              { month: "2026-10", ratings: 3 },
              { month: "2026-08", ratings: 2 },
            ],
          },
        },
        {
          google_place_id: "ChIJsynGoaSunset00005",
          feature_id: "0x3bbfc0aa00000005:0x1a2b3c4d00000005",
          pairing: "place_id",
          maps_trend: {
            months: [
              { month: "2026-11", ratings: 25 },
              { month: "2026-10", ratings: 20 },
            ],
            complete_from: "2026-10",
          },
        },
        { google_place_id: "ChIJsynGoaNowhere0001", feature_id: null, pairing: null, maps_trend: null },
      ],
      calls: 7,
      credits_used: 0,
      unpaired: 1,
      errors: [],
      partial: false,
    });
    expect(JSON.stringify(result)).not.toMatch(/Cafe Lua|Bean Theory|Synthetic Road|maps\.firecrawl\.dev|address|rating\b/u);
    // The trend is a valid TIP-308 input. Its cut month (2026-10) claims no growth in December.
    const candidate = trendCandidateSchema.parse(place("ChIJsynGoaCafeLua0001", { maps_trend: result.trends[0]?.maps_trend ?? null }));
    const scored = scoreCandidate(candidate, { now: new Date("2026-12-07T10:00:00Z"), lookbackDays: 30, timeZone: "Asia/Kolkata" });
    expect(scored.signals).toMatchObject({ maps_recent: 41, maps_previous: 0, maps_ratio: 1, agreeing_sources: 0 });
  });

  it("gives a trend with a bad oldest time SCHEMA_DRIFT: its trend is null and the run goes on (item 27, RT-1)", async () => {
    const trend = (name: string) => {
      const body = loadFixture("firecrawl", "firecrawl-maps-businesses-rating-trend", name).response.body as { data: { alexandria: [{ data: Record<string, unknown> }] } };
      return body.data.alexandria[0].data;
    };
    kit.reply("synthetic-goa-cafes");
    kit.replyData({ ...trend("synthetic-goa-cafe-lua-full"), sample_oldest_published_at_ms: Date.UTC(2028, 1, 1) }, trend("synthetic-goa-bean-theory"));
    const result = await mapsTrends({ city: goa(), categories: ["cafes"], targets: GOA_TARGETS.slice(0, 2) }, { ctx: kit.context() });
    expect(result.trends.map((entry) => [entry.feature_id, entry.maps_trend === null])).toEqual([
      ["0x3bbfc0aa00000001:0x1a2b3c4d00000001", true],
      ["0x3bbfc0aa00000003:0x1a2b3c4d00000003", false],
    ]);
    expect(result).toMatchObject({ calls: 3, errors: [{ code: "SCHEMA_DRIFT", source: "firecrawl:firecrawl-maps" }], partial: true });
  });

  it("repeats a run inside 24 hours with 0 calls and 0 credits, and the cache holds no Google name or location", async () => {
    const targets: MapsTarget[] = [
      { google_place_id: "ChIJsynGoaCafeLua0001", name: "Cafe Lua Assagao Google", location: { latitude: 15.55037, longitude: 73.75339 } },
      { google_place_id: "ChIJsynGoaSunset00005", name: "Sunset Shack Beach Hut Google", location: { latitude: 15.29142, longitude: 73.91288 } },
    ];
    const trend = (name: string) => {
      const body = loadFixture("firecrawl", "firecrawl-maps-businesses-rating-trend", name).response.body as { data: { alexandria: [{ data: unknown }] } };
      return body.data.alexandria[0].data;
    };
    kit.reply("synthetic-goa-cafes", "synthetic-goa-name-sunset-shack");
    kit.replyData(trend("synthetic-goa-cafe-lua-full"), trend("synthetic-goa-sunset-shack-summary"));
    const input = { city: goa(), categories: ["cafes"], targets };
    const first = await mapsTrends(input, { ctx: kit.context() });
    expect(first).toMatchObject({ calls: 4, credits_used: 40, unpaired: 0, errors: [], partial: false });
    const ctx = kit.context();
    const second = await mapsTrends(input, { ctx: { ...ctx, run: ctx.guard.openTrendRun() } });
    expect(second).toEqual({ ...first, calls: 0, credits_used: 0 });

    const folder = path.join(kit.dataDir(), CACHE_FOLDER);
    const files = await nodeFs.readdir(folder);
    expect(files).toHaveLength(4);
    for (const file of files) {
      const text = await nodeFs.readFile(path.join(folder, file), "utf8");
      for (const google of ["Google", "Assagao", "Beach Hut", "15.55037", "73.75339", "15.29142", "73.91288"]) {
        expect(text).not.toContain(google);
      }
      const value = (JSON.parse(text) as { value: Record<string, unknown> }).value;
      if ("places" in value) {
        expect(Object.keys(value).sort()).toEqual(["dropped", "places"]);
        for (const entry of value.places as Record<string, unknown>[]) {
          expect(Object.keys(entry).sort()).toEqual(["business_status", "feature_id", "latitude", "longitude", "name", "place_id", "review_count"]);
        }
      } else {
        expect(["complete_from", "months"]).toEqual(expect.arrayContaining(Object.keys(value)));
      }
    }
  });
});
