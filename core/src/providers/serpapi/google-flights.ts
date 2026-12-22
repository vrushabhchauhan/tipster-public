// Google Flights price source through SerpApi, the flight fallback (TIP-213, ADR-003 §2 to §8
// and §11). Facts from the public docs page https://serpapi.com/google-flights-api (read on
// 2026-12-03, docs/notes/tip-213.md):
// - One way: `type=2`. Round trip: `type=1` with `return_date` gives the outbound options, each
//   with a `departure_token`. A second search with that token gives the returns. Prices of a
//   round-trip search are round-trip prices.
// - Rows are in `best_flights[]` and `other_flights[]`: `flights[]` (legs), `total_duration`,
//   `price`. A leg has `departure_airport` and `arrival_airport` (`id`, `time` as
//   `YYYY-MM-DD HH:MM`), `airline` (a name), `flight_number` ("BA 301") and `travel_class`.
// - The Google page of the search is `search_metadata.google_flights_url`.
//
// The `departure_token` stays in the cached stripped response and is never output: an offer names
// its outbound by `offer_id`. A round trip without a named outbound prices the returns of the
// cheapest outbound, as TIP-204 does. Rulings M2-CEO-9 are applied as in TIP-204.
// TIP-222 (M2-CEO-22 rule 2): a one-way or return price is `party_total` for 1 or 2 adults and no
// children, when the response echoes the asked adults and 0 children and the first leg departs on
// the query date. Else the M2-CEO-11 rule: `party_total` only for one passenger, one way.
import { z } from "zod";
import {
  CABIN_CLASSES,
  isCalendarDate,
  majorToMinor,
  offerId,
  offerSchema,
  toLocalTimestamp,
  type FlightOffer,
  type Offer,
  type OfferWarning,
  type TextFlag,
  type Url,
} from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { serpApiConfigured, type SerpApiResult } from "../../net/clients/serpapi.js";
import {
  INFANT_AGE,
  flightQuerySchema,
  type Cost,
  type FlightQuery,
  type PriceSource,
  type SourceContext,
  type SourceResult,
} from "../../prices/source.js";
import { DEFAULT_REGION_ID, cityById, regionCarriers, regionLocale, type RegionLocale } from "../../regions/index.js";
import { sanitizeText, sanitizeTitle } from "../../text/sanitize.js";
import {
  fetchSearch,
  invalidInput,
  newSpend,
  metadataSchema,
  rebuildGoogleLink,
  requireConfigured,
  resultOf,
  sourceError,
  textFlagsOf,
  timeFieldsOf,
  timeWarnings,
  type Fetched,
  type LinkRule,
  type SearchCall,
  type Spend,
  type TimeFields,
} from "./common.js";

/** The SerpApi engine. */
export const FLIGHTS_ENGINE = "google_flights";

/** The source id (ADR-003 §2). */
export const SERP_FLIGHTS_SOURCE_ID = "serpapi:google_flights" as const;

/** The label that the user sees (ADR-003 §3 `source.label`). */
export const SERP_FLIGHTS_LABEL = "Google Flights via SerpApi";

/** Most rows of `best_flights` and of `other_flights`. A longer list is `SCHEMA_DRIFT`. */
export const FLIGHT_ROWS_MAX = 200;

/** Most characters of one airline name in a title. */
const AIRLINE_NAME_MAX = 40;

/** Most airline names in a title. */
const AIRLINE_NAMES_MAX = 2;

/**
 * The most adults of a party that the recording priced (M2-CEO-22 rule 2, the same limit as
 * M2-CEO-21 rule 2). The r3 recording gave 2 adults at 2.00 times 1 adult for all 10 shared
 * flights (TIP-222).
 */
export const SERP_RECORDED_ADULTS_MAX = 2;

/** SerpApi `type`: 1 round trip, 2 one way. */
const TRIP_TYPE = { round: 1, oneWay: 2 } as const;

/** SerpApi `travel_class` of each cabin. */
const TRAVEL_CLASS: Readonly<Record<(typeof CABIN_CLASSES)[number], number>> = {
  economy: 1,
  premium_economy: 2,
  business: 3,
  first: 4,
};

