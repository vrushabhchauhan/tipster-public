/**
 * Route links between two cities of region `in` (TIP-206, ADR-003 §2 `RouteLinkSource`). Trains
 * use IRCTC, buses use redBus, and both add a Google Maps link as the fallback. No permitted
 * timings source was found (docs/notes/tip-206.md), so the sources have no `timings` (G1-6).
 */
import type { CityConfig } from "../../city-config.js";
import { IN_CITIES } from "../index.js";
import { buildIrctcLink, buildMapsLink, buildRedbusLink, parseBusCity, type RouteLink, type RouteMode } from "./builders.js";
import { RouteLinkError } from "./errors.js";

/** A route between two cities of the region, by city id, on one local date (`YYYY-MM-DD`). */
export interface RouteQuery {
  from: string;
  to: string;
  date: string;
}

/** A route query with its travel mode. */
export interface ModeRouteQuery extends RouteQuery {
  mode: RouteMode;
}

/** A source of route links (ADR-003 §2). Region `in` has no `timings` source (G1-6). */
export interface RouteLinkSource {
  id: "irctc" | "redbus";
  modes: RouteMode[];
  /** Pure, no network. Throws a {@link RouteLinkError} for a bad query. */
  links(route: RouteQuery): RouteLink[];
}

function findCity(cities: readonly CityConfig[], id: string): CityConfig {
  const city = cities.find((entry) => entry.id === id);
  if (city === undefined) {
    throw new RouteLinkError("UNKNOWN_CITY", `The city id "${id}" is not a city of this region.`);
  }
  return city;
}

/** The primary railway station of a city: the first code of `rail_stations`. */
function primaryStation(city: CityConfig): string {
  const [station] = city.rail_stations;
  if (station === undefined) {
    throw new RouteLinkError("NO_STATION", `The city ${city.id} has no railway station.`);
  }
  return station;
}

/**
 * Finds both cities of a route. Throws `UNKNOWN_CITY` for an id that is not in `cities` and
 * `SAME_PLACE` when both ids are the same.
 */
export function resolveRoute(route: RouteQuery, cities: readonly CityConfig[]): { from: CityConfig; to: CityConfig } {
  const from = findCity(cities, route.from);
  const to = findCity(cities, route.to);
  if (from.id === to.id) {
    throw new RouteLinkError("SAME_PLACE", "The from and to cities are the same.");
  }
  return { from, to };
}

/**
 * Builds the route links for a train or a bus between two cities: the IRCTC or redBus link
 * first, then the Google Maps link. `cities` defaults to the cities of region `in`.
 */
export function routeLinks(
  route: ModeRouteQuery,
  cities: readonly CityConfig[] = IN_CITIES,
): [primary: RouteLink, fallback: RouteLink] {
  // The type allows only "train" and "bus", but a tool can pass any value at run time.
  const mode: unknown = route.mode;
  if (mode !== "train" && mode !== "bus") {
    throw new RouteLinkError("INVALID_MODE", 'The mode must be "train" or "bus".');
  }
  const { from, to } = resolveRoute(route, cities);
  const primary =
    route.mode === "train"
      ? buildIrctcLink({ from: primaryStation(from), to: primaryStation(to), date: route.date })
      : buildRedbusLink({
          from: { name: from.name, ref: parseBusCity(from.bus_city) },
          to: { name: to.name, ref: parseBusCity(to.bus_city) },
          date: route.date,
        });
  return [primary, buildMapsLink({ from: from.name, to: to.name, mode: route.mode })];
}

/** The route link sources of region `in`: IRCTC for trains and redBus for buses. */
export const IN_ROUTE_LINK_SOURCES: readonly RouteLinkSource[] = Object.freeze([
  { id: "irctc", modes: ["train"], links: (route: RouteQuery) => routeLinks({ ...route, mode: "train" }) },
  { id: "redbus", modes: ["bus"], links: (route: RouteQuery) => routeLinks({ ...route, mode: "bus" }) },
]);
