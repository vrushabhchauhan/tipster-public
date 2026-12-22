/**
 * Entity resolution and event dates (TIP-307, plan §4.6 steps 3 to 5, M3-CEO-6). It turns social
 * signals (TIP-303, TIP-304) and seed places (TIP-305 `seedSearch`, run by the caller) into
 * TIP-308 `TrendCandidate` inputs. No language model: names come from fixed rules (`names.ts`,
 * `lexicon.ts`), and event dates are the `event_dates` of the signals (TIP-225, `dates.ts`).
 *
 * The resolution gate (plan §9 T1): a place reaches output only with one Google place id from a
 * result inside the city box. An event needs no place: it keeps the place id when its name
 * resolves, and its id is always `event:` plus 16 hex characters of the SHA-256 of its key.
 * An Instagram location tag that gets no place is dropped and counted. Only a tag whose lookup
 * found no match inside the box drops the posts that carry it (M3-CEO-3 rule 8, item 34).
 *
 * Lookups: seed places first (no call), then the cache (no call), then at most
 * {@link LOOKUPS_MAX} Google Text Search calls per run (M3-CEO-6 ruling 1). Places come before
 * events in the queue (item 28). The cache stores only a place id (30 days) or a no-match marker
 * (24 hours), never Google text (plan §4.7). The output holds at most `CANDIDATES_MAX`
 * candidates (item 31). Places that merge on one place id keep the name with the best match to
 * the Google name (item 36). A bad seed is skipped (item 37), and an abort before the run
 * returns at once (item 38).
 *
 * Nothing throws out of {@link resolveTrendCandidates} except a code bug: a bad input is an
 * `INVALID_INPUT` error in the result, and a failed lookup is an error in the result.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ErrorCode } from "../contracts/errors.js";
import { googlePlaceIdSchema, timestampSchema, type GooglePlaceId } from "../contracts/formats.js";
import type { CacheSpec, PriceCache } from "../net/cache/cache.js";
import { isClientError } from "../net/clients/errors.js";
import { isFixtureMode } from "../net/live-gate.js";
import { trendMentionOf, type SocialSignal } from "../providers/firecrawl/social.js";
import type { googlePlacesLookup, PlaceSummary, PlacesContext } from "../providers/google-places/index.js";
import { cityConfigSchema, cityNames, type CityConfig } from "../regions/city-config.js";
import { CANDIDATES_MAX, EVENT_DATES_MAX, MENTIONS_MAX, trendWindowSchema, type TrendCandidateIn, type TrendMention, type TrendWindow } from "./contracts.js";
import { groupCandidates, type CandidateGroup } from "./extract.js";
import {
  EVENT_ID_HEX,
  EVENT_ID_PREFIX,
  LOOKUPS_MAX,
  MATCH_RULE,
  NEW_OPENING_REASON,
  SEEDS_MAX,
  SIGNALS_MAX,
} from "./lexicon.js";
import { canonicalUrl } from "./links.js";
import { keyTokens, normalizeKey, PLACE_TOKENS } from "./names.js";
import { datesInWindow, isRecent, type ScoringClock } from "./score.js";
import { DEFAULT_LOOKBACK_DAYS, LOOKBACK_DAYS_MAX } from "./weights.js";

/** The source id of an input error. */
export const RESOLVE_SOURCE = "trends:resolve";

/** The cache provider and capability of a name lookup (item 23). */
export const RESOLVE_CACHE = { provider: "google_places", capability: "resolve" } as const;

/** Errors that stop every further lookup of the run (item 24). */
export const STOP_CODES: ReadonlySet<ErrorCode> = new Set(["LIVE_CALL_BLOCKED", "AUTH_MISSING", "AUTH_FAILED", "BUDGET_EXCEEDED"]);

