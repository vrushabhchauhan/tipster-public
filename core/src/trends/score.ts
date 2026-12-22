/**
 * Trend scoring (TIP-308, plan §4.6 step 7, M3-CEO-1). Pure and deterministic: no network, no
 * file, no clock of its own and no language model. The same input and weights always give the
 * same result, and the order of the candidates and of their posts does not change the result.
 *
 * The rule:
 *
 * - A source value is normalized to 0–1: `norm(x, scale) = min(1, log1p(x) / log1p(scale))`.
 * - Maps part = `norm(recent, maps scale) × min(cap, ratio) / cap`, with
 *   `ratio = (recent + 1) / (previous + 1)`. `recent` is the number of Maps ratings in the last
 *   full local month before `now`, and `previous` is the number in the month before that.
 *   When one of the two months is before the trend's `complete_from` (TIP-317, M3-CEO-8), the
 *   ratio is 1: a cut month of a 60-review sample never shows growth. When the last full month
 *   itself is before `complete_from`, `recent` is 60, the full sample, as a lower bound.
 * - Instagram part = `norm(recent Instagram posts, Instagram scale)`. Reddit part the same.
 *   A post is recent when `posted_at` ≤ `now` and its local day is one of the last
 *   `lookback_days` local days, today included. Links count once in canonical form (links.ts).
 * - Score = the weighted parts, plus the agreement bonus for each agreeing source after the
 *   first, plus the new-opening bonus. Maps agrees when its ratio is above 1. Instagram and
 *   Reddit agree when their part is above 0.
 * - An event is kept only when one of its dates is inside the window. A District event needs
 *   its listing link (1 link). Every other candidate needs 2 distinct recent post links.
 * - Places and events are ranked apart: score from high to low, then more evidence links
 *   first, then candidate id in code-unit order.
 *
 * Local days and months use the time zone of the input (the region locale). The weights and
 * scales are in `weights.ts`.
 */
import {
  MAPS_SAMPLE_FULL,
  MENTIONS_MAX,
  trendScoreInputSchema,
  type MapsTrend,
  type ScoreParts,
  type ScoreSignals,
  type ScoredTrend,
  type TrendCandidate,
  type TrendEvidence,
  type TrendMention,
  type TrendScoreInputIn,
  type TrendScoreResult,
  type TrendWindow,
} from "./contracts.js";
import { canonicalUrl } from "./links.js";
import {
  DEFAULT_TREND_WEIGHTS,
  MAX_EVIDENCE_LINKS,
  MIN_DISTRICT_EVIDENCE_LINKS,
  MIN_EVIDENCE_LINKS,
  scoringWeightsSchema,
  type ScoringWeights,
} from "./weights.js";

const DAY_MS = 86_400_000;

