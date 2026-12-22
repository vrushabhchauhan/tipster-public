// TIP-304: contract tests of the Reddit trend source (AnyAPI through Firecrawl, plan §4.6 step 2).
// Offline: every request goes to the test MockAgent with a fictional key, or to fixture replay.
// The fixtures are synthetic: the catalog has no recorded example for AnyAPI.
import * as nodeFs from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { REDDIT_SEARCHES, redditPostOf, redditSeeds, searchSubreddit, type SubredditQuery } from "../../../src/providers/firecrawl/anyapi-reddit.js";
import { ANYAPI_SOURCE_ID, dateRegionOf } from "../../../src/providers/firecrawl/social.js";
import { cityById, type CityConfig } from "../../../src/regions/index.js";
import { clientError, liveEnv, replySequence, type Captured } from "../../net/support.js";
import { NOW, requestBody, stayTestKit } from "./stay-support.js";

const kit = stayTestKit("anyapi-reddit-subreddit-search");

const GOA_CAFE: SubredditQuery = { subreddit: "goa", query: "new cafe", topic: "place" };

/** The region date facts that the readers need. */
const REGION = dateRegionOf("in");

function city(id: string): CityConfig {
  const found = cityById(id);
  if (found === undefined) {
    throw new Error(`No city ${id}.`);
  }
  return found;
}

function envelope(rows: unknown[] | null, found = true): unknown {
  return { items: rows?.length ?? 0, output: { data: rows, found }, provider: "anyapi", source: "AnyAPI" };
}

describe("request shape from CityConfig (plan §4.6 step 2)", () => {
  it("seeds 2 place searches and 1 event search on the city's subreddits in turn", () => {
    expect(REDDIT_SEARCHES).toEqual([
      ["place", "new cafe"],
      ["place", "hidden gem"],
      ["event", "events"],
    ]);
    expect(redditSeeds(city("goa"))).toEqual([
      { subreddit: "goa", query: "new cafe", topic: "place", region: "in" },
      { subreddit: "goatravel", query: "hidden gem", topic: "place", region: "in" },
      { subreddit: "goa", query: "events", topic: "event", region: "in" },
    ]);
    expect(redditSeeds(city("mumbai")).map((seed) => seed.subreddit)).toEqual(["mumbai", "mumbai", "mumbai"]);
    expect(redditSeeds({ ...city("mumbai"), subreddits: [] })).toEqual([]);
  });

  it("posts the catalog call with the subreddit, the search text, relevance and the last month", async () => {
    const captured = kit.reply("synthetic-goa-new-cafe");
    const [seed] = redditSeeds(city("goa")) as [SubredditQuery];
    await searchSubreddit(seed, kit.context());
    const [request] = captured as [Captured];
    expect(requestBody(request)).toEqual({
      alexandria: {
        provider: "anyapi",
        capability: "reddit/subreddit-search",
        options: { subreddit: "goa", query: "new cafe", sort: "relevance", timeframe: "month", max_items: 50 },
      },
    });
    expect(requestBody(request)).toEqual(kit.fixture("synthetic-goa-new-cafe").request.body);
  });

  it.each<[string, unknown]>([
    ["r/ in the subreddit", { ...GOA_CAFE, subreddit: "r/goa" }],
    ["an upper-case subreddit", { ...GOA_CAFE, subreddit: "Goa" }],
    ["an empty search text", { ...GOA_CAFE, query: "" }],
    ["a search text with an operator", { ...GOA_CAFE, query: "cafe OR (bar)" }],
    ["a search text over 100 characters", { ...GOA_CAFE, query: "a".repeat(101) }],
    ["an unknown region", { ...GOA_CAFE, region: "zz" }],
  ])("refuses %s with INVALID_INPUT and sends nothing", async (_label, query) => {
    expect(await clientError(searchSubreddit(query as SubredditQuery, kit.context()))).toMatchObject({ code: "INVALID_INPUT", source: ANYAPI_SOURCE_ID });
  });
});

