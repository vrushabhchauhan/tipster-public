/**
 * Region registry (ADR-003 §1, TIP-216). This file is the only place outside a region folder
 * that names a region id. Core code reads region values through this registry, never from
 * constants of its own. TIP-216 registers the cities. TIP-204 adds the locale. TIP-207 adds
 * the price sources and the route link sources. The full `RegionAdapter` waits for ADR-005.
 */
import { deepFreeze, type AgentPriority, type AgentProvider } from "./agent-providers.js";
import { buildCityIndex, type CityConfig, type CityIndex } from "./city-config.js";
import { IN_AGENT_PRIORITY, IN_AGENT_PROVIDERS, IN_CARRIERS, IN_CITIES, IN_LOCALE, IN_PRICES, IN_REGION_ID } from "./in/index.js";
import { IN_ROUTE_LINK_SOURCES, type RouteLinkSource } from "./in/links/index.js";
import type { RegionLocale } from "./locale.js";
import type { RegionPrices } from "./prices.js";

export * from "./agent-providers.js";
export * from "./carriers.js";
export * from "./city-config.js";
export * from "./locale.js";
export * from "./prices.js";
// The route link types and errors (ADR-003 §2). Region `in` defines them until ADR-005 makes
// the region adapter final.
export { RouteLinkError, type RouteLink, type RouteLinkSource, type RouteMode, type RouteQuery } from "./in/links/index.js";

/** The region that a call uses when it names none (ADR-003 §1 rule 4). */
export const DEFAULT_REGION_ID = IN_REGION_ID;

/** What the registry holds for one region. */
interface RegionEntry {
  readonly cities: CityIndex;
  readonly locale: Readonly<RegionLocale>;
  readonly carriers: ReadonlyMap<string, string>;
  readonly prices: RegionPrices;
  readonly routes: readonly RouteLinkSource[];
  readonly agentProviders: readonly AgentProvider[];
  readonly agentPriority: AgentPriority;
}

const REGIONS: ReadonlyMap<string, RegionEntry> = new Map([
  [
    IN_REGION_ID,
    {
      cities: buildCityIndex(IN_CITIES),
      locale: IN_LOCALE,
      carriers: IN_CARRIERS,
      prices: IN_PRICES,
      routes: IN_ROUTE_LINK_SOURCES,
      agentProviders: IN_AGENT_PROVIDERS,
      agentPriority: IN_AGENT_PRIORITY,
    },
  ],
]);

const NO_PRIORITY: AgentPriority = deepFreeze({ tables: [], events: [] });
const NO_AGENT_PROVIDERS: readonly AgentProvider[] = deepFreeze([]);
const NO_CARRIERS: ReadonlyMap<string, string> = new Map();

/** The airline code table of a region (M2-CEO-9 M5). Empty for an unknown region id. */
export function regionCarriers(regionId: string = DEFAULT_REGION_ID): ReadonlyMap<string, string> {
  return REGIONS.get(regionId)?.carriers ?? NO_CARRIERS;
}

/** The ids of every registered region. */
export function regionIds(): string[] {
  return [...REGIONS.keys()];
}

/** Returns true when `regionId` is a registered region. */
export function isRegionId(regionId: string): boolean {
  return REGIONS.has(regionId);
}

/** The cities of a region, or `undefined` for an unknown region id. */
export function regionCities(regionId: string = DEFAULT_REGION_ID): readonly CityConfig[] | undefined {
  return REGIONS.get(regionId)?.cities.cities;
}

/** The locale of a region (ADR-003 §1), or `undefined` for an unknown region id. */
export function regionLocale(regionId: string = DEFAULT_REGION_ID): Readonly<RegionLocale> | undefined {
  return REGIONS.get(regionId)?.locale;
}

/**
 * Finds a city by display name or alias (case, Unicode form and outer white space do not
 * matter: see `foldName`). Returns `undefined` for an unknown name or an unknown region id.
 */
export function findCity(name: string, regionId: string = DEFAULT_REGION_ID): CityConfig | undefined {
  return REGIONS.get(regionId)?.cities.find(name);
}

/** Finds a city by id. Returns `undefined` for an unknown id or an unknown region id. */
export function cityById(id: string, regionId: string = DEFAULT_REGION_ID): CityConfig | undefined {
  return REGIONS.get(regionId)?.cities.byId(id);
}

/** The price sources of a region, primary first (ADR-003 §2), or `undefined` for an unknown region id. */
export function regionPrices(regionId: string = DEFAULT_REGION_ID): RegionPrices | undefined {
  return REGIONS.get(regionId)?.prices;
}

/** The train and bus link sources of a region (ADR-003 §2). Empty for an unknown region id. */
export function regionRouteSources(regionId: string = DEFAULT_REGION_ID): readonly RouteLinkSource[] {
  return REGIONS.get(regionId)?.routes ?? [];
}

/** The agent providers (MCP servers) of a region, in use order (TIP-401). Empty for an unknown region id. */
export function regionAgentProviders(regionId: string = DEFAULT_REGION_ID): readonly AgentProvider[] {
  return REGIONS.get(regionId)?.agentProviders ?? NO_AGENT_PROVIDERS;
}

/** The provider order per purpose (TIP-401). Empty lists for an unknown region id. */
export function regionAgentPriority(regionId: string = DEFAULT_REGION_ID): AgentPriority {
  return REGIONS.get(regionId)?.agentPriority ?? NO_PRIORITY;
}

/**
 * Finds the city of a region for a city id or an IATA airport code of one of its airports.
 * Returns `undefined` for any other value or an unknown region id.
 */
export function cityByIdOrAirport(value: string, regionId: string = DEFAULT_REGION_ID): CityConfig | undefined {
  return cityById(value, regionId) ?? REGIONS.get(regionId)?.cities.cities.find((city) => city.airports.includes(value));
}
