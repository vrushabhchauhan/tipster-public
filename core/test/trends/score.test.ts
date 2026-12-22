import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import {
  DEFAULT_TREND_WEIGHTS,
  MAX_EVIDENCE_LINKS,
  MENTIONS_MAX,
  compareRanked,
  datesInWindow,
  isRecent,
  localDayNumber,
  localMonthNumber,
  mapsCounts,
  mapsRatio,
  mapsValue,
  monthNumber,
  normalized,
  rankTrends,
  recentEvidence,
  scoreCandidate,
  trendScoreResultSchema,
  type ScoredTrend,
  type ScoringClock,
} from "../../src/trends/index.js";
import { CLOCK, DAY_MS, NOW, NOW_MS, WINDOW, daysAgo, districtEvent, event, input, place, post, postUrl } from "./support.js";

const IST = "Asia/Kolkata";
const CURRENT = 2026 * 12 + 11;

describe("weights (plan §4.6 step 7, M3-CEO-1)", () => {
  it("holds the plan weights and the first-guess scales", () => {
    expect(DEFAULT_TREND_WEIGHTS).toEqual({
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
    expect(Object.isFrozen(DEFAULT_TREND_WEIGHTS)).toBe(true);
  });
});

describe("local days and months", () => {
  it("counts months from year 0", () => {
    expect(monthNumber("2026-01")).toBe(2026 * 12);
    expect(monthNumber("2026-12")).toBe(CURRENT);
  });

  it("uses the time zone for the local day and month", () => {
    // 2026-11-30 19:00 UTC is 2026-12-01 00:30 in India (UTC+05:30).
    const time = Date.parse("2026-11-30T19:00:00Z");
    expect(localMonthNumber(time, "UTC")).toBe(CURRENT - 1);
    expect(localMonthNumber(time, IST)).toBe(CURRENT);
    expect(localDayNumber(time, IST) - localDayNumber(time, "UTC")).toBe(1);
    expect(localDayNumber(Date.parse("1970-01-02T00:00:00Z"), "UTC")).toBe(1);
  });
});

describe("mapsCounts", () => {
  it("gives 0 and 0 with no trend", () => {
    expect(mapsCounts(null, CURRENT)).toEqual({ recent: 0, previous: 0 });
  });

  it("reads the last full month and the month before it, not the current month", () => {
    const trend = {
      months: [
        { month: "2026-12", ratings: 99 },
        { month: "2026-11", ratings: 12 },
        { month: "2026-10", ratings: 5 },
        { month: "2026-09", ratings: 70 },
      ],
    };
    expect(mapsCounts(trend, CURRENT)).toEqual({ recent: 12, previous: 5 });
  });

  it("goes back over a year end and counts a missing month as 0", () => {
    const trend = { months: [{ month: "2026-12", ratings: 8 }, { month: "2026-11", ratings: 3 }] };
    expect(mapsCounts(trend, CURRENT + 1)).toEqual({ recent: 8, previous: 3 });
    expect(mapsCounts({ months: [{ month: "2026-10", ratings: 4 }] }, CURRENT)).toEqual({ recent: 0, previous: 4 });
  });
});

describe("normalized and the Maps value", () => {
  it("normalizes a count to 0–1 by its scale", () => {
    expect(normalized(0, 30)).toBe(0);
    expect(normalized(30, 30)).toBe(1);
    expect(normalized(3000, 30)).toBe(1);
    expect(normalized(5, 30)).toBeCloseTo(Math.log(6) / Math.log(31), 12);
  });

  it("multiplies the normalized recent ratings by the capped ratio over the cap", () => {
    const weights = { maps_scale: 200, maps_ratio_cap: 3 };
    expect(mapsRatio(9, 4)).toBe(2);
    expect(mapsValue(0, 50, weights)).toBe(0);
    expect(mapsValue(9, 4, weights)).toBeCloseTo(((Math.log(10) / Math.log(201)) * 2) / 3, 12);
    expect(mapsValue(999, 0, weights)).toBe(1);
    expect(mapsValue(5000, 5000, weights)).toBeCloseTo(1 / 3, 12);
  });
});

describe("isRecent and recentEvidence", () => {
  it("keeps posts of the last 30 local days up to now, and no future post", () => {
    expect(isRecent(NOW_MS, CLOCK)).toBe(true);
    expect(isRecent(NOW_MS + 1, CLOCK)).toBe(false);
    // Local day 29 days before today is in. Local day 30 days before today is out.
    expect(isRecent(Date.parse("2026-11-07T00:00:00Z"), CLOCK)).toBe(true);
    expect(isRecent(Date.parse("2026-11-06T23:59:59Z"), CLOCK)).toBe(false);
    expect(isRecent(NOW_MS - 60 * DAY_MS, CLOCK)).toBe(false);
  });

  it("uses local days of the time zone for the post window", () => {
    const ist: ScoringClock = { ...CLOCK, timeZone: IST };
    // 2026-11-06 19:00 UTC is 2026-11-07 00:30 in India: inside the window there, outside in UTC.
    const time = Date.parse("2026-11-06T19:00:00Z");
    expect(isRecent(time, CLOCK)).toBe(false);
    expect(isRecent(time, ist)).toBe(true);
  });

  it("keeps one post for each canonical link, the newest", () => {
    const evidence = recentEvidence(
      [post(0, 5), { ...post(0, 2), url: "https://EXAMPLE.com/post/0/?utm_source=x#c" }, post(0, 9)],
      CLOCK,
    );
    expect(evidence).toEqual([{ ...post(0, 2), url: postUrl(0) }]);
  });

  it("keeps the same post for two forms of one time, in either order", () => {
    const long = { ...post(0), posted_at: "2026-12-05T10:00:00.000Z" };
    const short = { ...post(0), posted_at: "2026-12-05T10:00:00Z" };
    expect(recentEvidence([long, short], CLOCK)).toEqual([long]);
    expect(recentEvidence([short, long], CLOCK)).toEqual([long]);
  });

  it("sorts newest first, then by URL, and leaves out the excepted link", () => {
    const evidence = recentEvidence([post(4, 3), post(3, 1), post(2, 3)], CLOCK, postUrl(3));
    expect(evidence.map((item) => item.url)).toEqual([postUrl(2), postUrl(4)]);
  });
});

describe("datesInWindow", () => {
  it("keeps the dates inside the window, first and last day included, sorted and each once", () => {
    expect(datesInWindow(["2026-12-15", "2026-12-14", "2026-12-12", "2026-12-11", "2026-12-14"], WINDOW)).toEqual([
      "2026-12-12",
      "2026-12-14",
    ]);
  });
});

describe("scoreCandidate", () => {
  it("applies the rule to a worked example", () => {
    const candidate = place("p1", {
      mentions: [post(0), post(2), post(4), post(1)],
      maps_trend: { months: [{ month: "2026-11", ratings: 9 }, { month: "2026-10", ratings: 4 }] },
      new_opening: true,
    });
    const result = scoreCandidate(candidate, CLOCK);
    expect(result.parts.maps).toBeCloseTo((0.4 * (Math.log(10) / Math.log(201)) * 2) / 3, 12);
    expect(result.parts.instagram).toBeCloseTo((0.35 * Math.log(4)) / Math.log(31), 12);
    expect(result.parts.reddit).toBeCloseTo((0.25 * Math.log(2)) / Math.log(11), 12);
    expect(result.parts.agreement).toBeCloseTo(0.2, 12);
    expect(result.parts.new_opening).toBe(0.1);
    const sum = result.parts.maps + result.parts.instagram + result.parts.reddit + result.parts.agreement + result.parts.new_opening;
    expect(result.score).toBe(sum);
    expect(result.signals).toMatchObject({
      maps_recent: 9,
      maps_previous: 4,
      maps_ratio: 2,
      instagram_recent: 3,
      reddit_recent: 1,
      mentions_capped: false,
      agreeing_sources: 3,
    });
    expect(result.evidence).toHaveLength(4);
  });

  it("does not count Maps as agreeing when the place is not getting busier", () => {
    const steady = place("p1", { mentions: [post(0)], maps_trend: { months: [{ month: "2026-11", ratings: 50 }, { month: "2026-10", ratings: 50 }] } });
    const falling = place("p2", { mentions: [post(0)], maps_trend: { months: [{ month: "2026-11", ratings: 10 }, { month: "2026-10", ratings: 90 }] } });
    for (const candidate of [steady, falling]) {
      const result = scoreCandidate(candidate, CLOCK);
      expect(result.parts.maps).toBeGreaterThan(0);
      expect(result.signals.agreeing_sources).toBe(1);
      expect(result.parts.agreement).toBe(0);
    }
  });

  it("gives 0 for a candidate with no signal", () => {
    const result = scoreCandidate(place("p1"), CLOCK);
    expect(result.score).toBe(0);
    expect(result.signals.agreeing_sources).toBe(0);
    expect(result.parts.agreement).toBe(0);
  });

  it("puts the District listing first in the evidence", () => {
    const result = scoreCandidate(
      districtEvent("d1", ["2026-12-12"], { mentions: [post(0), { ...post(1), url: "https://example.com/district/d1/" }] }),
      CLOCK,
    );
    expect(result.evidence.map((item) => [item.source, item.url, item.posted_at])).toEqual([
      ["district", "https://example.com/district/d1", null],
      ["instagram", postUrl(0), post(0).posted_at],
    ]);
    expect(result.signals.reddit_recent).toBe(0);
  });

  it("marks a candidate at the posts cap", () => {
    const mentions = Array.from({ length: MENTIONS_MAX }, () => post(0));
    expect(scoreCandidate(place("p1", { mentions }), CLOCK).signals.mentions_capped).toBe(true);
    expect(scoreCandidate(place("p1", { mentions: mentions.slice(1) }), CLOCK).signals.mentions_capped).toBe(false);
  });

  it("uses the weights it is given", () => {
    const weights = { ...DEFAULT_TREND_WEIGHTS, instagram: 1, instagram_scale: 1, new_opening_bonus: 2 };
    const result = scoreCandidate(place("p1", { mentions: [post(0)], new_opening: true }), CLOCK, weights);
    expect(result.parts.instagram).toBe(1);
    expect(result.parts.new_opening).toBe(2);
  });
});

describe("compareRanked", () => {
  const base = { score: 1, evidence_count: 2, id: "b" } as Omit<ScoredTrend, "rank">;

  it("orders by score, then evidence count, then id", () => {
    expect(compareRanked({ ...base, score: 2 }, base)).toBeLessThan(0);
    expect(compareRanked({ ...base, evidence_count: 3 }, base)).toBeLessThan(0);
    expect(compareRanked({ ...base, id: "a" }, base)).toBeLessThan(0);
    expect(compareRanked({ ...base, id: "c" }, base)).toBeGreaterThan(0);
    expect(compareRanked(base, { ...base })).toBe(0);
  });
});

describe("rankTrends", () => {
  it("ranks places and events apart and returns a valid result", () => {
    const result = rankTrends(
      input([
        place("low", { mentions: [post(0), post(2)] }),
        place("high", {
          mentions: [post(0), post(2), post(4), post(1)],
          google_rating: { rating: 4.4, count: 812 },
          google_maps_uri: "https://example.com/maps/high",
          new_opening: true,
          new_opening_reason: "Opened in November",
        }),
        event("fest", ["2026-12-13", "2026-12-20"], { mentions: [post(1), post(3)] }),
      ]),
    );
    expect(trendScoreResultSchema.parse(result)).toEqual(result);
    expect(result.places.map((entry) => [entry.rank, entry.id])).toEqual([
      [1, "high"],
      [2, "low"],
    ]);
    expect(result.places[0]).toMatchObject({
      google_rating: { rating: 4.4, count: 812 },
      google_maps_uri: "https://example.com/maps/high",
      new_opening_reason: "Opened in November",
      source: "posts",
    });
    expect(result.places[1]).toMatchObject({ google_maps_uri: null, new_opening_reason: null, event_dates: [] });
    expect(result.events.map((entry) => [entry.rank, entry.id, entry.event_dates])).toEqual([[1, "fest", ["2026-12-13"]]]);
    expect(result.dropped).toEqual({ event_outside_window: 0, too_few_evidence_links: 0, below_limit: 0 });
    expect(result.weights).toEqual(DEFAULT_TREND_WEIGHTS);
  });

  it("does not let a stable big Maps place beat a place that grows on every source", () => {
    const stable = place("stable", {
      mentions: [post(0), post(2), post(1)],
      maps_trend: { months: [{ month: "2026-11", ratings: 5000 }, { month: "2026-10", ratings: 5000 }] },
    });
    const growing = place("growing", {
      mentions: [...Array.from({ length: 15 }, (_, index) => post(index * 2 + 100)), ...Array.from({ length: 6 }, (_, index) => post(index * 2 + 101))],
      maps_trend: { months: [{ month: "2026-11", ratings: 40 }, { month: "2026-10", ratings: 10 }] },
    });
    const result = rankTrends(input([stable, growing]));
    expect(result.places.map((entry) => entry.id)).toEqual(["growing", "stable"]);
    expect(result.places[0]?.signals.agreeing_sources).toBe(3);
    expect(result.places[1]?.signals.agreeing_sources).toBe(2);
  });

  it("reads the Maps months at the local month edge of the input time zone", () => {
    const trend = { months: [{ month: "2026-11", ratings: 30 }, { month: "2026-10", ratings: 5 }] };
    // 2026-11-30 19:00 UTC: still November in UTC, already December in India.
    const now = "2026-11-30T19:00:00.000Z";
    const posted_at = "2026-11-30T12:00:00.000Z";
    const candidates = [place("p", { mentions: [{ ...post(0), posted_at }, { ...post(1), posted_at }], maps_trend: trend })];
    const utc = rankTrends(input(candidates, { now }));
    const ist = rankTrends(input(candidates, { now, time_zone: IST }));
    expect(utc.places[0]?.signals).toMatchObject({ maps_recent: 5, maps_previous: 0 });
    expect(ist.places[0]?.signals).toMatchObject({ maps_recent: 30, maps_previous: 5 });
  });

  it("never counts a post dated after the clock", () => {
    const future = (number: number) => ({ ...post(number), posted_at: new Date(Date.parse(NOW) + 60_000).toISOString() });
    const result = rankTrends(input([place("future", { mentions: [future(0), future(1)] }), place("mixed", { mentions: [future(0), post(2), post(4)] })]));
    expect(result.places.map((entry) => entry.id)).toEqual(["mixed"]);
    expect(result.places[0]?.evidence_count).toBe(2);
    expect(result.dropped.too_few_evidence_links).toBe(1);
  });

  it("counts the forms of one link once", () => {
    const variants = ["/post/0", "/post/0/", "/post/0#top", "/post/0?utm_source=ig&utm_medium=x", "/post/0?igsh=abc"].map((path) => ({
      ...post(0),
      url: `https://Example.COM${path}`,
    }));
    const result = rankTrends(input([place("one", { mentions: variants }), place("two", { mentions: [...variants, post(2)] })]));
    expect(result.places.map((entry) => [entry.id, entry.evidence_count])).toEqual([["two", 2]]);
    expect(result.places[0]?.evidence.map((item) => item.url)).toEqual([postUrl(0), postUrl(2)].sort());
  });

  it("ranks a District event with its listing alone, inside the window only", () => {
    const result = rankTrends(input([districtEvent("gig", ["2026-12-13"]), districtEvent("late", ["2026-12-20"])]));
    expect(result.events.map((entry) => [entry.id, entry.source, entry.evidence_count])).toEqual([["gig", "district", 1]]);
    expect(result.dropped.event_outside_window).toBe(1);
  });

  it("drops a post-based event with no date inside the window", () => {
    const result = rankTrends(input([event("late", ["2026-12-20"], { mentions: [post(0), post(1)] })]));
    expect(result.events).toEqual([]);
    expect(result.dropped.event_outside_window).toBe(1);
  });

  it("never ranks a place or a post-based event with fewer than 2 distinct recent links", () => {
    const result = rankTrends(
      input([
        place("one", { mentions: [post(0)] }),
        place("same", { mentions: [post(0, 1), post(0, 2)] }),
        place("old", { mentions: [post(0, 1), post(2, 60)] }),
        place("maps", { mentions: [post(0)], maps_trend: { months: [{ month: "2026-11", ratings: 500 }] }, new_opening: true }),
        event("fest", ["2026-12-12"], { mentions: [post(1)] }),
      ]),
    );
    expect(result.places).toEqual([]);
    expect(result.events).toEqual([]);
    expect(result.dropped.too_few_evidence_links).toBe(5);
  });

  it("applies the limit to places and events apart", () => {
    const places = ["a", "b", "c"].map((id) => place(id, { mentions: [post(0), post(1)] }));
    const events = ["d", "e"].map((id) => event(id, ["2026-12-12"], { mentions: [post(0), post(1)] }));
    const result = rankTrends(input([...places, ...events], { limit: 1 }));
    expect(result.places.map((entry) => entry.id)).toEqual(["a"]);
    expect(result.events.map((entry) => entry.id)).toEqual(["d"]);
    expect(result.dropped.below_limit).toBe(3);
  });

  it("returns at most 10 of each by default", () => {
    const places = Array.from({ length: 12 }, (_, index) => place(`p${String(index).padStart(2, "0")}`, { mentions: [post(0), post(1)] }));
    expect(rankTrends(input(places)).places).toHaveLength(10);
  });

  it("shows at most 5 evidence links and counts them all", () => {
    const mentions = Array.from({ length: 8 }, (_, index) => post(index, index + 1));
    const [entry] = rankTrends(input([place("busy", { mentions })])).places;
    expect(entry?.evidence_count).toBe(8);
    expect(entry?.evidence).toHaveLength(MAX_EVIDENCE_LINKS);
    expect(entry?.evidence[0]?.url).toBe(postUrl(0));
  });

  it("uses a 30-day lookback unless the input names one", () => {
    const candidates = [place("p", { mentions: [post(0, 35), post(1, 35)] })];
    expect(rankTrends(input(candidates)).places).toEqual([]);
    expect(rankTrends(input(candidates, { lookback_days: 40 })).places).toHaveLength(1);
    expect(daysAgo(0)).toBe(NOW);
  });

  it("uses the weights it is given and returns them", () => {
    const weights = { ...DEFAULT_TREND_WEIGHTS, reddit: 1, reddit_scale: 2 };
    const result = rankTrends(input([place("p", { mentions: [post(1), post(3)] })]), weights);
    expect(result.places[0]?.parts.reddit).toBe(1);
    expect(result.weights).toEqual(weights);
  });

  it("throws a ZodError for an input or weights that are not valid", () => {
    expect(() => rankTrends(input([place("a"), place("a")]))).toThrow(ZodError);
    expect(() => rankTrends(input([], { time_zone: "Mars/Base" }))).toThrow(ZodError);
    expect(() => rankTrends(input([]), { ...DEFAULT_TREND_WEIGHTS, maps: Number.NaN })).toThrow(ZodError);
    expect(() => rankTrends(input([]), { ...DEFAULT_TREND_WEIGHTS, instagram_scale: 0.5 })).toThrow(ZodError);
  });
});