/** The clock of one scoring run: the time, the post lookback in local days and the time zone. */
export interface ScoringClock {
  readonly now: Date;
  readonly lookbackDays: number;
  readonly timeZone: string;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const known = formatters.get(timeZone);
  if (known !== undefined) {
    return known;
  }
  const created = new Intl.DateTimeFormat("en", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  formatters.set(timeZone, created);
  return created;
}

/** The local year, month (1 to 12) and day of `time` (ms since the epoch) in `timeZone`. */
export function localDate(time: number, timeZone: string): { year: number; month: number; day: number } {
  const values: Record<string, string> = {};
  for (const part of formatterFor(timeZone).formatToParts(time)) {
    values[part.type] = part.value;
  }
  return { year: Number(values.year), month: Number(values.month), day: Number(values.day) };
}

/** The local day number of `time` in `timeZone`: days since 1970-01-01 of the local calendar. */
export function localDayNumber(time: number, timeZone: string): number {
  const { year, month, day } = localDate(time, timeZone);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

/** The local month number of `time` in `timeZone`: year × 12 + month − 1. */
export function localMonthNumber(time: number, timeZone: string): number {
  const { year, month } = localDate(time, timeZone);
  return year * 12 + month - 1;
}

/** The number of a `YYYY-MM` month: year × 12 + month − 1. */
export function monthNumber(month: string): number {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
}

/**
 * The Maps ratings of the last full local month before the month `currentMonth` (a month
 * number) and of the month before that. A month that is not in the trend counts as 0. No trend
 * gives 0 and 0. When the last full month is before the trend's `complete_from`, the place had a
 * full sample of reviews in about one month, so `recent` is {@link MAPS_SAMPLE_FULL} as a lower
 * bound (TIP-317, spec item 21).
 */
export function mapsCounts(trend: MapsTrend | null, currentMonth: number): { recent: number; previous: number } {
  const from = trend?.complete_from;
  if (from !== undefined && currentMonth - 1 < monthNumber(from)) {
    // No listed month is before complete_from, so the month before is not listed either.
    return { recent: MAPS_SAMPLE_FULL, previous: 0 };
  }
  let recent = 0;
  let previous = 0;
  for (const entry of trend?.months ?? []) {
    const number = monthNumber(entry.month);
    if (number === currentMonth - 1) {
      recent = entry.ratings;
    } else if (number === currentMonth - 2) {
      previous = entry.ratings;
    }
  }
  return { recent, previous };
}

/** A count normalized to 0–1: `min(1, log1p(count) / log1p(scale))`. `scale` is at least 1. */
export function normalized(count: number, scale: number): number {
  return Math.min(1, Math.log1p(count) / Math.log1p(scale));
}

/**
 * True when both scored months of a trend are complete: the trend has no `complete_from`, or the
 * month before `currentMonth` (a month number) and the month before that are not before it
 * (TIP-317). No trend is complete: it gives 0 and 0.
 */
export function mapsComplete(trend: MapsTrend | null, currentMonth: number): boolean {
  const from = trend?.complete_from;
  return from === undefined || currentMonth - 2 >= monthNumber(from);
}

/** The Maps growth ratio `(recent + 1) / (previous + 1)`. */
export function mapsRatio(recent: number, previous: number): number {
  return (recent + 1) / (previous + 1);
}

/**
 * The Maps part before its weight: `norm(recent, scale) × min(cap, ratio) / cap`, 0 to 1. The
 * ratio defaults to {@link mapsRatio}. Scoring gives 1 for a trend whose two months are not both
 * complete ({@link mapsComplete}).
 */
export function mapsValue(
  recent: number,
  previous: number,
  weights: Pick<ScoringWeights, "maps_scale" | "maps_ratio_cap">,
  ratio: number = mapsRatio(recent, previous),
): number {
  return normalized(recent, weights.maps_scale) * (Math.min(weights.maps_ratio_cap, ratio) / weights.maps_ratio_cap);
}

/** One post as evidence: it always has a time. */
export type PostEvidence = TrendEvidence & { readonly posted_at: string };

/** Orders posts from new to old, then by URL in code-unit order. */
function newestFirst(a: PostEvidence, b: PostEvidence): number {
  const byTime = Date.parse(b.posted_at) - Date.parse(a.posted_at);
  if (byTime !== 0) {
    return byTime;
  }
  return a.url < b.url ? -1 : Number(a.url > b.url);
}

/**
 * True when a post at `time` (written as `postedAt`) is newer than a post written as `knownAt`.
 * Two forms of the same time (for example with and without milliseconds) compare as text, so the
 * order of the posts does not change which one stays.
 */
function isNewer(postedAt: string, time: number, knownAt: string): boolean {
  const known = Date.parse(knownAt);
  return time > known || (time === known && postedAt < knownAt);
}

/** True when a post at `time` is recent for `clock` (see the module rule). */
export function isRecent(time: number, clock: ScoringClock): boolean {
  const end = clock.now.getTime();
  // A post more than lookback + 2 days old is never in the last local days, in any time zone.
  if (time > end || time <= end - (clock.lookbackDays + 2) * DAY_MS) {
    return false;
  }
  return localDayNumber(time, clock.timeZone) > localDayNumber(end, clock.timeZone) - clock.lookbackDays;
}

/**
 * The distinct recent posts of a candidate in canonical link form, newest first. Of the recent
 * posts with the same canonical link, the newest one stays. A post with the link `except` (the
 * canonical District listing link) is left out.
 */
export function recentEvidence(mentions: readonly TrendMention[], clock: ScoringClock, except?: string): PostEvidence[] {
  const byUrl = new Map<string, PostEvidence>();
  for (const mention of mentions) {
    const time = Date.parse(mention.posted_at);
    const url = canonicalUrl(mention.url);
    if (url === except || !isRecent(time, clock)) {
      continue;
    }
    const known = byUrl.get(url);
    if (known === undefined || isNewer(mention.posted_at, time, known.posted_at)) {
      byUrl.set(url, { source: mention.source, url, posted_at: mention.posted_at });
    }
  }
  return [...byUrl.values()].sort(newestFirst);
}

/** The event dates inside the window, sorted and each once. */
export function datesInWindow(dates: readonly string[], window: TrendWindow): string[] {
  return [...new Set(dates.filter((date) => date >= window.start && date <= window.end))].sort();
}

/** The score of one candidate, its parts, its signals and its distinct evidence. */
export interface CandidateScore {
  readonly score: number;
  readonly parts: ScoreParts;
  readonly signals: ScoreSignals;
  /** The District listing first, if any, then the recent posts, newest first. */
  readonly evidence: readonly TrendEvidence[];
}

/** Scores one candidate by the rule of this module. The candidate must be valid. */
export function scoreCandidate(
  candidate: TrendCandidate,
  clock: ScoringClock,
  weights: ScoringWeights = DEFAULT_TREND_WEIGHTS,
): CandidateScore {
  const listing = candidate.listing_url === undefined ? [] : [canonicalUrl(candidate.listing_url)];
  const posts = recentEvidence(candidate.mentions, clock, listing[0]);
  const instagramRecent = posts.filter((item) => item.source === "instagram").length;
  const redditRecent = posts.length - instagramRecent;
  const currentMonth = localMonthNumber(clock.now.getTime(), clock.timeZone);
  const maps = mapsCounts(candidate.maps_trend, currentMonth);

  // A cut month claims no growth, so Maps does not agree (TIP-317, M3-CEO-8 ruling 1).
  const ratio = mapsComplete(candidate.maps_trend, currentMonth) ? mapsRatio(maps.recent, maps.previous) : 1;
  const mapsRaw = mapsValue(maps.recent, maps.previous, weights, ratio);
  const instagramRaw = normalized(instagramRecent, weights.instagram_scale);
  const redditRaw = normalized(redditRecent, weights.reddit_scale);
  const agreeing = [ratio > 1, instagramRaw > 0, redditRaw > 0].filter(Boolean).length;

  const parts: ScoreParts = {
    maps: weights.maps * mapsRaw,
    instagram: weights.instagram * instagramRaw,
    reddit: weights.reddit * redditRaw,
    agreement: weights.agreeing_source_bonus * Math.max(0, agreeing - 1),
    new_opening: candidate.new_opening ? weights.new_opening_bonus : 0,
  };
  const score = parts.maps + parts.instagram + parts.reddit + parts.agreement + parts.new_opening;
  const signals: ScoreSignals = {
    maps_recent: maps.recent,
    maps_previous: maps.previous,
    maps_ratio: ratio,
    maps_value: mapsRaw,
    instagram_recent: instagramRecent,
    reddit_recent: redditRecent,
    mentions_capped: candidate.mentions.length >= MENTIONS_MAX,
    agreeing_sources: agreeing,
  };
  const evidence: TrendEvidence[] = [...listing.map((url): TrendEvidence => ({ source: "district", url, posted_at: null })), ...posts];
  return { score, parts, signals, evidence };
}

/** Orders ranked entries: score from high to low, then more evidence first, then id. */
export function compareRanked(a: Omit<ScoredTrend, "rank">, b: Omit<ScoredTrend, "rank">): number {
  if (a.score !== b.score) {
    return b.score - a.score;
  }
  if (a.evidence_count !== b.evidence_count) {
    return b.evidence_count - a.evidence_count;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Scores and ranks the candidates of one trend run (plan §4.6 step 7 and step 8).
 * It parses `input` and `weights` first and throws a `ZodError` when either is not valid.
 */
export function rankTrends(input: TrendScoreInputIn, weights: ScoringWeights = DEFAULT_TREND_WEIGHTS): TrendScoreResult {
  const parsed = trendScoreInputSchema.parse(input);
  const checkedWeights = scoringWeightsSchema.parse(weights);
  const clock: ScoringClock = { now: new Date(parsed.now), lookbackDays: parsed.lookback_days, timeZone: parsed.time_zone };

  const dropped = { event_outside_window: 0, too_few_evidence_links: 0, below_limit: 0 };
  const places: Omit<ScoredTrend, "rank">[] = [];
  const events: Omit<ScoredTrend, "rank">[] = [];

  for (const candidate of parsed.candidates) {
    const eventDates = datesInWindow(candidate.event_dates, parsed.window);
    if (candidate.kind === "event" && eventDates.length === 0) {
      dropped.event_outside_window += 1;
      continue;
    }
    const scored = scoreCandidate(candidate, clock, checkedWeights);
    const needed = candidate.source === "district" ? MIN_DISTRICT_EVIDENCE_LINKS : MIN_EVIDENCE_LINKS;
    if (scored.evidence.length < needed) {
      dropped.too_few_evidence_links += 1;
      continue;
    }
    const entry: Omit<ScoredTrend, "rank"> = {
      id: candidate.id,
      kind: candidate.kind,
      source: candidate.source,
      name: candidate.name,
      google_place_id: candidate.google_place_id,
      google_maps_uri: candidate.google_maps_uri ?? null,
      score: scored.score,
      parts: scored.parts,
      signals: scored.signals,
      evidence_count: scored.evidence.length,
      evidence: scored.evidence.slice(0, MAX_EVIDENCE_LINKS),
      google_rating: candidate.google_rating,
      new_opening_reason: candidate.new_opening_reason ?? null,
      event_dates: eventDates,
    };
    (candidate.kind === "place" ? places : events).push(entry);
  }

  const rank = (entries: Omit<ScoredTrend, "rank">[]): ScoredTrend[] => {
    const sorted = entries.sort(compareRanked);
    dropped.below_limit += Math.max(0, sorted.length - parsed.limit);
    return sorted.slice(0, parsed.limit).map((entry, index) => ({ rank: index + 1, ...entry }));
  };

  return { places: rank(places), events: rank(events), dropped, weights: checkedWeights };
}
