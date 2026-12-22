// The stored trend run (TIP-309, M3-CEO-13 ruling 2, plan §4.7). A finished run is kept 24 hours, so a
// repeat run spends no Firecrawl credit and makes no Google Text Search.
//
// What it holds: candidate ids, Google place ids, the cleaned names from the posts (internal),
// evidence links and times, event dates, new-opening flags, Maps month counts and the source list.
// It holds no Google name, address, rating, review count, opening hours or location. Place Details
// run again for each repeat run.
import { z } from "zod";
import { dateSchema, googlePlaceIdSchema, text120Schema } from "../../contracts/formats.js";
import type { CacheSpec } from "../../net/cache/cache.js";
import type { CityConfig } from "../../regions/index.js";
import {
  CANDIDATE_ID_PATTERN,
  CANDIDATES_MAX,
  EVENT_DATES_MAX,
  MENTIONS_MAX,
  mapsTrendSchema,
  trendMentionSchema,
} from "../../trends/contracts.js";

/** One stored candidate. A candidate with event dates is an event, else it is a place. */
export const storedCandidateSchema = z.strictObject({
  id: z.string().regex(CANDIDATE_ID_PATTERN),
  google_place_id: googlePlaceIdSchema.nullable(),
  /** The cleaned name from the posts. Internal: only an event shows it, wrapped as untrusted. */
  name: text120Schema,
  mentions: z.array(trendMentionSchema).max(MENTIONS_MAX),
  event_dates: z.array(dateSchema).max(EVENT_DATES_MAX),
  new_opening: z.boolean(),
  maps_trend: mapsTrendSchema.nullable(),
});

/** A stored candidate. */
export type StoredCandidate = z.infer<typeof storedCandidateSchema>;

/** A stored run. */
export const storedRunSchema = z.strictObject({
  candidates: z.array(storedCandidateSchema).max(CANDIDATES_MAX),
  /** The sources that answered the run. */
  sources_ok: z.array(z.string().min(1).max(100)).max(10),
});

/** A stored run. */
export type StoredRun = z.infer<typeof storedRunSchema>;

/** What identifies a run: the start is the value as given, so a run with the default start keeps its key after midnight. */
export interface RunKey {
  readonly city: CityConfig;
  readonly categories: readonly string[];
  readonly windowDays: number;
  readonly start?: string | undefined;
}

/** The cache entry of a run. */
export function runCacheSpec(key: RunKey): CacheSpec {
  return {
    kind: "trend_run",
    backend: "firecrawl",
    provider: "tipster",
    capability: "trend_run",
    region_id: key.city.region,
    options: { city: key.city.id, categories: [...key.categories], window_days: key.windowDays, start: key.start },
  };
}
