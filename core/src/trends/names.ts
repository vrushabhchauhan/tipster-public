/**
 * Candidate names of entity resolution (TIP-307, plan §4.6 step 4). Deterministic rules, no
 * language model. The rules read only the internal plain text of a social signal, and every name
 * that they return is sanitized (TIP-215, plan §9 T1).
 *
 * - {@link normalizeKey}: the group key of a name (item 8).
 * - {@link cleanName}: the sanitized display text of a name, or null to drop it (item 2).
 * - {@link sentenceFacts}: the capitalized names next to a place or event word (item 6). A run
 *   splits at connector words (item 33).
 * - {@link isStopName}: names that are only generic words (item 7).
 * - {@link handleMatches}: an @handle as a name hint (item 3).
 */
import { sanitizeText } from "../text/sanitize.js";
import {
  CONNECTOR_WORDS,
  EVENT_WORDS,
  GENERIC_WORDS,
  LEAD_WORDS,
  MONTHS,
  NAME_CHARS_MAX,
  NAME_WORDS_MAX,
  OPENING_PHRASES,
  PLACE_WORDS,
  WEEKDAYS,
} from "./lexicon.js";

/**
 * The group key of a name (item 8): NFKC, lower case, apostrophes removed, other punctuation
 * read as a space, a leading "the" removed, and the spaces collapsed.
 */
