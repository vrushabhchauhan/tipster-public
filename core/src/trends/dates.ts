/**
 * Event date extraction (TIP-307, plan §4.6 step 5). Deterministic rules, no language model.
 * Every date is a local calendar day in the city time zone. Numeric dates are read day first
 * (India). A relative word or a date with no year anchors on the local day of the post.
 *
 * Supported: "15 Dec", "15th December", "Dec 15", "December 15th", "15/12", "15-12", "15.12",
 * "15/12/2026", "15-12-26", the ranges "13-15 Dec", "13th to 15th Dec" and "28 Dec - 2 Jan",
 * "today", "tonight", "tomorrow", a weekday or "this <weekday>" (the next one on or after the
 * post day, the same day included), and "this weekend" (the coming Saturday and Sunday, or only
 * Sunday when the post is from a Sunday).
 *
 * Refused (no date, never a guess): "kal" (it means both yesterday and tomorrow), "next
 * <weekday>" and "last <weekday>", a numeric date that is not a valid day-first date ("12/25"),
 * a day that does not exist ("31 Feb"), a range of more than {@link RANGE_DAYS_MAX} days or a
 * range that runs backwards, any date of a post with no `posted_at`, and a numeric day-month
 * with no year that a time word follows (am, pm, a.m., p.m., hrs, hr, h, baje, onwards) or that
 * comes after "from", "between", "timings" or "time" (item 30: "8-11 pm" is a time), or that a
 * money or count word stands next to (item 39: "Rs 12.12", "10-12 people", "1.12 crore"). The
 * currency words before a number come from the region, through `currencyWords`.
 *
 * A range keeps the year of the post (or the year before, for a range across New Year) when its
 * end day is on or after the post day, so an event that runs on the post day keeps its dates
 * (item 32). A single date with no year takes the first such day on or after the post day.
 *
 * Each pattern has fixed bounds, so one scan is linear in the length of the text.
 *
 * The social sources call these rules before their masks (TIP-225), so this module must not
 * import a social source.
 */
import { regionLocale } from "../regions/index.js";
import { localDayNumber } from "./score.js";
import { MONTHS, RANGE_DAYS_MAX, WEEKDAYS } from "./lexicon.js";

const DAY_MS = 86_400_000;

/** How many years after the post a date with no year can be. "29 Feb" needs up to 4. */
const YEARS_AHEAD = 8;

/** The month names, longest first, so "sept" wins over "sep". */
const MONTH_NAMES = MONTHS.flat().toSorted((a, b) => b.length - a.length);

const MONTH = `(?:${MONTH_NAMES.join("|")})`;
const WEEKDAY = `(?:${WEEKDAYS.join("|")})`;
const DAY = "\\d{1,2}(?:st|nd|rd|th)?";
const SEP = "\\s{0,3}(?:-|–|—|to)\\s{0,3}";
const GAP = "\\s{0,3}";

/**
 * One scan of every pattern, in priority order. Each pattern has its own named groups. A
 * numeric date needs a two-digit month, so "2-3 people" or "4.5 stars" is not a date.
 */
const PATTERNS = [
  `(?<twoMonths>(?<tmD1>${DAY})${GAP}(?<tmM1>${MONTH})${SEP}(?<tmD2>${DAY})${GAP}(?<tmM2>${MONTH}))`,
  `(?<oneMonth>(?<omD1>${DAY})${SEP}(?<omD2>${DAY})${GAP}(?<omM>${MONTH}))`,
  `(?<dayMonth>(?<dmD>${DAY})${GAP}(?<dmM>${MONTH}))`,
  `(?<monthDay>(?<mdM>${MONTH})\\s{1,3}(?<mdD>${DAY}))`,
  `(?<numeric>(?<![/.:-])(?<nD>\\d{1,2})(?<nSep>[/.-])(?<nM>\\d{2})(?:\\k<nSep>(?<nY>\\d{4}|\\d{2}))?(?![/.:-]\\d))`,
  `(?<refused>(?:next|last)\\s{1,3}(?:${WEEKDAY}|weekend)|kal)`,
  `(?<weekend>this\\s{1,3}weekend)`,
  `(?<weekday>(?:this\\s{1,3})?(?<wd>${WEEKDAY}))`,
  `(?<relative>today|tonight|tomorrow)`,
];

/** The scan: any pattern of {@link PATTERNS} as a whole word. */
const DATE_SCAN = new RegExp(`(?<![\\p{L}\\p{N}])(?:${PATTERNS.join("|")})(?![\\p{L}\\p{N}])`, "giu");

/** The local day of the post that anchors relative words, and the time zone. */
export interface DateAnchor {
  /** The UTC post time, or null when the post has none. */
  readonly postedAt: string | null;
  readonly timeZone: string;
  /** The currency words of the region (item 39), for example its currency code. Default none. */
  readonly currencyWords?: readonly string[];
}

/** The day number (days since 1970-01-01) of a calendar date, or null when the date does not exist. */
export function dayNumber(year: number, month: number, day: number): number | null {
  const time = Date.UTC(year, month - 1, day);
  const date = new Date(time);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return time / DAY_MS;
}

