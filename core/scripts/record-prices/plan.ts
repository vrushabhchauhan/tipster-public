// The calls of the TIP-209 price recording: the routes, the dates, the steps and their cost.
//
// Two phases:
// - "ids": the city-id lookups that the notes need (Agoda `hotels/suggest` for each city without
//   an Agoda id, Booking.com `hotels/locations` for each city without a Booking.com id). No price
//   source makes these calls, so the recorder sends them through the same Firecrawl client and
//   budget guard. A developer adds the ids to cities.json after a review.
// - "prices": the real price sources, with the same requests that `price_search` sends. A stay
//   source that has no city id for a city sends nothing and costs 0 (M2-CEO-10), so the plan shows
//   it as skipped.
import type { Env } from "../../src/env.js";
import { firecrawlConfigured } from "../../src/net/clients/firecrawl.js";
import { serpApiConfigured } from "../../src/net/clients/serpapi.js";
import { agodaStaySource } from "../../src/providers/firecrawl/agoda-com.js";
import { bookingStaySource } from "../../src/providers/firecrawl/booking-com.js";
import { firecrawlCost } from "../../src/providers/firecrawl/costs.js";
import { googleFlightsSource } from "../../src/providers/firecrawl/flights-google-com.js";
import { serpGoogleFlightsSource } from "../../src/providers/serpapi/google-flights.js";
import { serpGoogleHotelsSource } from "../../src/providers/serpapi/google-hotels.js";
import type { Cost, FlightQuery, PriceSource, StayQuery } from "../../src/prices/source.js";
import { cityById, regionCities, regionLocale, type CityConfig } from "../../src/regions/index.js";

/**
 * Hard cap of Firecrawl credits for every run of the recorder (M2-CEO-19). The ticket budget is
 * 210 credits: the other 30 stay for the TIP-210 spot check.
 */
export const CREDIT_CAP = 180;

/** Hard cap of SerpApi searches for every run of the recording. */
export const SEARCH_CAP = 12;

/** Most HTTP attempts of one call: the first and two retries (ADR-003 §6). */
export const MAX_ATTEMPTS = 3;

/** Days from today (IST) to the default start date. */
export const DEFAULT_LEAD_DAYS = 14;

/** Latest start date, in days from today. Google Flights shows about 330 days ahead. */
export const MAX_LEAD_DAYS = 300;

/** The phases of the recording. */
export const PHASES = ["ids", "prices"] as const;
export type Phase = (typeof PHASES)[number];

/** One route between two cities of the region. */
export interface Route {
  readonly id: "r1" | "r2" | "r3";
  readonly from: string;
  readonly to: string;
  readonly label: string;
  /** Days from the start date to the first date of the route. */
  readonly offset: number;
}

/**
 * The three routes. r1 is J5: Mumbai to Goa and back, 3 nights, 2 adults, a hostel in Goa.
 * r2 and r3 are one way, so each source and the round trip run once, and r3 runs twice
 * (2 adults, then 1 adult) to show whether a flight price covers the whole party.
 */
export const ROUTES: readonly Route[] = [
  { id: "r1", from: "mumbai", to: "goa", label: "Mumbai to Goa (J5)", offset: 0 },
  { id: "r2", from: "bengaluru", to: "mumbai", label: "Bengaluru to Mumbai", offset: 1 },
  { id: "r3", from: "goa", to: "bengaluru", label: "Goa to Bengaluru", offset: 2 },
];

/** A price search of one source. */
export interface PriceCall {
  readonly type: "price";
  readonly source: PriceSource<FlightQuery> | PriceSource<StayQuery>;
  readonly query: FlightQuery | StayQuery;
}

/** A city-id lookup: one Firecrawl call that no price source makes. */
export interface LookupCall {
  readonly type: "lookup";
  readonly provider: "agoda-com" | "booking-com";
  readonly capability: "hotels/suggest" | "hotels/locations";
  readonly options: Readonly<Record<string, unknown>>;
  readonly city: string;
}