/** The cabin of each `travel_class` text of a leg, in lower case (docs example: "Economy"). */
const CABIN_OF_TEXT: ReadonlyMap<string, (typeof CABIN_CLASSES)[number]> = new Map([
  ["economy", "economy"],
  ["premium economy", "premium_economy"],
  ["business", "business"],
  ["first", "first"],
]);

/**
 * The link rule (ADR-003 §8 rule 5, M2-CEO-9 H1, M2-CEO-20 rule 7): the Google Flights page and
 * the query keys that the recorded links have. These are the keys and value patterns of the
 * Firecrawl Google Flights source, and `tfu` (page state, for example `EgIIAQ`) in the `tfs`
 * characters. Every other key, for example `utm_source`, is dropped.
 */
export const SERP_FLIGHT_LINK: LinkRule = Object.freeze({
  paths: /^\/travel\/flights(?:\/search)?$/,
  params: Object.freeze({
    tfs: /^(?:[A-Za-z0-9_-]|%2[BbFf]|%3[Dd]){1,512}$/,
    tfu: /^(?:[A-Za-z0-9_-]|%2[BbFf]|%3[Dd]){1,64}$/,
    hl: /^[A-Za-z]{2}(?:-[A-Za-z]{2})?$/,
    gl: /^[A-Za-z]{2}$/,
    curr: /^[A-Z]{3}$/,
  }),
});

const airportCode = z.string().regex(/^[A-Z]{3}$/);

/** One end of a leg. `z.object` drops every other field (the airport name). */
const legEndSchema = z.object({ id: airportCode, time: z.string().regex(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/) });

/** One leg as the docs show it. Fields that the mapping does not read are dropped (M2-CEO-9 M4). */
const legSchema = z.object({
  departure_airport: legEndSchema,
  arrival_airport: legEndSchema,
  airline: z.string().max(200).optional(),
  flight_number: z.string().regex(/^[A-Z0-9]{2} ?[0-9]{1,4}[A-Z]?$/),
  travel_class: z.string().max(40).optional(),
});

/** One flight row. A row that fails this schema is dropped and counted (ADR-003 §3). */
const flightRowSchema = z.object({
  flights: z.array(legSchema).min(1).max(12),
  total_duration: z.number().int().min(1),
  price: z.number().optional(),
  /** Opaque token for the return search. It stays in the cache and is never shown. */
  departure_token: z.string().min(1).max(4_096).optional(),
});

type FlightRow = z.infer<typeof flightRowSchema>;
type Leg = FlightRow["flights"][number];

const rowListSchema = z.array(z.unknown()).max(FLIGHT_ROWS_MAX).optional();

/**
 * The stored response: the metadata and the two row lists. A response with neither list is
 * `SCHEMA_DRIFT`, unless the client flagged it as a valid empty search (`empty: true`,
 * M2-CEO-11 item 1).
 */
export const serpFlightsResponseSchema = z
  .object({ meta: metadataSchema, empty: z.literal(true).optional(), best_flights: rowListSchema, other_flights: rowListSchema })
  .refine((data) => data.empty === true || data.best_flights !== undefined || data.other_flights !== undefined);

/** A stored `google_flights` response. */
export type SerpFlightsResponse = z.infer<typeof serpFlightsResponseSchema>;

/** Each row as its row schema keeps it, or null when it fails, so a cache hit counts it in `skipped` again. */
function stripRows(rows: readonly unknown[] | undefined): unknown[] | undefined {
  return rows?.map((row) => {
    const parsed = flightRowSchema.safeParse(row);
    return parsed.success ? parsed.data : null;
  });
}

/** Strips a client result to the stored shape, or undefined when the top-level shape fails. */
export function stripFlightsResult(result: Pick<SerpApiResult, "data" | "metadata" | "empty">): SerpFlightsResponse | undefined {
  if (result.empty) {
    return { meta: result.metadata, empty: true };
  }
  // A provider field named `empty` is overwritten, so it cannot pass as an empty search.
  const parsed = serpFlightsResponseSchema.safeParse({ ...result.data, meta: result.metadata, empty: undefined });
  if (!parsed.success) {
    return undefined;
  }
  return { meta: parsed.data.meta, best_flights: stripRows(parsed.data.best_flights), other_flights: stripRows(parsed.data.other_flights) };
}

