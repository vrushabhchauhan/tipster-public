// TIP-307 property tests (items 8, 15, 18, 20, 21, 25). The linear-time check of item 26 is in
// resolve.timing.test.ts (TIP-223: timing tests run outside the coverage run).
import fc from "fast-check";
import { beforeAll, describe, expect, it } from "vitest";
import type { SocialSignal } from "../../src/providers/firecrawl/social.js";
import {
  CANDIDATES_MAX,
  EVENT_DATES_MAX,
  LOOKUPS_MAX,
  groupCandidates,
  nameMatch,
  resolveTrendCandidates,
  trendCandidateSchema,
  trendScoreInputSchema,
  type ResolveResult,
} from "../../src/trends/index.js";
import { FakePlaces, NOW, WINDOW, deps, goa, hoursAgo, place, runInput, signalsOf, type FakeAnswer, type PostSpec } from "./resolve-support.js";

const NAMES = ["Cafe Lua", "Toit", "Mango Tree", "Third Wave Coffee", "Bier Library", "Olive Garden", "Masala Lab", "Cafe Amber", "Sunburn Festival", "Cafe Basil", "Cafe Cedar", "Cafe Delta", "Cafe Ember", "Cafe Fable"];
const TEXTS = [
  (name: string) => `Brunch at ${name} cafe`,
  (name: string) => `Gig at ${name} bar on 12 Dec`,
  (name: string) => `${name} pub just opened`,
  (name: string) => `Open mic at ${name} club this weekend`,
  (name: string) => `${name} bistro, 13-15 Dec`,
];

/** A pool of synthetic posts that share names, topics, dates, tags and handles. */
function poolSpecs(): PostSpec[] {
  const specs: PostSpec[] = [];
  NAMES.forEach((name, index) => {
    const text = TEXTS[index % TEXTS.length] ?? TEXTS[0];
    specs.push({ id: `synpa${String(index).padStart(3, "0")}`, text: text?.(name), topic: index % 3 === 0 ? "event" : "place", posted_at: hoursAgo(index + 1) });
    specs.push({ id: `synpb${String(index).padStart(3, "0")}`, text: `More of ${name} pub`, source: "reddit", posted_at: hoursAgo(index * 7 + 2) });
  });
  specs.push({ id: "synpc0001", text: "", location: { id: "2001", name: "Mango Tree, Candolim" } });
  specs.push({ id: "synpc0002", text: "Pub crawl", location: { id: "2002", name: "Faraway Shack" } });
  specs.push({ id: "synpc0003", text: "Weekend with @thirdwavecoffee and @rahul.k" });
  specs.push({ id: "synpc0004", text: "Gig next Friday at Toit bar, kal", topic: "event" });
  return specs;
}

let pool: SocialSignal[] = [];

beforeAll(async () => {
  pool = await signalsOf(poolSpecs());
});

const CITY_WORDS: ReadonlySet<string> = new Set(["goa", "panaji", "panjim"]);

/** A Google answer per name: a match, no place, or an error code. */
type Choice = FakeAnswer | "match";

const answerArb: fc.Arbitrary<Choice> = fc.oneof(
  fc.constant<Choice>([]),
  fc.constantFrom<Choice>("RATE_LIMITED", "TIMEOUT", "BUDGET_EXCEEDED", "UPSTREAM_ERROR"),
  fc.constant<Choice>("match"),
);

function answersOf(choices: readonly Choice[]): Record<string, FakeAnswer> {
  const answers: Record<string, FakeAnswer> = {};
  [...NAMES, "Faraway Shack"].forEach((name, index) => {
    const choice = choices[index % Math.max(choices.length, 1)] ?? [];
    answers[name] = choice === "match" ? [place(`ChIJ_syn_${String(index)}`, name)] : choice;
  });
  return answers;
}