/** The input of one resolution run. */
export interface ResolveInput {
  /** The city: its box, time zone and region. */
  readonly city: CityConfig;
  /** The run clock, a UTC timestamp. */
  readonly now: string;
  /** The trip dates, local to the city, first and last day included. */
  readonly window: TrendWindow;
  /** The post lookback in local days, as TIP-308. Default {@link DEFAULT_LOOKBACK_DAYS}. */
  readonly lookback_days?: number;
  readonly signals: readonly SocialSignal[];
  /** The `seedSearch` results of the caller, already inside the box. A seed that fails its check is skipped (item 37). */
  readonly seeds: readonly PlaceSummary[];
}

/** What a resolution run needs. */
export interface ResolveDeps {
  /** The Google Places name search (TIP-305). Tests replace it. */
  readonly places: Pick<typeof googlePlacesLookup, "search">;
  readonly ctx: PlacesContext;
  /** The cache of name lookups, or null for none. Fixture mode never uses it. */
  readonly cache: PriceCache | null;
  /** True skips every cache read. The answers of the run are still stored (TIP-309 `refresh`). */
  readonly refresh?: boolean;
}

/** One error of a run: each code once, with the source of its first occurrence. */
export interface ResolveError {
  readonly code: ErrorCode;
  readonly source: string;
  readonly retryable: boolean;
}

/** The result of one resolution run. */
export interface ResolveResult {
  /** Valid for `trendCandidateSchema`, sorted by id. */
  readonly candidates: TrendCandidateIn[];
  /**
   * The Instagram location tag ids of each place candidate, by candidate id: the id with the most
   * posts first, then the smaller id (TIP-309, M3-CEO-13 ruling 3). A place with no tag has none.
   */
  readonly location_ids: ReadonlyMap<string, readonly string[]>;
  /** Google Text Search calls of this run. */
  readonly lookups_used: number;
  /** Place candidates and location tags that the resolution gate dropped. */
  readonly unresolved: number;
  /** Candidates left out because the output holds at most `CANDIDATES_MAX` (item 31). */
  readonly dropped_over_cap: number;
  /** Seeds skipped because they failed the seed check: not an object, a bad place id, or a name that is not text (item 37). */
  readonly seeds_skipped: number;
  readonly errors: ResolveError[];
  /** True when an error, an abort included (`TIMEOUT`), left candidates without a lookup. */
  readonly partial: boolean;
}

const inputSchema = z.object({
  city: cityConfigSchema,
  now: timestampSchema,
  window: trendWindowSchema,
  lookback_days: z.number().int().min(1).max(LOOKBACK_DAYS_MAX).optional(),
  signals: z.array(z.unknown()).max(SIGNALS_MAX),
  seeds: z.array(z.unknown()).max(SEEDS_MAX),
});

/** The fields of a seed that resolution reads (item 37). Other fields are not checked. */
const seedSchema = z.object({ place_id: googlePlaceIdSchema, name: z.string().nullable() });

const cachedPlaceSchema = z.strictObject({ place_id: googlePlaceIdSchema });
const cachedNoneSchema = z.strictObject({ no_match: z.literal(true) });

// ---- the name match rule (item 18) ----

/** The words of a name for the match rule: the key of item 8, without place words, each once. */
export function matchTokens(name: string): Set<string> {
  return new Set(keyTokens(normalizeKey(name)).filter((token) => !PLACE_TOKENS.has(token)));
}

/** The escapes of the untrusted wrapper (TIP-215), "&amp;" last so that no escape is decoded twice. */
const ENTITIES: readonly (readonly [string, string])[] = [
  ["&lt;", "<"],
  ["&gt;", ">"],
  ["&#xFF1C;", "＜"],
  ["&#xFF1E;", "＞"],
  ["&#xFE64;", "﹤"],
  ["&#xFE65;", "﹥"],
  ["&amp;", "&"],
];

/** The plain text of a wrapped Google name (`<untrusted source="…">…</untrusted>`). For matching only. */
export function plainPlaceName(wrapped: string): string {
  let text = /^<untrusted[^>]*>([\s\S]*)<\/untrusted>$/u.exec(wrapped)?.[1] ?? wrapped;
  for (const [entity, char] of ENTITIES) {
    text = text.replaceAll(entity, char);
  }
  return text;
}

