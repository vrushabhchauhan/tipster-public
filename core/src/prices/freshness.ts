// Freshness labels of fetched prices (ADR-003 §4). The limits do not depend on the region, so
// they are constants here, not in a region adapter.
import type { Freshness } from "../contracts/offer.js";

/** A price at most this old is `fresh` (30 minutes). */
export const FRESH_MAX_MS = 30 * 60_000;

/** A price at most this old is `aging` (6 hours). An older price is `stale`. */
export const AGING_MAX_MS = 6 * 60 * 60_000;

/** A `fetched_at` up to this far in the future counts as age 0 (clock skew, 5 minutes). */
export const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * The freshness label of a price that the provider saw at `fetchedAt`, at the time `now`.
 * Age = now − fetchedAt. Age ≤ 30 min is `fresh`, age ≤ 6 h is `aging`, older is `stale`.
 * A `fetchedAt` up to 5 minutes in the future counts as age 0. More than 5 minutes in the
 * future, or an invalid date, is `stale`.
 */
export function freshnessOf(fetchedAt: Date | string, now: Date): Freshness {
  const fetched = typeof fetchedAt === "string" ? Date.parse(fetchedAt) : fetchedAt.getTime();
  const age = now.getTime() - fetched;
  if (Number.isNaN(age) || age < -CLOCK_SKEW_MS || age > AGING_MAX_MS) {
    return "stale";
  }
  return age <= FRESH_MAX_MS ? "fresh" : "aging";
}

/**
 * The freshness label of an offer at the time `now` (ADR-003 §4). It is computed from
 * `fetched_at` each time, never read from a stored label. An offer whose provider time could not
 * be used (`PROVIDER_TIME_INVALID`) is never `fresh` (M2-CEO-9 L6).
 */
export function offerFreshness(offer: { readonly fetched_at: string; readonly warnings: readonly string[] }, now: Date): Freshness {
  const label = freshnessOf(offer.fetched_at, now);
  return label === "fresh" && offer.warnings.includes("PROVIDER_TIME_INVALID") ? "aging" : label;
}
