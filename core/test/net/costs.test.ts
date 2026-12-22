// TIP-202, TIP-221, TIP-303, TIP-304: Firecrawl cost table (ADR-003 §5, M2-CEO-3, M2-CEO-20 rule 1).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { FIRECRAWL_COSTS, firecrawlCost } from "../../src/providers/firecrawl/costs.js";

/** The AnyAPI social capabilities (TIP-303, TIP-304): the plan's catalog figure, not measured. */
const PLAN_CATALOG = [
  ["anyapi", "instagram/hashtag-recent-posts"],
  ["anyapi", "instagram/location-posts"],
  ["anyapi", "reddit/subreddit-search"],
] as const;

/** True when `row` is one of the provider and capability pairs of `list`. */
function listed(list: readonly (readonly [string, string])[], row: { provider: string; capability: string }): boolean {
  return list.some(([provider, capability]) => provider === row.provider && capability === row.capability);
}

/** The capabilities that the TIP-209 recording called and answered. */
const MEASURED = [
  ["flights-google-com", "flights/search_flights"],
  ["booking-com", "hotels/search"],
  ["booking-com", "hotels/locations"],
  ["agoda-com", "hotels/search"],
  ["agoda-com", "hotels/suggest"],
] as const;

/** The lines of the committed recording manifest (TIP-209). */
function manifest(): { provider: string; capability: string; credits_stated: number | null; source: string }[] {
  const text = readFileSync(new URL("../../fixtures/recorded-manifest.jsonl", import.meta.url), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { provider: string; capability: string; credits_stated: number | null; source: string });
}

describe("Firecrawl cost table", () => {
  it("has 5 measured credits for each recorded capability and 10 budget credits for the other price capabilities (M2-CEO-20 rule 1)", () => {
    // TIP-317 adds the 2 Firecrawl Maps rows (budget upper bound, unverified).
    expect(FIRECRAWL_COSTS).toHaveLength(13);
    for (const row of FIRECRAWL_COSTS.filter((item) => !listed(PLAN_CATALOG, item))) {
      expect(row).toMatchObject(listed(MEASURED, row) ? { credits: 5, basis: "measured", unverified: false } : { credits: 10, basis: "budget_upper_bound", unverified: true });
    }
  });

  it("has the plan's 5 credits for each AnyAPI social capability, unverified until a recording (plan §4.6, TIP-303, TIP-304)", () => {
    for (const [provider, capability] of PLAN_CATALOG) {
      const row = FIRECRAWL_COSTS.find((item) => item.provider === provider && item.capability === capability);
      expect(row).toEqual({ provider, capability, credits: 5, basis: "plan_catalog", unverified: true });
    }
  });

  it("keeps the social calls of one trend run at the plan's 70 credits (plan §4.6: 5 + 3 + 6 calls)", () => {
    const calls = [
      ...Array<string>(5).fill("instagram/hashtag-recent-posts"),
      ...Array<string>(3).fill("reddit/subreddit-search"),
      ...Array<string>(6).fill("instagram/location-posts"),
    ];
    expect(calls.reduce((sum, capability) => sum + (firecrawlCost("anyapi", capability) ?? Infinity), 0)).toBe(70);
  });

  it("equals the creditsCost of every answered recorded call", () => {
    const answered = manifest().filter((line) => line.source.startsWith("firecrawl:") && line.credits_stated !== null);
    expect(answered.length).toBeGreaterThanOrEqual(MEASURED.length);
    for (const line of answered) {
      expect(firecrawlCost(line.provider, line.capability)).toBe(line.credits_stated);
    }
    for (const [provider, capability] of MEASURED) {
      expect(answered.some((line) => line.provider === provider && line.capability === capability)).toBe(true);
    }
  });

  it("keeps the J5 lookup set (5 calls) under the 50-credit limit", () => {
    const set = [
      ["flights-google-com", "flights/search_flights"],
      ["flights-google-com", "flights/search_flights"],
      ["booking-com", "hotels/search"],
      ["booking-com", "hotels/availability"],
      ["agoda-com", "hotels/search"],
    ] as const;
    expect(set.reduce((sum, [provider, capability]) => sum + (firecrawlCost(provider, capability) ?? Infinity), 0)).toBe(30);
  });

  it("has no row for an unknown capability", () => {
    expect(firecrawlCost("booking-com", "hotels/unknown")).toBeUndefined();
    expect(firecrawlCost("unknown", "hotels/search")).toBeUndefined();
  });
});
