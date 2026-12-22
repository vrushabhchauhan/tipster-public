/**
 * Trend scoring contracts (TIP-308, plan §4.6, M3-CEO-1). The source adapters (TIP-303,
 * TIP-304), the Google Places adapter (TIP-305), entity resolution (TIP-307), the Maps rating
 * trend (TIP-317) and the District events of the skill (TIP-310) build `TrendCandidate` values.
 * The scoring module (`score.ts`) reads only these values, so a new source needs no change to it.
 * Every text field is sanitized before it gets here (TIP-215). Scoring never reads text: it
 * reads counts, dates and links.
 */
import { z } from "zod";
import { dateSchema, googlePlaceIdSchema, text120Schema, timestampSchema, urlSchema } from "../contracts/formats.js";
import { isTimeZone } from "../regions/city-config.js";
import { canonicalUrl } from "./links.js";
import {
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_TREND_LIMIT,
  LOOKBACK_DAYS_MAX,
  MAX_EVIDENCE_LINKS,
  MIN_DISTRICT_EVIDENCE_LINKS,
  MIN_EVIDENCE_LINKS,
  TREND_LIMIT_MAX,
  scoringWeightsSchema,
} from "./weights.js";

/** The sources of a post. A post is one evidence link. */
export const MENTION_SOURCES = ["instagram", "reddit"] as const;

/** One source of a post. */
export type MentionSource = (typeof MENTION_SOURCES)[number];

/** The sources of evidence: posts, and the District listing of a District event. */
export const EVIDENCE_SOURCES = [...MENTION_SOURCES, "district"] as const;

/** One source of evidence. */
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];

/**
 * Where a candidate comes from (M3-CEO-1 rule 3). `posts`: Instagram and Reddit posts, for
 * places and events. `district`: a District event listing, for events only.
 */
export const CANDIDATE_SOURCES = ["posts", "district"] as const;

/** One source of a candidate. */
export type CandidateSource = (typeof CANDIDATE_SOURCES)[number];

/** The kinds of candidate. */
export const CANDIDATE_KINDS = ["place", "event"] as const;

/** One kind of candidate. */
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];

/** Most posts that one candidate can hold. A candidate at this count has `mentions_capped` (M3-CEO-1 rule 6). */
export const MENTIONS_MAX = 10_000;

/**
 * The reviews that the Firecrawl Maps rating trend reads (TIP-317, M3-CEO-8 ruling 1). A sample
 * of this size or more is cut. A last full month before `complete_from` counts this many ratings
 * as a lower bound (M3-CEO-9, spec item 21).
 */
export const MAPS_SAMPLE_FULL = 60;

/** Most months that one Maps rating trend can hold (10 years). */
export const MAPS_MONTHS_MAX = 120;

/** Most event dates that one event can hold. */
export const EVENT_DATES_MAX = 60;

/** Most candidates that one scoring input can hold. */
export const CANDIDATES_MAX = 1000;

/** Largest number of ratings in one month, and of Google ratings in total. */
export const RATING_COUNT_MAX = 1_000_000_000;

/** The earliest year of the run clock. */
export const NOW_YEAR_MIN = 2000;

/** A candidate id: 1 to 300 characters of letters, digits, `_`, `-`, `:` and `.`. */
export const CANDIDATE_ID_PATTERN = /^[A-Za-z0-9_:.-]{1,300}$/;

/** A calendar month as `YYYY-MM`. */
export const MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * One post that names the candidate: an Instagram post or a Reddit post. `url` is the evidence
 * link. `posted_at` is the time of the post in UTC, from the provider.
 */
export const trendMentionSchema = z.strictObject({
  source: z.enum(MENTION_SOURCES),
  url: urlSchema,
  posted_at: timestampSchema,
});

/** A `TrendMention` value. */
export type TrendMention = z.infer<typeof trendMentionSchema>;

