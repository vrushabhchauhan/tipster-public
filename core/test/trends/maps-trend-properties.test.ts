/**
 * TIP-317 property tests of the Maps rating trend run (items 11, 13 and 17). A fake Maps client
 * answers with generated synthetic rows, trends and errors (maps-support.ts).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { ErrorCode } from "../../src/contracts/errors.js";
import type { MapsPlace } from "../../src/providers/firecrawl/firecrawl-maps.js";
import {
  MAPS_CALLS_MAX,
  MAPS_CATEGORIES_MAX,
  MAPS_NAME_SEARCHES_MAX,
  MAPS_RUN_CREDITS_MAX,
  MAPS_TREND_CALLS_MAX,
  mapsTrendSchema,
  mapsTrends,
  type MapsTarget,
} from "../../src/trends/index.js";
import { fakeContext, fakeMaps, feature, goa, north, placeId, type FakeAnswer } from "./maps-support.js";

const NAMES = ["Zorbo Quill", "Mango Tree", "Fennel Wix", "Quill"] as const;
const CODES: ErrorCode[] = ["RATE_LIMITED", "UPSTREAM_ERROR", "TIMEOUT", "SCHEMA_DRIFT", "AUTH_FAILED", "BUDGET_EXCEEDED"];

/** A Maps row: a small id space so that ids repeat, names from a small list, up to 300 m away. */
/** The place id of the rows of feature `n`: one in three features has none (item 23 property). */
function placeIdOfFeature(n: number): string | null {
  return n % 3 === 0 ? null : placeId(n);
}

const rowArb: fc.Arbitrary<MapsPlace> = fc
  .record({
    n: fc.integer({ min: 1, max: 12 }),
    name: fc.option(fc.constantFrom(...NAMES), { nil: null }),
    metres: fc.integer({ min: 0, max: 300 }),
  })
  .map(({ n, name, metres }) => ({
    feature_id: feature(n),
    place_id: placeIdOfFeature(n),
    name: name === null ? null : `${name} Maps`,
    ...north(metres),
    review_count: 1,
    business_status: "operational" as const,
  }));

const targetArb: fc.Arbitrary<MapsTarget> = fc.record({
  google_place_id: fc.integer({ min: 1, max: 12 }).map(placeId),
  name: fc.constantFrom(...NAMES),
  location: fc.integer({ min: 0, max: 300 }).map(north),
});

/** A search answer: rows, or an error code. */
const searchArb: fc.Arbitrary<FakeAnswer<MapsPlace[]>> = fc.oneof({ weight: 4, arbitrary: fc.array(rowArb, { maxLength: 8 }) }, { weight: 1, arbitrary: fc.constantFrom(...CODES) });

const runArb = fc.record({
  targets: fc.uniqueArray(targetArb, { maxLength: 10, selector: (target) => target.google_place_id }),
  categories: fc.uniqueArray(fc.constantFrom("cafes", "bars", "pubs"), { maxLength: MAPS_CATEGORIES_MAX }),
  searches: fc.array(searchArb, { minLength: 7, maxLength: 7 }),
  trendFails: fc.array(fc.option(fc.constantFrom(...CODES), { nil: null }), { minLength: 10, maxLength: 10 }),
});

describe("Maps trend run properties", () => {
  it("makes at most 17 calls and 170 credits, keeps the step caps, pairs each feature id once and keeps the output clean", async () => {
    await fc.assert(
      fc.asyncProperty(runArb, async ({ targets, categories, searches, trendFails }) => {
        let search = 0;
        let trend = 0;
        const next = (): FakeAnswer<MapsPlace[]> => searches[search++] ?? [];
        const fake = fakeMaps({
          category: next,
          name: next,
          trend: () => trendFails[trend++] ?? { months: [{ month: "2026-11", ratings: trend }], complete_from: "2026-11" },
        });
        const result = await mapsTrends({ city: goa(), categories, targets }, { ctx: fakeContext(fake.controller), maps: fake.maps });

        expect(result.calls).toBeLessThanOrEqual(MAPS_CALLS_MAX);
        expect(fake.calls.length).toBeLessThanOrEqual(MAPS_CALLS_MAX);
        expect(result.credits_used).toBeLessThanOrEqual(MAPS_RUN_CREDITS_MAX);
        expect(fake.calls.filter((call) => call.kind === "category").length).toBeLessThanOrEqual(MAPS_CATEGORIES_MAX);
        expect(fake.calls.filter((call) => call.kind === "name").length).toBeLessThanOrEqual(MAPS_NAME_SEARCHES_MAX);
        expect(fake.calls.filter((call) => call.kind === "trend").length).toBeLessThanOrEqual(MAPS_TREND_CALLS_MAX);

        expect(result.trends.map((entry) => entry.google_place_id)).toEqual(targets.map((target) => target.google_place_id));
        const paired = result.trends.flatMap((entry) => (entry.feature_id === null ? [] : [entry.feature_id]));
        expect(new Set(paired).size).toBe(paired.length);
        expect(result.unpaired).toBe(targets.length - paired.length);
        for (const entry of result.trends) {
          expect(entry.pairing === null).toBe(entry.feature_id === null);
          if (entry.maps_trend !== null) {
            expect(entry.feature_id).not.toBeNull();
            expect(mapsTrendSchema.safeParse(entry.maps_trend).success).toBe(true);
          }
        }
        // Item 23: a row never pairs by path B with one target while its place_id names another target.
        const targetIds = new Set(targets.map((target) => target.google_place_id));
        for (const entry of result.trends.filter((item) => item.pairing === "name_coordinates")) {
          const n = Array.from({ length: 12 }, (_v, index) => index + 1).find((index) => feature(index) === entry.feature_id);
          const rowId = placeIdOfFeature(n ?? 0);
          expect(rowId === null || !targetIds.has(rowId)).toBe(true);
        }
        expect(new Set(result.errors.map((error) => error.code)).size).toBe(result.errors.length);
        expect(result.partial).toBe(result.errors.length > 0);
        expect(JSON.stringify(result)).not.toContain("Maps");
      }),
    );
  });
});
