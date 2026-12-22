// Flight prices through trvl, the last flight fallback (TIP-211, ADR-003 §2, §3, §8 and §11).
// Off by default: the source runs only when the `trvl_enabled` setting is on, the live gate is
// open, and the TIP-218 chain reaches it (tier `opt_in`, after the SerpApi tier failed).
//
// Facts from trvl's public docs (docs/notes/tip-211.md, read on 2026-12-04):
// - Command: `trvl flights ORIGIN DEST DATE --format json`, with `--adults`, `--cabin`,
//   `--currency` and `--sort` (docs/CLI.md, cmd/trvl/flights.go, capabilities/trvl_search_flights.yaml).
// - Output: `{success, count, trip_type, flights[], error}`. A row has `price`, `currency`,
//   `duration` (minutes), `stops`, `legs[]` and `booking_url`. A leg has `departure_airport.code`,
//   `arrival_airport.code`, `departure_time`, `arrival_time`, `airline` and `flight_number`
//   ("D8 2900").
// - The docs do not say whether `price` covers the whole party, whether taxes are in it, or the
//   time zone of the leg times (unverified). So every offer has basis "unknown".
//
// A round trip runs two one-way searches: the outbound and the return. Each price is a one-way
// fare. trvl's own round-trip mode is not used, because its price and leg split are not
// documented (unverified). The query's `outbound_offer_id` does not change the return search.
import { z } from "zod";
import {
  CABIN_CLASSES,
  majorToMinor,
  offerId,
  toLocalTimestamp,
  type FlightOffer,
  type Offer,
  type OfferWarning,
  type TextFlag,
  type Url,
} from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { invalidInput, sourceError } from "../../prices/fetch-flow.js";
import { freshnessOf } from "../../prices/freshness.js";
import { flightQuerySchema, type Cost, type FlightQuery, type PriceSource, type SourceContext, type SourceResult } from "../../prices/source.js";
import { DEFAULT_REGION_ID, cityById, regionCarriers, regionLocale, type RegionLocale } from "../../regions/index.js";
import { isTrvlEnabled } from "../../settings.js";
import { sanitizeText, sanitizeTitle } from "../../text/sanitize.js";
import {
  DEFAULT_TRVL_DEPS,
  GOOGLE_ORIGIN,
  NO_COST,
  TRVL_LABEL,
  TRVL_ROWS_MAX,
  TrvlError,
  cannotServe,
  collect,
  isGoogleLink,
  resultOf,
  runTrvl,
  textFlagsOf,
  type Mapped,
  type TrvlDeps,
} from "./common.js";

/** The source id (ADR-003 §2). */
export const TRVL_FLIGHTS_SOURCE_ID = "trvl:flights" as const;

/** The provider id of a trvl flight offer (ADR-003 §3 `source.provider`). */
export const TRVL_FLIGHTS_PROVIDER = "flights";

/** The path of a Google Flights `booking_url` (docs/CLI.md example). */
const FLIGHTS_PATH = /^\/travel\/flights$/;

/** Most characters of one airline name in a title. */
const AIRLINE_NAME_MAX = 40;

/** A leg time as trvl gives it: `YYYY-MM-DDTHH:MM`, with optional seconds (cmd/trvl/flights_format.go). */
const LEG_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;

const legEndSchema = z.object({ code: z.string().regex(/^[A-Z]{3}$/) });

/** One leg. `z.object` drops the fields that the mapping does not read. */
const legSchema = z.object({
  departure_airport: legEndSchema,
  arrival_airport: legEndSchema,
  departure_time: z.string().regex(LEG_TIME),
  arrival_time: z.string().regex(LEG_TIME),
  airline: z.string().max(200).optional(),
  flight_number: z.string().regex(/^[A-Z0-9]{2} ?[0-9]{1,4}[A-Z]?$/),
});

type Leg = z.infer<typeof legSchema>;

