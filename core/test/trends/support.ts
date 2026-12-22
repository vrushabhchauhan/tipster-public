/**
 * Synthetic test data for trend scoring (TIP-308). Every URL is on example.com and every name
 * is made up. No value comes from a provider.
 */
import fc from "fast-check";
import type { MentionSource, ScoringClock, TrendCandidate, TrendMention, TrendScoreInputIn } from "../../src/trends/index.js";

/** The clock of most tests: 2026-12-06 10:00 UTC. */
export const NOW = "2026-12-06T10:00:00.000Z";
export const NOW_MS = Date.parse(NOW);
export const DAY_MS = 86_400_000;

/** The time zone of most tests. The scoring module reads it from the input. */
export const TIME_ZONE = "UTC";

/** The trip window of most tests. */
export const WINDOW = { start: "2026-12-12", end: "2026-12-14" } as const;

/** The scoring clock of most tests: {@link NOW}, 30 local days, {@link TIME_ZONE}. */
export const CLOCK: ScoringClock = { now: new Date(NOW), lookbackDays: 30, timeZone: TIME_ZONE };

/** A time `days` days before {@link NOW}, as a UTC timestamp. */
export function daysAgo(days: number): string {
  return new Date(NOW_MS - days * DAY_MS).toISOString();
}

/** A post link. An even number is an Instagram post and an odd number is a Reddit post. */
export function postUrl(number: number): string {
  return `https://example.com/post/${String(number)}`;
}

/** The source of {@link postUrl}(number). */
export function sourceOf(number: number): MentionSource {
  return number % 2 === 0 ? "instagram" : "reddit";
}

/** A post with the number `number`, posted `days` days before {@link NOW}. */
export function post(number: number, days = 1): TrendMention {
  return { source: sourceOf(number), url: postUrl(number), posted_at: daysAgo(days) };
}

/** A place candidate with no signal. `overrides` replace its fields. */
export function place(id: string, overrides: Partial<TrendCandidate> = {}): TrendCandidate {
  return {
    id,
    kind: "place",
    source: "posts",
    name: `Place ${id}`,
    google_place_id: null,
    mentions: [],
    maps_trend: null,
    google_rating: null,
    new_opening: false,
    event_dates: [],
    ...overrides,
  };
}

/** An event candidate on `dates`, from posts. `overrides` replace its fields. */
export function event(id: string, dates: string[], overrides: Partial<TrendCandidate> = {}): TrendCandidate {
  return place(id, { kind: "event", name: `Event ${id}`, event_dates: dates, ...overrides });
}

/** A District event candidate on `dates`, with its listing link. */
export function districtEvent(id: string, dates: string[], overrides: Partial<TrendCandidate> = {}): TrendCandidate {
  return event(id, dates, { source: "district", listing_url: `https://example.com/district/${id}`, ...overrides });
}

/** A scoring input at {@link NOW} in {@link TIME_ZONE} for {@link WINDOW}. */
export function input(candidates: TrendCandidate[], overrides: Partial<TrendScoreInputIn> = {}): TrendScoreInputIn {
  return { now: NOW, time_zone: TIME_ZONE, window: { ...WINDOW }, candidates, ...overrides };
}

// ---- fast-check arbitraries ----

/** A post time from 100 days before {@link NOW} to 2 days after it, with or without milliseconds. */
const postedAtArb = fc
  .tuple(fc.integer({ min: -100 * 24 * 60, max: 2 * 24 * 60 }), fc.boolean())
  .map(([minutes, short]) => {
    const text = new Date(NOW_MS + minutes * 60_000).toISOString();
    return short ? text.replace(".000Z", "Z") : text;
  });

/** Forms of one post link that canonicalize to the same link. */
const LINK_VARIANTS = ["", "/", "#top", "?utm_source=feed", "/?igsh=abc", "?fbclid=x#y"] as const;

