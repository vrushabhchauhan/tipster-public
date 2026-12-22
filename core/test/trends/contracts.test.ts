import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_TREND_LIMIT,
  DEFAULT_TREND_WEIGHTS,
  canonicalUrl,
  isTrackingKey,
  mapsTrendSchema,
  scoredTrendSchema,
  scoringWeightsSchema,
  trendCandidateSchema,
  trendMentionSchema,
  trendScoreInputSchema,
  trendWindowSchema,
} from "../../src/trends/index.js";
import { districtEvent, event, input, place, post } from "./support.js";

describe("canonicalUrl (M3-CEO-1 rule 5)", () => {
  it("lower-cases the host and removes the fragment, the trailing slash and tracking keys", () => {
    expect(canonicalUrl("https://WWW.Example.COM/p/Abc/?utm_source=x&id=7&UTM_Medium=y&fbclid=z#frag")).toBe(
      "https://www.example.com/p/Abc?id=7",
    );
    expect(canonicalUrl("https://example.com/")).toBe("https://example.com");
    expect(canonicalUrl("https://example.com/r/x//?igsh=1&si=2&b=2&a=1")).toBe("https://example.com/r/x?b=2&a=1");
    expect(canonicalUrl("https://example.com:443/p")).toBe("https://example.com/p");
  });

  it("knows the tracking keys", () => {
    expect(isTrackingKey("utm_campaign")).toBe(true);
    expect(isTrackingKey("IGSHID")).toBe(true);
    expect(isTrackingKey("id")).toBe(false);
  });
});

describe("trendMentionSchema", () => {
  it("accepts a post with an https link and a UTC time", () => {
    expect(trendMentionSchema.safeParse(post(0)).success).toBe(true);
  });

  it("refuses an http link, a local time and an unknown source", () => {
    expect(trendMentionSchema.safeParse({ ...post(0), url: "http://example.com/p/1" }).success).toBe(false);
    expect(trendMentionSchema.safeParse({ ...post(0), posted_at: "2026-12-05T10:00:00+05:30" }).success).toBe(false);
    expect(trendMentionSchema.safeParse({ ...post(0), source: "district" }).success).toBe(false);
  });
});

describe("mapsTrendSchema", () => {
  it("accepts months once each", () => {
    expect(mapsTrendSchema.safeParse({ months: [{ month: "2026-11", ratings: 3 }, { month: "2026-10", ratings: 0 }] }).success).toBe(true);
  });

  it("refuses a month twice, a bad month and a negative or fractional count", () => {
    expect(mapsTrendSchema.safeParse({ months: [{ month: "2026-11", ratings: 3 }, { month: "2026-11", ratings: 4 }] }).success).toBe(false);
    expect(mapsTrendSchema.safeParse({ months: [{ month: "2026-13", ratings: 3 }] }).success).toBe(false);
    expect(mapsTrendSchema.safeParse({ months: [{ month: "2026-11", ratings: -1 }] }).success).toBe(false);
    expect(mapsTrendSchema.safeParse({ months: [{ month: "2026-11", ratings: 1.5 }] }).success).toBe(false);
  });
});

describe("trendCandidateSchema", () => {
  it("accepts a place, a post-based event and a District event", () => {
    const full = place("ChIJ_synthetic-1", {
      google_place_id: "ChIJ_synthetic-1",
      google_maps_uri: "https://example.com/maps/1",
      new_opening: true,
      new_opening_reason: "Opened last month",
    });
    expect(trendCandidateSchema.safeParse(full).success).toBe(true);
    expect(trendCandidateSchema.safeParse(event("ev:1", ["2026-12-12"])).success).toBe(true);
    expect(trendCandidateSchema.safeParse(districtEvent("ev-2", ["2026-12-12"])).success).toBe(true);
  });

  it("sets the source to posts by default", () => {
    const rest: Record<string, unknown> = { ...place("p") };
    delete rest.source;
    expect(trendCandidateSchema.parse(rest).source).toBe("posts");
  });

  it("refuses a place with event dates and an event without one", () => {
    expect(trendCandidateSchema.safeParse(place("p", { event_dates: ["2026-12-12"] })).success).toBe(false);
    expect(trendCandidateSchema.safeParse(event("e", [])).success).toBe(false);
  });

  it("refuses a District place, a District event with no listing and a listing on a post-based candidate", () => {
    expect(trendCandidateSchema.safeParse(place("p", { source: "district", listing_url: "https://example.com/d/p" })).success).toBe(false);
    expect(trendCandidateSchema.safeParse(event("e", ["2026-12-12"], { source: "district" })).success).toBe(false);
    expect(trendCandidateSchema.safeParse(event("e", ["2026-12-12"], { listing_url: "https://example.com/d/e" })).success).toBe(false);
  });

  it("allows one link twice in one source, never in two sources, also in another form", () => {
    expect(trendCandidateSchema.safeParse(place("p", { mentions: [post(0, 1), post(0, 2)] })).success).toBe(true);
    const variant = { ...post(0), source: "reddit" as const, url: "https://EXAMPLE.com/post/0/#x" };
    const result = trendCandidateSchema.safeParse(place("p", { mentions: [post(0), variant, variant] }));
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
  });

  it("refuses a bad id, an unsafe name or reason and a Google rating out of range", () => {
    expect(trendCandidateSchema.safeParse(place("a b")).success).toBe(false);
    expect(trendCandidateSchema.safeParse(place("p", { name: "Cafe‮evil" })).success).toBe(false);
    expect(trendCandidateSchema.safeParse(place("p", { new_opening_reason: "x​y" })).success).toBe(false);
    expect(trendCandidateSchema.safeParse(place("p", { google_maps_uri: "http://example.com/m" })).success).toBe(false);
    expect(trendCandidateSchema.safeParse(place("p", { google_rating: { rating: 5.5, count: 1 } })).success).toBe(false);
    expect(trendCandidateSchema.safeParse(place("p", { google_rating: { rating: null, count: 0 } })).success).toBe(true);
  });
});