function check(result: ResolveResult, window: { start: string; end: string }): void {
  const ids = result.candidates.map((candidate) => candidate.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const candidate of result.candidates) {
    expect(trendCandidateSchema.safeParse(candidate).success).toBe(true);
    for (const date of candidate.event_dates) {
      expect(date >= window.start && date <= window.end).toBe(true);
    }
    expect(candidate.event_dates).toEqual([...new Set(candidate.event_dates)].sort());
    expect(candidate.event_dates.length).toBeLessThanOrEqual(EVENT_DATES_MAX);
  }
  expect(trendScoreInputSchema.safeParse({ now: NOW, time_zone: goa().time_zone, window, candidates: result.candidates }).success).toBe(true);
  expect(result.lookups_used).toBeLessThanOrEqual(LOOKUPS_MAX);
  expect(result.candidates.length).toBeLessThanOrEqual(CANDIDATES_MAX);
  expect(result.dropped_over_cap).toBeGreaterThanOrEqual(0);
  // Places first, then events (item 31).
  const kinds = result.candidates.map((candidate) => candidate.kind);
  expect(kinds).toEqual([...kinds].sort((x, y) => (x === y ? 0 : x === "place" ? -1 : 1)));
}

describe("properties", () => {
  it("grouping does not depend on the order of the signals (item 8)", () => {
    fc.assert(
      fc.property(fc.shuffledSubarray(pool, { minLength: 0 }), (shuffled) => {
        const subset = pool.filter((signal) => shuffled.includes(signal));
        const summary = (signals: readonly SocialSignal[]) =>
          groupCandidates(signals, CITY_WORDS).map((group) => ({
            key: group.key,
            name: group.name,
            tagged: group.tagged,
            sightings: group.sightings.map((sighting) => sighting.signal.post_id + String(sighting.eventWord) + String(sighting.opening)).sort(),
            hints: group.hints.map((signal) => signal.post_id).sort(),
          }));
        expect(summary(shuffled)).toEqual(summary(subset));
      }),
      { numRuns: 60 },
    );
  });

  it("the match rule is symmetric for equal sets (item 18)", () => {
    fc.assert(
      fc.property(fc.uniqueArray(fc.stringMatching(/^[a-z]{1,8}$/), { minLength: 1, maxLength: 6 }), (words) => {
        expect(nameMatch(new Set(words), new Set([...words].reverse()))).toBe(1);
      }),
    );
  });

  it("is deterministic for shuffled input, keeps every event date inside the window, and makes at most 11 calls (items 15, 20, 21, 25)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(pool, { minLength: 1 }),
        fc.array(answerArb, { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 0, max: 10 }),
        async (subset, choices, startOffset, length) => {
          const start = new Date(Date.UTC(2026, 11, 1 + startOffset)).toISOString().slice(0, 10);
          const end = new Date(Date.UTC(2026, 11, 1 + startOffset + length)).toISOString().slice(0, 10);
          const window = { start, end };
          const answers = answersOf(choices);
          const first = new FakePlaces(answers);
          const second = new FakePlaces(answers);
          const a = await resolveTrendCandidates(runInput(subset, { window }), deps(first));
          const inPoolOrder = pool.filter((signal) => subset.includes(signal));
          const b = await resolveTrendCandidates(runInput(inPoolOrder, { window }), deps(second));
          expect(b).toEqual(a);
          expect(second.calls).toEqual(first.calls);
          expect(first.calls.length).toBe(a.lookups_used);
          check(a, window);
        },
      ),
      { numRuns: 60 },
    );
  });

  it("keeps the contract on the default window with every place resolved", async () => {
    const answers = answersOf(["match"]);
    const result = await resolveTrendCandidates(runInput(pool, { window: { ...WINDOW } }), deps(new FakePlaces(answers)));
    expect(result.candidates.length).toBeGreaterThan(5);
    expect(result.lookups_used).toBe(LOOKUPS_MAX);
    check(result, WINDOW);
  });
});
