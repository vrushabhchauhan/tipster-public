// One trend run (TIP-309, plan §4.6 "trends + events"). The `trend_scout` tool and the TIP-311
// recorder run this one function. It does not check the input, the live gate, the keys or the plan
// id: the caller does.
//
// Steps:
// 2. Hashtag searches, Reddit searches (social) and one Google seed search per category.
// 3. `resolveTrendCandidates` once, with at most 600 signals (newest first).
// 4. Instagram location posts for the top 6 resolved places that have a location tag. The posts
//    add evidence to their place only: no new name, date or opening claim, and no new resolution.
// 5. `rankTrends` without Maps data: the top 10 places and the top 10 events.
// 6. Google Place Details (rating kind) for the top 10 places: fresh name, location, rating.
// 7. `mapsTrends` with Google's name and location of step 6.
// 8. `rankTrends` again with the Maps data, cut to `limit`.
//
// A finished run with no error is stored for 24 hours with no Google content (store.ts). A repeat
// run skips steps 2 to 4 and 7: it spends no Firecrawl credit and makes no Text Search, and it
// runs the Place Details calls again.
//
// The run costs at most 240 Firecrawl credits (the smaller of 240 and `trend_run_credit_cap`) and
// 23 Google calls. A failed call is an error in the report, never a throw. Only a code bug throws.
import type { ErrorCode } from "../../contracts/errors.js";
import type { Env } from "../../env.js";
import type { BudgetGuard, RunBudget } from "../../net/budget/guard.js";
import type { PriceCache } from "../../net/cache/cache.js";
import { isClientError } from "../../net/clients/errors.js";
import { isFixtureMode } from "../../net/live-gate.js";
import type { FixtureReplay, SourceContext } from "../../prices/source.js";
import { hashtagSeeds, LOCATION_CALLS_MAX, searchHashtagPosts, searchLocationPosts } from "../../providers/firecrawl/anyapi-instagram.js";
import { redditSeeds, searchSubreddit } from "../../providers/firecrawl/anyapi-reddit.js";
import { MAPS_SOURCE_ID } from "../../providers/firecrawl/firecrawl-maps.js";
import { ANYAPI_SOURCE_ID, type SocialResult, type SocialSignal } from "../../providers/firecrawl/social.js";
import {
  GOOGLE_MAPS_ATTRIBUTION,
  googlePlacesLookup,
  PLACES_SKUS,
  type OpeningHours,
  type PlacesContext,
  type PlacesReplay,
  type RatingDetails,
} from "../../providers/google-places/index.js";
import type { CityConfig } from "../../regions/index.js";
import { wrapUntrusted } from "../../text/sanitize.js";
import type { MapsTrend, ScoredTrend, ScoreSignals, TrendCandidateIn, TrendEvidence, TrendScoreResult, TrendWindow } from "../../trends/contracts.js";
import { NEW_OPENING_REASON, SIGNALS_MAX } from "../../trends/lexicon.js";
import { MAPS_TREND_SOURCE, mapsTrends } from "../../trends/maps-trend.js";
import { distinctMentions, mentionsOf, plainPlaceName, RESOLVE_SOURCE, resolveTrendCandidates, type ResolveError, type ResolveResult } from "../../trends/resolve.js";
import { rankTrends, recentEvidence, type ScoringClock } from "../../trends/score.js";
import { DEFAULT_LOOKBACK_DAYS } from "../../trends/weights.js";
import { runCacheSpec, storedRunSchema, type StoredRun } from "./store.js";

/** The most Firecrawl credits of one trend run (plan §4.6, M3-CEO-13 ruling 6). */
export const TREND_RUN_CREDITS_MAX = 240;

/** The categories of the Google seed search and the Maps search when the input names none. */
export const DEFAULT_CATEGORIES: readonly string[] = ["cafes", "bars"];

/** The places that get Place Details and the events that stay after the first ranking. */
export const TOP_MAX = 10;

/** The `source` of an error of the run itself. */
export const TREND_SCOUT_SOURCE = "trend_scout";

/** The source ids of the result. */
export const TREND_SOURCES = {
  social: ANYAPI_SOURCE_ID,
  maps: MAPS_SOURCE_ID,
  search: "google_places:text_search",
  details: "google_places:place_details",
} as const;

/** The Google calls of a run. Tests and the recorder replace them. */
export type TrendPlaces = Pick<typeof googlePlacesLookup, "seedSearch" | "search" | "details">;

