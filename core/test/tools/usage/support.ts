// Shared helpers of the usage_report tests (TIP-504).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { UsageReadResult, UsageRecord } from "../../../src/net/budget/usage-log.js";

/** A new empty temporary folder. */
export function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "tipster-usage-report-"));
}

/** The current UTC month of the tests. */
export const MONTH = "2026-12";

/** The clock of the tests: inside {@link MONTH}. */
export const NOW = new Date("2026-12-07T09:30:00.000Z");

/** One valid usage record of {@link MONTH}: a Firecrawl call that cost 5 credits. */
export function rec(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    v: 1,
    ts: "2026-12-02T10:00:00.000Z",
    backend: "firecrawl",
    provider: "booking-com",
    capability: "hotels/search",
    outcome: "OK",
    sent: true,
    attempts: 1,
    cache_hit: false,
    credits: 5,
    searches: 0,
    google_sku: null,
    google_calls: 0,
    duration_ms: 100,
    ...overrides,
  };
}

/** A SerpApi search record. */
export function serp(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return rec({ backend: "serpapi", provider: "google_flights", capability: "search", credits: 0, searches: 1, ...overrides });
}

/** A Google Places record. */
export function google(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return rec({
    backend: "google_places",
    provider: "places",
    capability: "text_search",
    credits: 0,
    google_sku: "text_search_pro",
    google_calls: 1,
    ...overrides,
  });
}

/** A read result with no unreadable line. */
export function readOf(records: UsageRecord[], skipped = 0): UsageReadResult {
  return { records, skipped };
}
