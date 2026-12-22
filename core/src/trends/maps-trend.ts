/**
 * The Maps rating trend of the top places (TIP-317, plan §4.6 step 6, M3-CEO-8). It pairs each
 * resolved Google place with a Firecrawl Maps `feature_id`, then reads the monthly rating counts
 * of each paired place. TIP-309 chooses the top 10 and calls it.
 *
 * Call order (item 11), at most {@link MAPS_CALLS_MAX} calls and {@link MAPS_RUN_CREDITS_MAX}
 * credits per run:
 * 1. One category search per category (at most {@link MAPS_CATEGORIES_MAX}).
 * 2. Pairing of every target on the pooled rows, in target order.
 * 3. One name search for each target still unpaired, in target order, at most
 *    {@link MAPS_NAME_SEARCHES_MAX}, each followed by the pairing of that target on its rows.
 * 4. One rating trend call for each paired target, in target order, at most
 *    {@link MAPS_TREND_CALLS_MAX}.
 *
 * Pairing (item 12): path A pairs a row whose `place_id` equals the target's Google place id.
 * Only when path A finds nothing, path B pairs a row whose name matches the target name by the
 * TIP-307 match rule (`nameMatch`) and that is at most {@link PAIRING_DISTANCE_M} metres away.
 * Of several path B rows, the nearest wins, then the better name score, then the earlier row.
 * Path A runs for every target before path B of any target, and path B skips a row whose
 * `place_id` is the Google id of any target of the run (item 23, M3-CEO-9). The rows of each name
 * search follow the same two rules. One feature id pairs with at most one target (item 13): a
 * later target that would take it stays unpaired. A target whose name is empty after cleaning
 * gets no path B and no name search, and can still pair by path A (item 26).
 *
 * That `place_id` equals the Google id is (unverified: TIP-318), and path B on real India data
 * is (unverified: TIP-311). A name search sends only the cleaned and masked name (item 29).
 *
 * The targets are Google content: they stay in memory. The cache holds only Maps rows and
 * trends, and a name search key holds only a hash of its query (plan §4.7).
 *
 * Nothing throws out of {@link mapsTrends} except a code bug: a bad input is an `INVALID_INPUT`
 * error in the result, and a failed call is an error in the result.
 */
import { z } from "zod";
import type { ErrorCode } from "../contracts/errors.js";
import { googlePlaceIdSchema, type GooglePlaceId } from "../contracts/formats.js";
import { isClientError } from "../net/clients/errors.js";
import { newSpend, type Spend } from "../prices/fetch-flow.js";
import type { SourceContext } from "../prices/source.js";
import {
  MAPS_CAPABILITIES,
  cleanMapsName,
  firecrawlMaps,
  greatCircleMeters,
  mapsCredits,
  type MapsCapability,
  type MapsPlace,
} from "../providers/firecrawl/firecrawl-maps.js";
import { CATEGORY_PATTERN } from "../providers/google-places/index.js";
import { cityConfigSchema, type CityConfig } from "../regions/city-config.js";
import { regionLocale } from "../regions/index.js";
import type { MapsTrend } from "./contracts.js";
import { STOP_CODES, matchTokens, nameMatch, plainPlaceName, type ResolveError } from "./resolve.js";

/** The source id of an error of the run itself (bad input, the credit cap, an abort). */
export const MAPS_TREND_SOURCE = "trends:maps";

/** Most targets of one run: the top 10 (plan §4.6 step 6). */
export const MAPS_TARGETS_MAX = 10;

/** Most category searches of one run. */
export const MAPS_CATEGORIES_MAX = 2;

/** Most name searches of one run (M3-CEO-8 ruling 4: 50 credits). */
export const MAPS_NAME_SEARCHES_MAX = 5;

/** Most rating trend calls of one run. */
export const MAPS_TREND_CALLS_MAX = 10;

/** Most calls of one run: 2 category searches, 5 name searches and 10 trend calls. */
export const MAPS_CALLS_MAX = MAPS_CATEGORIES_MAX + MAPS_NAME_SEARCHES_MAX + MAPS_TREND_CALLS_MAX;

/** Most credits of one run: the TIP-317 plan row, 120 + 50 credits. */
export const MAPS_RUN_CREDITS_MAX = 170;