/**
 * The Jaccard index of `candidate` and `google` when the two names match (item 18), else null.
 * The rule is symmetric for equal sets: equal non-empty sets always match with 1.
 */
export function nameMatch(candidate: ReadonlySet<string>, google: ReadonlySet<string>): number | null {
  if (candidate.size === 0 || google.size === 0) {
    return null;
  }
  const shared = [...candidate].filter((token) => google.has(token)).length;
  const jaccard = shared / (candidate.size + google.size - shared);
  const letters = [...candidate].join("").replace(/[^\p{L}]/gu, "").length;
  const subset = shared === candidate.size && (candidate.size >= MATCH_RULE.subset_min_tokens || letters >= MATCH_RULE.subset_min_letters);
  return jaccard === 1 || subset || jaccard >= MATCH_RULE.jaccard_min ? jaccard : null;
}

/** A Google place for the match rule: its id and the words of its name (null when it has no name). */
export interface MatchTarget {
  readonly id: GooglePlaceId;
  readonly tokens: ReadonlySet<string> | null;
}

/** A place id and its match score (the Jaccard index of item 18). */
export interface ScoredMatch {
  readonly id: GooglePlaceId;
  readonly score: number;
}

/** The match target of a place. A run builds the targets of its seeds once (red team RT4). */
export function targetOf(place: Pick<PlaceSummary, "place_id" | "name">): MatchTarget {
  return { id: place.place_id, tokens: place.name === null ? null : matchTokens(plainPlaceName(place.name)) };
}

/** The target that matches `tokens` best: the highest Jaccard index, then the first one. */
export function bestTarget(tokens: ReadonlySet<string>, targets: readonly MatchTarget[]): ScoredMatch | null {
  let best: ScoredMatch | null = null;
  for (const target of targets) {
    const score = target.tokens === null ? null : nameMatch(tokens, target.tokens);
    if (score !== null && (best === null || score > best.score)) {
      best = { id: target.id, score };
    }
  }
  return best;
}

/** The place of `places` that matches `name` best: the highest Jaccard index, then the first one. */
export function bestMatch(name: string, places: readonly Pick<PlaceSummary, "place_id" | "name">[]): GooglePlaceId | null {
  return bestTarget(matchTokens(name), places.map(targetOf))?.id ?? null;
}

// ---- candidates ----

/** A group with its evidence, kind and dates, before resolution. */
interface Draft {
  readonly group: CandidateGroup;
  readonly mentions: TrendMention[];
  readonly links: number;
  readonly kind: "place" | "event";
  /** The event dates inside the window. Empty for a place. */
  readonly dates: string[];
  readonly newOpening: boolean;
}

/**
 * The mentions of `signals` (item 9), one per canonical link, with no cut. A signal with no link
 * or no `posted_at` adds none. The lookup order counts all of them (item 35).
 */
export function mentionsOf(signals: readonly SocialSignal[]): TrendMention[] {
  return uniqueMentions(
    signals.flatMap((signal) => {
      const mention = trendMentionOf(signal);
      return mention === undefined ? [] : [mention];
    }),
  );
}

/** One mention per canonical link, at most {@link MENTIONS_MAX}: {@link uniqueMentions} after the cut. */
export function distinctMentions(mentions: readonly TrendMention[]): TrendMention[] {
  return uniqueMentions(mentions).slice(0, MENTIONS_MAX);
}

/** One mention per canonical link, the newest first (then the link in code-unit order), with no cut. */
export function uniqueMentions(mentions: readonly TrendMention[]): TrendMention[] {
  const byUrl = new Map<string, TrendMention>();
  const all = mentions.toSorted((a, b) => Date.parse(b.posted_at) - Date.parse(a.posted_at) || (a.url < b.url ? -1 : Number(a.url > b.url)));
  for (const mention of all) {
    const url = canonicalUrl(mention.url);
    if (!byUrl.has(url)) {
      byUrl.set(url, mention);
    }
  }
  return [...byUrl.values()];
}

/** What every draft of one run reads: the window and the clock. */
interface DraftContext {
  readonly window: TrendWindow;
  readonly clock: ScoringClock;
}

