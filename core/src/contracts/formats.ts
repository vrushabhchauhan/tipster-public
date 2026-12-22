import { z } from "zod";

/** Largest number of characters (Unicode code points) in a {@link Text120} value. */
export const TEXT120_MAX = 120;

/** Largest number of characters (Unicode code points) in a {@link Notes} value. */
export const NOTES_MAX = 500;

/** Largest number of characters in a {@link Url} value. */
export const URL_MAX = 2048;

const LINE_FEED = 0x0a;

/**
 * Returns true when `code` is a control character that ADR-002 §1 forbids:
 * U+0000 to U+001F (C0) or U+007F to U+009F (DEL and C1).
 */
function isControl(code: number): boolean {
  return code <= 0x1f || (code >= 0x7f && code <= 0x9f);
}

/**
 * Returns true when `value` holds a control character (U+0000–U+001F, U+007F–U+009F).
 * With `allowLineFeed`, U+000A is allowed.
 */
export function hasControlCharacter(value: string, allowLineFeed = false): boolean {
  // Every forbidden character is in the Basic Multilingual Plane, so UTF-16 code units suffice.
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (isControl(code) && !(allowLineFeed && code === LINE_FEED)) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when `code` is a hidden character that CEO ruling M1-CEO-5 forbids:
 * zero-width characters (U+200B–U+200F, U+2060, U+FEFF), line and paragraph separators
 * (U+2028–U+2029) and bidi controls (U+202A–U+202E, U+2066–U+2069). They can reorder or hide
 * text, so one name could look like another.
 */
function isHidden(code: number): boolean {
  return (
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    code === 0x2060 ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/**
 * Returns true when `value` holds a bidi control, a zero-width character or a line or
 * paragraph separator (M1-CEO-5).
 */
export function hasHiddenCharacter(value: string): boolean {
  // Every hidden character is in the Basic Multilingual Plane, so UTF-16 code units suffice.
  for (let index = 0; index < value.length; index += 1) {
    if (isHidden(value.charCodeAt(index))) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true when `value` holds no control character and no hidden character
 * (ADR-002 §1, M1-CEO-5). With `allowLineFeed`, U+000A is allowed.
 */
export function isPlainText(value: string, allowLineFeed = false): boolean {
  return !hasControlCharacter(value, allowLineFeed) && !hasHiddenCharacter(value);
}

const HIDDEN_MESSAGE = "Must not hold bidi controls, zero-width characters or line separators.";

/** Number of Unicode code points in `value`. A surrogate pair counts as one character. */
export function characterCount(value: string): number {
  return Array.from(value).length;
}

/**
 * `Text120` (ADR-002 §1): a title, trip name, destination or member name.
 * 1 to 120 characters after trim, at most 120 characters as given (M1-CEO-2), no control
 * characters and no hidden characters (M1-CEO-5). The value is stored as given, not trimmed.
 */
export const text120Schema = z
  .string()
  .refine((value) => value.trim().length > 0, { message: "Must hold at least 1 character that is not white space." })
  .refine((value) => characterCount(value) <= TEXT120_MAX, { message: `Must be at most ${String(TEXT120_MAX)} characters.` })
  .refine((value) => !hasControlCharacter(value), { message: "Must not hold control characters." })
  .refine((value) => !hasHiddenCharacter(value), { message: HIDDEN_MESSAGE });

/** A `Text120` value (ADR-002 §1). */
export type Text120 = z.infer<typeof text120Schema>;

/**
 * `Notes` (ADR-002 §1): 0 to 500 characters. No control characters except line feed, and no
 * hidden characters (M1-CEO-5).
 */
export const notesSchema = z
  .string()
  .refine((value) => characterCount(value) <= NOTES_MAX, { message: `Must be at most ${String(NOTES_MAX)} characters.` })
  .refine((value) => !hasControlCharacter(value, true), {
    message: "Must not hold control characters other than line feed.",
  })
  .refine((value) => !hasHiddenCharacter(value), { message: HIDDEN_MESSAGE });

/** A `Notes` value (ADR-002 §1). */
export type Notes = z.infer<typeof notesSchema>;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Returns true when year, month and day name a real day in the proleptic Gregorian calendar. */
function isRealDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1) {
    return false;
  }
  // Day 0 of the next month is the last day of this month. Date.UTC maps years 0–99
  // to 1900–1999, so setUTCFullYear sets the real year.
  const last = new Date(Date.UTC(2000, 0, 1));
  last.setUTCFullYear(year, month, 0);
  return day <= last.getUTCDate();
}

/** Returns true when `value` is a `YYYY-MM-DD` string that names a real calendar day. */
export function isCalendarDate(value: string): boolean {
  const match = DATE_PATTERN.exec(value);
  if (match === null) {
    return false;
  }
  return isRealDate(Number(match[1]), Number(match[2]), Number(match[3]));
}

/** `Date` (ADR-002 §1): `YYYY-MM-DD`, a real calendar date, local to the destination, no time zone. */
export const dateSchema = z.string().refine(isCalendarDate, { message: "Must be a real date as YYYY-MM-DD." });

/** A `Date` value (ADR-002 §1). Named `IsoDate` so that it does not hide the global `Date`. */
export type IsoDate = z.infer<typeof dateSchema>;

/** `Time` (ADR-002 §1): `HH:MM`, 24-hour, local to the destination, no time zone. */
export const timeSchema = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, { message: "Must be a time as HH:MM (24-hour)." });

/** A `Time` value (ADR-002 §1). */
export type Time = z.infer<typeof timeSchema>;

const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?Z$/;

/** Returns true when `value` is an ISO 8601 UTC timestamp that ends in `Z` and names a real day. */
export function isUtcTimestamp(value: string): boolean {
  return TIMESTAMP_PATTERN.test(value) && isCalendarDate(value.slice(0, 10));
}

/**
 * `Timestamp` (ADR-002 §1): ISO 8601 in UTC with `Z`, for example `2026-12-01T08:35:00.000Z`.
 * Seconds are required. A fraction of a second is optional.
 */
export const timestampSchema = z
  .string()
  .refine(isUtcTimestamp, { message: "Must be an ISO 8601 UTC timestamp that ends in Z." });

/** A `Timestamp` value (ADR-002 §1). */
export type Timestamp = z.infer<typeof timestampSchema>;

/** Returns `date` as a {@link Timestamp}. */
export function toTimestamp(date: Date): Timestamp {
  return date.toISOString();
}

/**
 * `https://`, then an authority with no `@` (so no username or password), no backslash and no
 * extra slash, then the end or a path, query or fragment (M1-CEO-6).
 */
const HTTPS_AUTHORITY = /^https:\/\/[^/?#@\\\s]+(?:[/?#]|$)/iu;

/** Returns true when `value` is an `https://` URL with a host and no credentials that parses. */
function isHttpsUrl(value: string): boolean {
  if (!HTTPS_AUTHORITY.test(value)) {
    return false;
  }
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * `Url` (ADR-002 §1, M1-CEO-6): an absolute `https://` URL with a host, at most 2,048
 * characters. No username or password, no white space, no control characters and no hidden
 * characters (M1-CEO-5).
 */
export const urlSchema = z
  .string()
  .max(URL_MAX)
  .refine((value) => !/\s/u.test(value) && isPlainText(value), {
    message: "Must not hold white space, control characters or hidden characters.",
  })
  .refine(isHttpsUrl, { message: "Must be an https:// URL with a host and no username or password." });

/** A `Url` value (ADR-002 §1). */
export type Url = z.infer<typeof urlSchema>;

/**
 * `GooglePlaceId` (ADR-002 §1, L1-5): 1 to 300 characters of `[A-Za-z0-9_-]`. Google documents
 * no fixed format (unverified). It is the only Google field the ledger stores.
 */
export const googlePlaceIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,300}$/, { message: "Must be 1 to 300 characters of A-Z, a-z, 0-9, _ or -." });

/** A `GooglePlaceId` value (ADR-002 §1). */
export type GooglePlaceId = z.infer<typeof googlePlaceIdSchema>;