/** The `YYYY-MM-DD` form of a day number. */
export function isoDay(number: number): string {
  return new Date(number * DAY_MS).toISOString().slice(0, 10);
}

/** The month (1 to 12) of a month name or short form. */
function monthOf(name: string): number {
  const lower = name.toLowerCase();
  return MONTHS.findIndex((names) => names.includes(lower)) + 1;
}

/** The day of a day text such as "15th". */
function dayOf(text: string): number {
  return Number.parseInt(text, 10);
}

/** The first day `day` of `month` on or after the day number `anchor`, or null when it never exists. */
function nextDate(month: number, day: number, anchor: number): number | null {
  const year = new Date(anchor * DAY_MS).getUTCFullYear();
  for (let offset = 0; offset <= YEARS_AHEAD; offset += 1) {
    const number = dayNumber(year + offset, month, day);
    if (number !== null && number >= anchor) {
      return number;
    }
  }
  return null;
}

/** The days of a range, or null when it runs backwards or is longer than {@link RANGE_DAYS_MAX} days. */
function rangeDays(start: number | null, end: number | null): number[] | null {
  if (start === null || end === null || end < start || end - start + 1 > RANGE_DAYS_MAX) {
    return null;
  }
  return Array.from({ length: end - start + 1 }, (_unused, offset) => start + offset);
}

/**
 * The days of a range from `day1` of `month1` to `day2` of `month2` (item 32). The range that
 * starts in the year before the post or in the year of the post, and that ends on or after the
 * post day, comes first: an event that runs on the post day keeps its dates. Else the range
 * starts on the first such day on or after the post day (item 13).
 */
function rangeOf(month1: number, day1: number, month2: number, day2: number, anchor: number): number[] | null {
  const year = new Date(anchor * DAY_MS).getUTCFullYear();
  for (const startYear of [year - 1, year]) {
    const start = dayNumber(startYear, month1, day1);
    const end = endAfter(start, month2, day2);
    if (end !== null && end >= anchor) {
      return rangeDays(start, end);
    }
  }
  const start = nextDate(month1, day1, anchor);
  return rangeDays(start, endAfter(start, month2, day2));
}

/** The day `day` of `month` in the year of `start`, or in the next year when it is before `start`. */
function endAfter(start: number | null, month: number, day: number): number | null {
  if (start === null) {
    return null;
  }
  const year = new Date(start * DAY_MS).getUTCFullYear();
  const same = dayNumber(year, month, day);
  return same !== null && same >= start ? same : dayNumber(year + 1, month, day);
}

/** The day of the next `weekday` (0 is Sunday) on or after `anchor`, the same day included. */
function nextWeekday(weekday: number, anchor: number): number {
  const today = new Date(anchor * DAY_MS).getUTCDay();
  return anchor + ((weekday - today + 7) % 7);
}

/** The days of "this weekend": Saturday and Sunday, or only Sunday when `anchor` is a Sunday. */
function weekendDays(anchor: number): number[] {
  const today = new Date(anchor * DAY_MS).getUTCDay();
  if (today === 0) {
    return [anchor];
  }
  const saturday = anchor + (6 - today);
  return [saturday, saturday + 1];
}

/** The year of a numeric date: four digits, or two digits in 2000 to 2099. */
function yearOf(text: string): number {
  const value = Number(text);
  return text.length === 2 ? 2000 + value : value;
}

/** The days of one match, or null when the pattern is refused or the date does not exist. */
function daysOfMatch(groups: Readonly<Record<string, string | undefined>>, anchor: number, around: Around, money: RegExp | null): number[] | null {
  const { tmD1, tmM1, tmD2, tmM2, omD1, omD2, omM, dmD, dmM, mdM, mdD, nD, nM, nY, weekend, wd, relative } = groups;
  if (tmD1 !== undefined && tmM1 !== undefined && tmD2 !== undefined && tmM2 !== undefined) {
    return rangeOf(monthOf(tmM1), dayOf(tmD1), monthOf(tmM2), dayOf(tmD2), anchor);
  }
  if (omD1 !== undefined && omD2 !== undefined && omM !== undefined) {
    return rangeOf(monthOf(omM), dayOf(omD1), monthOf(omM), dayOf(omD2), anchor);
  }
  if (dmD !== undefined && dmM !== undefined) {
    return wrap(nextDate(monthOf(dmM), dayOf(dmD), anchor));
  }
  if (mdM !== undefined && mdD !== undefined) {
    return wrap(nextDate(monthOf(mdM), dayOf(mdD), anchor));
  }
  if (nD !== undefined && nM !== undefined) {
    const day = dayOf(nD);
    const month = Number(nM);
    if (nY !== undefined) {
      // A written year is within one year of the post (TIP-225 red team RT-1). A far year is
      // not an event date, and it could carry digits that the privacy mask hides.
      const year = yearOf(nY);
      const postYear = new Date(anchor * DAY_MS).getUTCFullYear();
      return Math.abs(year - postYear) <= 1 ? wrap(dayNumber(year, month, day)) : null;
    }
    // Items 30 and 39: with no year, a time, money or count word next to it makes it no date.
    const notDate = NOT_DATE_AFTER.test(around.after) || NOT_DATE_BEFORE.test(around.before) || money?.test(around.before) === true;
    return notDate ? null : wrap(nextDate(month, day, anchor));
  }
  if (weekend !== undefined) {
    return weekendDays(anchor);
  }
  if (wd !== undefined) {
    return [nextWeekday(WEEKDAYS.indexOf(wd.toLowerCase()), anchor)];
  }
  if (relative !== undefined) {
    return [relative.toLowerCase() === "tomorrow" ? anchor + 1 : anchor];
  }
  // The refused patterns: "next <weekday>", "last <weekday>", "next weekend" and "kal".
  return null;
}