/** The query after checks, with the region values. */
interface Plan {
  readonly regionId: string;
  readonly locale: Readonly<RegionLocale>;
  readonly carriers: ReadonlyMap<string, string>;
  readonly origin: string;
  readonly destination: string;
  readonly dateFrom: string;
  readonly dateTo: string | undefined;
  readonly currency: string;
  readonly cabin: (typeof CABIN_CLASSES)[number];
  /** Passengers in all, lap infants included. */
  readonly party: number;
  readonly adults: number;
  /** True for the parties that the recording priced: 1 or 2 adults and no children (M2-CEO-22 rule 2). */
  readonly recordedParty: boolean;
  readonly outboundOfferId: string | undefined;
  /** The parameters of the first search. */
  readonly params: Readonly<Record<string, string | number>>;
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
  throw invalidInput(SERP_FLIGHTS_SOURCE_ID);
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
    throw invalidInput(SERP_FLIGHTS_SOURCE_ID);
  }
  const query = parsed.data;
  const regionId = query.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(regionId);
  if (locale === undefined) {
    throw invalidInput(SERP_FLIGHTS_SOURCE_ID);
  }
  const origin = airportOf(query.origin, regionId);
  const destination = airportOf(query.destination, regionId);
  if (origin === destination) {
    throw invalidInput(SERP_FLIGHTS_SOURCE_ID);
  }
  const ages = query.children_ages ?? [];
  const infants = ages.filter((age) => age < INFANT_AGE).length;
  const currency = query.currency ?? locale.currency;
  const cabin = query.cabin ?? "economy";
  const params: Record<string, string | number> = {
    departure_id: origin,
    arrival_id: destination,
    outbound_date: query.date_from,
    type: query.date_to === undefined ? TRIP_TYPE.oneWay : TRIP_TYPE.round,
    adults: query.adults,
    children: ages.length - infants,
    infants_on_lap: infants,
    travel_class: TRAVEL_CLASS[cabin],
    currency,
    gl: locale.marketCountry.toLowerCase(),
    hl: locale.language,
  };
  if (query.date_to !== undefined) {
    params.return_date = query.date_to;
  }
  return {
    regionId,
    locale,
    carriers: regionCarriers(regionId),
    origin,
    destination,
    dateFrom: query.date_from,
    dateTo: query.date_to,
    currency,
    cabin,
    party: query.adults + ages.length,
    adults: query.adults,
    recordedParty: query.adults <= SERP_RECORDED_ADULTS_MAX && ages.length === 0,
    outboundOfferId: query.outbound_offer_id,
    params,
  };
}

function searchCall(plan: Plan, params: Readonly<Record<string, string | number>>): SearchCall<SerpFlightsResponse> {
  return {
    source: SERP_FLIGHTS_SOURCE_ID,
    engine: FLIGHTS_ENGINE,
    params,
    regionId: plan.regionId,
    schema: serpFlightsResponseSchema,
    strip: stripFlightsResult,
  };
}

async function fetchFlights(plan: Plan, params: Readonly<Record<string, string | number>>, ctx: SourceContext, spend: Spend): Promise<Fetched<SerpFlightsResponse>> {
  return fetchSearch(searchCall(plan, params), ctx, spend);
}