/** What one run asks for. The caller checked every value. */
export interface TrendRequest {
  readonly city: CityConfig;
  /** The trip dates, first and last day included. */
  readonly window: TrendWindow;
  readonly windowDays: number;
  /** The start date as the input gave it, for the stored run. */
  readonly start?: string | undefined;
  readonly category?: string | undefined;
  readonly limit: number;
  readonly planId: string;
}

/** What one run needs. */
export interface TrendRunDeps {
  readonly env: Env;
  readonly now: () => Date;
  readonly guard: BudgetGuard;
  /** The credit budget of this run ({@link openTrendBudget}). */
  readonly budget: RunBudget;
  /** The cache, or null for none (the recorder). Fixture mode never uses it. */
  readonly cache: PriceCache | null;
  readonly refresh?: boolean | undefined;
  /** Saved Firecrawl responses for fixture mode. */
  readonly fixtures?: FixtureReplay | undefined;
  /** Saved Google Places responses for fixture mode. */
  readonly placeFixtures?: PlacesReplay | undefined;
  readonly http?: SourceContext["http"];
  readonly signal?: AbortSignal | undefined;
  readonly timeLeftMs?: (() => number) | undefined;
  /** The Google calls. Defaults to the TIP-305 adapter. */
  readonly places?: TrendPlaces | undefined;
}

/** One ranked place. Every Google text is wrapped as untrusted. */
export interface TrendPlaceView {
  /** The result id that `keep` takes (TIP-230). The id of a place is its Google place id. */
  readonly id: string;
  readonly rank: number;
  readonly google_place_id: string;
  /** Google's own name, from the Place Details call of this run. */
  readonly name: string;
  /** Rebuilt from ids only. */
  readonly google_maps_uri: string;
  /** The data providers that Google names. */
  readonly attributions: readonly string[];
  readonly rating: number | null;
  readonly user_rating_count: number | null;
  readonly opening_hours: OpeningHours | null;
  /** True when a Google text of this place looks like an instruction or held a URL. */
  readonly text_flagged: boolean;
  /** Fixed text when a recent post says the place opened, else null. */
  readonly new_opening_reason: string | null;
  readonly score: number;
  readonly signals: ScoreSignals;
  readonly evidence_count: number;
  readonly evidence: readonly TrendEvidence[];
}

/** One ranked event. */
export interface TrendEventView {
  /** The result id that `keep` takes (TIP-230): a hash of the event, no post text. */
  readonly id: string;
  readonly rank: number;
  /** The name from the posts, wrapped as untrusted. */
  readonly name: string;
  /** The event dates inside the window. */
  readonly dates: readonly string[];
  readonly score: number;
  readonly evidence_count: number;
  readonly evidence: readonly TrendEvidence[];
}

/** What a run left out, by reason. */
export interface TrendDropped {
  readonly event_outside_window: number;
  readonly too_few_evidence_links: number;
  readonly below_limit: number;
  /** Places whose Place Details call did not give a name. */
  readonly no_google_details: number;
  /** Names that no Google place matched. 0 for a stored run. */
  readonly unresolved: number;
  /** Candidates and posts past the caps. 0 for a stored run. */
  readonly over_cap: number;
}

/** The data of a `trend_scout` result. */
export interface TrendScoutData {
  readonly plan_id: string;
  readonly city: string;
  readonly window: TrendWindow;
  readonly events: readonly TrendEventView[];
  readonly places: readonly TrendPlaceView[];
  /** Output that shows the places must show this text, the `attributions` and the `google_maps_uri`. */
  readonly attribution: typeof GOOGLE_MAPS_ATTRIBUTION;
  /** Google calls that this run sent, per SKU, without retries. Fixture mode bills none. */
  readonly google_calls: Record<"text_search_pro" | "place_details_enterprise", number>;
  readonly dropped: TrendDropped;
}

/** The outcome of one run. */
export interface TrendRunReport {
  /** Null only when no social search answered. */
  readonly data: TrendScoutData | null;
  /** Each code and source once. */
  readonly errors: ResolveError[];
  readonly sourcesOk: string[];
  readonly sourcesFailed: string[];
  readonly warnings: string[];
  readonly cacheHit: boolean;
  /** The Google place ids that the run resolved, sorted. The recorder writes them. */
  readonly placeIds: string[];
  /** The scored places and events that the data shows, with the names from the posts. The keep step reads them (TIP-230). */
  readonly shown: readonly ScoredTrend[];
}

