// TIP-204: freshness labels at the ADR-003 §4 limits.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Freshness } from "../../src/contracts/index.js";
import { AGING_MAX_MS, CLOCK_SKEW_MS, FRESH_MAX_MS, freshnessOf, offerFreshness } from "../../src/prices/freshness.js";

const NOW = new Date("2026-12-03T10:00:00.000Z");

function at(ageMs: number): Date {
  return new Date(NOW.getTime() - ageMs);
}

describe("freshnessOf", () => {
  it("has the ADR-003 §4 limits", () => {
    expect(FRESH_MAX_MS).toBe(30 * 60 * 1000);
    expect(AGING_MAX_MS).toBe(6 * 60 * 60 * 1000);
    expect(CLOCK_SKEW_MS).toBe(5 * 60 * 1000);
  });

  it.each<[string, number, Freshness]>([
    ["age 0", 0, "fresh"],
    ["exactly 30 min", FRESH_MAX_MS, "fresh"],
    ["30 min + 1 ms", FRESH_MAX_MS + 1, "aging"],
    ["exactly 6 h", AGING_MAX_MS, "aging"],
    ["6 h + 1 ms", AGING_MAX_MS + 1, "stale"],
    ["5 min in the future", -CLOCK_SKEW_MS, "fresh"],
    ["5 min + 1 ms in the future", -CLOCK_SKEW_MS - 1, "stale"],
  ])("labels %s as %s", (_label, age, label) => {
    expect(freshnessOf(at(age), NOW)).toBe(label);
    expect(freshnessOf(at(age).toISOString(), NOW)).toBe(label);
  });

  it("labels an invalid date as stale", () => {
    expect(freshnessOf("not a date", NOW)).toBe("stale");
    expect(freshnessOf(new Date(Number.NaN), NOW)).toBe("stale");
  });

  it("property: is monotone in age", () => {
    const rank: Record<Freshness, number> = { fresh: 0, aging: 1, stale: 2 };
    fc.assert(
      fc.property(fc.integer({ min: -CLOCK_SKEW_MS, max: 2 * AGING_MAX_MS }), fc.integer({ min: 0, max: AGING_MAX_MS }), (age, extra) => {
        expect(rank[freshnessOf(at(age + extra), NOW)]).toBeGreaterThanOrEqual(rank[freshnessOf(at(age), NOW)]);
      }),
    );
  });
});

describe("offerFreshness (TIP-207)", () => {
  it("computes the label from fetched_at at the given time, never from a stored label", () => {
    const offer = { fetched_at: at(0).toISOString(), warnings: [], freshness: "stale" };
    expect(offerFreshness(offer, NOW)).toBe("fresh");
    expect(offerFreshness(offer, new Date(NOW.getTime() + FRESH_MAX_MS + 1))).toBe("aging");
    expect(offerFreshness(offer, new Date(NOW.getTime() + AGING_MAX_MS + 1))).toBe("stale");
  });

  it("never labels an offer with PROVIDER_TIME_INVALID as fresh", () => {
    const offer = { fetched_at: at(0).toISOString(), warnings: ["PROVIDER_TIME_INVALID"] };
    expect(offerFreshness(offer, NOW)).toBe("aging");
    expect(offerFreshness(offer, new Date(NOW.getTime() + AGING_MAX_MS + 1))).toBe("stale");
  });
});