export function normalizeKey(text: string): string {
  const plain = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/['’`]/gu, "")
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
  return plain.replace(/^the /u, "");
}

/** The words of a key. */
export function keyTokens(key: string): string[] {
  return key === "" ? [] : key.split(" ");
}

/** The words of each phrase of `list`, in key form, each phrase once. */
function phrasesOf(list: readonly string[]): readonly (readonly string[])[] {
  const keys = new Set(list.map((entry) => normalizeKey(entry)));
  return [...keys].map((key) => keyTokens(key));
}

/** The place words as phrases. */
export const PLACE_PHRASES = phrasesOf(PLACE_WORDS);

/** The event words as phrases. */
export const EVENT_PHRASES = phrasesOf(EVENT_WORDS);

/** The opening phrases. */
export const OPENING_WORDS = phrasesOf(OPENING_PHRASES);

/** Every single word of the place and event words. */
const LEXICON_TOKENS: ReadonlySet<string> = new Set([...PLACE_PHRASES, ...EVENT_PHRASES].flat());

/** The single place words, for the match rule (item 18). */
export const PLACE_TOKENS: ReadonlySet<string> = new Set(PLACE_PHRASES.flat());

const STOP_TOKENS: ReadonlySet<string> = new Set([
  ...GENERIC_WORDS.map((word) => normalizeKey(word)),
  ...LEXICON_TOKENS,
  ...WEEKDAYS,
  ...MONTHS.flat(),
]);

const LEAD_TOKENS: ReadonlySet<string> = new Set(LEAD_WORDS.map((word) => normalizeKey(word)));

const CONNECTOR_TOKENS: ReadonlySet<string> = new Set(CONNECTOR_WORDS);

/** The start index of each match of a phrase of `phrases` in `tokens`, with its length. */
function phraseHits(tokens: readonly string[], phrases: readonly (readonly string[])[]): { start: number; length: number }[] {
  const hits: { start: number; length: number }[] = [];
  tokens.forEach((_token, start) => {
    for (const phrase of phrases) {
      if (phrase.every((word, offset) => tokens[start + offset] === word)) {
        hits.push({ start, length: phrase.length });
      }
    }
  });
  return hits;
}

/** True when `tokens` hold one of `phrases` as consecutive words. */
export function hasPhrase(tokens: readonly string[], phrases: readonly (readonly string[])[]): boolean {
  return phraseHits(tokens, phrases).length > 0;
}

/**
 * The sanitized display text of a name, or null when the name is dropped (item 2): empty after
 * cleaning, longer than {@link NAME_CHARS_MAX} characters, or text that looks like an
 * instruction. The text is NFKC-folded first (item 4).
 */
export function cleanName(raw: string): string | null {
  const { text, flags } = sanitizeText(raw.normalize("NFKC"), NAME_CHARS_MAX);
  if (flags.empty_after_clean || flags.truncated || flags.looks_like_instruction) {
    return null;
  }
  return text;
}

/**
 * True when every word of `key` is a generic word, a place or event word, a weekday, a month, or
 * a word of a city name (item 7). An empty key is a stop name too.
 */
export function isStopName(key: string, cityWords: ReadonlySet<string>): boolean {
  return keyTokens(key).every((token) => STOP_TOKENS.has(token) || cityWords.has(token));
}

/** The sentences of a text. A dot inside a number ("15.12") does not end a sentence. */
export function sentencesOf(text: string): string[] {
  return text.split(/[.!?…]+(?=\s|$)|[\n|•]+/u).filter((sentence) => sentence.trim() !== "");
}

/** One word of a sentence, with its edges. */
interface Word {
  /** The word without its leading and trailing punctuation, and without a final "'s". */
  readonly core: string;
  /** The key-form words of the core (one word can hold two, as "Third-Wave"). */
  readonly tokens: readonly string[];
  /** True for a capitalized word that can be part of a name, or "&". Never a connector word (item 33). */
  readonly capital: boolean;
  /** True when no punctuation stands between this word and the word before it. */
  readonly joins: boolean;
  /** True when punctuation follows the word. */
  readonly breakAfter: boolean;
}

/** The words of a sentence. Hashtags, handles and placeholders such as "[handle]" are never capital. */
function wordsOf(sentence: string): Word[] {
  let previousBreak = true;
  return (sentence.match(/\S+/gu) ?? []).map((raw) => {
    const withoutLead = raw.replace(/^[^\p{L}\p{N}&]+/u, "");
    const trimmed = withoutLead.replace(/[^\p{L}\p{N}&]+$/u, "");
    const core = trimmed.replace(/['’]s$/u, "");
    // A connector word ends a run like punctuation (item 33). "the" is one, so the key rule's
    // leading "the" never reaches a name.
    const excluded = /[#@[\]/]/u.test(raw) || CONNECTOR_TOKENS.has(core.toLowerCase());
    const word: Word = {
      core,
      tokens: keyTokens(normalizeKey(core)),
      capital: !excluded && (core === "&" || /^\p{Lu}/u.test(core)),
      joins: !previousBreak && withoutLead.length === raw.length,
      breakAfter: trimmed.length < withoutLead.length,
    };
    previousBreak = word.breakAfter;
    return word;
  });
}

/** What one sentence holds: its names, and whether it has an event word or an opening phrase. */
export interface SentenceFacts {
  /** The names as the post wrote them, before {@link cleanName}. */
  readonly names: readonly string[];
  readonly eventWord: boolean;
  readonly opening: boolean;
}

/** The runs of capitalized words of a sentence that join with no punctuation, as index ranges. */
function capitalRuns(words: readonly Word[]): { start: number; end: number }[] {
  const runs: { start: number; end: number }[] = [];
  let start = -1;
  words.forEach((word, index) => {
    if (start >= 0 && !(word.capital && word.joins)) {
      runs.push({ start, end: index });
      start = -1;
    }
    if (word.capital && start < 0) {
      start = index;
    }
  });
  if (start >= 0) {
    runs.push({ start, end: words.length });
  }
  return runs;
}

/** True for a word that a name never starts with: "&" or a lead word. */
function isLead(word: Word): boolean {
  return word.core === "&" || word.tokens.every((token) => LEAD_TOKENS.has(token));
}

/** The run without lead words at its start and without "&" at its end, or null when nothing is left. */
function trimRun(words: readonly Word[], run: { start: number; end: number }): { start: number; end: number } | null {
  const slice = words.slice(run.start, run.end);
  const from = slice.findIndex((word) => !isLead(word));
  if (from < 0) {
    return null;
  }
  // The word at `from` is not "&", so the last word that is not "&" is at `from` or later.
  const last = slice.findLastIndex((word) => word.core !== "&");
  return { start: run.start + from, end: run.start + last + 1 };
}

/**
 * The facts of one sentence (item 6, item 10, item 11). A name is a run of 1 to
 * {@link NAME_WORDS_MAX} capitalized words, with no punctuation between them, that holds a
 * place or event word, or that has one as the next word before or after it with no punctuation
 * between. Hashtags, handles and placeholders are never part of a name.
 */
export function sentenceFacts(sentence: string): SentenceFacts {
  const words = wordsOf(sentence);
  const joins = words.map((word) => word.joins);
  const tokens: string[] = [];
  const owner: number[] = [];
  words.forEach((word, index) => {
    for (const token of word.tokens) {
      tokens.push(token);
      owner.push(index);
    }
  });
  const lexicon = new Set<number>();
  for (const hit of phraseHits(tokens, [...PLACE_PHRASES, ...EVENT_PHRASES])) {
    for (const index of owner.slice(hit.start, hit.start + hit.length)) {
      lexicon.add(index);
    }
  }
  const names: string[] = [];
  for (const raw of capitalRuns(words)) {
    const run = trimRun(words, raw);
    if (run === null || run.end - run.start > NAME_WORDS_MAX) {
      continue;
    }
    const inside = owner.some((index) => index >= run.start && index < run.end && lexicon.has(index));
    const before = joins[run.start] === true && lexicon.has(run.start - 1);
    const after = joins[run.end] === true && lexicon.has(run.end);
    if (inside || before || after) {
      names.push(
        words
          .slice(run.start, run.end)
          .map((word) => word.core)
          .join(" "),
      );
    }
  }
  return { names, eventWord: hasPhrase(tokens, EVENT_PHRASES), opening: hasPhrase(tokens, OPENING_WORDS) };
}

/** The key-form words of a whole text, for the event word and opening checks of a location tag. */
export function textTokens(text: string): string[] {
  return keyTokens(normalizeKey(text));
}

/**
 * True when the @handle `handle` names the candidate with the key `key` (item 3): the handle
 * without "." and "_" equals the key without spaces, with or without a leading "the".
 */
export function handleMatches(handle: string, key: string): boolean {
  const plain = handleKey(handle);
  return plain !== "" && handleKeysOf(key).includes(plain);
}

/** The form of an @handle that {@link handleMatches} compares: NFKC, lower case, no "." or "_". */
export function handleKey(handle: string): string {
  return handle.normalize("NFKC").toLowerCase().replace(/[._]/gu, "");
}

/** The handle forms that name the key `key`: the key without spaces, with and without a leading "the". */
export function handleKeysOf(key: string): string[] {
  const compact = key.replaceAll(" ", "");
  return [compact, `the${compact}`];
}
