// The Google day (TIP-319): the count of Google Places requests that Google's daily quotas use.
//
// Google resets a daily quota at midnight America/Los_Angeles. A Google day is one calendar day
// in that time zone, found with the platform time zone data (Intl), never with a fixed offset,
// so a daylight saving change gives a day of 23 or 25 hours and the count stays right.
//
// Google counts a quota per API method. Tipster counts two classes, as Google does:
// - `search`: Text Search, every call of kind `text_search`.
// - `details`: Place Details, the kinds `details_rating` and `details_phone`.
//
// The count of a day comes from the usage log: the sum of `google_calls` of the lines that were
// sent, that are no cache hit and whose `ts` falls in that Pacific day. A Pacific day can start in
// the previous UTC month (the first hours of a UTC month), so the reader reads two month files.
import { DEFAULT_REGION_ID, regionLocale } from "../../regions/index.js";
import { ClientError } from "../clients/errors.js";
import type { UsageLog, UsageRecord } from "./usage-log.js";

/** The time zone of Google's daily quota reset. */
export const GOOGLE_DAY_ZONE = "America/Los_Angeles";

/** The Google quota classes that Tipster counts apart. */
export const GOOGLE_CLASSES = ["search", "details"] as const;

/** One Google quota class. */
export type GoogleClass = (typeof GOOGLE_CLASSES)[number];

/** Requests of each class. */
export type GoogleClassCounts = Readonly<Record<GoogleClass, number>>;

/** The warning code of a Google day that reached 80% of its cap. */
export const GOOGLE_DAILY_WARN = "GOOGLE_DAILY_WARN";

/** The reason of a refusal by the daily cap. */
export const GOOGLE_DAILY_REASON = "google_daily_cap";

const dayParts = new Intl.DateTimeFormat("en-US", { timeZone: GOOGLE_DAY_ZONE, year: "numeric", month: "2-digit", day: "2-digit" });

function partsOf(format: Intl.DateTimeFormat, date: Date): Record<string, string> {
  return Object.fromEntries(format.formatToParts(date).map((part) => [part.type, part.value]));
}

/** The Google day of `date`: `YYYY-MM-DD` in America/Los_Angeles. */
export function googleDay(date: Date): string {
  const part = partsOf(dayParts, date);
  return `${String(part.year)}-${String(part.month)}-${String(part.day)}`;
}

/** The first instant of the Google day after the one that holds `now`. It is exact to the millisecond. */
export function googleDayReset(now: Date): Date {
  const day = googleDay(now);
  // A Google day is 23 to 25 hours long, so 26 hours after `now` is in the next day.
  let low = now.getTime();
  let high = low + 26 * 3_600_000;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (googleDay(new Date(middle)) === day) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return new Date(high);
}

/**
 * `date` in the time zone of a region (the default region when none is given), with the short zone
 * name that the region's language and market give. The time zone and the locale come from the region data (ADR-003 §1), not from this file.
 * An unknown region gives UTC.
 */
export function localTimeText(date: Date, regionId: string = DEFAULT_REGION_ID): string {
  const locale = regionLocale(regionId);
  const where = locale === undefined ? { tag: "en", zone: "UTC" } : { tag: `${locale.language}-${locale.marketCountry}`, zone: locale.timeZone };
  const format = new Intl.DateTimeFormat(where.tag, {
    timeZone: where.zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const part = partsOf(format, date);
  return `${String(part.year)}-${String(part.month)}-${String(part.day)} ${String(part.hour)}:${String(part.minute)} ${String(part.timeZoneName)}`;
}

/** The quota class of a Google call kind: `text_search` is `search`, every details kind is `details`. */
export function googleClassOfKind(kind: string): GoogleClass {
  return kind === "text_search" ? "search" : "details";
}

/** The quota class of a usage log SKU: a `text_search_*` SKU is `search`, every `place_details_*` SKU is `details`. */
export function googleClassOfSku(sku: string): GoogleClass {
  return sku.startsWith("text_search_") ? "search" : "details";
}

/** The count at which the warning starts: `cap` times `ratio`, rounded up. The 6 digits keep 35 × 0.8 at 28. */
export function googleDailyWarnLevel(cap: number, ratio: number): number {
  return Math.ceil(Number((cap * ratio).toFixed(6)));
}

/** The UTC months whose files can hold lines of the Google day of `now`: the current month, and the month of the Pacific date. */
export function googleDayMonths(now: Date): [string, ...string[]] {
  const current = now.toISOString().slice(0, 7);
  const pacific = googleDay(now).slice(0, 7);
  return pacific === current ? [current] : [current, pacific];
}

/**
 * The requests of each class in the Google day `day`. Only lines that were sent and are no cache
 * hit count. A refusal, a cache hit and a call that never left the process add nothing.
 */
export function countGoogleDay(records: readonly UsageRecord[], day: string, suspect = 0): GoogleClassCounts {
  // A damaged Google line cannot be sorted into a class, so it counts as one request of each (fails closed).
  const counts = { search: suspect, details: suspect };
  for (const record of records) {
    if (record.sent && !record.cache_hit && record.google_sku !== null && googleDay(new Date(record.ts)) === day) {
      counts[googleClassOfSku(record.google_sku)] += record.google_calls;
    }
  }
  return counts;
}

/**
 * How many damaged Google lines count today: those whose day (`YYYY-MM-DD`) is within one UTC day of
 * `now` (TIP-319 round 2). A line of another day, or with no real date, is ignored.
 */
export function suspectCount(days: readonly string[], now: Date): number {
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return days.filter((day) => Math.abs(Date.parse(`${day}T00:00:00Z`) - today) <= 86_400_000).length;
}

/** The Google day of `now` and its counts. */
export interface GoogleDayCount {
  readonly day: string;
  readonly counts: GoogleClassCounts;
}

/**
 * Reads the month files of the Google day of `now` and counts the day.
 *
 * @throws Error for a file system error other than a missing file. A missing file counts as 0.
 */
export async function readGoogleDay(usage: Pick<UsageLog, "read">, now: Date): Promise<GoogleDayCount> {
  const day = googleDay(now);
  const reads = await Promise.all(googleDayMonths(now).map((month) => usage.read(month)));
  const records = reads.flatMap((read) => [...read.records, ...(read.others ?? [])]);
  return { day, counts: countGoogleDay(records, day, suspectCount(reads.flatMap((read) => read.damaged ?? []), now)) };
}

/**
 * A call that the Google daily cap refuses. It is a `BUDGET_EXCEEDED` error that never sent a
 * request. Its message names the quota class, the count and the cap. It holds no key and no path.
 */
export class GoogleDailyCapError extends ClientError {
  readonly reason = GOOGLE_DAILY_REASON;

  constructor(
    source: string,
    readonly quotaClass: GoogleClass,
    /** The requests of the class that the day has used or holds. */
    readonly count: number,
    readonly cap: number,
  ) {
    super("BUDGET_EXCEEDED", source, { sent: false });
    this.message = `${source}: BUDGET_EXCEEDED (${GOOGLE_DAILY_REASON}: ${quotaClass} ${String(count)} of ${String(cap)} today)`;
  }
}