/** The number of Maps ratings that a place got in one local calendar month. */
export const mapsMonthSchema = z.strictObject({
  month: z.string().regex(MONTH_PATTERN),
  ratings: z.number().int().min(0).max(RATING_COUNT_MAX),
});

/** A `MapsMonth` value. */
export type MapsMonth = z.infer<typeof mapsMonthSchema>;

/**
 * The Firecrawl Maps monthly rating trend of a place (TIP-317). Each month is in the list at
 * most once. A month that is not in the list counts as 0 ratings, except a month before
 * `complete_from`.
 *
 * `complete_from` (TIP-317, M3-CEO-8 ruling 1): the provider reads only the newest 60 reviews,
 * so a full sample cuts its oldest month. The months before `complete_from` are unknown, not 0,
 * and no month in the list is before it. A trend without it is complete.
 */
export const mapsTrendSchema = z
  .strictObject({
    months: z
      .array(mapsMonthSchema)
      .max(MAPS_MONTHS_MAX)
      .refine((months) => new Set(months.map((entry) => entry.month)).size === months.length, {
        message: "Each month must be in the list at most once.",
      }),
    complete_from: z.string().regex(MONTH_PATTERN).optional(),
  })
  .refine(
    (trend) => {
      const from = trend.complete_from;
      // `YYYY-MM` texts compare in calendar order.
      return from === undefined || trend.months.every((entry) => entry.month >= from);
    },
    { message: "No month may be before complete_from.", path: ["months"] },
  );

/** A `MapsTrend` value. */
export type MapsTrend = z.infer<typeof mapsTrendSchema>;

/**
 * The current Google rating and review count of a place (TIP-305 Place Details). Scoring does
 * not use them (plan §4.6 step 7). The result passes them on to the caller.
 */
export const googleRatingSchema = z.strictObject({
  rating: z.number().min(1).max(5).nullable(),
  count: z.number().int().min(0).max(RATING_COUNT_MAX),
});

/** A `GoogleRating` value. */
export type GoogleRating = z.infer<typeof googleRatingSchema>;

/**
 * One place or event to score. A place has no event dates and the source `posts`. An event has
 * at least one event date. A District event has its District listing link, and no other
 * candidate has one. One canonical URL (links.ts) is in one source only.
 */
export const trendCandidateSchema = z
  .strictObject({
    /** A stable key, unique in one input. TIP-307 uses the Google place id when it has one. */
    id: z.string().regex(CANDIDATE_ID_PATTERN),
    kind: z.enum(CANDIDATE_KINDS),
    /** Where the candidate comes from. Default `posts`. */
    source: z.enum(CANDIDATE_SOURCES).default("posts"),
    /** The sanitized display name. Scoring does not read it. */
    name: text120Schema,
    google_place_id: googlePlaceIdSchema.nullable(),
    /** The Google Maps link of the place, for the "Google Maps" attribution (plan §4.7). Not evidence. */
    google_maps_uri: urlSchema.optional(),
    /** The District listing link of a District event. It counts as one evidence link. */
    listing_url: urlSchema.optional(),
    mentions: z.array(trendMentionSchema).max(MENTIONS_MAX),
    maps_trend: mapsTrendSchema.nullable(),
    google_rating: googleRatingSchema.nullable(),
    /** True when a rule of TIP-307 found that the place opened recently. */
    new_opening: z.boolean(),
    /** Why TIP-307 marked the place as a new opening, in short sanitized text. */
    new_opening_reason: text120Schema.optional(),
    /** The event dates, local to the city. Empty for a place. */
    event_dates: z.array(dateSchema).max(EVENT_DATES_MAX),
  })
  .superRefine((candidate, ctx) => {
    if (candidate.kind === "place" && candidate.event_dates.length > 0) {
      ctx.addIssue({ code: "custom", path: ["event_dates"], message: "A place has no event dates." });
    }
    if (candidate.kind === "event" && candidate.event_dates.length === 0) {
      ctx.addIssue({ code: "custom", path: ["event_dates"], message: "An event needs at least one event date." });
    }
    if (candidate.kind === "place" && candidate.source === "district") {
      ctx.addIssue({ code: "custom", path: ["source"], message: "A place has the source posts." });
    }
    if ((candidate.source === "district") !== (candidate.listing_url !== undefined)) {
      ctx.addIssue({
        code: "custom",
        path: ["listing_url"],
        message: "A District event needs a listing link, and only a District event has one.",
      });
    }
    const sourceOfUrl = new Map<string, MentionSource>();
    for (const mention of candidate.mentions) {
      const url = canonicalUrl(mention.url);
      const known = sourceOfUrl.get(url);
      if (known !== undefined && known !== mention.source) {
        ctx.addIssue({ code: "custom", path: ["mentions"], message: "One URL must be in one source only." });
        return;
      }
      sourceOfUrl.set(url, mention.source);
    }
  });

