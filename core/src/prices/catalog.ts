// The price sources that tipster-core implements, by source id (ADR-003 §2). A region names
// the sources that it uses and their order (`regionPrices`). This catalog turns those ids into
// the source objects. A region source id with no entry here is skipped. The trvl sources
// (TIP-211) are here with tier `opt_in` in the region. The fallback chain (TIP-218) runs them
// only when trvl is on and the SerpApi tier failed.
import { agodaStaySource } from "../providers/firecrawl/agoda-com.js";
import { bookingStaySource } from "../providers/firecrawl/booking-com.js";
import { googleFlightsSource } from "../providers/firecrawl/flights-google-com.js";
import { serpGoogleFlightsSource } from "../providers/serpapi/google-flights.js";
import { serpGoogleHotelsSource } from "../providers/serpapi/google-hotels.js";
import { trvlFlightsSource } from "../providers/trvl/flights.js";
import { trvlHotelsSource } from "../providers/trvl/hotels.js";
import type { PriceSourceRef } from "../regions/prices.js";
import type { TieredSource } from "./runner.js";
import type { FlightQuery, PriceSource, PriceSourceId, StayQuery } from "./source.js";

/** The flight sources, by id. */
export const FLIGHT_SOURCES: ReadonlyMap<PriceSourceId, PriceSource<FlightQuery>> = new Map(
  [googleFlightsSource, serpGoogleFlightsSource, trvlFlightsSource].map((source) => [source.id, source] as const),
);

/** The stay sources, by id. */
export const STAY_SOURCES: ReadonlyMap<PriceSourceId, PriceSource<StayQuery>> = new Map(
  [bookingStaySource, agodaStaySource, serpGoogleHotelsSource, trvlHotelsSource].map((source) => [source.id, source] as const),
);

/** The sources of `refs` that the catalog has, in the region's order, with their tiers. */
export function tieredSources<Q>(refs: readonly PriceSourceRef[], catalog: ReadonlyMap<PriceSourceId, PriceSource<Q>>): TieredSource<Q>[] {
  return refs.flatMap((ref) => {
    const source = catalog.get(ref.source);
    return source === undefined ? [] : [{ source, tier: ref.tier }];
  });
}
