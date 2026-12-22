/**
 * Synthetic test data and a fake Maps client for the TIP-317 run tests. Every place, name, id
 * and count is made up. No value comes from a provider.
 */
import type { ErrorCode } from "../../src/contracts/errors.js";
import { ClientError } from "../../src/net/clients/errors.js";
import type { SourceContext } from "../../src/prices/source.js";
import type { MapsPlace, MapsSearchQuery } from "../../src/providers/firecrawl/firecrawl-maps.js";
import { cityById, type CityConfig } from "../../src/regions/index.js";
import type { MapsCalls, MapsTarget, MapsTrend } from "../../src/trends/index.js";

/** A call context for runs with a fake Maps client: the fake reads nothing from it, the run reads the signal. */
export function fakeContext(controller: AbortController): SourceContext {
  return { signal: controller.signal } as unknown as SourceContext;
}

/** The test city. */
export function goa(): CityConfig {
  const city = cityById("goa");
  if (city === undefined) {
    throw new Error("No Goa city.");
  }
  return city;
}

/** A point in Goa, inside the box. */
export const ORIGIN = { latitude: 15.5, longitude: 73.8 } as const;

/** About 1 metre of latitude in degrees. */
export const METRE = 1 / 111_195;

/** The point `metres` north of {@link ORIGIN}. */
export function north(metres: number): { latitude: number; longitude: number } {
  return { latitude: ORIGIN.latitude + metres * METRE, longitude: ORIGIN.longitude };
}

/** The feature id with the number `n`. */
export function feature(n: number): string {
  return `0x${n.toString(16)}:0x${(n * 7 + 1).toString(16)}`;
}

/** The Google place id with the number `n`. */
export function placeId(n: number): string {
  return `ChIJsyn${String(n).padStart(6, "0")}`;
}

/** A Maps row. `overrides` replace its fields. */
export function row(n: number, overrides: Partial<MapsPlace> = {}): MapsPlace {
  return {
    feature_id: feature(n),
    place_id: placeId(n),
    name: `Place ${String(n)} Zeta`,
    ...ORIGIN,
    review_count: 10,
    business_status: "operational",
    ...overrides,
  };
}

/** A target. `overrides` replace its fields. */
export function target(n: number, overrides: Partial<MapsTarget> = {}): MapsTarget {
  return { google_place_id: placeId(n), name: `Place ${String(n)} Zeta`, location: ORIGIN, ...overrides };
}

/** A trend with one month. */
export function trendOf(ratings: number): MapsTrend {
  return { months: [{ month: "2026-11", ratings }] };
}

/** What the fake returns for one call: rows or a trend, or a thrown error. */
export type FakeAnswer<T> = T | ErrorCode | Error | ((signal: AbortController) => T | ErrorCode);

/** One call that the fake saw. */
export type FakeCall = { readonly kind: "category"; readonly value: string } | { readonly kind: "name"; readonly value: string } | { readonly kind: "trend"; readonly value: string };

/** The script of a fake: the answer of each category, name and feature id. */
export interface FakeScript {
  readonly category?: (category: string) => FakeAnswer<MapsPlace[]>;
  readonly name?: (name: string) => FakeAnswer<MapsPlace[]>;
  readonly trend?: (featureId: string) => FakeAnswer<MapsTrend>;
  /** Credits that each call adds to the spend. Default 10. */
  readonly credits?: number;
  /** True: every call is a cache hit with 0 credits. */
  readonly cacheHit?: boolean;
  /** True: a thrown error says that nothing was sent. */
  readonly unsent?: boolean;
}

/** A fake Maps client and the calls that it saw, in order. */
export function fakeMaps(script: FakeScript, controller = new AbortController()): { maps: MapsCalls; calls: FakeCall[]; controller: AbortController } {
  const calls: FakeCall[] = [];
  const credits = script.cacheHit === true ? 0 : (script.credits ?? 10);
  const answer = <T>(value: FakeAnswer<T>, spend: { credits: number }): T => {
    spend.credits += credits;
    const resolved = typeof value === "function" ? (value as (signal: AbortController) => T | ErrorCode)(controller) : value;
    if (resolved instanceof Error) {
      throw resolved;
    }
    if (typeof resolved === "string") {
      throw new ClientError(resolved as ErrorCode, "firecrawl:firecrawl-maps", { sent: script.unsent !== true });
    }
    return resolved;
  };
  const facts = { cost: { firecrawl_credits: credits, serpapi_searches: 0 }, cache_hit: script.cacheHit === true, budget_warnings: [] };
  const maps: MapsCalls = {
    // The run always passes its spend. A call without one counts nowhere.
    search: async (_city: CityConfig, query: MapsSearchQuery, _ctx, spend) => {
      await Promise.resolve();
      const value = query.kind === "category" ? query.category : query.name;
      calls.push({ kind: query.kind, value });
      const reply = query.kind === "category" ? (script.category?.(value) ?? []) : (script.name?.(value) ?? []);
      const places = answer(reply, spend ?? { credits: 0 });
      return { places, dropped: { invalid: 0, feature_id: 0, no_location: 0, out_of_bounds: 0, closed_permanently: 0, status: 0, duplicate: 0 }, ...facts };
    },
    trend: async (featureId: string, _city: CityConfig, _ctx, spend) => {
      await Promise.resolve();
      calls.push({ kind: "trend", value: featureId });
      return { trend: answer(script.trend?.(featureId) ?? trendOf(1), spend ?? { credits: 0 }), ...facts };
    },
  };
  return { maps, calls, controller };
}