/** The credit budget of one run: the smaller of the `trend_run_credit_cap` setting and 240. */
export function openTrendBudget(guard: BudgetGuard): RunBudget {
  return guard.openRun(Math.min(guard.limits.trendRunCredits, TREND_RUN_CREDITS_MAX));
}

function compare(a: string, b: string): number {
  return a < b ? -1 : Number(a > b);
}

/**
 * At most `max` signals for resolution (TIP-307 limit): the newest first, a post with no time
 * last, then by post link. The result does not depend on the order of `signals`.
 */
export function cutSignals(signals: readonly SocialSignal[], max: number = SIGNALS_MAX): SocialSignal[] {
  const time = (signal: SocialSignal): number => (signal.posted_at === null ? Number.NEGATIVE_INFINITY : Date.parse(signal.posted_at));
  const rest = (signal: SocialSignal): string => JSON.stringify([signal.post_id, signal.capability, signal.topic, signal.seed.value, signal.seed.query]);
  // Two posts with no time give NaN, which is falsy, so the link decides.
  return signals.toSorted((a, b) => time(b) - time(a) || compare(a.link ?? "", b.link ?? "") || compare(rest(a), rest(b))).slice(0, max);
}

/** One location posts call of step 4. */
export interface LocationTarget {
  readonly placeId: string;
  readonly locationId: string;
}

/**
 * The location calls of step 4: at most 6 distinct location ids, for the resolved places with a
 * location tag, the place with the most distinct recent evidence links first, then the smaller id.
 */
export function locationTargets(resolved: Pick<ResolveResult, "candidates" | "location_ids">, clock: ScoringClock): LocationTarget[] {
  const ranked = resolved.candidates
    .map((candidate) => ({ id: candidate.id, tags: resolved.location_ids.get(candidate.id) ?? [], links: recentEvidence(candidate.mentions, clock).length }))
    .sort((a, b) => b.links - a.links || compare(a.id, b.id));
  const used = new Set<string>();
  const targets: LocationTarget[] = [];
  for (const { id, tags } of ranked) {
    const locationId = tags.find((tag) => !used.has(tag));
    if (locationId !== undefined && targets.length < LOCATION_CALLS_MAX) {
      used.add(locationId);
      targets.push({ placeId: id, locationId });
    }
  }
  return targets;
}

/** What a run has seen so far: errors, sources, warnings and billed Google calls. */
class Progress {
  private readonly errors = new Map<string, ResolveError>();
  readonly ok = new Set<string>();
  readonly failed = new Set<string>();
  readonly warnings = new Set<string>();
  readonly googleCalls = { text_search_pro: 0, place_details_enterprise: 0 };

  constructor(private readonly billed: boolean) {}

  get errorList(): ResolveError[] {
    return [...this.errors.values()];
  }

  fail(code: ErrorCode, source: string, retryable: boolean): void {
    this.failed.add(source);
    const key = `${code} ${source}`;
    if (!this.errors.has(key)) {
      this.errors.set(key, { code, source, retryable });
    }
  }

  /** The value of `call`, or undefined after a client error, which is recorded under `source`. */
  async attempt<T>(source: string, call: () => Promise<T>): Promise<T | undefined> {
    try {
      const value = await call();
      this.ok.add(source);
      return value;
    } catch (error: unknown) {
      if (!isClientError(error)) {
        throw error;
      }
      this.fail(error.code, source, error.retryable);
      return undefined;
    }
  }

  /** Runs one Google call and counts it when it was sent. */
  async google<T>(kind: keyof typeof PLACES_SKUS, call: () => Promise<T>): Promise<T> {
    const count = (): void => {
      this.googleCalls[PLACES_SKUS[kind]] += this.billed ? 1 : 0;
    };
    try {
      const value = await call();
      count();
      return value;
    } catch (error: unknown) {
      if (isClientError(error) && error.sent) {
        count();
      }
      throw error;
    }
  }
}

/** What every step of one run shares. */
interface Run {
  readonly request: TrendRequest;
  readonly deps: TrendRunDeps;
  readonly progress: Progress;
  readonly places: TrendPlaces;
  readonly sourceContext: SourceContext;
  readonly placesContext: PlacesContext;
  readonly categories: readonly string[];
  /** The run clock. */
  readonly startedAt: Date;
}