/** A name in a form that ignores case, Unicode form and white space, for the name check. */
function foldName(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

/** A title and what the name check found. */
interface Title {
  readonly title: string;
  readonly flags: TextFlag[];
  readonly nameMismatch: boolean;
}

/**
 * The title (ADR-003 §8, M2-CEO-9 M5), built as TIP-204 builds it: up to 2 airline names and the
 * structured part, for example "Delta · DL 742 JFK→LAX 07:00". A code in the region's carrier
 * table shows the table name, and a provider name that differs gives `NAME_MISMATCH`. Another code
 * shows the sanitized provider name. When a provider name looks like an instruction or holds a
 * URL, no provider name is shown, and the flags are kept.
 */
function titleOf(legs: readonly { code: string; airline: string | undefined }[], structured: string, carriers: ReadonlyMap<string, string>): Title {
  const flags = new Set<TextFlag>();
  const names: { text: string; fromProvider: boolean }[] = [];
  let nameMismatch = false;
  for (const leg of legs) {
    const known = carriers.get(leg.code);
    let providerText = "";
    if (leg.airline !== undefined) {
      const cleaned = sanitizeText(leg.airline, AIRLINE_NAME_MAX);
      for (const flag of textFlagsOf(cleaned.flags)) {
        flags.add(flag);
      }
      providerText = cleaned.text;
    }
    if (known !== undefined) {
      nameMismatch ||= providerText !== "" && foldName(providerText) !== foldName(known);
      names.push({ text: known, fromProvider: false });
    } else if (providerText !== "") {
      names.push({ text: providerText, fromProvider: true });
    }
  }
  const unsafe = flags.has("INSTRUCTION_LIKE") || flags.has("URL");
  const shown = [...new Set(names.filter((name) => !unsafe || !name.fromProvider).map((name) => name.text))];
  const text = shown.length === 0 ? structured : `${shown.slice(0, AIRLINE_NAMES_MAX).join(", ")} · ${structured}`;
  // A last pass gives a valid Text120. It falls back to the structured title if the joined text looks like an instruction.
  const final = sanitizeTitle(text, structured);
  for (const flag of textFlagsOf(final.flags)) {
    flags.add(flag);
  }
  return { title: final.title, flags: [...flags], nameMismatch };
}

/** One direction of a search: its offers and the departure tokens of its rows. */
interface Mapped {
  readonly offers: FlightOffer[];
  readonly skipped: number;
  /** offer_id → the `departure_token` of that row. In memory only, never in output. */
  readonly tokens: Map<string, string>;
}

type Direction = FlightOffer["details"]["direction"];

/** `YYYY-MM-DD HH:MM` as `YYYY-MM-DDTHH:MM`. */
function localOf(time: string): string {
  return time.replace(" ", "T");
}

/**
 * The cabin of the legs: the first reported one, and whether a leg reported none or a text that
 * the table does not know (`CABIN_UNVERIFIED`) or another cabin than the query (`CABIN_MISMATCH`).
 */
function cabinOf(legs: readonly Leg[], wanted: (typeof CABIN_CLASSES)[number]): { cabin: (typeof CABIN_CLASSES)[number]; unverified: boolean; mismatch: boolean } {
  const cabins = legs.map((leg) => (leg.travel_class === undefined ? undefined : CABIN_OF_TEXT.get(leg.travel_class.toLowerCase())));
  const known = cabins.filter((cabin) => cabin !== undefined);
  return { cabin: known[0] ?? wanted, unverified: known.length < cabins.length, mismatch: known.some((cabin) => cabin !== wanted) };
}

/** Maps the rows of one response to offers (ADR-003 §3 and §11). */
function mapResponse(fetched: Fetched<SerpFlightsResponse>, direction: Direction, plan: Plan, now: Date, outboundId: string): Mapped {
  const { data } = fetched;
  const link = data.meta.google_url === null ? null : rebuildGoogleLink(data.meta.google_url, SERP_FLIGHT_LINK);
  const time = timeFieldsOf(data.meta.processed_at, fetched.fetchedAt, now);
  const fetchedLocal = toLocalTimestamp(fetched.fetchedAt, plan.locale.timeZone);
  // M2-CEO-22 rule 2: the response must echo the asked adults and 0 children (strict: a missing echo is no echo).
  const echoed = data.meta.party?.adults === plan.adults && data.meta.party.children === 0;
  // An outbound price of a round trip is a starting price, so it never gets the total rule.
  const totalRule = plan.recordedParty && echoed && direction !== "outbound";
  // The date that the first leg of a row must have for the total rule.
  const queryDate = direction === "return" ? plan.dateTo : plan.dateFrom;
  // The return leg flies back, so its row ends must be the query ends swapped.
  const [from, to] = direction === "return" ? [plan.destination, plan.origin] : [plan.origin, plan.destination];
  const offers: FlightOffer[] = [];
  const tokens = new Map<string, string>();
  let skipped = 0;
  for (const raw of [...(data.best_flights ?? []), ...(data.other_flights ?? [])]) {
    const offer = link === null ? undefined : mapRow(raw, link, time);
    if (offer === undefined) {
      skipped += 1;
      continue;
    }
    offers.push(offer.offer);
    if (offer.token !== undefined) {
      tokens.set(offer.offer.offer_id, offer.token);
    }
  }
  return { offers, skipped, tokens };

  function mapRow(raw: unknown, url: Url, times: TimeFields): { offer: FlightOffer; token: string | undefined } | undefined {
    const parsed = flightRowSchema.safeParse(raw);
    if (!parsed.success) {
      return undefined;
    }
    const row = parsed.data;
    const legs = row.flights;
    const price = row.price;
    // SerpApi rows carry no currency: the prices are in the requested currency (unverified).
    const amountMinor = price === undefined ? null : majorToMinor(price);
    if (price === undefined || amountMinor === null) {
      return undefined;
    }
    const [first] = legs as [Leg, ...Leg[]];
    const [last] = legs.slice(-1) as [Leg];
    const departLocal = localOf(first.departure_airport.time);
    const arriveLocal = localOf(last.arrival_airport.time);
    // Each leg must leave from the airport where the leg before it landed.
    let connected = true;
    let previous: Leg | undefined;
    for (const leg of legs) {
      connected &&= previous === undefined || previous.arrival_airport.id === leg.departure_airport.id;
      previous = leg;
    }
    // Row cross-checks (M2-CEO-9 L7). Local times compare as text: both are YYYY-MM-DDTHH:MM.
    if (
      !isCalendarDate(departLocal.slice(0, 10)) ||
      !isCalendarDate(arriveLocal.slice(0, 10)) ||
      arriveLocal <= departLocal ||
      first.departure_airport.id !== from ||
      last.arrival_airport.id !== to ||
      !connected
    ) {
      return undefined;
    }
    const numbers = legs.map((leg) => ({ code: leg.flight_number.slice(0, 2), number: leg.flight_number.slice(2).trim(), airline: leg.airline }));
    const [head] = numbers as [(typeof numbers)[number]];
    const more = legs.length > 1 ? ` +${String(legs.length - 1)}` : "";
    const structured = `${head.code} ${head.number}${more} ${from}→${to} ${departLocal.slice(11)}`;
    const { title, flags, nameMismatch } = titleOf(numbers, structured, plan.carriers);
    const cabin = cabinOf(legs, plan.cabin);
    // M2-CEO-22 rule 2: a total of the recorded parties, with the party echo, for a row that
    // departs on the query date. Else the M2-CEO-11 basis: one passenger, one way.
    const oldRule = direction === "one_way" && plan.party === 1;
    const partyTotal = (totalRule && departLocal.slice(0, 10) === queryDate) || oldRule;
    // Google Flights shows prices with taxes and fees, but no field states it (M2-CEO-9 M2).
    const warnings: OfferWarning[] = ["TAX_UNVERIFIED"];
    if (direction === "outbound") {
      warnings.push("PRICE_FROM");
    }
    if (!partyTotal) {
      warnings.push("PRICE_BASIS_UNKNOWN");
    }
    if (direction !== "one_way") {
      // A round-trip search shows round-trip prices on the outbound and the return rows (docs: `type` "Round trip").
      warnings.push("PRICE_COVERS_ROUND_TRIP");
    }
    if (cabin.mismatch) {
      warnings.push("CABIN_MISMATCH");
    }
    if (cabin.unverified) {
      warnings.push("CABIN_UNVERIFIED");
    }
    if (nameMismatch) {
      warnings.push("NAME_MISMATCH");
    }
    // SerpApi rows state no currency: the price is taken to be in the requested one (M2-CEO-11 item 6).
    warnings.push("CURRENCY_ASSUMED", ...timeWarnings(times));
    const id = offerId([
      SERP_FLIGHTS_SOURCE_ID,
      direction,
      plan.dateFrom,
      plan.dateTo ?? "",
      outboundId,
      ...legs.map((leg) => `${leg.flight_number.replace(" ", "")}@${localOf(leg.departure_airport.time)}`),
    ]);
    const candidate: Offer = {
      offer_id: id,
      kind: "flight",
      title,
      price: { amount_minor: amountMinor, currency: plan.currency, basis: partyTotal ? "party_total" : "unknown", tax_included: true, raw_amount: price },
      source: { backend: "serpapi", provider: FLIGHTS_ENGINE, label: SERP_FLIGHTS_LABEL },
      fetched_at: times.fetchedAt,
      fetched_at_local: fetchedLocal,
      provider_time: times.providerTime,
      freshness: times.freshness,
      link: url,
      link_kind: "search",
      logged_by_user: false,
      details: {
        direction,
        origin: from,
        destination: to,
        depart_local: departLocal,
        arrive_local: arriveLocal,
        stops: legs.length - 1,
        duration_min: row.total_duration,
        carriers: [...new Set(numbers.map((leg) => leg.code))],
        flight_numbers: numbers.map((leg) => `${leg.code}${leg.number}`),
        // A cabin that the provider did not report is the requested cabin, with CABIN_UNVERIFIED.
        cabin: cabin.cabin,
      },
      warnings,
      text_flags: flags,
    };
    // The last check: an offer that fails the contract is dropped, never guessed.
    const checked = offerSchema.safeParse(candidate);
    if (!checked.success || offers.some((offer) => offer.offer_id === id)) {
      return undefined;
    }
    return { offer: checked.data as FlightOffer, token: row.departure_token };
  }
}

/** The outbound to search returns for: the named offer, or the cheapest with a token. */
function pickOutbound(mapped: Mapped, wanted: string | undefined): { id: string; token: string } | undefined {
  if (wanted !== undefined) {
    const token = mapped.tokens.get(wanted);
    return token === undefined ? undefined : { id: wanted, token };
  }
  let best: { id: string; token: string; amount: number } | undefined;
  for (const offer of mapped.offers) {
    const token = mapped.tokens.get(offer.offer_id);
    if (token !== undefined && (best === undefined || offer.price.amount_minor < best.amount)) {
      best = { id: offer.offer_id, token, amount: offer.price.amount_minor };
    }
  }
  return best;
}

/** The Google Flights price source through SerpApi (ADR-003 §2, region `in` flight fallback). */
export const serpGoogleFlightsSource: PriceSource<FlightQuery> = {
  id: SERP_FLIGHTS_SOURCE_ID,
  kind: "flight",
  backend: "serpapi",
  label: SERP_FLIGHTS_LABEL,

  configured(env: Env): boolean {
    return serpApiConfigured(env);
  },

  estimate(query: FlightQuery): Cost {
    return { firecrawl_credits: 0, serpapi_searches: query.date_to === undefined ? 1 : 2 };
  },

  async search(query: FlightQuery, ctx: SourceContext): Promise<SourceResult> {
    const plan = planOf(query);
    requireConfigured(ctx.env, SERP_FLIGHTS_SOURCE_ID);
    const spend = newSpend();
    const first = await fetchFlights(plan, plan.params, ctx, spend);
    const outbound = mapResponse(first, plan.dateTo === undefined ? "one_way" : "outbound", plan, ctx.now(), "");
    if (plan.dateTo === undefined || first.data.empty === true) {
      // One way, or a round trip with no outbound flights: a valid empty search gives NO_RESULTS.
      return resultOf([first], [outbound], [], spend);
    }
    const pick = pickOutbound(outbound, plan.outboundOfferId);
    if (pick === undefined) {
      if (plan.outboundOfferId === undefined) {
        // No outbound offer can be used for a return search (M2-CEO-9 CR2).
        return resultOf([first], [outbound], [], spend, ["RETURNS_NOT_SEARCHED"]);
      }
      // A named outbound that the search does not have: "search again" (ADR-003 §9 rule 2).
      return resultOf([first], [outbound], [{ code: "NOT_FOUND", source: SERP_FLIGHTS_SOURCE_ID, retryable: false }], spend);
    }
    let second: Fetched<SerpFlightsResponse>;
    try {
      second = await fetchFlights(plan, { ...plan.params, departure_token: pick.token }, ctx, spend);
    } catch (error: unknown) {
      // The outbound offers still return. The error names the failed return search (ADR-003 §6).
      // A value with no Tipster code is a code bug: sourceError throws it on (M2-CEO-17).
      return resultOf([first], [outbound], [sourceError(error, SERP_FLIGHTS_SOURCE_ID)], spend);
    }
    const returns = mapResponse(second, "return", plan, ctx.now(), pick.id);
    return resultOf([first, second], [outbound, returns], [], spend);
  },
};
