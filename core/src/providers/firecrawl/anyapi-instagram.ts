// The Instagram trend source through Firecrawl Alexandria (TIP-303, plan §4.6 steps 2 and 6).
//
// Catalog (free catalog search, docs/notes/tip-303-304.md): provider `anyapi`.
// - `instagram/hashtag-recent-posts`, option `hashtag` (required, without "#"): posts under a
//   hashtag, newest first. A trend run seeds 3 place and 2 event hashtags of the city
//   (`CityConfig.instagram`), 5 calls, 25 credits.
// - `instagram/location-posts`, option `locationId` (required) and `sort` (`ranked` or
//   `recent`): posts tagged at a location. A trend run fetches them for its top 6 places, 6
//   calls, 30 credits. The location id comes from the location tag of a hashtag post.
//
// Both calls ask for at most 50 rows (`max_items`, which the catalog says does not change the
// price). The shared parts (flow, cleaning, links) are in `social.ts`.
import { z } from "zod";
import { isRecord } from "../../net/clients/errors.js";
import type { CityConfig } from "../../regions/index.js";
import { HASHTAG_PATTERN } from "../../regions/index.js";
import type { SourceContext } from "../../prices/source.js";
import {
  NUMERIC_ID,
  SOCIAL_CAPABILITIES,
  SOCIAL_POSTS_MAX,
  SOCIAL_TOPICS,
  IG_SHORTCODE,
  checkQuery,
  cleanSocialText,
  dateRegionOf,
  instagramLocationLink,
  instagramPostLink,
  numericIdOf,
  postedAtOf,
  regionOf,
  runSocialCall,
  shortcodeOfLink,
  stringOf,
  textPartsOf,
  type DateRegion,
  type SocialSignal,
  type SocialPost,
  type SocialResult,
  type SocialTopic,
} from "./social.js";

/** Hashtags per topic in one trend run (plan §4.6 step 2: 3 place and 2 event hashtags). */
export const HASHTAG_SEEDS_PER_TOPIC: Readonly<Record<SocialTopic, number>> = { place: 3, event: 2 };

/** The most location calls in one trend run (plan §4.6 step 6: the top 6 places). */
export const LOCATION_CALLS_MAX = 6;

/** Most characters of a location name (`Text120`). */
const LOCATION_NAME_MAX = 120;

/** One hashtag search. */
export const hashtagQuerySchema = z.strictObject({
  /** The hashtag without "#", as in `CityConfig.instagram`. */
  hashtag: z.string().regex(HASHTAG_PATTERN),
  topic: z.enum(SOCIAL_TOPICS),
  /** Region id. Defaults to the default region. */
  region: z.string().optional(),
});

/** One hashtag search. */
export type HashtagQuery = z.input<typeof hashtagQuerySchema>;

/** One location search. */
export const locationQuerySchema = z.strictObject({
  /** The numeric Instagram location id, from the location tag of a post. */
  location_id: z.string().regex(NUMERIC_ID),
  topic: z.enum(SOCIAL_TOPICS),
  /** Region id. Defaults to the default region. */
  region: z.string().optional(),
});

/** One location search. */
export type LocationQuery = z.input<typeof locationQuerySchema>;

/**
 * The hashtag searches of one trend run for `city`: its first 3 place hashtags, then its first 2
 * event hashtags (plan §4.6 step 2). A city with fewer hashtags gets fewer searches.
 */
export function hashtagSeeds(city: CityConfig): HashtagQuery[] {
  const seeds = (hashtags: readonly string[], topic: SocialTopic): HashtagQuery[] =>
    hashtags.slice(0, HASHTAG_SEEDS_PER_TOPIC[topic]).map((hashtag) => ({ hashtag, topic, region: city.region }));
  return [...seeds(city.instagram.places, "place"), ...seeds(city.instagram.events, "event")];
}

/**
 * The location ids for `instagram/location-posts` (plan §4.6 step 6, M3-CEO-3 rule 8): at most
 * {@link LOCATION_CALLS_MAX} distinct ids of the location tags of `signals`, the id with the most
 * posts first, and the first seen first on a tie. This helper does not check that a location is
 * in the city: TIP-307 does that when it resolves the place.
 */
