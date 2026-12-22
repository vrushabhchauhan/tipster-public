/**
 * The word lists, thresholds and limits of entity resolution and event date extraction
 * (TIP-307, plan §4.6 steps 3 to 5). This file is the only place that holds them. The word lists
 * and the match thresholds are first guesses: they stay (unverified) until TIP-311 records real
 * posts and TIP-312 measures the resolution rate. Every word is lower case, after NFKC.
 */

/**
 * Place words (plan §4.6 step 4), with common Hinglish forms. A capitalized name next to one of
 * these words is a candidate. The name match rule of {@link MATCH_RULE} removes them.
 */
export const PLACE_WORDS: readonly string[] = [
  "cafe",
  "café",
  "coffee",
  "bar",
  "brewery",
  "brewpub",
  "bistro",
  "dhaba",
  "restaurant",
  "restro",
  "pub",
  "club",
  "lounge",
  "bakery",
  "kitchen",
  "eatery",
  "diner",
  "taproom",
  "shack",
  "canteen",
  "mess",
  "hotel",
  "tavern",
  "roastery",
  "patisserie",
  "deli",
];

/**
 * Event words (plan §4.6 step 4), with common Hinglish forms. A word of two or more parts
 * matches the same words in the same order. "pop-up" also matches "pop up" and "popup".
 */
export const EVENT_WORDS: readonly string[] = [
  "gig",
  "gigs",
  "festival",
  "fest",
  "mela",
  "market",
  "bazaar",
  "pop-up",
  "popup",
  "pop up",
  "exhibition",
  "expo",
  "concert",
  "standup",
  "stand-up",
  "stand up",
  "open mic",
  "workshop",
  "night market",
  "flea",
  "carnival",
  "jam",
  "live music",
  "screening",
  "party",
];

/**
 * Opening phrases (item 11). A post that names a place and has one of these phrases in the same
 * sentence marks the place as a new opening.
 */
export const OPENING_PHRASES: readonly string[] = [
  "newly opened",
  "just opened",
  "now open",
  "new opening",
  "grand opening",
  "soft launch",
  "opened last week",
];

/** The fixed reason text of a new opening. It is Tipster's own text, never post text. */
export const NEW_OPENING_REASON = "A recent post says it opened recently";

/**
 * Generic words (item 7). A name whose words are all generic words, place words, event words,
 * weekdays, months or city names is not a candidate, for example "Best Cafe" or "New Place".
 */
export const GENERIC_WORDS: readonly string[] = [
  "best",
  "new",
  "newest",
  "place",
  "places",
  "spot",
  "spots",
  "top",
  "good",
  "great",
  "nice",
  "the",
  "a",
  "an",
  "my",
  "our",
  "this",
  "that",
  "weekend",
  "today",
  "tonight",
  "tomorrow",
  "night",
  "food",
  "city",
  "india",
  "local",
  "hidden",
  "gem",
  "must",
  "visit",
  "try",
  "love",
  "loved",
  "favourite",
  "favorite",
  "open",
  "opening",
  "live",
  "music",
  "happy",
  "hours",
  "brunch",
  "dinner",
  "lunch",
  "breakfast",
];

/**
 * Words that start a sentence more often than a name (item 6). The capitalized run of a name
 * loses these words at its start, for example "Loved Toit" becomes "Toit".
 */
export const LEAD_WORDS: readonly string[] = [
  "loved",
  "love",
  "visited",
  "visit",
  "check",
  "checked",
  "try",
  "tried",
  "went",
  "at",
  "in",
  "best",
  "new",
  "finally",
  "dinner",
  "lunch",
  "brunch",
  "breakfast",
  "drinks",
  "coffee",
  "join",
  "come",
  "catch",
  "see",
  "don't",
  "dont",
  "this",
  "our",
  "my",
  "hello",
  "hi",
];

/**
 * Connector words (item 33, M3-CEO-7). A capitalized run splits at these words, and they are
 * never part of a name: "Sunday Brunch At Toit Brewery Was Amazing" gives "Toit Brewery".
 */
export const CONNECTOR_WORDS: readonly string[] = ["at", "in", "on", "with", "and", "was", "is", "for", "to", "from", "near", "by", "the"];

/** Weekday names (item 7 and item 12). Index 0 is Sunday, as `Date.getUTCDay`. */
export const WEEKDAYS: readonly string[] = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];

/** Month names and their short forms (item 7 and item 12). Index 0 is January. */
export const MONTHS: readonly (readonly string[])[] = [
  ["january", "jan"],
  ["february", "feb"],
  ["march", "mar"],
  ["april", "apr"],
  ["may"],
  ["june", "jun"],
  ["july", "jul"],
  ["august", "aug"],
  ["september", "sept", "sep"],
  ["october", "oct"],
  ["november", "nov"],
  ["december", "dec"],
];

/**
 * The name match rule of item 18. A Google place matches a candidate when, after the same
 * normalization and the removal of place words:
 * - the token sets are equal, or
 * - every candidate token is in the Google name, and the candidate has at least
 *   `subset_min_tokens` tokens or at least `subset_min_letters` letters, or
 * - the Jaccard index of the two token sets is at least `jaccard_min`.
 *
 * These values are first guesses (unverified until TIP-312).
 */
export const MATCH_RULE = Object.freeze({
  subset_min_tokens: 2,
  subset_min_letters: 5,
  jaccard_min: 0.6,
});

/** Most Google Text Search calls of one resolution run (M3-CEO-6 ruling 1). */
export const LOOKUPS_MAX = 11;

/** Most social signals of one run (item 26). More is `INVALID_INPUT`. */
export const SIGNALS_MAX = 600;

/** Most seed places of one run (item 26). More is `INVALID_INPUT`. */
export const SEEDS_MAX = 200;

/** Most words in a capitalized name (item 6). */
export const NAME_WORDS_MAX = 5;

/** Most characters of a candidate name after cleaning (item 2). A longer name is dropped. */
export const NAME_CHARS_MAX = 120;

/** A date range of more than this many days, first and last day included, is refused (item 14). */
export const RANGE_DAYS_MAX = 14;

/** The hex characters of the SHA-256 that make the id of an event with no place (item 17). */
export const EVENT_ID_HEX = 16;

/** The id prefix of an event with no place (item 17). */
export const EVENT_ID_PREFIX = "event:";