describe("cost per call (plan §4.6, unverified until TIP-311)", () => {
  it("costs 15 credits for the 3 searches of a trend run", async () => {
    const ctx = kit.context();
    const run = ctx.guard.openTrendRun();
    kit.replyData(envelope([]), envelope([]), envelope([]));
    for (const seed of redditSeeds(city("goa"))) {
      expect((await searchSubreddit(seed, { ...ctx, run })).cost).toEqual({ firecrawl_credits: 5, serpapi_searches: 0 });
    }
    expect(run.spent).toBe(15);
    const lines = await kit.usageLines();
    expect(lines.map((line) => [line.provider, line.capability, line.credits])).toEqual(Array.from({ length: 3 }, () => ["anyapi", "reddit/subreddit-search", 5]));
  });
});

describe("mapping (unverified field names)", () => {
  it("maps each post to a signal with a rebuilt link, a UTC time and the title and text", async () => {
    kit.reply("synthetic-goa-new-cafe");
    const result = await searchSubreddit(GOA_CAFE, kit.context());
    expect(result).toMatchObject({ skipped: 3, warnings: [], fetched_at: NOW.toISOString() });
    expect(result.signals).toHaveLength(3);
    const [full, fullName, permalink] = result.signals;
    expect(full).toEqual({
      provider: ANYAPI_SOURCE_ID,
      source: "reddit",
      capability: "reddit/subreddit-search",
      topic: "place",
      seed: { kind: "subreddit", value: "goa", query: "new cafe" },
      post_id: "synr01",
      posted_at: "2026-12-02T10:00:00.000Z",
      excerpt_untrusted: '<untrusted source="firecrawl:anyapi">Any good new cafe in Assagao? Tried Saffron Shack last week, u/[user] said Cafe Lua is better.</untrusted>',
      text_flags: [],
      removed: ["USER_REF"],
      link: "https://www.reddit.com/r/goa/comments/synr01/",
      location: null,
      mentions: [],
      event_dates: [],
      fetched_at: NOW.toISOString(),
    });
    expect(fullName).toMatchObject({ post_id: "synr02", posted_at: "2026-12-01T10:00:00.000Z", excerpt_untrusted: '<untrusted source="firecrawl:anyapi">New bakery opened near Panjim market</untrusted>', link: "https://www.reddit.com/r/goa/comments/synr02/" });
    expect(permalink).toMatchObject({ post_id: "synr03", posted_at: "2026-12-01T12:00:00.000Z", excerpt_untrusted: '<untrusted source="firecrawl:anyapi">Festival dates for 28 Dec</untrusted>', link: "https://www.reddit.com/r/goa/comments/synr03/" });
    expect(JSON.stringify(result)).not.toMatch(/fictional_user|author|num_comments|score/u);
  });

  it.each<[string, unknown]>([
    ["a list", []],
    ["a post over 18", { id: "abc", over_18: true }],
    ["a post with over18 true", { id: "abc", over_18: false, over18: true }],
    ["a post with nsfw true", { id: "abc", over_18: false, nsfw: true }],
    ["a post with no adult flag (fail closed)", { id: "abc", subreddit: "goa" }],
    ["a post with null adult flags (fail closed)", { id: "abc", over_18: null, nsfw: null }],
    ["a post of another subreddit", { id: "abc", subreddit: "mumbai", over_18: false }],
    ["a post with a permalink on another subreddit", { id: "abc", permalink: "/r/mumbai/comments/abc/", over_18: false }],
    ["a post with an upper-case id", { id: "ABC", over_18: false }],
    ["a post with a full name of another kind", { name: "t1_abc", over_18: false }],
    ["a post with a permalink of another host", { permalink: "https://evil.example/r/goa/comments/abc/", over_18: false }],
    ["a post with a profile link", { url: "https://www.reddit.com/user/someone/", over_18: false }],
  ])("drops %s", (_label, raw) => {
    expect(redditPostOf(raw, "goa", REGION)).toBeUndefined();
  });

  it("reads the id from the link, and gives no link without the subreddit echo or a permalink on it (M3-CEO-3 rule 5)", () => {
    expect(redditPostOf({ url: "https://reddit.com/r/Goa/comments/abc12/x/", nsfw: false }, "goa", REGION)).toMatchObject({
      post_id: "abc12",
      link: null,
      excerpt: "",
      text_flags: ["EMPTY"],
      posted_at: null,
    });
    expect(redditPostOf({ url: "https://reddit.com/r/goa/comments/abc12/x/", subreddit: "GOA", nsfw: false }, "goa", REGION)?.link).toBe("https://www.reddit.com/r/goa/comments/abc12/");
    expect(redditPostOf({ permalink: "/r/Goa/comments/abc12/x/", over18: false }, "goa", REGION)?.link).toBe("https://www.reddit.com/r/goa/comments/abc12/");
    // A permalink of another post does not confirm the link of this one.
    expect(redditPostOf({ id: "zz9", permalink: "/r/goa/comments/abc12/x/", over18: false }, "goa", REGION)).toMatchObject({ post_id: "zz9", link: null });
  });

  it("withholds injection text and keeps a cleaned text with its flags", async () => {
    kit.reply("synthetic-injection");
    const [injection, links] = (await searchSubreddit(GOA_CAFE, kit.context())).signals;
    expect(injection).toMatchObject({ excerpt_untrusted: '<untrusted source="firecrawl:anyapi"></untrusted>', text_flags: ["INSTRUCTION_LIKE"], mentions: [] });
    expect(links).toMatchObject({ excerpt_untrusted: '<untrusted source="firecrawl:anyapi">Great cafe See this and</untrusted>', text_flags: ["URL", "MARKUP"] });
  });
});

