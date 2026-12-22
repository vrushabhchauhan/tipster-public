import { z } from "zod";
import { dateSchema, tripIdSchema } from "../../contracts/index.js";
import { CATEGORY_PATTERN } from "../../providers/google-places/index.js";
import { CITY_ID_PATTERN, REGION_ID_PATTERN } from "../../regions/index.js";
import { CANDIDATE_ID_PATTERN } from "../../trends/contracts.js";
import { PLAN_ID_PATTERN } from "../prices/schemas.js";

/**
 * The `trend_scout` and `region_info` inputs (TIP-309). Strict: an unknown field is
 * `INVALID_INPUT`, as in the other tools. The handler checks the city and the start date.
 */

/** Largest trip window in days. */
export const WINDOW_DAYS_MAX = 30;

/** Furthest start date, in days from today in the city time zone. */
export const START_AHEAD_MAX_DAYS = 365;

/** Most places and, apart, most events of one result. */
export const SCOUT_LIMIT_MAX = 10;

/** Most result ids in one keep step. */
export const KEEP_MAX = 10;

/** The fixed text of the rules that the schema cannot check. It holds no input value. */
export const TREND_RULES = {
  search: "Not valid at city and window_days: a search needs both. Only a keep step can leave them out.",
  keepTrip: "Not valid at trip_id: keep needs trip_id.",
  keepPlan: "Not valid at plan_id: keep needs the plan_id of the search that showed the places and events.",
  keepUnique: "keep must not repeat a result id.",
  tripOnly: "Not valid at trip_id: trip_id is only for a keep step.",
  city: "Not valid at city: must be a city id of the region.",
  start: "Not valid at start: must be from today in the city time zone to 365 days ahead.",
  region: "Not valid at region: unknown region.",
} as const;

/** `trend_scout` input. */
export const trendScoutInputSchema = z.strictObject({
  city: z.string().regex(CITY_ID_PATTERN).optional().describe("A city id of the region. region_info lists them. Needed for a search, not for a keep step."),
  window_days: z
    .number()
    .int()
    .min(1)
    .max(WINDOW_DAYS_MAX)
    .optional()
    .describe("The length of the trip window in days, 1 to 30. Needed for a search, not for a keep step."),
  start: dateSchema.optional().describe("The first day of the window as YYYY-MM-DD. Default: today in the city time zone."),
  category: z
    .string()
    .regex(CATEGORY_PATTERN)
    .optional()
    .describe('A kind of place, for example "cafes" or "new restaurants". It replaces the default searches for cafes and bars.'),
  limit: z.number().int().min(1).max(SCOUT_LIMIT_MAX).optional().describe("Most places and, apart, most events: 1 to 10, default 10."),
  refresh: z.boolean().optional().describe("True skips every cache read."),
  plan_id: z
    .string()
    .regex(PLAN_ID_PATTERN)
    .optional()
    .describe("The plan_id of an earlier result of this server, at most 2 hours old. Leave it out to get a new one. Needed for keep."),
  trip_id: tripIdSchema.optional().describe("The trip to write to. Only for a keep step."),
  keep: z
    .array(z.string().regex(CANDIDATE_ID_PATTERN))
    .min(1)
    .max(KEEP_MAX)
    .refine((ids) => new Set(ids).size === ids.length, { message: TREND_RULES.keepUnique })
    .optional()
    .describe(
      "Result ids (the id of a place or an event) that a search showed under plan_id and that the user chose to keep. With trip_id and plan_id, no search runs and no provider is called: each is written to the trip as an idea.",
    ),
});

/** A checked `trend_scout` input. */
export type TrendScoutInput = z.output<typeof trendScoutInputSchema>;

/** `region_info` input. */
export const regionInfoInputSchema = z.strictObject({
  region: z.string().regex(REGION_ID_PATTERN).optional().describe("A region id. Default: the default region."),
});