export function locationSeeds(signals: readonly SocialSignal[]): string[] {
  const counts = new Map<string, number>();
  for (const signal of signals) {
    if (signal.location !== null) {
      counts.set(signal.location.id, (counts.get(signal.location.id) ?? 0) + 1);
    }
  }
  // Array.prototype.sort is stable, so ties keep the first-seen order of the Map.
  return [...counts]
    .sort(([, a], [, b]) => b - a)
    .slice(0, LOCATION_CALLS_MAX)
    .map(([id]) => id);
}

/** The caption text of a row: a string, or an object with a `text` string (unverified shape). */
function captionOf(value: unknown): string {
  return stringOf(isRecord(value) ? value.text : value) ?? "";
}

/**
 * The location tag of a row: `{id or pk, name}` (unverified shape). The id must be numeric. A
 * name that is empty or looks like an instruction is null, and the id stays.
 */
export function locationOf(value: unknown): SocialPost["location"] {
  if (!isRecord(value)) {
    return null;
  }
  const record = value;
  const id = numericIdOf(record.id) ?? numericIdOf(record.pk);
  if (id === undefined) {
    return null;
  }
  const cleaned = cleanSocialText(stringOf(record.name) ?? "", LOCATION_NAME_MAX);
  const usable = !cleaned.flags.includes("INSTRUCTION_LIKE") && !cleaned.flags.includes("EMPTY");
  return { id, name: usable ? cleaned.text : null, link: instagramLocationLink(id) };
}

/**
 * Reads one Instagram post row (unverified field names: `shortcode` or `code`, `id` or `pk`,
 * `url`, `caption`, `taken_at` or `timestamp`, `location`). The post id is the shortcode, from
 * the row or from its link, else the numeric id. A row with neither is dropped. Author fields
 * are never read. `region` anchors the event dates.
 */
export function instagramPostOf(raw: unknown, region: DateRegion): SocialPost | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const row = raw;
  const code = [row.shortcode, row.code].find((value): value is string => typeof value === "string" && IG_SHORTCODE.test(value)) ?? shortcodeOfLink(row.url);
  const postId = code ?? numericIdOf(row.id) ?? numericIdOf(row.pk);
  if (postId === undefined) {
    return undefined;
  }
  const postedAt = postedAtOf(row.taken_at ?? row.timestamp);
  return {
    post_id: postId,
    posted_at: postedAt,
    ...textPartsOf(captionOf(row.caption), { ...region, postedAt }),
    link: code === undefined ? null : instagramPostLink(code),
    location: locationOf(row.location),
  };
}

/**
 * Searches the recent posts under one hashtag (5 credits, unverified until TIP-311).
 *
 * @throws ClientError `INVALID_INPUT` for a bad query, before any request. Any other code of
 *   ADR-003 §6 from the call.
 */
export async function searchHashtagPosts(query: HashtagQuery, ctx: SourceContext): Promise<SocialResult> {
  const { hashtag, topic, region } = checkQuery(hashtagQuerySchema, query);
  const regionId = regionOf(region);
  const dates = dateRegionOf(regionId);
  return runSocialCall(
    {
      capability: SOCIAL_CAPABILITIES.hashtag,
      options: { hashtag, max_items: SOCIAL_POSTS_MAX },
      regionId,
      read: (raw) => instagramPostOf(raw, dates),
    },
    { source: "instagram", topic, seed: { kind: "hashtag", value: hashtag, query: null } },
    ctx,
  );
}

/**
 * Searches the most recent posts tagged at one location (5 credits, unverified until TIP-311).
 *
 * @throws ClientError `INVALID_INPUT` for a bad query, before any request. Any other code of
 *   ADR-003 §6 from the call.
 */
export async function searchLocationPosts(query: LocationQuery, ctx: SourceContext): Promise<SocialResult> {
  const { location_id: locationId, topic, region } = checkQuery(locationQuerySchema, query);
  const regionId = regionOf(region);
  const dates = dateRegionOf(regionId);
  return runSocialCall(
    {
      capability: SOCIAL_CAPABILITIES.location,
      options: { locationId, sort: "recent", max_items: SOCIAL_POSTS_MAX },
      regionId,
      read: (raw) => instagramPostOf(raw, dates),
    },
    { source: "instagram", topic, seed: { kind: "location", value: locationId, query: null } },
    ctx,
  );
}