function aborted(run: Run): boolean {
  return run.deps.signal?.aborted === true;
}

/** Records the warnings of social calls. */
function keepWarnings(progress: Progress, results: readonly SocialResult[]): void {
  for (const result of results) {
    for (const code of [...result.warnings, ...result.budget_warnings]) {
      progress.warnings.add(code);
    }
  }
}

/** The candidates of a run before the first ranking. */
interface Gathered {
  readonly candidates: TrendCandidateIn[];
  readonly unresolved: number;
  readonly overCap: number;
}

/** Steps 2 to 4. Null when no social search answered. */
async function gather(run: Run): Promise<Gathered | null> {
  const { request, deps, progress, places, sourceContext, placesContext } = run;
  const { city, window } = request;
  const searches = [
    ...hashtagSeeds(city).map((query) => () => searchHashtagPosts(query, sourceContext)),
    ...redditSeeds(city).map((query) => () => searchSubreddit(query, sourceContext)),
  ];
  const [social, seeds] = await Promise.all([
    Promise.all(searches.map((search) => progress.attempt(TREND_SOURCES.social, search))),
    Promise.all(
      run.categories.map((category) =>
        progress.attempt(TREND_SOURCES.search, () => progress.google("text_search", () => places.seedSearch(city, category, placesContext))),
      ),
    ),
  ]);
  const answered = social.filter((result) => result !== undefined);
  if (answered.length === 0) {
    return null;
  }
  keepWarnings(progress, answered);

  const all = answered.flatMap((result) => result.signals);
  const signals = cutSignals(all);
  const resolved = await resolveTrendCandidates(
    { city, now: run.startedAt.toISOString(), window, signals, seeds: seeds.flatMap((seed) => seed?.places ?? []) },
    {
      places: {
        search: async (name, where, context) => {
          const found = await progress.google("text_search", () => places.search(name, where, context));
          progress.ok.add(TREND_SOURCES.search);
          return found;
        },
      },
      ctx: placesContext,
      cache: deps.cache,
      refresh: deps.refresh === true,
    },
  );
  for (const error of resolved.errors) {
    progress.fail(error.code, error.source === RESOLVE_SOURCE ? RESOLVE_SOURCE : TREND_SOURCES.search, error.retryable);
  }

  const clock: ScoringClock = { now: run.startedAt, lookbackDays: DEFAULT_LOOKBACK_DAYS, timeZone: city.time_zone };
  const targets = aborted(run) ? [] : locationTargets(resolved, clock);
  const located = await Promise.all(
    targets.map(async ({ placeId, locationId }) => ({
      placeId,
      result: await progress.attempt(TREND_SOURCES.social, () =>
        searchLocationPosts({ location_id: locationId, topic: "place", region: city.region }, sourceContext),
      ),
    })),
  );
  keepWarnings(
    progress,
    located.flatMap(({ result }) => (result === undefined ? [] : [result])),
  );
  const posts = new Map(located.map(({ placeId, result }) => [placeId, mentionsOf(result?.signals ?? [])]));
  const candidates = resolved.candidates.map((candidate) => {
    const more = posts.get(candidate.id);
    return more === undefined ? candidate : { ...candidate, mentions: distinctMentions([...candidate.mentions, ...more]) };
  });
  return { candidates, unresolved: resolved.unresolved, overCap: resolved.dropped_over_cap + (all.length - signals.length) };
}

/** The candidates of a stored run, with their Maps trends apart. */
function fromStored(stored: StoredRun): { gathered: Gathered; trends: Map<string, MapsTrend | null> } {
  const candidates = stored.candidates.map(
    (candidate): TrendCandidateIn => ({
      ...candidate,
      kind: candidate.event_dates.length > 0 ? "event" : "place",
      source: "posts",
      maps_trend: null,
      google_rating: null,
      ...(candidate.new_opening ? { new_opening_reason: NEW_OPENING_REASON } : {}),
    }),
  );
  return {
    gathered: { candidates, unresolved: 0, overCap: 0 },
    trends: new Map(stored.candidates.map((candidate) => [candidate.id, candidate.maps_trend])),
  };
}