function draftOf(group: CandidateGroup, { window, clock }: DraftContext): Draft {
  const all = mentionsOf([...group.sightings.map((sighting) => sighting.signal), ...group.hints]);
  const eventLike = group.sightings.some((sighting) => sighting.signal.topic === "event" || sighting.eventWord);
  // TIP-225: the social call parsed the dates before the excerpt masks.
  const found = group.sightings.flatMap((sighting) => sighting.signal.event_dates);
  const kind = eventLike && found.length > 0 ? "event" : "place";
  const dates = kind === "event" ? [...new Set(datesInWindow(found, window))].sort().slice(0, EVENT_DATES_MAX) : [];
  const newOpening =
    kind === "place" &&
    group.sightings.some((sighting) => sighting.opening && sighting.signal.posted_at !== null && isRecent(Date.parse(sighting.signal.posted_at), clock));
  return { group, mentions: all.slice(0, MENTIONS_MAX), links: all.length, kind, dates, newOpening };
}

/** True for a place, or for an event with a date inside the window (item 15). */
function isKept(draft: Draft): boolean {
  return draft.kind === "place" || draft.dates.length > 0;
}

/** The queue and output order (items 20, 28 and 31): places before events, then {@link lookupOrder}. */
export function queueOrder(a: Pick<Draft, "group" | "links" | "kind">, b: Pick<Draft, "group" | "links" | "kind">): number {
  if (a.kind !== b.kind) {
    return a.kind === "place" ? -1 : 1;
  }
  return lookupOrder(a, b);
}

/**
 * The lookup order (item 20): location tags first, then more distinct evidence links (all of
 * them, before the cut to `MENTIONS_MAX`, item 35), then the key in code-point order.
 */
export function lookupOrder(a: Pick<Draft, "group" | "links">, b: Pick<Draft, "group" | "links">): number {
  if (a.group.tagged !== b.group.tagged) {
    return a.group.tagged ? -1 : 1;
  }
  if (a.links !== b.links) {
    return b.links - a.links;
  }
  return a.group.key < b.group.key ? -1 : Number(a.group.key > b.group.key);
}

/** The id of an event with no place (item 17). */
export function eventId(key: string): string {
  return `${EVENT_ID_PREFIX}${createHash("sha256").update(key, "utf8").digest("hex").slice(0, EVENT_ID_HEX)}`;
}

// ---- the run ----

/**
 * The outcome of one lookup: a place id, a real no-match (a search result or a cached no-match
 * marker), or no lookup at all (the cap, a stop, an abort or a lookup error). Only a real
 * no-match drops the posts of a location tag (item 34).
 */
export type Outcome =
  | {
      readonly kind: "match";
      readonly placeId: GooglePlaceId;
      /** The match score against the Google name (item 36), or null for a cache hit: the cache keeps no Google name. */
      readonly score: number | null;
    }
  | { readonly kind: "no_match" }
  | { readonly kind: "none" };

const NO_MATCH: Outcome = { kind: "no_match" };
const NO_LOOKUP: Outcome = { kind: "none" };

/** The outcome of a scored match, or of no match. */
function outcomeOf(match: ScoredMatch | null): Outcome {
  return match === null ? NO_MATCH : { kind: "match", placeId: match.id, score: match.score };
}

/** The state of one run: the lookups used, the errors, and whether lookups stopped. */
class Lookups {
  used = 0;
  stopped = false;
  readonly errors = new Map<ErrorCode, ResolveError>();

  constructor(
    private readonly city: CityConfig,
    private readonly seeds: readonly MatchTarget[],
    private readonly deps: ResolveDeps,
  ) {}

  private spec(kind: "google_places_resolve" | "google_places_resolve_none", key: string): CacheSpec {
    return {
      kind,
      backend: "google_places",
      ...RESOLVE_CACHE,
      region_id: this.city.region,
      options: { city: this.city.id, name_key: key },
    };
  }

  private get cache(): PriceCache | null {
    return isFixtureMode(this.deps.ctx.env) ? null : this.deps.cache;
  }

