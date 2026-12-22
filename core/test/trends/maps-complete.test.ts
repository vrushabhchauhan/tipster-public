/**
 * TIP-317 items 1 and 2 (M3-CEO-8 ruling 1): the `complete_from` field of a Maps trend, and the
 * scoring rule for a cut month. Synthetic data only. The TIP-308 tests stay as they were.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_TREND_WEIGHTS, MAPS_SAMPLE_FULL, mapsComplete, mapsCounts, mapsTrendSchema, rankTrends, scoreCandidate, type MapsTrend } from "../../src/trends/index.js";
import { CLOCK, input, place, post } from "./support.js";

/** December 2026: the month of the test clock (2026-12-06, UTC). */
const CURRENT = 2026 * 12 + 11;

/** The `YYYY-MM` text of a month number. */
function month(number: number): string {
  return `${String(Math.floor(number / 12))}-${String((number % 12) + 1).padStart(2, "0")}`;
}

describe("mapsTrendSchema with complete_from (item 1)", () => {
  it("accepts a trend whose months are not before complete_from", () => {
    expect(mapsTrendSchema.safeParse({ months: [{ month: "2026-11", ratings: 3 }], complete_from: "2026-11" }).success).toBe(true);
    expect(mapsTrendSchema.safeParse({ months: [], complete_from: "2026-11" }).success).toBe(true);
  });

  it("refuses a month before complete_from, and a complete_from that is not a month", () => {
    const early = mapsTrendSchema.safeParse({ months: [{ month: "2026-10", ratings: 3 }], complete_from: "2026-11" });
    expect(early.success).toBe(false);
    expect(early.error?.issues[0]?.message).toBe("No month may be before complete_from.");
    for (const completeFrom of ["2026-13", "2026-1", "", 202611]) {
      expect(mapsTrendSchema.safeParse({ months: [], complete_from: completeFrom }).success).toBe(false);
    }
  });

  it("parses an old input without complete_from as before", () => {
    const old = { months: [{ month: "2026-11", ratings: 3 }] };
    expect(mapsTrendSchema.parse(old)).toEqual(old);
    expect("complete_from" in mapsTrendSchema.parse(old)).toBe(false);
  });
});

describe("scoring a cut month (item 2)", () => {
  const busy: MapsTrend = { months: [{ month: "2026-11", ratings: 30 }] };

  it("gives ratio 1 when the month before the last full month is before complete_from: Maps does not agree", () => {
    const cut = scoreCandidate(place("a", { maps_trend: { ...busy, complete_from: "2026-11" }, mentions: [post(0), post(1)] }), CLOCK);
    const full = scoreCandidate(place("a", { maps_trend: busy, mentions: [post(0), post(1)] }), CLOCK);
    expect(cut.signals).toMatchObject({ maps_recent: 30, maps_previous: 0, maps_ratio: 1, agreeing_sources: 2 });
    expect(full.signals).toMatchObject({ maps_recent: 30, maps_previous: 0, maps_ratio: 31, agreeing_sources: 3 });
    expect(cut.parts.maps).toBeCloseTo(DEFAULT_TREND_WEIGHTS.maps * (Math.log(31) / Math.log(201)) * (1 / 3), 12);
  });

  it("counts 60 ratings (the full sample) as a lower bound when the last full month itself is before complete_from, with ratio 1 (item 21)", () => {
    expect(MAPS_SAMPLE_FULL).toBe(60);
    const trend: MapsTrend = { months: [{ month: "2026-12", ratings: 50 }], complete_from: "2026-12" };
    const scored = scoreCandidate(place("a", { maps_trend: trend, mentions: [post(0), post(1)] }), CLOCK);
    expect(scored.signals).toMatchObject({ maps_recent: MAPS_SAMPLE_FULL, maps_previous: 0, maps_ratio: 1, agreeing_sources: 2 });
    expect(scored.signals.maps_value).toBeGreaterThan(0);
    expect(scored.signals.maps_value).toBeCloseTo((Math.log(61) / Math.log(201)) * (1 / 3), 12);
    expect(scored.parts.maps).toBeGreaterThan(0);
    expect(mapsCounts(trend, CURRENT)).toEqual({ recent: MAPS_SAMPLE_FULL, previous: 0 });
  });

  it("scores as before when both months are complete, or when there is no complete_from", () => {
    const trend: MapsTrend = {
      months: [
        { month: "2026-11", ratings: 9 },
        { month: "2026-10", ratings: 4 },
      ],
    };
    const complete = scoreCandidate(place("a", { maps_trend: { ...trend, complete_from: "2026-10" } }), CLOCK);
    expect(complete.signals).toMatchObject({ maps_recent: 9, maps_previous: 4, maps_ratio: 2 });
    expect(complete).toEqual(scoreCandidate(place("a", { maps_trend: trend }), CLOCK));
    expect(mapsComplete(null, CURRENT)).toBe(true);
    expect(mapsComplete({ months: [], complete_from: month(CURRENT - 2) }, CURRENT)).toBe(true);
    expect(mapsComplete({ months: [], complete_from: month(CURRENT - 1) }, CURRENT)).toBe(false);
  });

  it("keeps mapsCounts as before: the listed counts, or 0", () => {
    expect(mapsCounts({ months: [{ month: "2026-11", ratings: 30 }], complete_from: "2026-11" }, CURRENT)).toEqual({ recent: 30, previous: 0 });
  });

  it("ranks the same input in the same way when no trend has complete_from", () => {
    const candidates = [place("a", { maps_trend: busy, mentions: [post(0), post(1)] }), place("b", { mentions: [post(2), post(3)] })];
    expect(rankTrends(input(candidates)).places.map((entry) => entry.id)).toEqual(["a", "b"]);
  });

  it("never gives a ratio above 1, nor Maps agreement, for a trend whose two scored months are not both complete (property)", () => {
    const arb = fc
      .record({
        // The first complete month: from 2 months before December 2026 (complete) to 3 months after.
        from: fc.integer({ min: CURRENT - 1, max: CURRENT + 3 }),
        counts: fc.array(fc.integer({ min: 0, max: 5_000 }), { minLength: 0, maxLength: 6 }),
      })
      .map(({ from, counts }) => ({
        months: counts.map((ratings, index) => ({ month: month(from + index), ratings })),
        complete_from: month(from),
      }));
    fc.assert(
      fc.property(arb, (trend) => {
        expect(mapsTrendSchema.safeParse(trend).success).toBe(true);
        const scored = scoreCandidate(place("a", { maps_trend: trend }), CLOCK);
        expect(scored.signals.maps_ratio).toBe(1);
        expect(scored.signals.agreeing_sources).toBe(0);
        expect(scored.signals.maps_value).toBeLessThanOrEqual(1 / DEFAULT_TREND_WEIGHTS.maps_ratio_cap);
      }),
    );
  });
});