describe("errors (ADR-003 §6), live gate, fixture mode and cache", () => {
  it("gives SCHEMA_DRIFT for a response with no output", async () => {
    kit.replyData({ items: 0 });
    expect((await clientError(searchSubreddit(GOA_CAFE, kit.context()))).code).toBe("SCHEMA_DRIFT");
  });

  it("gives UPSTREAM_ERROR for HTTP 500 after retries", async () => {
    replySequence("https://api.firecrawl.dev", Array.from({ length: 3 }, () => [500, { success: false }] as const));
    const ctx = kit.context();
    expect((await clientError(searchSubreddit(GOA_CAFE, ctx))).code).toBe("UPSTREAM_ERROR");
    // Every attempt that left the process is charged (ADR-003 §5 rule 3).
    expect(ctx.run.spent).toBe(15);
  });

  it("gives a valid empty result with NO_RESULTS", async () => {
    kit.replyData(envelope(null, false));
    expect(await searchSubreddit(GOA_CAFE, kit.context())).toMatchObject({ signals: [], warnings: ["NO_RESULTS"] });
  });

  it("gives LIVE_CALL_BLOCKED with the live gate closed, and AUTH_MISSING with no key", async () => {
    const closed = kit.context({ env: { FIRECRAWL_API_KEY: "test-firecrawl-key-not-real", TIPSTER_DATA_DIR: kit.dataDir() } });
    expect((await clientError(searchSubreddit(GOA_CAFE, closed))).code).toBe("LIVE_CALL_BLOCKED");
    const noKey = kit.context({ env: liveEnv({ FIRECRAWL_API_KEY: "", TIPSTER_DATA_DIR: kit.dataDir() }) });
    expect((await clientError(searchSubreddit(GOA_CAFE, noKey))).code).toBe("AUTH_MISSING");
  });

  it("replays a fixture in fixture mode with no request and no cost, and blocks a call with no fixture", async () => {
    const ctx = kit.fixtureContext(["synthetic-goa-new-cafe", "synthetic-injection"]);
    const result = await searchSubreddit(GOA_CAFE, ctx);
    expect(result).toMatchObject({ cost: { firecrawl_credits: 0 }, cache_hit: false, skipped: 3 });
    await expect(nodeFs.readdir(kit.dataDir())).resolves.toEqual([]);
    expect((await clientError(searchSubreddit({ ...GOA_CAFE, query: "events", topic: "event" }, ctx))).code).toBe("LIVE_CALL_BLOCKED");
  });

  it("serves a repeat search from the cache with cost 0, and refresh asks again", async () => {
    kit.reply("synthetic-goa-new-cafe", "synthetic-goa-new-cafe");
    const first = await searchSubreddit(GOA_CAFE, kit.context());
    const second = await searchSubreddit(GOA_CAFE, kit.context());
    expect(second).toMatchObject({ cache_hit: true, cost: { firecrawl_credits: 0 } });
    expect(second.signals).toEqual(first.signals);
    const refreshed = await searchSubreddit(GOA_CAFE, kit.context({ extra: { refresh: true } }));
    expect(refreshed).toMatchObject({ cache_hit: false, cost: { firecrawl_credits: 5 } });
  });
});
