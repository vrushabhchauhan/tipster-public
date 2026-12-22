// The Reddit trend source through Firecrawl Alexandria (TIP-304, plan §4.6 step 2).
//
// Catalog (free catalog search, docs/notes/tip-303-304.md): provider `anyapi`, capability
// `reddit/subreddit-search`, options `subreddit` (required, without "r/"), `query`, `sort`
// (`relevance`, `hot`, `top`, `new`, `comments`) and `timeframe` (`all` to `hour`). A trend run
// makes 2 place searches and 1 event search in the city's subreddits (`CityConfig.subreddits`),
// 3 calls, 15 credits. Each call asks for the most relevant posts of the last month, at most 50
// rows (`max_items`, which the catalog says does not change the price).
//
// The shared parts (flow, cleaning, links) are in `social.ts`.
import { z } from "zod";
import { isRecord } from "../../net/clients/errors.js";
import type { SourceContext } from "../../prices/source.js";
import { SUBREDDIT_PATTERN, type CityConfig } from "../../regions/index.js";
import {
  REDDIT_POST_ID,
  SOCIAL_CAPABILITIES,
  SOCIAL_POSTS_MAX,
  SOCIAL_TOPICS,
  checkQuery,
  dateRegionOf,
  postedAtOf,
  redditPathOf,
  redditPostLink,
  regionOf,
  runSocialCall,
  stringOf,
  textPartsOf,
  type DateRegion,
  type SocialPost,
  type SocialResult,
  type SocialTopic,
} from "./social.js";

/**
 * The search texts of one trend run, in order: 2 for places and 1 for events (plan §4.6 step 2).
 * They are a first choice: TIP-314 tunes them on recorded data. They hold no region value.
 */
export const REDDIT_SEARCHES: readonly (readonly [SocialTopic, string])[] = [
  ["place", "new cafe"],
  ["place", "hidden gem"],
  ["event", "events"],
];

/** A search text: a letter or digit first, then letters, digits, spaces, "'", "&" and "-". */
const SEARCH_TEXT = /^[\p{L}\p{N}][\p{L}\p{N} '&-]{0,99}$/u;

/** One subreddit search. */
export const subredditQuerySchema = z.strictObject({
  /** The subreddit without "r/", in lower case, as in `CityConfig.subreddits`. */
  subreddit: z.string().regex(SUBREDDIT_PATTERN),
  /** The search text, 1 to 100 characters. */
  query: z.string().regex(SEARCH_TEXT),
  topic: z.enum(SOCIAL_TOPICS),
  /** Region id. Defaults to the default region. */
  region: z.string().optional(),
});

/** One subreddit search. */
export type SubredditQuery = z.input<typeof subredditQuerySchema>;

/**
 * The subreddit searches of one trend run for `city`: the {@link REDDIT_SEARCHES} in order, on the
 * city's subreddits in turn. A city with no subreddit gets no search.
 */
export function redditSeeds(city: CityConfig): SubredditQuery[] {
  const count = city.subreddits.length;
  return REDDIT_SEARCHES.flatMap(([topic, query], index) =>
    city.subreddits.slice(index % count, (index % count) + 1).map((subreddit) => ({ subreddit, query, topic, region: city.region })),
  );
}

/** The post id of a `t3_<id>` full name, or undefined. */
function idOfFullName(value: unknown): string | undefined {
  const name = stringOf(value);
  return name?.startsWith("t3_") === true ? idOf(name.slice(3)) : undefined;
}

/** `value` when it is a base-36 post id, else undefined. */
function idOf(value: unknown): string | undefined {
  const id = stringOf(value);
  return id !== undefined && REDDIT_POST_ID.test(id) ? id : undefined;
}

/** The fields that can mark a Reddit post as adult (unverified names, M3-CEO-3 rule 5). */
export const ADULT_FLAGS = ["over_18", "over18", "nsfw"] as const;

/** True when a row may be adult: one flag is true, or no flag is false (fail closed). */
function mayBeAdult(row: Record<string, unknown>): boolean {
  const flags = ADULT_FLAGS.map((name) => row[name]);
  return flags.includes(true) || !flags.includes(false);
}

/**
 * Reads one Reddit post row of `subreddit` (unverified field names: `id`, `name`, `permalink`,
 * `url`, `subreddit`, `title`, `selftext`, `created_utc` or `created_at`, and the
 * {@link ADULT_FLAGS}). The post id is `id`, else the `t3_` full name, else the id in the
 * permalink or link. Dropped: a row with no id, a row that may be adult, and a row whose
 * subreddit echo or permalink names another subreddit. The link needs the subreddit echo, or a
 * permalink on that subreddit with the same id, else it is null (M3-CEO-3 rule 5). The excerpt
 * is the title and the text. Author fields are never read. `region` anchors the event dates.
 */
export function redditPostOf(raw: unknown, subreddit: string, region: DateRegion): SocialPost | undefined {
  if (!isRecord(raw) || mayBeAdult(raw)) {
    return undefined;
  }
  const echoed = stringOf(raw.subreddit)?.toLowerCase();
  const permalink = redditPathOf(raw.permalink);
  if ((echoed !== undefined && echoed !== subreddit) || (permalink !== undefined && permalink.subreddit !== subreddit)) {
    return undefined;
  }
  const id = idOf(raw.id) ?? idOfFullName(raw.name) ?? permalink?.id ?? redditPathOf(raw.url)?.id;
  if (id === undefined) {
    return undefined;
  }
  const onSubreddit = echoed === subreddit || permalink?.id === id;
  const text = [stringOf(raw.title), stringOf(raw.selftext)].filter((part) => part !== undefined).join("\n");
  const postedAt = postedAtOf(raw.created_utc ?? raw.created_at);
  return {
    post_id: id,
    posted_at: postedAt,
    ...textPartsOf(text, { ...region, postedAt }),
    link: onSubreddit ? redditPostLink(subreddit, id) : null,
    location: null,
  };
}

/**
 * Searches the posts of one subreddit (5 credits, unverified until TIP-311).
 *
 * @throws ClientError `INVALID_INPUT` for a bad query, before any request. Any other code of
 *   ADR-003 §6 from the call.
 */
export async function searchSubreddit(query: SubredditQuery, ctx: SourceContext): Promise<SocialResult> {
  const { subreddit, query: text, topic, region } = checkQuery(subredditQuerySchema, query);
  const regionId = regionOf(region);
  const dates = dateRegionOf(regionId);
  return runSocialCall(
    {
      capability: SOCIAL_CAPABILITIES.subreddit,
      options: { subreddit, query: text, sort: "relevance", timeframe: "month", max_items: SOCIAL_POSTS_MAX },
      regionId,
      read: (raw) => redditPostOf(raw, subreddit, dates),
    },
    { source: "reddit", topic, seed: { kind: "subreddit", value: subreddit, query: text } },
    ctx,
  );
}