/** The largest distance of a path B pairing in metres (M3-CEO-8 ruling 3, unverified until TIP-311). */
export const PAIRING_DISTANCE_M = 150;

/** Most characters of a target name in the input. */
export const TARGET_NAME_MAX = 1_000;

/** How a target paired: by place id (path A) or by name and coordinates (path B). */
export type Pairing = "place_id" | "name_coordinates";

/** One target: a resolved Google place. Google content: in memory only, never cached or logged. */
export interface MapsTarget {
  readonly google_place_id: string;
  /** The Google name, plain or wrapped as untrusted. */
  readonly name: string;
  readonly location: { readonly latitude: number; readonly longitude: number };
}

/** The input of one run. */
export interface MapsTrendInput {
  /** The city: its box and region. */
  readonly city: CityConfig;
  /** The search categories, at most {@link MAPS_CATEGORIES_MAX}, each of the TIP-305 category pattern. */
  readonly categories: readonly string[];
  /** The targets, at most {@link MAPS_TARGETS_MAX}, each Google place id once. */
  readonly targets: readonly MapsTarget[];
}

/** The Maps calls of a run. Tests replace them. */
export type MapsCalls = Pick<typeof firecrawlMaps, "search" | "trend">;

/** What a run needs. */
export interface MapsTrendDeps {
  /** The Firecrawl call context: env, clock, guard, trend run budget, cache and fixtures. */
  readonly ctx: SourceContext;
  /** The Maps calls. Defaults to {@link firecrawlMaps}. */
  readonly maps?: MapsCalls;
}

/** The Maps trend of one target. */
export interface MapsTrendEntry {
  readonly google_place_id: GooglePlaceId;
  readonly feature_id: string | null;
  readonly pairing: Pairing | null;
  /** Null when the target has no pairing, or its trend call did not run or failed. */
  readonly maps_trend: MapsTrend | null;
}

/** The result of one run. */
export interface MapsTrendResult {
  /** One entry per target, in target order. */
  readonly trends: MapsTrendEntry[];
  /** The calls that were not cache hits: requests sent, or saved responses replayed. */
  readonly calls: number;
  /** The credits that the budget guard settled. 0 for cache hits and in fixture mode. */
  readonly credits_used: number;
  /** Targets with no pairing. */
  readonly unpaired: number;
  /** Each code once, with the source of its first occurrence. */
  readonly errors: ResolveError[];
  /** True after any error. */
  readonly partial: boolean;
}

const targetSchema = z.strictObject({
  google_place_id: googlePlaceIdSchema,
  name: z.string().min(1).max(TARGET_NAME_MAX),
  location: z.strictObject({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) }),
});

const inputSchema = z
  .object({
    city: cityConfigSchema,
    categories: z.array(z.string().regex(CATEGORY_PATTERN)).max(MAPS_CATEGORIES_MAX),
    // MAPS_TARGETS_MAX equals MAPS_TREND_CALLS_MAX: one trend call per target at most.
    targets: z.array(targetSchema).max(MAPS_TARGETS_MAX),
  })
  .refine((input) => regionLocale(input.city.region) !== undefined, { path: ["city"] })
  .refine((input) => new Set(input.categories).size === input.categories.length, { path: ["categories"] })
  .refine((input) => new Set(input.targets.map((target) => target.google_place_id)).size === input.targets.length, { path: ["targets"] });

/** One pairing of a target. */
interface Paired {
  readonly feature_id: string;
  readonly pairing: Pairing;
}

/** One path B row: the row, its distance and its name score. */
interface NearRow {
  readonly row: MapsPlace;
  readonly index: number;
  readonly distance: number;
  readonly score: number;
}

/** Orders path B rows: the nearest first, then the better name score, then the earlier row. */
function nearFirst(a: NearRow, b: NearRow): number {
  return a.distance - b.distance || b.score - a.score || a.index - b.index;
}

/** True when a path B row at `metres` from the target is near enough: 150 m or less (item 12, item 25). */
export function withinPairingDistance(metres: number): boolean {
  return metres <= PAIRING_DISTANCE_M;
}

