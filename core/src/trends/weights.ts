/**
 * The weights and limits of trend scoring (TIP-308, plan §4.6 step 7, M3-CEO-1). This file is
 * the only place that holds them. TIP-314 tunes the weights and the scales on recorded data and
 * changes only this file. The values do not depend on the region. A region adapter can give its
 * own `ScoringWeights` (ADR-003 §1 `scoring`), and the scoring functions take them as an argument.
 */
import { z } from "zod";

/** Largest value of one weight or bonus. It keeps every score finite. */
export const WEIGHT_MAX = 10;

/** Largest value of the Maps ratio cap. */
export const MAPS_RATIO_CAP_MAX = 100;

/** Largest value of one scale. */
export const SCALE_MAX = 1_000_000_000;

const weight = z.number().min(0).max(WEIGHT_MAX);
const scale = z.number().min(1).max(SCALE_MAX);

/**
 * `ScoringWeights` (ADR-003 §1): the weight of each source part, the two bonuses, the cap of the
 * Maps growth ratio and the scale of each source. A count at its scale or above gives a
 * normalized value of 1 (M3-CEO-1 rule 1). Every value is a finite number.
 */
export const scoringWeightsSchema = z.strictObject({
  /** Weight of the Maps part. */
  maps: weight,
  /** Weight of the Instagram part. */
  instagram: weight,
  /** Weight of the Reddit part. */
  reddit: weight,
  /** Added once for each agreeing source after the first one. */
  agreeing_source_bonus: weight,
  /** Added once when the place is a new opening. */
  new_opening_bonus: weight,
  /** The cap of the Maps growth ratio `(recent + 1) / (previous + 1)`. */
  maps_ratio_cap: z.number().min(1).max(MAPS_RATIO_CAP_MAX),
  /** Maps ratings in one month that give a normalized value of 1. */
  maps_scale: scale,
  /** Recent Instagram posts that give a normalized value of 1. */
  instagram_scale: scale,
  /** Recent Reddit posts that give a normalized value of 1. */
  reddit_scale: scale,
});

/** A `ScoringWeights` value. */
export type ScoringWeights = z.infer<typeof scoringWeightsSchema>;

/**
 * The weights of plan §4.6 step 7: Maps 0.40, Instagram 0.35, Reddit 0.25, +0.10 for each
 * agreeing source after the first, +0.10 for a new opening, Maps ratio cap 3. The scales are
 * first guesses (M3-CEO-1 rule 1, docs/notes/tip-308.md): 200 Maps ratings in a month, 30
 * recent Instagram posts and 10 recent Reddit posts. None of these values is tuned yet (TIP-314).
 */
export const DEFAULT_TREND_WEIGHTS: Readonly<ScoringWeights> = Object.freeze({
  maps: 0.4,
  instagram: 0.35,
  reddit: 0.25,
  agreeing_source_bonus: 0.1,
  new_opening_bonus: 0.1,
  maps_ratio_cap: 3,
  maps_scale: 200,
  instagram_scale: 30,
  reddit_scale: 10,
});

/** A place or a post-based event needs at least this many evidence links to be ranked (M3 exit 1). */
export const MIN_EVIDENCE_LINKS = 2;

/** A District event needs at least this many evidence links: its District listing (M3-CEO-1 rule 3). */
export const MIN_DISTRICT_EVIDENCE_LINKS = 1;

/** The result shows at most this many evidence links for one place or event. */
export const MAX_EVIDENCE_LINKS = 5;

/** The number of places and of events that a result returns when the input names no limit. */
export const DEFAULT_TREND_LIMIT = 10;

/** The largest limit that an input can ask for. */
export const TREND_LIMIT_MAX = 50;

/** A post counts as recent when it is at most this many local days old and the input names no lookback. */
export const DEFAULT_LOOKBACK_DAYS = 30;

/** The largest lookback that an input can ask for. */
export const LOOKBACK_DAYS_MAX = 90;