  /** The cached answer of `key`: a place id, a no-match marker, or undefined for a miss. */
  private async cached(key: string): Promise<Outcome | undefined> {
    const cache = this.cache;
    if (cache === null) {
      return undefined;
    }
    const now = this.deps.ctx.now();
    const options = { refresh: this.deps.refresh === true };
    const hit = await cache.get(this.spec("google_places_resolve", key), cachedPlaceSchema, now, options);
    if (hit.hit) {
      return { kind: "match", placeId: hit.value.place_id, score: null };
    }
    const none = await cache.get(this.spec("google_places_resolve_none", key), cachedNoneSchema, now, options);
    return none.hit ? NO_MATCH : undefined;
  }

  /** Stores the answer of `key`: the place id only, or the no-match marker. A failed write is not an error. */
  private async store(key: string, placeId: GooglePlaceId | null, fetchedAt: string): Promise<void> {
    const cache = this.cache;
    if (cache === null) {
      return;
    }
    const now = this.deps.ctx.now();
    if (placeId === null) {
      await cache.set(this.spec("google_places_resolve_none", key), { no_match: true }, fetchedAt, now);
    } else {
      await cache.set(this.spec("google_places_resolve", key), { place_id: placeId }, fetchedAt, now);
    }
  }

  /** Records the error `code` once, with the source of its first occurrence. */
  private record(code: ErrorCode, source: string, retryable: boolean): void {
    if (!this.errors.has(code)) {
      this.errors.set(code, { code, source, retryable });
    }
  }

  /** The outcome of one candidate (items 19 to 24, 29 and 34). */
  async resolve(group: CandidateGroup): Promise<Outcome> {
    const tokens = matchTokens(group.name);
    const seed = bestTarget(tokens, this.seeds);
    if (seed !== null) {
      return outcomeOf(seed);
    }
    const cached = await this.cached(group.key);
    if (cached !== undefined) {
      return cached;
    }
    if (this.deps.ctx.signal?.aborted === true) {
      // Item 29: an abort stops further lookups and adds TIMEOUT once.
      this.stopped = true;
      this.record("TIMEOUT", RESOLVE_SOURCE, true);
    }
    if (this.stopped || this.used >= LOOKUPS_MAX) {
      return NO_LOOKUP;
    }
    this.used += 1;
    try {
      const result = await this.deps.places.search(group.name, this.city, this.deps.ctx);
      const match = bestTarget(tokens, result.places.map(targetOf));
      await this.store(group.key, match?.id ?? null, result.fetched_at);
      return outcomeOf(match);
    } catch (error) {
      if (!isClientError(error)) {
        throw error;
      }
      this.record(error.code, error.source, error.retryable);
      if (STOP_CODES.has(error.code)) {
        this.stopped = true;
      }
      return NO_LOOKUP;
    }
  }
}

/** A failed run: one `INVALID_INPUT` error and no call. */
function invalidInput(): ResolveResult {
  return {
    candidates: [],
    location_ids: new Map(),
    lookups_used: 0,
    unresolved: 0,
    dropped_over_cap: 0,
    seeds_skipped: 0,
    errors: [{ code: "INVALID_INPUT", source: RESOLVE_SOURCE, retryable: false }],
    partial: true,
  };
}

/** One output candidate of a draft, before places with the same id merge. */
function candidateOf(draft: Draft, placeId: GooglePlaceId | null): TrendCandidateIn {
  return {
    id: draft.kind === "event" || placeId === null ? eventId(draft.group.key) : placeId,
    kind: draft.kind,
    source: "posts",
    name: draft.group.name,
    google_place_id: placeId,
    mentions: draft.mentions,
    maps_trend: null,
    google_rating: null,
    new_opening: draft.newOpening,
    ...(draft.newOpening ? { new_opening_reason: NEW_OPENING_REASON } : {}),
    event_dates: draft.dates,
  };
}

/** One output candidate with what a merge compares: the match score and the key. */
interface Entry {
  readonly candidate: TrendCandidateIn;
  readonly score: number | null;
  readonly key: string;
}