function toStored(candidates: readonly TrendCandidateIn[], trends: ReadonlyMap<string, MapsTrend | null>, sourcesOk: ReadonlySet<string>): StoredRun {
  return {
    candidates: candidates.map((candidate) => ({
      id: candidate.id,
      google_place_id: candidate.google_place_id,
      name: candidate.name,
      mentions: candidate.mentions,
      event_dates: candidate.event_dates,
      new_opening: candidate.new_opening,
      maps_trend: trends.get(candidate.id) ?? null,
    })),
    sources_ok: [...sourcesOk].sort(),
  };
}

/** A Place Details answer that gave a name. */
type NamedPlace = RatingDetails & { readonly name: string };

/** Step 6: the details of each place, or undefined for a place that the output leaves out. */
async function details(run: Run, placeIds: readonly string[]): Promise<Map<string, NamedPlace>> {
  const { progress, places, placesContext, request } = run;
  const found = await Promise.all(
    placeIds.map(async (id) => {
      if (aborted(run)) {
        return undefined;
      }
      const place = await progress.attempt(TREND_SOURCES.details, () =>
        progress.google("details_rating", () => places.details(id, "rating", placesContext, { region: request.city.region })),
      );
      if (place === undefined) {
        return undefined;
      }
      // An answer for another place, or with no name, is not shown (M4-CEO-1 rule 3, M3-CEO-7 rule 6).
      if (place.place_id !== id || place.name === null) {
        progress.fail("SCHEMA_DRIFT", TREND_SOURCES.details, false);
        return undefined;
      }
      return { ...place, name: place.name };
    }),
  );
  return new Map(found.flatMap((place) => (place === undefined ? [] : [[place.place_id, place]])));
}

/** Step 7: the Maps rating trend of the named places that have a location. */
async function maps(run: Run, named: ReadonlyMap<string, NamedPlace>): Promise<Map<string, MapsTrend | null>> {
  const targets = [...named.values()].flatMap((place) =>
    place.location === null ? [] : [{ google_place_id: place.place_id, name: plainPlaceName(place.name), location: place.location }],
  );
  if (targets.length === 0) {
    return new Map();
  }
  const result = await mapsTrends({ city: run.request.city, categories: run.categories, targets }, { ctx: run.sourceContext });
  if (result.errors.length === 0 || result.trends.some((entry) => entry.maps_trend !== null)) {
    run.progress.ok.add(TREND_SOURCES.maps);
  }
  for (const error of result.errors) {
    run.progress.fail(error.code, error.source === MAPS_TREND_SOURCE ? MAPS_TREND_SOURCE : TREND_SOURCES.maps, error.retryable);
  }
  return new Map(result.trends.map((entry) => [entry.google_place_id, entry.maps_trend]));
}

function eventView(entry: ScoredTrend): TrendEventView {
  return {
    id: entry.id,
    rank: entry.rank,
    name: wrapUntrusted(entry.name, ANYAPI_SOURCE_ID),
    dates: entry.event_dates,
    score: entry.score,
    evidence_count: entry.evidence_count,
    evidence: entry.evidence,
  };
}

/** The view of a ranked place: nothing of the entry's own name, which came from the posts. */
function placeView(entry: ScoredTrend, place: NamedPlace): TrendPlaceView {
  return {
    id: entry.id,
    rank: entry.rank,
    google_place_id: place.place_id,
    name: place.name,
    google_maps_uri: place.google_maps_uri,
    attributions: place.attributions,
    rating: place.rating,
    user_rating_count: place.user_rating_count,
    opening_hours: place.opening_hours,
    text_flagged: place.text_flagged,
    new_opening_reason: entry.new_opening_reason,
    score: entry.score,
    signals: entry.signals,
    evidence_count: entry.evidence_count,
    evidence: entry.evidence,
  };
}

