// The pure part of `usage_report` (TIP-504): month arithmetic, totals, rows and caps.
//
// Totals and rows count every valid record of a month file: calls, cache hits and refusals.
// A record with a count above MAX_RECORD_COUNT is unreadable, so every total stays a safe
// integer (spec item 14). A row shows its provider and capability only for a known pair
// (isKnownPair). Every other pair folds into one unknown row with no name (spec item 11, RT-1).
//
// The caps count as the budget guard does (net/budget/guard.ts), so the report and the guard
// agree on when a call is refused:
// - only records with `sent: true` count, with each count at most MAX_RECORD_COUNT,
// - each unreadable line of the current month's file counts as one SerpApi search (Red Team 1),
// - Firecrawl warns at 80% of the monthly cap, rounded up (M2-CEO-13, M2-CEO-14), and stops when
//   the credits left are fewer than the smallest call cost in the cost table (spec item 12),
// - SerpApi warns at 200 searches and stops at 250,
// - Google warns at 80% of the global free cap of the SKU's tier and stops at 90% of it (M3-CEO-2 rule 1).
// - Google also warns at 80% of the daily cap of each quota class and stops at the cap (TIP-319).
import { DEFAULT_LIMITS, firecrawlWarnLevel } from "../../net/budget/guard.js";
import { GOOGLE_CLASSES, GOOGLE_DAY_ZONE, countGoogleDay, googleDailyWarnLevel, googleDayReset, localTimeText, type GoogleClassCounts, type GoogleDayCount } from "../../net/budget/google-day.js";
import type { UsageReadResult, UsageRecord } from "../../net/budget/usage-log.js";
import { SERPAPI_ENGINES } from "../../net/clients/serpapi.js";
import { skuTier, type GoogleSku, type PlacesOperation } from "../../net/clients/google-places.js";
import { FIRECRAWL_COSTS } from "../../providers/firecrawl/costs.js";
import { PLACES_USAGE_PROVIDER } from "../../providers/google-places/flow.js";
import { SERPAPI_CAPABILITY } from "../../providers/serpapi/common.js";
import {
  MAX_REPORT_ROWS,
  type CapStatus,
  type UsageBackend,
  type UsageCaps,
  type UsageCounts,
  type UsageGoogleDaily,
  type UsageMonth,
  type UsageRow,
  type UsageWarning,
} from "./schemas.js";

/** The largest count of one usage record that the report reads (spec item 14). */
export const MAX_RECORD_COUNT = 1_000_000_000;

/** The credits of the cheapest Firecrawl call in the cost table: the guard refuses it when fewer credits are left. */
export const FIRECRAWL_MIN_CALL_CREDITS = Math.min(...FIRECRAWL_COSTS.map((row) => row.credits));

/** The Google Places operations that Tipster calls. Each one is a usage capability of provider `places`. */
const PLACES_OPERATIONS: readonly PlacesOperation[] = ["text_search", "place_details"];

/** Tells whether a backend, provider and capability is a pair that Tipster calls. */
export type KnownPair = (backend: UsageBackend, provider: string, capability: string) => boolean;

/**
 * True for a pair that Tipster calls: a row of the Firecrawl cost table, a SerpApi engine with the
 * SerpApi capability, or a Google Places operation of provider `places`, each on its own backend.
 */
export const isKnownPair: KnownPair = (backend, provider, capability) => {
  if (backend === "firecrawl") {
    return FIRECRAWL_COSTS.some((row) => row.provider === provider && row.capability === capability);
  }
  if (backend === "serpapi") {
    return (SERPAPI_ENGINES as readonly string[]).includes(provider) && capability === SERPAPI_CAPABILITY;
  }
  return provider === PLACES_USAGE_PROVIDER && (PLACES_OPERATIONS as readonly string[]).includes(capability);
};

/** True when a count of `record` is above {@link MAX_RECORD_COUNT}. */
function oversize(record: UsageRecord): boolean {
  return [record.attempts, record.credits, record.searches, record.google_calls, record.duration_ms].some((value) => value > MAX_RECORD_COUNT);
}

