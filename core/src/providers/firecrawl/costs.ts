// Firecrawl credit cost per call (ADR-003 §5, M2-CEO-2, M2-CEO-3, M2-CEO-20 rule 1).
//
// The catalog states no credit cost for flights-google-com, booking-com or agoda-com. The
// TIP-209 recording (2026-12-05) measured 5 credits per call: every answered call stated
// `creditsCost` 5. Those rows are 5 credits with the basis `measured`. A capability that the
// recording did not call keeps the budget upper bound of 10 credits. The budget guard reserves
// this estimate before a call, and it still settles the cost that the response states.
//
// The AnyAPI social rows (TIP-303, TIP-304) are 5 credits with the basis `plan_catalog`. The plan
// (§4.6) took 5 credits per call from the catalog pages on 2026-11-30, as the upper bound over
// ScrapeCreators. The catalog contracts of 2026-12-06 state no cost for these capabilities. The
// rows stay unverified until the TIP-311 recording measures them.
//
// The Firecrawl Maps rows (TIP-317) are 10 credits each with the basis `budget_upper_bound`
// (M3-CEO-8 ruling 5). The catalog contracts of 2026-12-07 state no cost for them. The rows stay
// unverified until the TIP-311 recording measures them.

/**
 * Why a row has its value. `plan_catalog`: the plan's figure from the catalog pages of
 * 2026-11-30, not yet measured.
 */
export type CostBasis = "budget_upper_bound" | "measured" | "plan_catalog";

/** One row of the cost table. */
export interface CostRow {
  readonly provider: string;
  readonly capability: string;
  /** Credits that the guard reserves before the call. */
  readonly credits: number;
  readonly basis: CostBasis;
  /** True while no catalog figure or live measurement confirms the value. */
  readonly unverified: boolean;
}

/** The cost table of ADR-003 §5. */
export const FIRECRAWL_COSTS: readonly CostRow[] = [
  { provider: "flights-google-com", capability: "flights/search_flights", credits: 5, basis: "measured", unverified: false },
  { provider: "flights-google-com", capability: "flights/suggest_places", credits: 10, basis: "budget_upper_bound", unverified: true },
  { provider: "booking-com", capability: "hotels/search", credits: 5, basis: "measured", unverified: false },
  { provider: "booking-com", capability: "hotels/availability", credits: 10, basis: "budget_upper_bound", unverified: true },
  { provider: "booking-com", capability: "hotels/locations", credits: 5, basis: "measured", unverified: false },
  { provider: "agoda-com", capability: "hotels/search", credits: 5, basis: "measured", unverified: false },
  { provider: "agoda-com", capability: "hotels/suggest", credits: 5, basis: "measured", unverified: false },
  { provider: "agoda-com", capability: "hotels/property_rooms", credits: 10, basis: "budget_upper_bound", unverified: true },
  { provider: "anyapi", capability: "instagram/hashtag-recent-posts", credits: 5, basis: "plan_catalog", unverified: true },
  { provider: "anyapi", capability: "instagram/location-posts", credits: 5, basis: "plan_catalog", unverified: true },
  { provider: "anyapi", capability: "reddit/subreddit-search", credits: 5, basis: "plan_catalog", unverified: true },
  { provider: "firecrawl-maps", capability: "businesses/search", credits: 10, basis: "budget_upper_bound", unverified: true },
  { provider: "firecrawl-maps", capability: "businesses/rating_trend", credits: 10, basis: "budget_upper_bound", unverified: true },
];

/**
 * The credit estimate of one call, or undefined when the table has no row for it.
 * A caller must not call a capability that has no row: the guard cannot reserve for it.
 */
export function firecrawlCost(provider: string, capability: string): number | undefined {
  return FIRECRAWL_COSTS.find((row) => row.provider === provider && row.capability === capability)?.credits;
}