/** One flight row. A row that fails this schema is dropped and counted (ADR-003 §3). */
const flightRowSchema = z.object({
  price: z.number(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  duration: z.number().int().min(1),
  legs: z.array(legSchema).min(1).max(12),
  booking_url: z.string().max(2_048).optional(),
});

/**
 * The top-level shape of `trvl flights --format json`. `flights` is null when trvl found no
 * flight (a Go nil list). A result that fails this shape is `SCHEMA_DRIFT`.
 */
export const trvlFlightsResultSchema = z.object({
  success: z.boolean(),
  flights: z.array(z.unknown()).max(TRVL_ROWS_MAX).nullable(),
});

/** The query after checks, with the region values. */
interface Plan {
  readonly locale: Readonly<RegionLocale>;
  readonly carriers: ReadonlyMap<string, string>;
  readonly origin: string;
  readonly destination: string;
  readonly dateFrom: string;
  readonly dateTo: string | undefined;
  readonly currency: string;
  readonly cabin: (typeof CABIN_CLASSES)[number];
  readonly adults: number;
  readonly children: number;
}

/** A city id of the region gives its primary airport. Else the value must be an IATA code. */
function airportOf(value: string, regionId: string): string {
  const city = cityById(value, regionId);
  if (city !== undefined) {
    const [primary] = city.airports as [string, ...string[]];
    return primary;
  }
  if (/^[A-Z]{3}$/.test(value)) {
    return value;
  }
  throw invalidInput(TRVL_FLIGHTS_SOURCE_ID);
}

/**
 * Checks the query and resolves the region values.
 *
 * @throws ClientError `INVALID_INPUT` for a bad query, an unknown region, an unknown city or
 *   the same airport at both ends.
 */
function planOf(input: FlightQuery): Plan {
  const parsed = flightQuerySchema.safeParse(input);
  if (!parsed.success) {
    throw invalidInput(TRVL_FLIGHTS_SOURCE_ID);
  }
  const query = parsed.data;
  const regionId = query.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(regionId);
  if (locale === undefined) {
    throw invalidInput(TRVL_FLIGHTS_SOURCE_ID);
  }
  const origin = airportOf(query.origin, regionId);
  const destination = airportOf(query.destination, regionId);
  if (origin === destination) {
    throw invalidInput(TRVL_FLIGHTS_SOURCE_ID);
  }
  return {
    locale,
    carriers: regionCarriers(regionId),
    origin,
    destination,
    dateFrom: query.date_from,
    dateTo: query.date_to,
    currency: query.currency ?? locale.currency,
    cabin: query.cabin ?? "economy",
    adults: query.adults,
    children: (query.children_ages ?? []).length,
  };
}

/**
 * The fixed argument list of one one-way search. Every value is checked: IATA codes, a
 * `YYYY-MM-DD` date, a whole number, a cabin name and an ISO currency code.
 */
function flightArgs(from: string, to: string, date: string, plan: Pick<Plan, "adults" | "cabin" | "currency">): string[] {
  return [
    "flights",
    from,
    to,
    date,
    "--format",
    "json",
    "--adults",
    String(plan.adults),
    "--cabin",
    plan.cabin,
    "--currency",
    plan.currency,
    "--sort",
    "cheapest",
  ];
}

/**
 * The link of every offer of one search (ADR-003 §8 rule 5): the Google Flights search page,
 * rebuilt from Tipster's own IATA codes and date in the form of the docs example. Nothing of the
 * provider URL is kept.
 */
export function flightLink(from: string, to: string, date: string): Url {
  return `${GOOGLE_ORIGIN}/travel/flights?q=Flights+to+${to}+from+${from}+on+${date}`;
}

type Direction = FlightOffer["details"]["direction"];

/** One one-way search: the direction, its ends and its date. */
interface Search {
  readonly direction: Direction;
  readonly from: string;
  readonly to: string;
  readonly date: string;
}

/** The title (ADR-003 §8 rule 4): a carrier name and the structured part, for example "Norwegian · D8 2900 HEL→BCN 06:10". */
function titleOf(legs: readonly Leg[], structured: string, carriers: ReadonlyMap<string, string>): { title: string; flags: TextFlag[] } {
  const [first] = legs as [Leg, ...Leg[]];
  const known = carriers.get(first.flight_number.slice(0, 2));
  const flags = new Set<TextFlag>();
  let name = known ?? "";
  if (known === undefined && first.airline !== undefined) {
    const cleaned = sanitizeText(first.airline, AIRLINE_NAME_MAX);
    const found = textFlagsOf(cleaned.flags);
    found.forEach((flag) => flags.add(flag));
    // A name that looks like an instruction or holds a URL is not shown. The flags are kept.
    name = found.includes("INSTRUCTION_LIKE") || found.includes("URL") ? "" : cleaned.text;
  }
  const final = sanitizeTitle(name === "" ? structured : `${name} · ${structured}`, structured);
  textFlagsOf(final.flags).forEach((flag) => flags.add(flag));
  return { title: final.title, flags: [...flags] };
}

/** Maps the rows of one trvl result to offers (ADR-003 §3 and §11). */
function mapRows(rows: readonly unknown[], search: Search, plan: Plan, fetchedAt: string, now: Date): Mapped<FlightOffer> {
  return collect<FlightOffer>(rows, mapRow);

  function mapRow(raw: unknown): Offer | undefined {
    const parsed = flightRowSchema.safeParse(raw);
    if (!parsed.success) {
      return undefined;
    }
    const row = parsed.data;
    const legs = row.legs;
    const amountMinor = majorToMinor(row.price);
    const [first] = legs as [Leg, ...Leg[]];
    const [last] = legs.slice(-1) as [Leg];
    const departLocal = first.departure_time.slice(0, 16);
    const arriveLocal = last.arrival_time.slice(0, 16);
    // Each leg must leave from the airport where the leg before it landed.
    const landings = legs.slice(0, -1).map((leg) => leg.arrival_airport.code);
    const connected = legs.slice(1).every((leg, index) => leg.departure_airport.code === landings[index]);
    // A row in another currency, with no valid price, a link that is not Google Flights, or ends
    // and times that do not fit the search is dropped (ADR-003 §3, M2-CEO-9 L7). The offer
    // schema below drops a time that is not a real date and hour.
    if (
      amountMinor === null ||
      row.currency !== plan.currency ||
      !isGoogleLink(row.booking_url, FLIGHTS_PATH) ||
      departLocal.slice(0, 10) !== search.date ||
      arriveLocal <= departLocal ||
      first.departure_airport.code !== search.from ||
      last.arrival_airport.code !== search.to ||
      !connected
    ) {
      return undefined;
    }
    const numbers = legs.map((leg) => ({ code: leg.flight_number.slice(0, 2), number: leg.flight_number.slice(2).trim() }));
    const more = legs.length > 1 ? ` +${String(legs.length - 1)}` : "";
    const head = numbers[0] as { code: string; number: string };
    const structured = `${head.code} ${head.number}${more} ${search.from}→${search.to} ${departLocal.slice(11)}`;
    const { title, flags } = titleOf(legs, structured, plan.carriers);
    // The docs state no party basis, no tax rule and no cabin per row (unverified).
    const warnings: OfferWarning[] = ["TAX_UNVERIFIED", "PRICE_BASIS_UNKNOWN", "CABIN_UNVERIFIED"];
    const candidate: Offer = {
      offer_id: offerId([TRVL_FLIGHTS_SOURCE_ID, search.direction, plan.dateFrom, plan.dateTo ?? "", ...legs.map((leg) => `${leg.flight_number.replace(" ", "")}@${leg.departure_time.slice(0, 16)}`)]),
      kind: "flight",
      title,
      price: { amount_minor: amountMinor, currency: plan.currency, basis: "unknown", tax_included: true, raw_amount: row.price },
      source: { backend: "trvl", provider: TRVL_FLIGHTS_PROVIDER, label: TRVL_LABEL },
      fetched_at: fetchedAt,
      fetched_at_local: toLocalTimestamp(fetchedAt, plan.locale.timeZone),
      provider_time: null,
      freshness: freshnessOf(fetchedAt, now),
      link: flightLink(search.from, search.to, search.date),
      link_kind: "search",
      logged_by_user: false,
      details: {
        direction: search.direction,
        origin: search.from,
        destination: search.to,
        depart_local: departLocal,
        arrive_local: arriveLocal,
        stops: legs.length - 1,
        duration_min: row.duration,
        carriers: [...new Set(numbers.map((leg) => leg.code))],
        flight_numbers: numbers.map((leg) => `${leg.code}${leg.number}`),
        cabin: plan.cabin,
      },
      warnings,
      text_flags: flags,
    };
    return candidate;
  }
}

/** Runs one one-way search and maps it. */
async function searchOne(search: Search, plan: Plan, ctx: SourceContext, deps: TrvlDeps): Promise<Mapped<FlightOffer>> {
  const output = await runTrvl(TRVL_FLIGHTS_SOURCE_ID, flightArgs(search.from, search.to, search.date, plan), ctx.env, deps);
  const parsed = trvlFlightsResultSchema.safeParse(output);
  if (!parsed.success) {
    throw new TrvlError("BAD_OUTPUT", TRVL_FLIGHTS_SOURCE_ID);
  }
  if (!parsed.data.success) {
    throw new TrvlError("PROVIDER_FAILED", TRVL_FLIGHTS_SOURCE_ID);
  }
  const now = ctx.now();
  return mapRows(parsed.data.flights ?? [], search, plan, now.toISOString(), now);
}

/**
 * Builds a trvl flight source. `deps` gives the process runner and the time limit. The default
 * starts the real binary. Tests give a runner that starts no process.
 */
export function createTrvlFlightsSource(deps: TrvlDeps = DEFAULT_TRVL_DEPS): PriceSource<FlightQuery> {
  return {
    id: TRVL_FLIGHTS_SOURCE_ID,
    kind: "flight",
    backend: "trvl",
    label: TRVL_LABEL,

    /** True only when the `trvl_enabled` setting is exactly "true". */
    configured(env: Env): boolean {
      return isTrvlEnabled(env);
    },

    estimate(): Cost {
      return NO_COST;
    },

    async search(query: FlightQuery, ctx: SourceContext): Promise<SourceResult> {
      const plan = planOf(query);
      if (plan.children > 0) {
        // trvl flights has no option for children (docs/CLI.md). The chain goes on (M2-CEO-10).
        return cannotServe(TRVL_FLIGHTS_SOURCE_ID);
      }
      const outbound = await searchOne(
        { direction: plan.dateTo === undefined ? "one_way" : "outbound", from: plan.origin, to: plan.destination, date: plan.dateFrom },
        plan,
        ctx,
        deps,
      );
      if (plan.dateTo === undefined) {
        return resultOf([outbound], []);
      }
      try {
        const returns = await searchOne({ direction: "return", from: plan.destination, to: plan.origin, date: plan.dateTo }, plan, ctx, deps);
        return resultOf([outbound, returns], []);
      } catch (error: unknown) {
        // The outbound offers still return. The error names the failed return search (ADR-003 §6).
        // A value with no Tipster code is a code bug: sourceError throws it on (M2-CEO-17).
        return resultOf([outbound], [sourceError(error, TRVL_FLIGHTS_SOURCE_ID)]);
      }
    },
  };
}

/** The trvl flight source of region `in` (ADR-003 §2, tier `opt_in`). */
export const trvlFlightsSource: PriceSource<FlightQuery> = createTrvlFlightsSource();