/**
 * True when `b` names a merged place better than `a` (item 36): the higher match score against
 * the Google name (a cache hit has none, so any score wins over it), then more mentions, then the
 * key in code-point order.
 */
function namesBetter(a: Entry, b: Entry): boolean {
  const scoreA = a.score ?? -1;
  const scoreB = b.score ?? -1;
  if (scoreA !== scoreB) {
    return scoreB > scoreA;
  }
  if (a.candidate.mentions.length !== b.candidate.mentions.length) {
    return b.candidate.mentions.length > a.candidate.mentions.length;
  }
  return b.key < a.key;
}

/**
 * Merges two places with the same place id: the evidence of both, the name of {@link namesBetter},
 * and a new opening when either is one.
 */
function mergePlaces(a: Entry, b: Entry): Entry {
  const first = namesBetter(a, b) ? b : a;
  const mentions = distinctMentions([...a.candidate.mentions, ...b.candidate.mentions]);
  const newOpening = a.candidate.new_opening || b.candidate.new_opening;
  return {
    ...first,
    candidate: {
      ...first.candidate,
      mentions,
      new_opening: newOpening,
      ...(newOpening ? { new_opening_reason: NEW_OPENING_REASON } : {}),
    },
  };
}

/** The location tag ids of each place (see {@link ResolveResult.location_ids}). */
function locationIds(finals: readonly { readonly draft: Draft; readonly placeId: GooglePlaceId | null }[]): Map<string, string[]> {
  const posts = new Map<string, Map<string, number>>();
  for (const { draft, placeId } of finals) {
    if (draft.kind !== "place" || placeId === null) {
      continue;
    }
    for (const sighting of draft.group.sightings) {
      const tag = sighting.tag ? sighting.signal.location : null;
      if (tag === null) {
        continue;
      }
      const counts = posts.get(placeId) ?? new Map<string, number>();
      posts.set(placeId, counts.set(tag.id, (counts.get(tag.id) ?? 0) + 1));
    }
  }
  return new Map(
    [...posts].map(([placeId, counts]) => [placeId, [...counts].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([id]) => id)]),
  );
}

/** The words of the city names, for the stop list (item 7). */
function cityWordsOf(city: CityConfig): Set<string> {
  return new Set(cityNames(city).flatMap((name) => keyTokens(normalizeKey(name))));
}

/** The group without the signals of `dropped`. */
function withoutDropped(group: CandidateGroup, dropped: ReadonlySet<SocialSignal>): CandidateGroup {
  const sightings = group.sightings.filter((sighting) => !dropped.has(sighting.signal));
  return {
    ...group,
    sightings,
    hints: group.hints.filter((signal) => !dropped.has(signal)),
    tagged: sightings.some((sighting) => sighting.tag),
  };
}

/**
 * Resolves the social signals and seed places of one city to TIP-308 candidates (TIP-307).
 *
 * Steps:
 * 1. Group the names (items 1 to 8), and set the kind, evidence and dates (items 9 to 15).
 * 2. Look up the places with a location tag. A tag whose lookup finds no match inside the box is
 *    dropped with the posts that carry it (items 22 and 34).
 * 3. Group again without the dropped posts. Look up the other places, then the events with the
 *    lookups that are left (items 20 and 28). A tagged event follows the rule of step 2.
 * 4. Build the output without every dropped post: a place needs a place id, a tag needs a
 *    match, and places with the same place id merge so that ids stay unique (items 16 and 25).
 * 5. Keep at most `CANDIDATES_MAX` candidates, places first, then events, each in the item 20
 *    order, and count the rest in `dropped_over_cap` (item 31).
 */