/** The text just before and just after one match. */
interface Around {
  readonly before: string;
  readonly after: string;
}

/** How many characters before and after a match the time-word checks read. */
const AROUND_CHARS = 16;

/**
 * A word right after a numeric day-month that makes it a time (item 30: am, pm, a.m., p.m., hrs,
 * hr, h, baje, onwards) or an amount (item 39: people, pax, persons, guests, crore, lakh, k,
 * stars, %).
 */
const NOT_DATE_AFTER = /^\s{0,3}(?:a\.m\.?|p\.m\.?|am|pm|hrs|hr|h|baje|onwards|people|pax|persons|guests|crore|lakh|k|stars|%)(?![\p{L}\p{N}])/iu;

/** A word right before a numeric day-month that makes it a time (item 30: from, between, timings, time). */
const NOT_DATE_BEFORE = /(?<![\p{L}\p{N}])(?:from|between|timings|time)\s{0,3}:?\s{0,3}$/iu;

/**
 * The currency words of a region (item 39): its currency code and the words of its locale. The
 * values live in the region adapter (ADR-003 §1). An unknown region has none.
 */
export function regionCurrencyWords(regionId: string): string[] {
  const locale = regionLocale(regionId);
  return locale === undefined ? [] : [locale.currency, ...locale.currencyWords];
}

const moneyPatterns = new Map<string, RegExp>();

/**
 * The pattern of a currency word right before a numeric day-month (item 39), or null for no
 * words. The words come from the region (ADR-003 §1: no region value in core code). A word with
 * a letter must stand alone and may end with ".", as "Rs." does.
 */
function moneyPattern(words: readonly string[]): RegExp | null {
  if (words.length === 0) {
    return null;
  }
  // The key holds the whole list: ["a|b"] and ["a", "b"] are two lists (TIP-307 red team RT9).
  const id = JSON.stringify(words);
  const known = moneyPatterns.get(id);
  if (known !== undefined) {
    return known;
  }
  const parts = words.map((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    return /\p{L}/u.test(word) ? `(?<![\\p{L}\\p{N}])${escaped}\\.?` : escaped;
  });
  const pattern = new RegExp(`(?:${parts.join("|")})\\s{0,3}$`, "iu");
  moneyPatterns.set(id, pattern);
  return pattern;
}

/** A single day as a list, or null. */
function wrap(day: number | null): number[] | null {
  return day === null ? null : [day];
}

/** One date expression found in a text, and its days (null when refused). */
export interface DateMatch {
  readonly text: string;
  readonly dates: string[] | null;
}

/**
 * Every date expression of `text`, in text order, with its local days as `YYYY-MM-DD`. A refused
 * expression has `dates` null. A post with no `posted_at` gets null for every expression.
 */
export function dateMatches(text: string, anchor: DateAnchor): DateMatch[] {
  const time = anchor.postedAt === null ? Number.NaN : Date.parse(anchor.postedAt);
  const day = Number.isNaN(time) ? null : localDayNumber(time, anchor.timeZone);
  const money = moneyPattern(anchor.currencyWords ?? []);
  return [...text.matchAll(DATE_SCAN)].map((match) => {
    const around = {
      before: text.slice(Math.max(0, match.index - AROUND_CHARS), match.index),
      after: text.slice(match.index + match[0].length, match.index + match[0].length + AROUND_CHARS),
    };
    const days = day === null || match.groups === undefined ? null : daysOfMatch(match.groups, day, around, money);
    return { text: match[0], dates: days === null ? null : days.map(isoDay) };
  });
}

/** The days of one date expression (the whole text), or null when it is refused or is not a date. */
export function parseDateExpression(expression: string, anchor: DateAnchor): string[] | null {
  const [match, ...rest] = dateMatches(expression, anchor);
  return match?.text === expression.trim() && rest.length === 0 ? match.dates : null;
}

/** Every date of `text`, sorted, each once. Refused expressions add nothing. */
export function extractDates(text: string, anchor: DateAnchor): string[] {
  const dates = new Set(dateMatches(text, anchor).flatMap((match) => match.dates ?? []));
  return [...dates].sort();
}