/** A post from a small pool of links, in several link forms, so one link is often in a list twice. */
export const mentionArb: fc.Arbitrary<TrendMention> = fc
  .tuple(fc.integer({ min: 0, max: 15 }), postedAtArb, fc.constantFrom(...LINK_VARIANTS), fc.boolean())
  .map(([number, posted_at, variant, upper]) => {
    const url = `${upper ? "https://EXAMPLE.com" : "https://example.com"}/post/${String(number)}${variant}`;
    return { source: sourceOf(number), url, posted_at };
  });

/** The post number in a link of {@link mentionArb}. */
export function postNumber(url: string): number {
  return Number(/\/post\/(\d+)/u.exec(url)?.[1]);
}

/** The month number of {@link NOW} (year × 12 + month − 1). */
const NOW_MONTH = 2026 * 12 + 11;

function monthText(number: number): string {
  const year = Math.floor(number / 12);
  return `${String(year)}-${String((number % 12) + 1).padStart(2, "0")}`;
}

const ratingsArb = fc.oneof(fc.integer({ min: 0, max: 50 }), fc.integer({ min: 0, max: 1_000_000_000 }));

const mapsTrendArb = fc.option(
  fc
    .uniqueArray(fc.integer({ min: NOW_MONTH - 4, max: NOW_MONTH }), { maxLength: 5 })
    .chain((numbers) =>
      fc
        .array(ratingsArb, { minLength: numbers.length, maxLength: numbers.length })
        .map((ratings) => ({ months: numbers.map((number, index) => ({ month: monthText(number), ratings: ratings[index] ?? 0 })) })),
    ),
  { nil: null },
);

/** A date from 2026-12-02 to 2026-12-24, around {@link WINDOW}. */
const eventDateArb = fc.integer({ min: 2, max: 24 }).map((day) => `2026-12-${String(day).padStart(2, "0")}`);

/** One place, post-based event or District event with random signals. */
export const candidateArb: fc.Arbitrary<TrendCandidate> = fc
  .record({
    id: fc.stringMatching(/^[a-z0-9]{1,6}$/),
    kind: fc.constantFrom("place" as const, "event" as const),
    district: fc.boolean(),
    mentions: fc.array(mentionArb, { maxLength: 12 }),
    maps_trend: mapsTrendArb,
    google_rating: fc.option(
      fc.record({ rating: fc.option(fc.double({ min: 1, max: 5, noNaN: true }), { nil: null }), count: fc.nat({ max: 100_000 }) }),
      { nil: null },
    ),
    new_opening: fc.boolean(),
    dates: fc.array(eventDateArb, { minLength: 1, maxLength: 4 }),
  })
  .map(({ id, kind, district, dates, ...rest }): TrendCandidate => {
    const isDistrict = kind === "event" && district;
    return {
      id,
      kind,
      source: isDistrict ? "district" : "posts",
      ...(isDistrict ? { listing_url: `https://example.com/district/${id}` } : {}),
      name: `Synthetic ${id}`,
      google_place_id: null,
      event_dates: kind === "event" ? dates : [],
      ...rest,
    };
  });

/** A list of candidates with unique ids. */
export const candidatesArb = fc.uniqueArray(candidateArb, { selector: (candidate) => candidate.id, maxLength: 25 });

/** A valid set of weights and scales. */
export const weightsArb = fc.record({
  maps: fc.double({ min: 0, max: 10, noNaN: true }),
  instagram: fc.double({ min: 0, max: 10, noNaN: true }),
  reddit: fc.double({ min: 0, max: 10, noNaN: true }),
  agreeing_source_bonus: fc.double({ min: 0, max: 10, noNaN: true }),
  new_opening_bonus: fc.double({ min: 0, max: 10, noNaN: true }),
  maps_ratio_cap: fc.double({ min: 1, max: 100, noNaN: true }),
  maps_scale: fc.double({ min: 1, max: 1_000_000_000, noNaN: true }),
  instagram_scale: fc.double({ min: 1, max: 1_000_000_000, noNaN: true }),
  reddit_scale: fc.double({ min: 1, max: 1_000_000_000, noNaN: true }),
});

/** The same list in a random order. */
export function shuffled<T>(items: readonly T[]): fc.Arbitrary<T[]> {
  return fc.shuffledSubarray([...items], { minLength: items.length, maxLength: items.length });
}