export async function resolveTrendCandidates(input: ResolveInput, deps: ResolveDeps): Promise<ResolveResult> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) {
    return invalidInput();
  }
  // Item 38: an abort that fired before the run returns at once, with no extraction work.
  if (deps.ctx.signal?.aborted === true) {
    return { ...invalidInput(), errors: [{ code: "TIMEOUT", source: RESOLVE_SOURCE, retryable: true }] };
  }
  const { city, window } = parsed.data;
  // Item 37: a seed that fails its check is skipped and counted, never thrown.
  const seeds: MatchTarget[] = [];
  let seedsSkipped = 0;
  for (const raw of parsed.data.seeds) {
    const seed = seedSchema.safeParse(raw);
    if (seed.success) {
      seeds.push(targetOf(seed.data));
    } else {
      seedsSkipped += 1;
    }
  }
  const clock: ScoringClock = {
    now: new Date(input.now),
    lookbackDays: input.lookback_days ?? DEFAULT_LOOKBACK_DAYS,
    timeZone: city.time_zone,
  };
  const cityWords = cityWordsOf(city);
  const context: DraftContext = { window, clock };
  const lookups = new Lookups(city, seeds, deps);
  const outcomes = new Map<string, Outcome>();
  const unresolved = new Set<string>();
  const tagFailed = new Set<string>();
  const dropped = new Set<SocialSignal>();
  const results: { readonly draft: Draft; readonly outcome: Outcome }[] = [];

  const draftsOf = (signals: readonly SocialSignal[]): Draft[] =>
    groupCandidates(signals, cityWords)
      .map((group) => draftOf(group, context))
      .filter(isKept);

  const lookUp = async (drafts: readonly Draft[], keep: boolean): Promise<void> => {
    for (const draft of [...drafts].sort(queueOrder)) {
      const key = draft.group.key;
      const outcome = outcomes.get(key) ?? (await lookups.resolve(draft.group));
      outcomes.set(key, outcome);
      if (keep) {
        results.push({ draft, outcome });
      }
      if (draft.group.tagged && outcome.kind !== "match") {
        tagFailed.add(key);
        unresolved.add(key);
        if (outcome.kind === "no_match") {
          for (const sighting of draft.group.sightings.filter((entry) => entry.tag)) {
            dropped.add(sighting.signal);
          }
        }
      }
    }
  };

  // Step 2: places with a location tag.
  await lookUp(
    draftsOf(input.signals).filter((draft) => draft.kind === "place" && draft.group.tagged),
    false,
  );
  // Step 3: the other places, then the events.
  const drafts = draftsOf(input.signals.filter((signal) => !dropped.has(signal)));
  await lookUp(
    drafts.filter((draft) => draft.kind === "place"),
    true,
  );
  await lookUp(
    drafts.filter((draft) => draft.kind === "event"),
    true,
  );

  // Step 4: the output, without every dropped post.
  const finals: { readonly draft: Draft; readonly placeId: GooglePlaceId | null; readonly score: number | null }[] = [];
  for (const { draft, outcome } of results) {
    const key = draft.group.key;
    const group = withoutDropped(draft.group, dropped);
    const current = draftOf(group, context);
    const match = outcome.kind === "match" ? outcome : null;
    const placeId = match === null ? null : match.placeId;
    if (tagFailed.has(key) || group.sightings.length === 0 || !isKept(current)) {
      continue;
    }
    if (placeId === null && current.kind === "place") {
      unresolved.add(key);
      continue;
    }
    finals.push({ draft: current, placeId, score: match === null ? null : match.score });
  }
  const byId = new Map<string, Entry>();
  for (const { draft, placeId, score } of finals.sort((a, b) => queueOrder(a.draft, b.draft))) {
    const entry: Entry = { candidate: candidateOf(draft, placeId), score, key: draft.group.key };
    const same = byId.get(entry.candidate.id);
    byId.set(entry.candidate.id, same === undefined ? entry : mergePlaces(same, entry));
  }

  const tags = locationIds(finals);

  // Step 5: the output cap.
  const all = [...byId.values()].map((entry) => entry.candidate);
  const candidates = all.slice(0, CANDIDATES_MAX);
  const errors = [...lookups.errors.values()];
  return {
    candidates,
    location_ids: tags,
    lookups_used: lookups.used,
    unresolved: unresolved.size,
    dropped_over_cap: all.length - candidates.length,
    seeds_skipped: seedsSkipped,
    errors,
    partial: errors.length > 0,
  };
}