/** A `TrendCandidate` value as the caller gives it (defaults not applied yet). */
export type TrendCandidateIn = z.input<typeof trendCandidateSchema>;

/** A `TrendCandidate` value, after parsing. */
export type TrendCandidate = z.output<typeof trendCandidateSchema>;

/** The dates of the trip, local to the city, first and last day included. */
export const trendWindowSchema = z
  .strictObject({
    start: dateSchema,
    end: dateSchema,
  })
  .refine((window) => window.start <= window.end, { message: "start must not be after end." });

/** A `TrendWindow` value. */
export type TrendWindow = z.infer<typeof trendWindowSchema>;

/**
 * The input of one scoring run. `now` is the clock of the run. `time_zone` is the IANA time zone
 * of the region locale (M3-CEO-1 rule 4): local days and months use it. A post counts as recent
 * when `posted_at` ≤ `now` and its local day is one of the last `lookback_days` local days,
 * today included. An event is kept only when one of its dates is inside `window`. `limit` caps
 * the places and, separately, the events.
 */
export const trendScoreInputSchema = z
  .strictObject({
    now: timestampSchema.refine((value) => Number(value.slice(0, 4)) >= NOW_YEAR_MIN, {
      message: `The year must be ${String(NOW_YEAR_MIN)} or later.`,
    }),
    time_zone: z.string().refine(isTimeZone, { message: "Must be an IANA time zone." }),
    lookback_days: z.number().int().min(1).max(LOOKBACK_DAYS_MAX).default(DEFAULT_LOOKBACK_DAYS),
    window: trendWindowSchema,
    limit: z.number().int().min(1).max(TREND_LIMIT_MAX).default(DEFAULT_TREND_LIMIT),
    candidates: z.array(trendCandidateSchema).max(CANDIDATES_MAX),
  })
  .refine((input) => new Set(input.candidates.map((candidate) => candidate.id)).size === input.candidates.length, {
    message: "Each candidate id must be unique.",
    path: ["candidates"],
  });

/** A `TrendScoreInput` value as the caller gives it (defaults not applied yet). */
export type TrendScoreInputIn = z.input<typeof trendScoreInputSchema>;

/** A `TrendScoreInput` value, after parsing. */
export type TrendScoreInput = z.output<typeof trendScoreInputSchema>;

/**
 * One evidence link of a scored place or event, in canonical form. `posted_at` is null for a
 * District listing.
 */
export const trendEvidenceSchema = z.strictObject({
  source: z.enum(EVIDENCE_SOURCES),
  url: urlSchema,
  posted_at: timestampSchema.nullable(),
});

/** A `TrendEvidence` value. */
export type TrendEvidence = z.infer<typeof trendEvidenceSchema>;

const finiteScore = z.number().min(0).refine(Number.isFinite, { message: "Must be a finite number." });
const count = z.number().int().min(0);

/**
 * The parts of a score. Each part is the amount it adds to the score, after its weight, so the
 * parts add up to the score.
 */
export const scorePartsSchema = z.strictObject({
  maps: finiteScore,
  instagram: finiteScore,
  reddit: finiteScore,
  agreement: finiteScore,
  new_opening: finiteScore,
});