/** One step of the plan: one price search or one lookup. */
export interface Step {
  /** Unique and safe for a file name, for example `r1-flights-firecrawl`. */
  readonly id: string;
  readonly phase: Phase;
  readonly backend: "firecrawl" | "serpapi";
  /** Catalog provider or SerpApi engine. */
  readonly provider: string;
  /** Catalog capability, or `search` for SerpApi. */
  readonly capability: string;
  /** The source id of a price step, or `firecrawl:<provider>` for a lookup. */
  readonly sourceId: string;
  /** Route id, or `ids` for a lookup. */
  readonly route: string;
  /** What the step asks for, in short words. */
  readonly what: string;
  /** The dates of the step, or "-" for a lookup. */
  readonly dates: string;
  readonly party: string;
  /** The cost of one attempt per call. */
  readonly estimate: Cost;
  /** Why the step sends nothing, or undefined when it runs. */
  readonly skip?: string;
  /** True for the 1-adult copy of a route, which checks the party price. */
  readonly partyCheck?: boolean;
  readonly call: PriceCall | LookupCall;
}

/** A `YYYY-MM-DD` date. */
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Today's date in the region time zone, as `YYYY-MM-DD`. */
export function regionToday(now: Date): string {
  const zone = regionLocale()?.timeZone ?? "UTC";
  return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** `date` plus `days`, as `YYYY-MM-DD`. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

/** Days from `from` to `to`. */
function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * The start date: `requested`, or today plus {@link DEFAULT_LEAD_DAYS}.
 *
 * @returns An error text when `requested` is not a real date from tomorrow to {@link MAX_LEAD_DAYS} days ahead.
 */
export function startDate(requested: string | undefined, now: Date): { date: string } | { error: string } {
  const today = regionToday(now);
  if (requested === undefined) {
    return { date: addDays(today, DEFAULT_LEAD_DAYS) };
  }
  if (!DATE.test(requested) || Number.isNaN(Date.parse(`${requested}T00:00:00Z`)) || addDays(requested, 0) !== requested) {
    return { error: "--start must be a date in the form YYYY-MM-DD." };
  }
  const lead = daysBetween(today, requested);
  if (lead < 1 || lead > MAX_LEAD_DAYS) {
    return { error: `--start must be from tomorrow to ${String(MAX_LEAD_DAYS)} days ahead.` };
  }
  return { date: requested };
}

function city(id: string): CityConfig {
  const found = cityById(id);
  if (found === undefined) {
    throw new Error(`The region has no city "${id}".`);
  }
  return found;
}

function adults(count: number): string {
  return count === 1 ? "1 adult" : `${String(count)} adults`;
}

/** The skip reason of a stay source for a city with no site id, else undefined. */
function stayIdMissing(source: PriceSource<StayQuery>, cityId: string): string | undefined {
  const config = city(cityId);
  if (source === bookingStaySource && config.booking_dest === null) {
    return `no Booking.com id for ${cityId} in cities.json`;
  }
  if (source === agodaStaySource && config.agoda_city_id === null) {
    return `no Agoda city id for ${cityId} in cities.json`;
  }
  return undefined;
}

function backendOf(source: PriceSource<FlightQuery> | PriceSource<StayQuery>): "firecrawl" | "serpapi" {
  return source.backend === "serpapi" ? "serpapi" : "firecrawl";
}

/** Catalog provider and capability, or SerpApi engine and `search`, of a price source. */
function addressOf(source: PriceSource<FlightQuery> | PriceSource<StayQuery>): { provider: string; capability: string } {
  const name = source.id.slice(source.id.indexOf(":") + 1);
  if (source.backend === "serpapi") {
    return { provider: name, capability: "search" };
  }
  return { provider: name, capability: source.kind === "flight" ? "flights/search_flights" : "hotels/search" };
}

function shortName(source: PriceSource<FlightQuery> | PriceSource<StayQuery>): string {
  return source.id.replace(/^firecrawl:/u, "").replace(/^serpapi:/u, "serp-").replace(/[^a-z0-9-]/gu, "-");
}

interface FlightSpec {
  readonly route: Route;
  readonly dateFrom: string;
  readonly dateTo?: string;
  readonly adults: number;
  readonly partyCheck?: boolean;
}

function flightSteps(spec: FlightSpec): Step[] {
  const sources = [googleFlightsSource, serpGoogleFlightsSource];
  return sources.map((source) => {
    const query: FlightQuery = {
      kind: "flight",
      origin: spec.route.from,
      destination: spec.route.to,
      date_from: spec.dateFrom,
      adults: spec.adults,
      ...(spec.dateTo === undefined ? {} : { date_to: spec.dateTo }),
    };
    const roundTrip = spec.dateTo !== undefined;
    return {
      id: `${spec.route.id}-flights${spec.partyCheck === true ? "-1adult" : ""}-${shortName(source)}`,
      phase: "prices",
      backend: backendOf(source),
      ...addressOf(source),
      sourceId: source.id,
      route: spec.route.id,
      what: `${roundTrip ? "round-trip" : "one-way"} flights, ${spec.route.label}${spec.partyCheck === true ? ", party check" : ""}`,
      dates: roundTrip ? `${spec.dateFrom} and ${spec.dateTo ?? ""}` : spec.dateFrom,
      party: adults(spec.adults),
      estimate: source.estimate(query),
      ...(spec.partyCheck === true ? { partyCheck: true } : {}),
      call: { type: "price", source, query },
    };
  });
}

interface StaySpec {
  readonly route: Route;
  readonly checkIn: string;
  readonly checkOut: string;
  readonly adults: number;
  readonly stayType: NonNullable<StayQuery["stay_type"]>;
}

function staySteps(spec: StaySpec): Step[] {
  const sources = [bookingStaySource, agodaStaySource, serpGoogleHotelsSource];
  return sources.map((source) => {
    const query: StayQuery = {
      kind: "stay",
      destination: spec.route.to,
      date_from: spec.checkIn,
      date_to: spec.checkOut,
      adults: spec.adults,
      rooms: 1,
      stay_type: spec.stayType,
    };
    const skip = stayIdMissing(source, spec.route.to);
    return {
      id: `${spec.route.id}-stay-${shortName(source)}`,
      phase: "prices",
      backend: backendOf(source),
      ...addressOf(source),
      sourceId: source.id,
      route: spec.route.id,
      what: `${spec.stayType === "any" ? "stays" : `${spec.stayType} stays`} in ${city(spec.route.to).name}`,
      dates: `${spec.checkIn} to ${spec.checkOut}`,
      party: `${adults(spec.adults)}, 1 room`,
      estimate: source.estimate(query),
      ...(skip === undefined ? {} : { skip }),
      call: { type: "price", source, query },
    };
  });
}

/** The price steps for a start date: J5 first, then the two other routes. */
export function priceSteps(start: string): Step[] {
  const [r1, r2, r3] = ROUTES as [Route, Route, Route];
  const d = (route: Route, days = 0): string => addDays(start, route.offset + days);
  return [
    ...flightSteps({ route: r1, dateFrom: d(r1), dateTo: d(r1, 3), adults: 2 }),
    ...staySteps({ route: r1, checkIn: d(r1), checkOut: d(r1, 3), adults: 2, stayType: "hostel" }),
    ...flightSteps({ route: r2, dateFrom: d(r2), adults: 1 }),
    ...staySteps({ route: r2, checkIn: d(r2), checkOut: d(r2, 1), adults: 1, stayType: "hotel" }),
    ...flightSteps({ route: r3, dateFrom: d(r3), adults: 2 }),
    ...flightSteps({ route: r3, dateFrom: d(r3), adults: 1, partyCheck: true }),
    ...staySteps({ route: r3, checkIn: d(r3), checkOut: d(r3, 2), adults: 2, stayType: "any" }),
  ];
}

function lookupStep(provider: LookupCall["provider"], capability: LookupCall["capability"], config: CityConfig, options: Record<string, unknown>): Step {
  const credits = firecrawlCost(provider, capability) ?? Number.NaN;
  return {
    id: `ids-${provider}-${config.id}`,
    phase: "ids",
    backend: "firecrawl",
    provider,
    capability,
    sourceId: `firecrawl:${provider}`,
    route: "ids",
    what: `${provider === "agoda-com" ? "Agoda city id" : "Booking.com id"} of ${config.name}`,
    dates: "-",
    party: "-",
    estimate: { firecrawl_credits: credits, serpapi_searches: 0 },
    call: { type: "lookup", provider, capability, options, city: config.id },
  };
}

/**
 * The lookups for every city of the price routes that has no Agoda id or no Booking.com id. A
 * city that no route names (TIP-309 added 5) is not part of the price recording or its caps.
 */
export function idSteps(): Step[] {
  const routeCities = new Set(ROUTES.flatMap((route) => [route.from, route.to]));
  const market = regionLocale()?.marketCountry ?? "IN";
  const cities = (regionCities() ?? []).filter((config) => routeCities.has(config.id));
  return [
    ...cities.filter((config) => config.agoda_city_id === null).map((config) => lookupStep("agoda-com", "hotels/suggest", config, { query: config.name, origin: market })),
    ...cities.filter((config) => config.booking_dest === null).map((config) => lookupStep("booking-com", "hotels/locations", config, { query: config.name, count: 10, lang: "en-us" })),
  ];
}

/** The steps of `phase`, or of both phases. */
export function planSteps(phase: Phase | undefined, start: string): Step[] {
  if (phase === "ids") {
    return idSteps();
  }
  return phase === "prices" ? priceSteps(start) : [...idSteps(), ...priceSteps(start)];
}

/** The cost of the steps that run. */
export function plannedCost(steps: readonly Step[]): Cost {
  return steps
    .filter((step) => step.skip === undefined)
    .reduce((sum, step) => ({
      firecrawl_credits: sum.firecrawl_credits + step.estimate.firecrawl_credits,
      serpapi_searches: sum.serpapi_searches + step.estimate.serpapi_searches,
    }), { firecrawl_credits: 0, serpapi_searches: 0 });
}

/** Spend so far, in credits and searches. */
export interface Used {
  readonly credits: number;
  readonly searches: number;
}

/**
 * The worst case of a run: every call takes {@link MAX_ATTEMPTS} attempts at its estimate, held
 * by the caps that are left. A call can cost more than its estimate: the run then stops after it.
 */
export function worstCase(planned: Cost, used: Used): Used {
  return {
    credits: Math.max(0, Math.min(planned.firecrawl_credits * MAX_ATTEMPTS, CREDIT_CAP - used.credits)),
    searches: Math.max(0, Math.min(planned.serpapi_searches * MAX_ATTEMPTS, SEARCH_CAP - used.searches)),
  };
}

/** The worst case of one step: its estimate times {@link MAX_ATTEMPTS}, held by what the caps leave. */
export function stepWorstCase(step: Step, used: Used): Used {
  return {
    credits: Math.max(0, Math.min(step.estimate.firecrawl_credits * MAX_ATTEMPTS, CREDIT_CAP - used.credits)),
    searches: Math.max(0, Math.min(step.estimate.serpapi_searches * MAX_ATTEMPTS, SEARCH_CAP - used.searches)),
  };
}

/** Which keys are set. The values are never read here. */
export function keyStatus(env: Env): { firecrawl: boolean; serpapi: boolean } {
  return { firecrawl: firecrawlConfigured(env), serpapi: serpApiConfigured(env) };
}