/** Runs one trend run. */
export async function runTrend(request: TrendRequest, deps: TrendRunDeps): Promise<TrendRunReport> {
  const { city, window, planId } = request;
  const startedAt = deps.now();
  const progress = new Progress(!isFixtureMode(deps.env));
  const limits = { signal: deps.signal, timeLeftMs: deps.timeLeftMs };
  const run: Run = {
    request,
    deps,
    progress,
    places: deps.places ?? googlePlacesLookup,
    sourceContext: {
      env: deps.env,
      now: deps.now,
      guard: deps.guard,
      run: deps.budget,
      cache: deps.cache,
      planId,
      refresh: deps.refresh === true,
      fixtures: deps.fixtures,
      http: deps.http,
      ...limits,
    },
    placesContext: { env: deps.env, now: deps.now, guard: deps.guard, run: deps.budget, planId, fixtures: deps.placeFixtures, http: deps.http, ...limits },
    categories: request.category === undefined ? DEFAULT_CATEGORIES : [request.category],
    startedAt,
  };
  const report = (data: TrendScoutData | null, cacheHit: boolean, placeIds: string[], shown: readonly ScoredTrend[] = []): TrendRunReport => ({
    data,
    errors: progress.errorList,
    // A stored run names its stored sources as ok, unless this call saw them fail (item 38).
    sourcesOk: [...progress.ok].filter((source) => !cacheHit || !progress.failed.has(source)),
    sourcesFailed: [...progress.failed],
    warnings: [...new Set<string>([...progress.warnings, ...deps.budget.warnings])],
    cacheHit,
    placeIds,
    shown,
  });

  const cache = isFixtureMode(deps.env) ? null : deps.cache;
  const spec = runCacheSpec({ city, categories: run.categories, windowDays: request.windowDays, start: request.start });
  const hit = await cache?.get(spec, storedRunSchema, startedAt, { refresh: deps.refresh === true });
  let stored: ReturnType<typeof fromStored> | undefined;
  if (hit?.hit === true) {
    stored = fromStored(hit.value);
    hit.value.sources_ok.forEach((source) => progress.ok.add(source));
  }
  const gathered = stored?.gathered ?? (await gather(run));
  if (gathered === null) {
    return report(null, false, []);
  }

  const score = (candidates: readonly TrendCandidateIn[], limit: number): TrendScoreResult =>
    rankTrends({ now: startedAt.toISOString(), time_zone: city.time_zone, window, limit, candidates: [...candidates] });
  const candidatesOf = (entries: readonly ScoredTrend[]): TrendCandidateIn[] => {
    const ids = new Set(entries.map((entry) => entry.id));
    return gathered.candidates.filter((candidate) => ids.has(candidate.id));
  };

  const first = score(gathered.candidates, TOP_MAX);
  const named = await details(
    run,
    first.places.map((entry) => entry.id),
  );
  const trends = stored?.trends ?? (await maps(run, named));
  const finalists = [
    ...candidatesOf(first.places)
      .filter((candidate) => named.has(candidate.id))
      .map((candidate) => ({ ...candidate, maps_trend: trends.get(candidate.id) ?? null })),
    ...candidatesOf(first.events),
  ];
  const ranked = score(finalists, request.limit);
  const entryOf = new Map(ranked.places.map((entry) => [entry.id, entry]));
  // An abort or the time limit leaves work undone, whatever the calls reported.
  if (aborted(run)) {
    progress.fail("TIMEOUT", TREND_SCOUT_SOURCE, true);
  }
  // Only a run with no error is stored (ruling 2).
  if (stored === undefined && cache !== null && progress.errorList.length === 0) {
    await cache.set(spec, toStored(gathered.candidates, trends, progress.ok), startedAt.toISOString(), deps.now());
  }

  const data: TrendScoutData = {
    plan_id: planId,
    city: city.id,
    window,
    events: ranked.events.map(eventView),
    // Only a named place reaches the second ranking, so every ranked place is here.
    places: [...named]
      .flatMap(([id, place]) => {
        const entry = entryOf.get(id);
        return entry === undefined ? [] : [placeView(entry, place)];
      })
      .sort((a, b) => a.rank - b.rank),
    attribution: GOOGLE_MAPS_ATTRIBUTION,
    google_calls: { ...progress.googleCalls },
    dropped: {
      event_outside_window: first.dropped.event_outside_window,
      too_few_evidence_links: first.dropped.too_few_evidence_links,
      below_limit: first.dropped.below_limit + ranked.dropped.below_limit,
      no_google_details: first.places.length - named.size,
      unresolved: gathered.unresolved,
      over_cap: gathered.overCap,
    },
  };
  const placeIds = gathered.candidates.flatMap((candidate) => (candidate.google_place_id === null ? [] : [candidate.google_place_id]));
  // Only a named place reaches the second ranking, so every ranked place is in `data.places`.
  const shown = [...ranked.places, ...ranked.events];
  return report(data, stored !== undefined, [...new Set<string>(placeIds)].sort(), shown);
}