/** A `ScoreParts` value. */
export type ScoreParts = z.infer<typeof scorePartsSchema>;

/** The raw counts and values that the score parts come from, before any weight. */
export const scoreSignalsSchema = z.strictObject({
  /**
   * Maps ratings in the last full local month before `now`. When that month is before the trend's
   * `complete_from`, it is `MAPS_SAMPLE_FULL` (60), a lower bound (TIP-317).
   */
  maps_recent: count,
  /** Maps ratings in the month before that. */
  maps_previous: count,
  /**
   * The Maps growth ratio `(recent + 1) / (previous + 1)`, before the cap. It is 1 when one of
   * the two months is before the trend's `complete_from` (TIP-317).
   */
  maps_ratio: finiteScore,
  /** The Maps part before its weight, 0 to 1. */
  maps_value: finiteScore,
  /** Distinct recent Instagram post links. */
  instagram_recent: count,
  /** Distinct recent Reddit post links. */
  reddit_recent: count,
  /** True when the candidate held `MENTIONS_MAX` posts, so the true counts can be higher. */
  mentions_capped: z.boolean(),
  /** The agreeing sources (0 to 3): Maps when its ratio is above 1, a post source when its part is above 0. */
  agreeing_sources: z.number().int().min(0).max(3),
});

/** A `ScoreSignals` value. */
export type ScoreSignals = z.infer<typeof scoreSignalsSchema>;

/** One ranked place or event. */
export const scoredTrendSchema = z
  .strictObject({
    /** 1 for the highest score. Places and events have their own ranks. */
    rank: z.number().int().min(1),
    id: z.string().regex(CANDIDATE_ID_PATTERN),
    kind: z.enum(CANDIDATE_KINDS),
    source: z.enum(CANDIDATE_SOURCES),
    name: text120Schema,
    google_place_id: googlePlaceIdSchema.nullable(),
    google_maps_uri: urlSchema.nullable(),
    score: finiteScore,
    parts: scorePartsSchema,
    signals: scoreSignalsSchema,
    /** The number of distinct evidence links: the District listing, if any, and the recent posts. */
    evidence_count: z.number().int().min(MIN_DISTRICT_EVIDENCE_LINKS),
    /** The District listing first, then the newest recent posts. At most `MAX_EVIDENCE_LINKS`. */
    evidence: z.array(trendEvidenceSchema).min(MIN_DISTRICT_EVIDENCE_LINKS).max(MAX_EVIDENCE_LINKS),
    google_rating: googleRatingSchema.nullable(),
    new_opening_reason: text120Schema.nullable(),
    /** For an event: its dates inside the window. Empty for a place. */
    event_dates: z.array(dateSchema),
  })
  .refine((entry) => entry.source === "district" || entry.evidence.length >= MIN_EVIDENCE_LINKS, {
    message: `A place or a post-based event needs at least ${String(MIN_EVIDENCE_LINKS)} evidence links.`,
    path: ["evidence"],
  });

/** A `ScoredTrend` value. */
export type ScoredTrend = z.infer<typeof scoredTrendSchema>;

/** The result of one scoring run. */
export const trendScoreResultSchema = z.strictObject({
  places: z.array(scoredTrendSchema).max(TREND_LIMIT_MAX),
  events: z.array(scoredTrendSchema).max(TREND_LIMIT_MAX),
  /** The candidates that were not ranked, by reason. A candidate counts under one reason only. */
  dropped: z.strictObject({
    /** Events with no date inside the window. */
    event_outside_window: count,
    /** Candidates with too few distinct evidence links (2, or 1 for a District event). */
    too_few_evidence_links: count,
    /** Candidates that ranked below the limit. */
    below_limit: count,
  }),
  weights: scoringWeightsSchema,
});

/** A `TrendScoreResult` value. */
export type TrendScoreResult = z.infer<typeof trendScoreResultSchema>;
