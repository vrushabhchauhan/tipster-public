/**
 * Property tests of trend scoring (TIP-308, M3-CEO-1). Synthetic data only (support.ts).
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TREND_WEIGHTS,
  MIN_EVIDENCE_LINKS,
  TREND_LIMIT_MAX,
  rankTrends,
  scoreCandidate,
  trendScoreResultSchema,
  type TrendCandidate,
  type TrendScoreResult,
} from "../../src/trends/index.js";
import { CLOCK, DAY_MS, NOW_MS, WINDOW, candidateArb, candidatesArb, input, mentionArb, postNumber, shuffled, weightsArb } from "./support.js";

/**
 * The distinct recent post links of a candidate, counted without the module under test: a post
 * is recent when it is not after the clock and its UTC day is one of the last 30 days.
 */
function recentLinks(candidate: TrendCandidate): number {
  const today = Math.floor(NOW_MS / DAY_MS);
  const numbers = candidate.mentions
    .filter((mention) => {
      const time = Date.parse(mention.posted_at);
      return time <= NOW_MS && Math.floor(time / DAY_MS) > today - CLOCK.lookbackDays;
    })
    .map((mention) => postNumber(mention.url));
  return new Set(numbers).size;
}

function hasDateInWindow(candidate: TrendCandidate): boolean {
  return candidate.event_dates.some((date) => date >= WINDOW.start && date <= WINDOW.end);
}

function ranked(result: TrendScoreResult) {
  return [...result.places, ...result.events];
}