/**
 * The cleaned name of a target for path B and the name search, or "" when nothing is left after
 * cleaning. Such a target can still pair by path A (item 26).
 */
function searchName(target: MapsTarget): string {
  return cleanMapsName(plainPlaceName(target.name));
}

/** Path A (item 12): the first row whose `place_id` equals the target's Google place id, or null. */
export function placeIdPairing(target: MapsTarget, rows: readonly MapsPlace[]): Paired | null {
  const byId = rows.find((row) => row.place_id === target.google_place_id);
  return byId === undefined ? null : { feature_id: byId.feature_id, pairing: "place_id" };
}

/**
 * Path B (item 12): a row whose cleaned Maps name matches the target's name by the TIP-307 rule
 * (the Maps name in the role of the post name, the Google name in the role of the Google name)
 * and that is at most {@link PAIRING_DISTANCE_M} metres from the target. The nearest row wins,
 * then the better name score, then the earlier row. A row whose `place_id` is in `reserved` (the
 * Google ids of the run's targets) is skipped: the data names it as a target's own place (item
 * 23). A target whose name is empty after cleaning gets no path B pairing (item 26).
 */
export function namePairing(target: MapsTarget, rows: readonly MapsPlace[], reserved: ReadonlySet<string>): Paired | null {
  if (searchName(target) === "") {
    return null;
  }
  const google = matchTokens(plainPlaceName(target.name));
  const near: NearRow[] = [];
  rows.forEach((row, index) => {
    if (row.place_id !== null && reserved.has(row.place_id)) {
      return;
    }
    const distance = greatCircleMeters(target.location, row);
    const score = row.name === null ? null : nameMatch(matchTokens(row.name), google);
    if (score !== null && withinPairingDistance(distance)) {
      near.push({ row, index, distance, score });
    }
  });
  const best = near.sort(nearFirst)[0];
  return best === undefined ? null : { feature_id: best.row.feature_id, pairing: "name_coordinates" };
}

/**
 * The row that `target` alone pairs with in `rows`, or null: path A, and path B only when path A
 * finds nothing. `reserved` holds the Google ids of the run's targets (item 23). A run pairs path
 * A for every target before path B of any target ({@link mapsTrends}).
 */
export function pairingOf(target: MapsTarget, rows: readonly MapsPlace[], reserved: ReadonlySet<string> = new Set([target.google_place_id])): Paired | null {
  return placeIdPairing(target, rows) ?? namePairing(target, rows, reserved);
}

/** The state of one run: calls, credits, errors and whether calls stopped. */
class MapsRun {
  calls = 0;
  stopped = false;
  readonly spend: Spend = newSpend();
  readonly errors = new Map<ErrorCode, ResolveError>();

  constructor(private readonly ctx: SourceContext) {}

  /** Records the error `code` once, with the source of its first occurrence. */
  record(code: ErrorCode, source: string, retryable: boolean): void {
    if (!this.errors.has(code)) {
      this.errors.set(code, { code, source, retryable });
    }
  }

  /**
   * Runs one call of `capability`, or returns undefined when it does not run: after a stop, after
   * an abort (item 16: `TIMEOUT` once), or when the call could pass the credit cap
   * (`BUDGET_EXCEEDED` once, which stops the run). A failed call records its code and returns
   * undefined. A stop code stops every further call (item 16). The call cap needs no check here:
   * the steps make at most 2 + 5 + 10 calls ({@link MAPS_CALLS_MAX}).
   */
  async call<T extends { readonly cache_hit: boolean }>(capability: MapsCapability, run: (spend: Spend) => Promise<T>): Promise<T | undefined> {
    if (this.ctx.signal?.aborted === true && !this.stopped) {
      this.stopped = true;
      this.record("TIMEOUT", MAPS_TREND_SOURCE, true);
    }
    if (this.stopped) {
      return undefined;
    }
    if (this.spend.credits + mapsCredits(capability) > MAPS_RUN_CREDITS_MAX) {
      this.stopped = true;
      this.record("BUDGET_EXCEEDED", MAPS_TREND_SOURCE, false);
      return undefined;
    }
    try {
      const result = await run(this.spend);
      this.calls += result.cache_hit ? 0 : 1;
      return result;
    } catch (error) {
      if (!isClientError(error)) {
        throw error;
      }
      this.calls += error.sent ? 1 : 0;
      this.record(error.code, error.source, error.retryable);
      this.stopped ||= STOP_CODES.has(error.code);
      return undefined;
    }
  }
}

