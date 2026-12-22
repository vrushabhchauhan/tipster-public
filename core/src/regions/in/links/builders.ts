/**
 * Pure link builders for trains and buses in region `in` (TIP-206, ADR-003 §2 and §11). They
 * make no network call. Each URL format comes from the public pages listed in
 * docs/notes/tip-206.md. A link carries only parameters that those pages showed.
 */
import { STATION_CODE_PATTERN } from "../../city-config.js";
import type { Url } from "../../../contracts/index.js";
import { checkRouteLink } from "./allowlist.js";
import { RouteLinkError } from "./errors.js";
import { irctcDate, placeKey, placeName, redbusDate } from "./format.js";

/** The travel mode of a route link. */
export type RouteMode = "train" | "bus";

/** One link that opens a train or bus search for a route (ADR-003 §2 `RouteLink`). */
export interface RouteLink {
  provider: "irctc" | "redbus" | "google-maps";
  /** The name shown to the user. */
  label: string;
  mode: RouteMode;
  /** An https link on the route allowlist. */
  url: Url;
  /** Always `search`: the link opens a search page, not a fare (ADR-003 §3). */
  link_kind: "search";
  /** The values that the user types on the site when the link cannot carry them, else null. */
  enter_on_site: { from: string; to: string; date: string } | null;
}

/** The IRCTC train search page (www.irctc.co.in, read on 2026-12-02). */
export const IRCTC_SEARCH_URL = "https://www.irctc.co.in/nget/train-search";

/** The redBus home page, which holds the bus search form (read on 2026-12-02). */
const REDBUS_HOME_URL = "https://www.redbus.in/";

const MAPS_DIRECTIONS_URL = "https://www.google.com/maps/dir/";

/**
 * Builds the IRCTC train search link. The public IRCTC page shows no deep-link parameter, so the
 * link opens the search form and `enter_on_site` gives the station codes and the date
 * (DD/MM/YYYY) to type. Station codes are 1 to 5 upper-case letters.
 */
export function buildIrctcLink(input: { from: string; to: string; date: string }): RouteLink {
  for (const code of [input.from, input.to]) {
    if (!STATION_CODE_PATTERN.test(code)) {
      throw new RouteLinkError("INVALID_STATION", `The station code "${code}" is not 1 to 5 upper-case letters.`);
    }
  }
  if (input.from === input.to) {
    throw new RouteLinkError("SAME_PLACE", "The from and to stations are the same.");
  }
  return {
    provider: "irctc",
    label: "IRCTC",
    mode: "train",
    url: checkRouteLink(IRCTC_SEARCH_URL),
    link_kind: "search",
    enter_on_site: { from: input.from, to: input.to, date: irctcDate(input.date) },
  };
}

/** A redBus city: its route slug and its numeric city id, both seen on redbus.in. */
export interface RedbusCityRef {
  slug: string;
  id: number;
}

/** `CityConfig.bus_city` format: `<redBus slug>:<redBus city id>`, for example `mumbai:462`. */
const BUS_CITY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*:[1-9][0-9]{0,9}$/;

/**
 * Reads `CityConfig.bus_city`. Returns null for null. Throws `INVALID_BUS_CITY` for a value
 * that is not `<slug>:<id>`: region data ships with the code, so a bad value is a bug.
 */
export function parseBusCity(value: string | null): RedbusCityRef | null {
  if (value === null) {
    return null;
  }
  if (!BUS_CITY_PATTERN.test(value)) {
    throw new RouteLinkError("INVALID_BUS_CITY", `The bus_city "${value}" is not <slug>:<id>.`);
  }
  const colon = value.indexOf(":");
  return { slug: value.slice(0, colon), id: Number(value.slice(colon + 1)) };
}

/** A place for the redBus builder: the display name and, when known, the redBus city. */
export interface RedbusPlace {
  name: string;
  ref: RedbusCityRef | null;
}

/**
 * Builds the redBus search link.
 *
 * - Both cities have a redBus slug and id: the dated search link that redbus.in itself uses,
 *   `/bus-tickets/<from>-to-<to>?fromCityId=…&fromCityName=…&toCityId=…&toCityName=…&onward=…&doj=…`
 *   with dates as `DD-Mon-YYYY`. redBus keeps the date only when `doj` is present.
 * - Else: the redBus home page, which holds the search form. `enter_on_site` gives the cities
 *   and the date to enter. A route page without the city ids ignores the date, and a slug made
 *   from a city name can fail (`bengaluru-to-goa` does), so the builder does not guess a slug.
 */
export function buildRedbusLink(input: { from: RedbusPlace; to: RedbusPlace; date: string }): RouteLink {
  const fromName = placeName(input.from.name);
  const toName = placeName(input.to.name);
  if (placeKey(fromName) === placeKey(toName)) {
    throw new RouteLinkError("SAME_PLACE", "The from and to cities are the same.");
  }
  const date = redbusDate(input.date);
  const { ref: fromRef } = input.from;
  const { ref: toRef } = input.to;
  if (fromRef === null || toRef === null) {
    return redbusLink(REDBUS_HOME_URL, { from: fromName, to: toName, date });
  }
  const url = new URL(`${REDBUS_HOME_URL}bus-tickets/${fromRef.slug}-to-${toRef.slug}`);
  url.searchParams.set("fromCityId", String(fromRef.id));
  url.searchParams.set("fromCityName", fromName);
  url.searchParams.set("toCityId", String(toRef.id));
  url.searchParams.set("toCityName", toName);
  url.searchParams.set("onward", date);
  url.searchParams.set("doj", date);
  return redbusLink(url.href, null);
}

function redbusLink(url: string, enter: RouteLink["enter_on_site"]): RouteLink {
  return {
    provider: "redbus",
    label: "redBus",
    mode: "bus",
    url: checkRouteLink(url),
    link_kind: "search",
    enter_on_site: enter,
  };
}

/**
 * Builds a Google Maps directions link with public transport, the generic fallback for a
 * train or a bus. Format from the Google Maps URLs documentation: no key, `api=1` is required,
 * and the format has no date parameter.
 */
export function buildMapsLink(input: { from: string; to: string; mode: RouteMode }): RouteLink {
  const origin = placeName(input.from);
  const destination = placeName(input.to);
  if (placeKey(origin) === placeKey(destination)) {
    throw new RouteLinkError("SAME_PLACE", "The from and to places are the same.");
  }
  const url = new URL(MAPS_DIRECTIONS_URL);
  url.searchParams.set("api", "1");
  url.searchParams.set("origin", origin);
  url.searchParams.set("destination", destination);
  url.searchParams.set("travelmode", "transit");
  return {
    provider: "google-maps",
    label: "Google Maps",
    mode: input.mode,
    url: checkRouteLink(url.href),
    link_kind: "search",
    enter_on_site: null,
  };
}