describe("trend scoring properties", () => {
  it("is deterministic", () => {
    fc.assert(
      fc.property(candidatesArb, weightsArb, (candidates, weights) => {
        const first = rankTrends(input(candidates), weights);
        const second = rankTrends(input(structuredClone(candidates)), { ...weights });
        expect(second).toEqual(first);
      }),
    );
  });

  it("gives the same result for any order of candidates and posts", () => {
    const arb = candidatesArb.chain((candidates) =>
      fc.tuple(
        fc.constant(candidates),
        shuffled(candidates).chain((order) =>
          fc.tuple(...order.map((candidate) => shuffled(candidate.mentions).map((mentions) => ({ ...candidate, mentions })))),
        ),
      ),
    );
    fc.assert(
      fc.property(arb, fc.integer({ min: 1, max: 12 }), ([candidates, reordered], limit) => {
        expect(rankTrends(input(reordered, { limit }))).toEqual(rankTrends(input(candidates, { limit })));
      }),
    );
  });

  it("never lowers a score when a post is added and all else is equal", () => {
    fc.assert(
      fc.property(candidateArb, fc.array(mentionArb, { minLength: 1, maxLength: 4 }), weightsArb, (candidate, extra, weights) => {
        const before = scoreCandidate(candidate, CLOCK, weights);
        const after = scoreCandidate({ ...candidate, mentions: [...candidate.mentions, ...extra] }, CLOCK, weights);
        expect(after.score).toBeGreaterThanOrEqual(before.score);
        expect(after.evidence.length).toBeGreaterThanOrEqual(before.evidence.length);
      }),
    );
  });

  it("never drops a ranked candidate or lowers its score when a post is added", () => {
    const arb = candidatesArb
      .filter((candidates) => candidates.length > 0)
      .chain((candidates) => fc.tuple(fc.constant(candidates), fc.nat({ max: candidates.length - 1 }), mentionArb));
    fc.assert(
      fc.property(arb, ([candidates, index, extra]) => {
        const targetId = candidates[index]?.id;
        const more = candidates.map((candidate, at) => (at === index ? { ...candidate, mentions: [...candidate.mentions, extra] } : candidate));
        const before = ranked(rankTrends(input(candidates, { limit: TREND_LIMIT_MAX }))).find((entry) => entry.id === targetId);
        const after = ranked(rankTrends(input(more, { limit: TREND_LIMIT_MAX }))).find((entry) => entry.id === targetId);
        if (before !== undefined) {
          expect(after).toBeDefined();
          expect(after?.score).toBeGreaterThanOrEqual(before.score);
        }
      }),
    );
  });

  it("never lowers a score when Maps recent ratings grow or the place is a new opening", () => {
    fc.assert(
      fc.property(candidateArb, fc.integer({ min: 1, max: 1000 }), (candidate, growth) => {
        const before = scoreCandidate(candidate, CLOCK).score;
        const months = candidate.maps_trend?.months.filter((entry) => entry.month !== "2026-11") ?? [];
        const recent = candidate.maps_trend?.months.find((entry) => entry.month === "2026-11")?.ratings ?? 0;
        const grown = { ...candidate, maps_trend: { months: [...months, { month: "2026-11", ratings: recent + growth }] } };
        expect(scoreCandidate(grown, CLOCK).score).toBeGreaterThanOrEqual(before);
        expect(scoreCandidate({ ...candidate, new_opening: true }, CLOCK).score).toBeGreaterThanOrEqual(before);
      }),
    );
  });

  it("never ranks a place or a post-based event with fewer than 2 distinct recent links", () => {
    fc.assert(
      fc.property(candidatesArb, (candidates) => {
        const result = rankTrends(input(candidates, { limit: TREND_LIMIT_MAX }));
        const ids = new Set(ranked(result).map((entry) => entry.id));
        for (const candidate of candidates) {
          if (candidate.source === "posts" && recentLinks(candidate) < MIN_EVIDENCE_LINKS) {
            expect(ids.has(candidate.id)).toBe(false);
          }
          if (candidate.source === "district" && hasDateInWindow(candidate)) {
            expect(ids.has(candidate.id)).toBe(true);
          }
        }
        for (const entry of ranked(result)) {
          expect(entry.evidence_count).toBeGreaterThanOrEqual(entry.source === "district" ? 1 : MIN_EVIDENCE_LINKS);
          expect(new Set(entry.evidence.map((item) => item.url)).size).toBe(entry.evidence.length);
        }
      }),
    );
  });

  it("drops every event with no date inside the window and keeps only dates inside it", () => {
    fc.assert(
      fc.property(candidatesArb, (candidates) => {
        const result = rankTrends(input(candidates, { limit: TREND_LIMIT_MAX }));
        const ids = new Set(result.events.map((entry) => entry.id));
        for (const candidate of candidates) {
          if (candidate.kind === "event" && !hasDateInWindow(candidate)) {
            expect(ids.has(candidate.id)).toBe(false);
          }
        }
        for (const entry of result.events) {
          expect(entry.event_dates.length).toBeGreaterThan(0);
          expect(entry.event_dates.every((date) => date >= WINDOW.start && date <= WINDOW.end)).toBe(true);
        }
        const outside = candidates.filter((candidate) => candidate.kind === "event" && !hasDateInWindow(candidate)).length;
        expect(result.dropped.event_outside_window).toBe(outside);
      }),
    );
  });

  it("gives finite scores and parts, each part in its range, ranked from high to low, for any valid weights", () => {
    fc.assert(
      fc.property(
        candidatesArb,
        weightsArb,
        fc.integer({ min: 1, max: 90 }),
        fc.constantFrom("UTC", "Asia/Kolkata", "America/New_York", "Pacific/Chatham"),
        (candidates, weights, lookback, zone) => {
          const result = rankTrends(input(candidates, { limit: TREND_LIMIT_MAX, lookback_days: lookback, time_zone: zone }), weights);
          trendScoreResultSchema.parse(result);
          for (const list of [result.places, result.events]) {
            list.forEach((entry, index) => {
              const values = [entry.score, ...Object.values(entry.parts), entry.signals.maps_value];
              expect(values.every((value) => Number.isFinite(value) && value >= 0)).toBe(true);
              expect(entry.signals.maps_value).toBeLessThanOrEqual(1);
              expect(entry.parts.maps).toBeLessThanOrEqual(weights.maps);
              expect(entry.parts.instagram).toBeLessThanOrEqual(weights.instagram);
              expect(entry.parts.reddit).toBeLessThanOrEqual(weights.reddit);
              expect(entry.rank).toBe(index + 1);
              const next = list[index + 1];
              if (next !== undefined) {
                expect(entry.score).toBeGreaterThanOrEqual(next.score);
              }
            });
          }
          const total = result.places.length + result.events.length;
          const dropped = result.dropped.event_outside_window + result.dropped.too_few_evidence_links + result.dropped.below_limit;
          expect(total + dropped).toBe(candidates.length);
        },
      ),
    );
  });

  it("keeps the score equal to the sum of its parts", () => {
    fc.assert(
      fc.property(candidateArb, (candidate) => {
        const { score, parts } = scoreCandidate(candidate, CLOCK, DEFAULT_TREND_WEIGHTS);
        expect(score).toBe(parts.maps + parts.instagram + parts.reddit + parts.agreement + parts.new_opening);
      }),
    );
  });
});