/** A failed run: one `INVALID_INPUT` error and no call. */
function invalidInput(): MapsTrendResult {
  return {
    trends: [],
    calls: 0,
    credits_used: 0,
    unpaired: 0,
    errors: [{ code: "INVALID_INPUT", source: MAPS_TREND_SOURCE, retryable: false }],
    partial: true,
  };
}

/**
 * Reads the Maps rating trend of up to 10 resolved places (TIP-317). See the module comment for
 * the call order, the pairing rule and the caps.
 */
export async function mapsTrends(input: MapsTrendInput, deps: MapsTrendDeps): Promise<MapsTrendResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    return invalidInput();
  }
  const { city, categories, targets } = parsed.data;
  const maps = deps.maps ?? firecrawlMaps;
  const ctx = deps.ctx;
  const run = new MapsRun(ctx);

  // Step 1: the category searches, pooled in order, each feature id once.
  const pool: MapsPlace[] = [];
  for (const category of categories) {
    const result = await run.call(MAPS_CAPABILITIES.search, (spend) => maps.search(city, { kind: "category", category }, ctx, spend));
    for (const place of result?.places ?? []) {
      if (!pool.some((known) => known.feature_id === place.feature_id)) {
        pool.push(place);
      }
    }
  }

  // Steps 2 and 3: pairing on the pool, then name searches for the targets still unpaired.
  const paired: (Paired | null)[] = targets.map(() => null);
  const claimed = new Set<string>();
  const reserved: ReadonlySet<string> = new Set(targets.map((target) => target.google_place_id));
  const take = (index: number, found: Paired | null): void => {
    // Item 13: a feature id that a target before took leaves this target unpaired.
    if (found !== null && !claimed.has(found.feature_id)) {
      claimed.add(found.feature_id);
      paired[index] = found;
    }
  };
  // Item 23: path A for each of `indices` first, then path B for those whose path A found nothing.
  const pairOn = (indices: readonly number[], rows: readonly MapsPlace[]): void => {
    const byId = indices.map((index) => placeIdPairing(targets[index] as MapsTarget, rows));
    indices.forEach((index, at) => {
      take(index, byId[at] ?? null);
    });
    indices.forEach((index, at) => {
      if (byId[at] === null) {
        take(index, namePairing(targets[index] as MapsTarget, rows, reserved));
      }
    });
  };
  pairOn(
    targets.map((_target, index) => index),
    pool,
  );
  let nameSearches = 0;
  for (const [index, target] of targets.entries()) {
    // Item 26: a name that is empty after cleaning gets no name search.
    const name = searchName(target);
    if (paired[index] !== null || name === "" || nameSearches >= MAPS_NAME_SEARCHES_MAX) {
      continue;
    }
    nameSearches += 1;
    const result = await run.call(MAPS_CAPABILITIES.search, (spend) => maps.search(city, { kind: "name", name }, ctx, spend));
    pairOn([index], result?.places ?? []);
  }

  // Step 4: one rating trend call for each paired target. The input holds at most
  // MAPS_TREND_CALLS_MAX targets, so this step makes at most that many calls.
  const trends: (MapsTrend | null)[] = targets.map(() => null);
  for (const [index, pair] of paired.entries()) {
    if (pair === null) {
      continue;
    }
    const result = await run.call(MAPS_CAPABILITIES.trend, (spend) => maps.trend(pair.feature_id, city, ctx, spend));
    trends[index] = result?.trend ?? null;
  }

  const errors = [...run.errors.values()];
  return {
    trends: targets.map((target, index) => ({
      google_place_id: target.google_place_id,
      feature_id: paired[index]?.feature_id ?? null,
      pairing: paired[index]?.pairing ?? null,
      maps_trend: trends[index] ?? null,
    })),
    calls: run.calls,
    credits_used: run.spend.credits,
    unpaired: paired.filter((pair) => pair === null).length,
    errors,
    partial: errors.length > 0,
  };
}
