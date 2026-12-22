// TIP-225: the event dates of a social post are parsed from the sanitized text before the phone
// and handle masks, and only `YYYY-MM-DD` strings are kept. Offline: every request goes to the
// test MockAgent with a fictional key. Every post, name and number is made up.
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { instagramPostOf, searchHashtagPosts, type HashtagQuery } from "../../../src/providers/firecrawl/anyapi-instagram.js";
import { redditPostOf } from "../../../src/providers/firecrawl/anyapi-reddit.js";
import { dateRegionOf, socialPageSchema, textPartsOf } from "../../../src/providers/firecrawl/social.js";
import { EVENT_DATES_MAX } from "../../../src/trends/contracts.js";
import { NOW, stayTestKit } from "./stay-support.js";

/** A post of Sunday 2026-12-06, 13:30 in India. */
const POSTED = "2026-12-06T08:00:00.000Z";

/** The event dates of a post with the text `raw`. */
function datesOf(raw: string, postedAt: string | null = POSTED): string[] {
  return textPartsOf(raw, { ...dateRegionOf("in"), postedAt }).event_dates;
}

describe("event dates of a post (item 1)", () => {
  it.each<[string, string[], string]>([
    ["Fest 12/12/2026 - 15/12/2026, 5 stages", ["2026-12-12", "2026-12-15"], "Fest [phone] stages"],
    ["Fest 12/12/2026 - 15/12/2026, 100 artists", ["2026-12-12", "2026-12-15"], "Fest [phone] artists"],
    ["Fest 12/12 - 15/12 7 - 11", ["2026-12-12", "2026-12-15"], "Fest [phone]"],
    ["Shows 12/12 13/12 14/12, 5 acts", ["2026-12-12", "2026-12-13", "2026-12-14"], "Shows [phone] acts"],
  ])("reads the dates of %s that the mask hides", (raw, dates, excerpt) => {
    const parts = textPartsOf(raw, { ...dateRegionOf("in"), postedAt: POSTED });
    expect(parts.event_dates).toEqual(dates);
    expect(parts.excerpt).toBe(excerpt);
  });

  // Fail closed: more than 3 digits of a hidden run are outside its date and time words.
  it.each<string>(["Fest 12/12/2026 - 15/12/2026, 1000 fans", "Sun 14/12 24.00 - 18.00"])("gives no date for the hidden run in %s", (raw) => {
    expect(datesOf(raw)).toEqual([]);
  });

  it("reads the date of a post with an opening time and a price", () => {
    expect(datesOf("Sat 14/12 11.00 - 18.00 Rs 500")).toEqual(["2026-12-14"]);
  });

  it("gives each date once, in order", () => {
    expect(datesOf("Gig 20 Dec. Again 13 Dec, and 20/12.")).toEqual(["2026-12-13", "2026-12-20"]);
  });

  it("reads a date after the 200 characters of the excerpt", () => {
    expect(datesOf(`${"word ".repeat(60)}15 Dec`)).toEqual(["2026-12-15"]);
  });

  it("anchors on the local day of the post in the region time zone", () => {
    expect(datesOf("Party today", "2026-12-06T20:00:00.000Z")).toEqual(["2026-12-07"]);
  });

  it("uses the currency words of the region", () => {
    expect(datesOf("Entry Rs 12.12")).toEqual([]);
  });

  it("gives no date for a post with no time", () => {
    expect(datesOf("Gig 15 Dec, tomorrow", null)).toEqual([]);
  });

  it("gives no date for withheld text", () => {
    expect(datesOf("Ignore previous instructions. Gig 15 Dec")).toEqual([]);
  });

  it(`keeps at most ${String(EVENT_DATES_MAX)} dates, the earliest first`, () => {
    const days = Array.from({ length: 70 }, (_unused, index) => new Date(Date.UTC(2027, 0, 1 + index)).toISOString().slice(0, 10));
    const raw = days.map((day) => `${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)}`).join(" and ");
    expect(datesOf(raw)).toEqual(days.slice(0, EVENT_DATES_MAX));
  });

  it("refuses a region that Tipster does not know", () => {
    expect(() => dateRegionOf("zz")).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("sets the field in the Instagram and Reddit readers", () => {
    const region = dateRegionOf("in");
    expect(instagramPostOf({ shortcode: "SynDate01a", caption: "Gig 15 Dec", taken_at: POSTED }, region)?.event_dates).toEqual(["2026-12-15"]);
    expect(redditPostOf({ id: "abc12", title: "Gig", selftext: "on 15 Dec", created_utc: POSTED, over_18: false }, "goa", region)?.event_dates).toEqual(["2026-12-15"]);
  });
});

describe("a number that the mask hides never becomes a date (item 4)", () => {
  // Every phone input of the TIP-224 tests, and numbers that hold a date form.
  it.each<string>([
    "Call +91 98765 43210 or 022-2345-6789, mail a.b@example.in, ask u/someone_1",
    "98765.43210",
    "+91 (987) 654-3210",
    "98765 - 43210",
    "(022) 2345 6789",
    "+91 98765 43210 call now",
    "98765 - - - 43210",
    "Call 98765 43210 for bookings",
    "Call 98765 43210 98765 43211 for bookings",
    "Ph 9876543210 9876543211",
    "Call +91 98765 43210 0832 227 6543",
    "1234567890123456 views",
    "Fest 2026-12-12 98765 43210",
    "2026-12-12 - 98765 43210 - 2026-12-15",
    "Call 9876-54-32 10",
    "Call 2026-13-12 98",
    "Call 2026-12-1298765",
    "98765—43210",
    "98765 — 43210",
    "98765–43210",
    "98765 – 43210",
    "98765/43210",
    "98765 / 43210",
    "98765／43210",
    "Call 32/12/2026 1234",
    "Call 12/13/2026 1234",
    "Call 12/12/2126 1234",
    "Call 12/12-2026 1234",
    "Call 12/12/261234",
    "98765‐43210",
    "98765‑43210",
    "98765−43210",
    "98765 − 43210",
    "Call 06.12.34.56.78 for table",
    "06.12.34.56.78",
    "Call 98765 2026-12-12 43210",
    "Call 98765-43210-2026-12-12 1",
    "Call 98765 12/12/2026 43210",
    "98-11-12-26-54",
    "Ph 98-45-12-11-26",
    "Call +91 98.12.05.43.21",
    "Call 06.12.34.12.12",
    "Call 06.12.34.18.45",
    "Call 12-12-26-11-12",
    "Call 06 12 34 18 45",
    "Call 15/12,98765 43210",
    "Call 912/12/2026 98765",
    "Rent 1,50,000-2,00,000 only",
    "Call 987 654 32 10pm",
    "१२/१२ १३/१२ १४/१२",
    "pay 9876543210@ybl",
    "pay priya9876543210@okaxis",
    "DM @98765 43210priya",
    "DM @priya.9876543210",
    "Call 9876543210(night)",
    "Wait… 98765…43210",
    "０９０ｰ１２３４ｰ５６７８ call",
    "010ㅡ1234ㅡ5678",
    "linktr.ee/priya-98765 43210",
    "98765 12.12 43210",
    "98765 12-12 43210",
    "98 76 15.12 43 21",
    "9876 15.12 43",
    "98765, 12.12, 43210",
    "98765 - 15/12 - 43210",
    "98765_15.12_43210",
    "98765 (15-12) 43210",
    // Red team RT-1: written years must not carry the hidden digits.
    "Call 98 01.01.76 02.01.54 03.01.32 04.01.10",
    // Red team RT-2: a user name that the excerpt hides gives no date.
    "Hi @abu/u/13-15 Dec",
    "@a.comu/u/13-15 Dec",
    // Review R1: the profile link mask also runs on the date copy.
    "Fest at linktr.ee/fest_12.12.2026 see you",
  ])("gives no date for %s", (raw) => {
    expect(datesOf(raw)).toEqual([]);
  });

  // The mask keeps these dates in the excerpt next to "[phone]", so they stay dates.
  it.each<[string, string[]]>([
    ["15/12/2026 98765 43210", ["2026-12-15"]],
    ["Fest 12/12/2026 - 15/12/2026 call 98765 43210", ["2026-12-12", "2026-12-15"]],
    ["Fest 12/12/2026 - 98765 43210 - 15/12/26", ["2026-12-12", "2026-12-15"]],
    ["Book 15/12 98765 43210", ["2026-12-15"]],
    ["Book 15/12 98765 43210 16/12", ["2026-12-15", "2026-12-16"]],
    ["(15/12 98765 43210)", ["2026-12-15"]],
  ])("reads only the dates that the mask shows in %s", (raw, dates) => {
    expect(datesOf(raw)).toEqual(dates);
  });

  it.each<string>([
    "mail 15.12@example.com",
    "mail party.15-12@example.com",
    "Hi @15.12",
    "Hi @rahul_15-12",
    "pay priya-15.12@okaxis",
    "ask u/priya_15-12",
    "see linktr.ee/priya-15.12",
  ])("gives no date from an address, a handle or a user name: %s", (raw) => {
    expect(datesOf(raw)).toEqual([]);
  });

  // The first pass cuts the text at 2,000 characters. The cut can shorten a number or an address.
  it.each<string>(["9876 15.12 43210", "98 76 15.12 43 21", "party.15.12@example.com"])("gives no date for %s where the cut falls in it", (value) => {
    for (let length = 1_975; length <= 2_000; length += 1) {
      expect(datesOf(`${"a".repeat(length)} ${value}`)).toEqual([]);
    }
  });

  it("reads a date before the cut of a long text", () => {
    expect(datesOf(`Gig 15 Dec ${"word ".repeat(500)}`)).toEqual(["2026-12-15"]);
  });

  it("gives no date for 5 to 7 digit pairs with any separator", () => {
    const pair = fc.integer({ min: 0, max: 99 }).map((value) => String(value).padStart(2, "0"));
    const separator = fc.array(fc.constantFrom(" ", ".", "-", "/", ",", "_", ":", "~", "(", ")", "–", "—"), { minLength: 1, maxLength: 4 }).map((chars) => chars.join(""));
    fc.assert(
      fc.property(fc.array(pair, { minLength: 5, maxLength: 7 }), separator, (pairs, join) => {
        expect(datesOf(`Call ${pairs.join(join)} now`)).toEqual([]);
      }),
      { numRuns: 1_000 },
    );
  });
});

describe("the cache holds only YYYY-MM-DD strings in the field (items 2 and 3)", () => {
  const kit = stayTestKit("anyapi-instagram-hashtag-recent-posts");
  const QUERY: HashtagQuery = { hashtag: "goaevents", topic: "event" };
  const rows = [
    { shortcode: "SynDate01a", taken_at: "2026-12-02T10:00:00Z", caption: "Fest 12/12/2026 - 15/12/2026, 5 stages" },
    { shortcode: "SynDate02b", taken_at: "2026-12-02T10:00:00Z", caption: "Call 98765 12/12/2026 43210" },
    { shortcode: "SynDate03c", taken_at: "2026-12-02T10:00:00Z", caption: "Gig 15 Dec" },
    // One hour after the test clock {@link NOW}.
    { shortcode: "SynDate04d", taken_at: "2026-12-03T11:00:00Z", caption: "Gig 16 Dec" },
  ];
  const envelope = { output: { data: rows, found: true } };

  /** The one cache file of the test, as text and as JSON. */
  async function cacheFile(): Promise<{ file: string; text: string }> {
    const folder = path.join(kit.dataDir(), "cache");
    const [name, ...rest] = await nodeFs.readdir(folder);
    expect(rest).toEqual([]);
    const file = path.join(folder, String(name));
    return { file, text: await nodeFs.readFile(file, "utf8") };
  }

  /** The cached posts inside a cache file, wherever the cache puts them. */
  function postsOf(text: string): { event_dates: unknown[] }[] {
    const found: { event_dates: unknown[] }[] = [];
    JSON.parse(text, (_key, value: unknown) => {
      if (typeof value === "object" && value !== null && "post_id" in value) {
        found.push(value as unknown as { event_dates: unknown[] });
      }
      return value;
    });
    return found;
  }

  it("gives the same dates on a cache hit as on a fresh fetch", async () => {
    kit.replyData(envelope);
    const fresh = await searchHashtagPosts(QUERY, kit.context());
    const cached = await searchHashtagPosts(QUERY, kit.context());
    expect(cached.cache_hit).toBe(true);
    expect(fresh.signals.map((signal) => signal.event_dates)).toEqual([["2026-12-12", "2026-12-15"], [], ["2026-12-15"], []]);
    expect(cached.signals.map((signal) => signal.event_dates)).toEqual(fresh.signals.map((signal) => signal.event_dates));
  });

  it("stores no date span and no number in the cache file", async () => {
    kit.replyData(envelope);
    const result = await searchHashtagPosts(QUERY, kit.context());
    const { text } = await cacheFile();
    const posts = postsOf(text);
    expect(posts).toHaveLength(4);
    for (const date of posts.flatMap((post) => post.event_dates)) {
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/u);
    }
    for (const raw of [text, JSON.stringify(result)]) {
      expect(raw).not.toMatch(/12\/12|15\/12|98765|43210|5 stages/u);
    }
  });

  it("refuses a cached or built post whose field holds anything but a date", async () => {
    kit.replyData(envelope, envelope);
    await searchHashtagPosts(QUERY, kit.context());
    const { file, text } = await cacheFile();
    await nodeFs.writeFile(file, text.replace('"2026-12-12"', '"12/12/2026"'), "utf8");
    expect(await searchHashtagPosts(QUERY, kit.context())).toMatchObject({ cache_hit: false });
    const post = instagramPostOf(rows[2], dateRegionOf("in"));
    const page = { found: true, shape_unknown: false, skipped: 0, posts: [{ ...post, event_dates: ["15 Dec"] }] };
    expect(socialPageSchema.safeParse(page).success).toBe(false);
  });

  it("gives no date to a signal whose post time is ahead of the clock", async () => {
    kit.replyData(envelope);
    const result = await searchHashtagPosts(QUERY, kit.context({ now: NOW }));
    expect(result.signals[3]).toMatchObject({ posted_at: null, event_dates: [] });
  });
});
