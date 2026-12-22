import type { PriceSourceId } from "../prices/source.js";

/**
 * `RegionPrices` (ADR-003 §1 and §2): which price sources a region uses for each priced kind,
 * and in which order. This file holds no region value. Each region keeps its list in
 * `core/src/regions/<id>/`. Provider facts (hosts, fields, costs) stay in the provider adapters
 * (ADR-003 §1 rule 5).
 */

/** The tier of a price source (ADR-003 §1 and §6). */
export type PriceTier = "primary" | "fallback" | "opt_in";

/** One price source of a region, with its tier. */
export interface PriceSourceRef {
  readonly source: PriceSourceId;
  readonly tier: PriceTier;
}

/** The price sources of a region, primary first (ADR-003 §1). */
export interface RegionPrices {
  readonly flight: readonly PriceSourceRef[];
  readonly stay: readonly PriceSourceRef[];
}