describe("trendWindowSchema", () => {
  it("accepts one day and refuses an end before the start", () => {
    expect(trendWindowSchema.safeParse({ start: "2026-12-12", end: "2026-12-12" }).success).toBe(true);
    expect(trendWindowSchema.safeParse({ start: "2026-12-13", end: "2026-12-12" }).success).toBe(false);
  });
});

describe("trendScoreInputSchema", () => {
  it("fills the default lookback and limit", () => {
    const parsed = trendScoreInputSchema.parse(input([]));
    expect(parsed.lookback_days).toBe(DEFAULT_LOOKBACK_DAYS);
    expect(parsed.limit).toBe(DEFAULT_TREND_LIMIT);
  });

  it("needs a known time zone", () => {
    expect(trendScoreInputSchema.safeParse(input([], { time_zone: "Asia/Kolkata" })).success).toBe(true);
    expect(trendScoreInputSchema.safeParse(input([], { time_zone: "Nowhere/City" })).success).toBe(false);
    const rest: Record<string, unknown> = { ...input([]) };
    delete rest.time_zone;
    expect(trendScoreInputSchema.safeParse(rest).success).toBe(false);
  });

  it("refuses duplicate ids, a limit out of range, a clock that is not UTC and a clock before 2000", () => {
    expect(trendScoreInputSchema.safeParse(input([place("a"), place("a")])).success).toBe(false);
    expect(trendScoreInputSchema.safeParse(input([], { limit: 51 })).success).toBe(false);
    expect(trendScoreInputSchema.safeParse(input([], { lookback_days: 0 })).success).toBe(false);
    expect(trendScoreInputSchema.safeParse(input([], { now: "2026-12-06T10:00:00" })).success).toBe(false);
    expect(trendScoreInputSchema.safeParse(input([], { now: "1999-12-31T23:59:59Z" })).success).toBe(false);
  });
});

describe("scoringWeightsSchema", () => {
  it("accepts the default weights", () => {
    expect(scoringWeightsSchema.parse(DEFAULT_TREND_WEIGHTS)).toEqual(DEFAULT_TREND_WEIGHTS);
  });

  it("refuses a negative, infinite or too large weight, a ratio cap below 1 and a scale below 1", () => {
    expect(scoringWeightsSchema.safeParse({ ...DEFAULT_TREND_WEIGHTS, reddit: -0.1 }).success).toBe(false);
    expect(scoringWeightsSchema.safeParse({ ...DEFAULT_TREND_WEIGHTS, reddit: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(scoringWeightsSchema.safeParse({ ...DEFAULT_TREND_WEIGHTS, reddit: 11 }).success).toBe(false);
    expect(scoringWeightsSchema.safeParse({ ...DEFAULT_TREND_WEIGHTS, maps_ratio_cap: 0.9 }).success).toBe(false);
    expect(scoringWeightsSchema.safeParse({ ...DEFAULT_TREND_WEIGHTS, maps_scale: 0 }).success).toBe(false);
    expect(scoringWeightsSchema.safeParse({ ...DEFAULT_TREND_WEIGHTS, extra: 1 }).success).toBe(false);
  });
});

describe("scoredTrendSchema", () => {
  const entry = {
    rank: 1,
    id: "p",
    kind: "place",
    source: "posts",
    name: "Place p",
    google_place_id: null,
    google_maps_uri: null,
    score: 1,
    parts: { maps: 0, instagram: 1, reddit: 0, agreement: 0, new_opening: 0 },
    signals: {
      maps_recent: 0,
      maps_previous: 0,
      maps_ratio: 1,
      maps_value: 0,
      instagram_recent: 2,
      reddit_recent: 0,
      mentions_capped: false,
      agreeing_sources: 1,
    },
    evidence_count: 2,
    evidence: [post(0), post(2)],
    google_rating: null,
    new_opening_reason: null,
    event_dates: [],
  };
  const listing = { source: "district", url: "https://example.com/district/x", posted_at: null };

  it("accepts a valid entry and a District event with its listing alone", () => {
    expect(scoredTrendSchema.safeParse(entry).success).toBe(true);
    const district = { ...entry, kind: "event", source: "district", evidence_count: 1, evidence: [listing], event_dates: ["2026-12-12"] };
    expect(scoredTrendSchema.safeParse(district).success).toBe(true);
  });

  it("refuses fewer than 2 links for a post-based entry and a score that is not finite", () => {
    expect(scoredTrendSchema.safeParse({ ...entry, evidence: [post(0)] }).success).toBe(false);
    expect(scoredTrendSchema.safeParse({ ...entry, evidence_count: 0 }).success).toBe(false);
    expect(scoredTrendSchema.safeParse({ ...entry, score: Number.NaN }).success).toBe(false);
    expect(scoredTrendSchema.safeParse({ ...entry, score: Number.POSITIVE_INFINITY }).success).toBe(false);
  });
});