/** `value`, at most {@link MAX_RECORD_COUNT}. */
function capped(value: number): number {
  return Math.min(value, MAX_RECORD_COUNT);
}

/** The UTC month of `date`: `YYYY-MM`. */
export function monthOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/** `count` months that end with `month`, newest first: `2026-01` and 2 give `2026-01`, `2025-12`. */
export function monthsBack(month: string, count: number): string[] {
  const year = Number(month.slice(0, 4));
  const index = Number(month.slice(5, 7)) - 1;
  const list: string[] = [];
  for (let back = 0; back < count; back += 1) {
    const total = year * 12 + index - back;
    const y = Math.floor(total / 12);
    const m = (total % 12) + 1;
    list.push(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}`);
  }
  return list;
}

/** A running count of a group of records. */
interface Tally {
  calls: number;
  sent: number;
  cacheHits: number;
  credits: number;
  searches: number;
  google: Map<string, number>;
  failures: Map<string, number>;
  /** `duration_ms` of the records with `sent: true`. */
  durations: number[];
}

function newTally(): Tally {
  return { calls: 0, sent: 0, cacheHits: 0, credits: 0, searches: 0, google: new Map(), failures: new Map(), durations: [] };
}

function bump(map: Map<string, number>, key: string, by: number): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

function add(tally: Tally, record: UsageRecord): void {
  tally.calls += 1;
  tally.credits += record.credits;
  tally.searches += record.searches;
  if (record.sent) {
    tally.sent += 1;
    tally.durations.push(record.duration_ms);
  }
  if (record.cache_hit) {
    tally.cacheHits += 1;
  }
  if (record.google_sku !== null) {
    bump(tally.google, record.google_sku, record.google_calls);
  }
  if (record.outcome !== "OK") {
    bump(tally.failures, record.outcome, 1);
  }
}

function merge(into: Tally, from: Tally): void {
  into.calls += from.calls;
  into.sent += from.sent;
  into.cacheHits += from.cacheHits;
  into.credits += from.credits;
  into.searches += from.searches;
  for (const [key, value] of from.google) {
    bump(into.google, key, value);
  }
  for (const [key, value] of from.failures) {
    bump(into.failures, key, value);
  }
  into.durations.push(...from.durations);
}

/** The median of `values`, rounded to a whole number. Null for an empty list. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  // One middle value for an odd count, two for an even count.
  const low = Math.floor((sorted.length - 1) / 2);
  const high = Math.floor(sorted.length / 2);
  const middle = sorted.filter((_, index) => index === low || index === high);
  return Math.round(middle.reduce((sum, value) => sum + value, 0) / middle.length);
}

/** Compares two strings by code point, so the order does not depend on the locale. */
function byText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedRecord(map: Map<string, number>): Record<string, number> {
  return Object.fromEntries([...map.entries()].sort(([a], [b]) => byText(a, b)));
}

function counts(tally: Tally): UsageCounts {
  return {
    calls: tally.calls,
    calls_sent: tally.sent,
    cache_hits: tally.cacheHits,
    credits: tally.credits,
    serpapi_searches: tally.searches,
    google_calls: sortedRecord(tally.google),
    failures: sortedRecord(tally.failures),
    median_duration_ms: median(tally.durations),
  };
}

interface RowTally {
  readonly backend: UsageBackend;
  readonly provider: string;
  readonly capability: string;
  readonly tally: Tally;
}

/** Rows by credits (most first), then calls (most first), then provider, capability and backend name. */
function compareRows(a: RowTally, b: RowTally): number {
  return (
    b.tally.credits - a.tally.credits ||
    b.tally.calls - a.tally.calls ||
    byText(a.provider, b.provider) ||
    byText(a.capability, b.capability) ||
    byText(a.backend, b.backend)
  );
}

/** The rows summed into one row with no name, or null for no row. */
function fold(rows: readonly RowTally[]): UsageMonth["other"] {
  if (rows.length === 0) {
    return null;
  }
  const sum = newTally();
  for (const row of rows) {
    merge(sum, row.tally);
  }
  return { ...counts(sum), rows: rows.length };
}

/**
 * The report of one month file. A record whose `ts` is in another month counts as unreadable,
 * as the budget guard ignores it. So does a record with a count above {@link MAX_RECORD_COUNT}.
 *
 * @param known - Tells which pairs get a named row. Tests replace it to reach the row limit.
 */
export function summarizeMonth(month: string, read: UsageReadResult, known: KnownPair = isKnownPair): UsageMonth {
  const totals = newTally();
  const backends: Record<UsageBackend, Tally> = { firecrawl: newTally(), serpapi: newTally(), google_places: newTally() };
  const rows = new Map<string, RowTally>();
  let unreadable = read.skipped;
  for (const record of read.records) {
    if (!record.ts.startsWith(month) || oversize(record)) {
      unreadable += 1;
      continue;
    }
    add(totals, record);
    add(backends[record.backend], record);
    const key = `${record.backend} ${record.provider} ${record.capability}`;
    let row = rows.get(key);
    if (row === undefined) {
      row = { backend: record.backend, provider: record.provider, capability: record.capability, tally: newTally() };
      rows.set(key, row);
    }
    add(row.tally, record);
  }
  const all = [...rows.values()];
  const ordered = all.filter((row) => known(row.backend, row.provider, row.capability)).sort(compareRows);
  const shown = ordered.slice(0, MAX_REPORT_ROWS);
  return {
    month,
    unreadable,
    totals: counts(totals),
    backends: {
      firecrawl: counts(backends.firecrawl),
      serpapi: counts(backends.serpapi),
      google_places: counts(backends.google_places),
    },
    rows: shown.map(
      (row): UsageRow => ({ backend: row.backend, provider: row.provider, capability: row.capability, ...counts(row.tally) }),
    ),
    other: fold(ordered.slice(MAX_REPORT_ROWS)),
    unknown: fold(all.filter((row) => !known(row.backend, row.provider, row.capability))),
  };
}

/** The status of a figure: `stop` at `stopAt` or more, `warn` at `warnAt` or more, else `ok`. */
function status(figure: number, warnAt: number, stopAt: number): CapStatus {
  if (figure >= stopAt) {
    return "stop";
  }
  return figure >= warnAt ? "warn" : "ok";
}

/** The caps of the current month and their warnings. */
export interface CapsResult {
  readonly caps: UsageCaps;
  readonly warnings: UsageWarning[];
}

/**
 * The caps of `month` (the current UTC month) from its usage log, counted as the budget guard
 * counts them, and one warning for each figure at `warn` or `stop`.
 *
 * @param firecrawlCap - The monthly Firecrawl credit cap from the settings. A cap of 0 refuses
 *   every call that costs credits, so its status is `stop`.
 */
export function capsOf(month: string, read: UsageReadResult, firecrawlCap: number): CapsResult {
  let credits = 0;
  let searches = read.skipped;
  const google = new Map<string, number>();
  for (const record of read.records) {
    if (!record.sent || !record.ts.startsWith(month)) {
      continue;
    }
    credits += capped(record.credits);
    searches += capped(record.searches);
    if (record.google_sku !== null) {
      bump(google, record.google_sku, capped(record.google_calls));
    }
  }
  const warnings: UsageWarning[] = [];
  const note = (code: "FIRECRAWL" | "SERPAPI" | "GOOGLE", backend: UsageBackend, sku: string | null, state: CapStatus, figure: number, levels: { warn: number; stop: number; cap: number }): void => {
    if (state !== "ok") {
      const stop = state === "stop";
      warnings.push({ code: `${code}_MONTHLY_${stop ? "STOP" : "WARN"}`, backend, sku, figure, level: stop ? levels.stop : levels.warn, cap: levels.cap });
    }
  };

  const firecrawlWarn = firecrawlWarnLevel(firecrawlCap);
  // The guard refuses a call when credits + its cost pass the cap, so the cheapest call is
  // refused from cap - cost + 1 credits on.
  const firecrawlStop = Math.max(0, firecrawlCap - FIRECRAWL_MIN_CALL_CREDITS + 1);
  const firecrawlStatus = status(credits, firecrawlWarn, firecrawlStop);
  note("FIRECRAWL", "firecrawl", null, firecrawlStatus, credits, { warn: firecrawlWarn, stop: firecrawlStop, cap: firecrawlCap });

  const serpWarn = DEFAULT_LIMITS.serpapiMonthlyWarn;
  const serpCap = DEFAULT_LIMITS.serpapiMonthlyMax;
  const serpStatus = status(searches, serpWarn, serpCap);
  note("SERPAPI", "serpapi", null, serpStatus, searches, { warn: serpWarn, stop: serpCap, cap: serpCap });

  const googleCaps: UsageCaps["google_places"] = [];
  for (const [sku, calls] of [...google.entries()].sort(([a], [b]) => byText(a, b))) {
    const cap = DEFAULT_LIMITS.googleMonthly[skuTier(sku as GoogleSku)];
    const warnAt = Math.ceil(cap * DEFAULT_LIMITS.googleWarnRatio);
    const stopAt = Math.floor(cap * DEFAULT_LIMITS.googleRefuseRatio);
    const state = status(calls, warnAt, stopAt);
    googleCaps.push({ sku, calls, warn_at: warnAt, stop_at: stopAt, cap, status: state });
    note("GOOGLE", "google_places", sku, state, calls, { warn: warnAt, stop: stopAt, cap });
  }

  return {
    caps: {
      month,
      firecrawl: { credits, warn_at: firecrawlWarn, stop_at: firecrawlStop, cap: firecrawlCap, status: firecrawlStatus },
      serpapi: { searches, warn_at: serpWarn, cap: serpCap, status: serpStatus },
      google_places: googleCaps,
    },
    warnings,
  };
}

/**
 * The requests of each Google quota class in the Google day `day`, counted as the budget guard counts
 * them. A record counts at most {@link MAX_RECORD_COUNT}, so every figure stays a safe integer.
 */
export function googleDayCounts(records: readonly UsageRecord[], day: string, suspect = 0): GoogleClassCounts {
  return countGoogleDay(
    records.map((record) => ({ ...record, google_calls: capped(record.google_calls) })),
    day,
    suspect,
  );
}

/** The fixed text of {@link UsageGoogleDaily.note}: open question 3 of TIP-319. */
export const GOOGLE_DAILY_NOTE = "Counts only the Google requests that Tipster sent. Google Cloud counts every request on the key, also those of other programs.";

/** The Google daily figures and their warnings. */
export interface GoogleDailyResult {
  readonly google_daily: UsageGoogleDaily;
  readonly warnings: UsageWarning[];
}

/**
 * The Google day of `now` against the daily cap `cap` of the setting (TIP-319 item 6). A class warns
 * at 80% of the cap and stops at the cap, where the guard refuses the next request.
 */
export function googleDailyOf(today: GoogleDayCount, cap: number, now: Date): GoogleDailyResult {
  const warnAt = googleDailyWarnLevel(cap, DEFAULT_LIMITS.googleDailyWarnRatio);
  const warnings: UsageWarning[] = [];
  const classes = Object.fromEntries(
    GOOGLE_CLASSES.map((quotaClass) => {
      const calls = today.counts[quotaClass];
      const state = status(calls, warnAt, cap);
      if (state !== "ok") {
        const stop = state === "stop";
        warnings.push({ code: stop ? "GOOGLE_DAILY_STOP" : "GOOGLE_DAILY_WARN", backend: "google_places", sku: null, quota_class: quotaClass, figure: calls, level: stop ? cap : warnAt, cap });
      }
      return [quotaClass, { calls, warn_at: warnAt, stop_at: cap, status: state }];
    }),
  ) as Record<(typeof GOOGLE_CLASSES)[number], UsageGoogleDaily["search"]>;
  const reset = googleDayReset(now);
  return {
    google_daily: { day: today.day, time_zone: GOOGLE_DAY_ZONE, resets_at: reset.toISOString(), resets_at_local: localTimeText(reset), cap, search: classes.search, details: classes.details, note: GOOGLE_DAILY_NOTE },
    warnings,
  };
}
