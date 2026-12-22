// Google Flights price source through Firecrawl Alexandria (TIP-204, ADR-003 §2 to §8 and §11).
//
// Catalog: provider `flights-google-com`, capability `flights/search_flights` (free catalog
// search, docs/notes/tip-204.md). One call per direction:
// - One way: one call without `return_date`. Prices are one-way totals.
// - Round trip: one call with `return_date` gives the outbound options at a starting price
//   (`PRICE_FROM`). A second call with a chosen outbound's `selection` in `selected_outbound`
//   gives the returns, whose prices cover the pair. The `selection` stays in the cached provider
//   response and is never shown: an offer names the outbound by its `offer_id`.
//
// Each call runs the shared fetch flow (`prices/fetch-flow.ts`, TIP-219): fixture replay, or a
// cache read (15 min, kind `firecrawl_flight`), or the budget guard and the TIP-202 client. The
// response must pass its zod schema (else `SCHEMA_DRIFT`). The cache stores a stripped copy:
// only the fields that the mapping reads, plus `selection`. Rows that fail are dropped and
// counted in `skipped`. Fixture mode replays saved responses and never calls a provider. Region values (currency, time zone, market, airports, airline names) come from the
// registry. Rulings M2-CEO-9 (code review and Red Team of PR #33) are applied.
import { z } from "zod";
import {
  CABIN_CLASSES,
  isCalendarDate,
  majorToMinor,
  offerId,
  offerSchema,
  toLocalTimestamp,
  urlSchema,
  type FlightOffer,
  type Freshness,
  type Offer,
  type OfferWarning,
  type TextFlag,
  type Url,
} from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { firecrawlConfigured } from "../../net/clients/firecrawl.js";
import { fetchFlow, invalidInput, newSpend, sourceError, type Fetched, type Spend } from "../../prices/fetch-flow.js";
import { freshnessOf } from "../../prices/freshness.js";
import {
  INFANT_AGE,
  flightQuerySchema,
  type Cost,
  type FlightQuery,
  type PriceSource,
  type SourceContext,
  type SourceError,
  type SourceResult,
  type SourceWarning,
} from "../../prices/source.js";
import { DEFAULT_REGION_ID, cityById, regionCarriers, regionLocale, type RegionLocale } from "../../regions/index.js";
import { sanitizeText, sanitizeTitle, type SanitizeFlags } from "../../text/sanitize.js";
import { firecrawlCost } from "./costs.js";
import { alexandriaFlow } from "./flow.js";

export { OBSERVED_FUTURE_MS, fetchedAtOf } from "./flow.js";

/** The catalog provider. */
export const FLIGHTS_PROVIDER = "flights-google-com";

/** The catalog capability. */
export const SEARCH_FLIGHTS = "flights/search_flights";

/** The source id (ADR-003 §2). */
export const FLIGHTS_SOURCE_ID = "firecrawl:flights-google-com" as const;

/** The label that the user sees. */
export const FLIGHTS_LABEL = "Google Flights";

/** Rows per call (ADR-003 §11: `limit` 10). */
export const FLIGHT_RESULT_LIMIT = 10;

/**
 * Notices that a source keeps, and the characters it keeps of each (M2-CEO-9 L10). Longer lists
 * and longer notices are cut without a warning: notice text never goes into output, only the
 * fact that notices exist (`PARTIAL_COVERAGE`).
 */
export const NOTICES_MAX = 20;
export const NOTICE_LENGTH_MAX = 500;

/** The raw bounds before the cut. A response past them is `SCHEMA_DRIFT`. */
export const NOTICES_RAW_MAX = 200;
export const NOTICE_RAW_LENGTH_MAX = 4_000;

/** Most characters of one airline name in a title. */
const AIRLINE_NAME_MAX = 40;

/** Most airline names in a title. */
const AIRLINE_NAMES_MAX = 2;

/** The origin of every offer link (ADR-003 §8 rule 5). */
export const FLIGHT_LINK_ORIGIN = "https://www.google.com";

/** The paths of the Google Flights search page. */
const FLIGHT_LINK_PATH = /^\/travel\/flights(?:\/search)?$/;

/**
 * The query keys that a rebuilt link keeps, and the raw value that each may have (M2-CEO-9 H1).
 * Every other key, every other value and the fragment are dropped. `tfs` is the encoded search:
 * base64url characters and the escapes of `+`, `/` and `=`, so no escaped space or other text
 * fits. The longest `tfs` seen is 64 characters (the catalog example), so 512 leaves room.
 */
export const FLIGHT_LINK_PARAMS: Readonly<Record<string, RegExp>> = Object.freeze({
  tfs: /^(?:[A-Za-z0-9_-]|%2[BbFf]|%3[Dd]){1,512}$/,
  hl: /^[A-Za-z]{2}(?:-[A-Za-z]{2})?$/,
  gl: /^[A-Za-z]{2}$/,
  curr: /^[A-Z]{3}$/,
});

/** The most adults of a party that the recording priced (M2-CEO-21 rule 2). */
export const RECORDED_ADULTS_MAX = 2;

/**
 * The `price_scope` value that makes a price `party_total`, per direction (M2-CEO-20 rule 2). The
 * TIP-209 recording showed that 2 adults cost 2.00 times 1 adult, and the TIP-210 spot check
 * matched the page totals. An outbound price (`round_trip_from`) is a starting price: it stays
 * `unknown` with `PRICE_FROM`.
 */
const PARTY_TOTAL_SCOPES: Readonly<Partial<Record<Direction, string>>> = Object.freeze({
  // M2-CEO-21 rule 2 limits these to the recorded parties and the query date (see mapResponse).
  one_way: "one_way_total",
  return: "round_trip_total",
});

/**
 * The credit estimate of one call (ADR-003 §5).
 *
 * @throws Error when the cost table has no row for the capability. That is a bug: the guard
 *   cannot reserve for a call without an estimate.
 */
export function searchFlightsCredits(): number {
  const credits = firecrawlCost(FLIGHTS_PROVIDER, SEARCH_FLIGHTS);
  if (credits === undefined) {
    throw new Error("The Firecrawl cost table has no row for flights/search_flights.");
  }
  return credits;
}

const airportCode = z.string().regex(/^[A-Z]{3}$/);
const providerLocalTime = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/);

/**
 * One flight segment as the catalog contract and example show it. `z.object` drops every other
 * field, so the cache keeps only what the mapping reads (M2-CEO-9 M4).
 */
const segmentSchema = z.object({
  airline: z.string().regex(/^[A-Z0-9]{2}$/),
  airline_name: z.string().optional(),
  flight_number: z.string().regex(/^[0-9]{1,4}[A-Z]?$/),
  departure_local: providerLocalTime,
  arrival_local: providerLocalTime,
  origin: airportCode,
  destination: airportCode,
  cabin_class: z.enum(CABIN_CLASSES).optional(),
});

/** One flight row. A row that fails this schema is dropped and counted (ADR-003 §3). */
const flightRowSchema = z.object({
  origin: airportCode,
  destination: airportCode,
  duration_minutes: z.number().int().min(1),
  stops: z.number().int().min(0),
  price: z.object({ amount: z.number(), currency: z.string() }).nullable().optional(),
  cabin_matches_request: z.boolean().optional(),
  segments: z.array(segmentSchema).min(1).max(12),
  /** Opaque provider data for the return search. It stays in the cache and is never shown. */
  selection: z.array(z.record(z.string(), z.unknown())).min(1).max(12).optional(),
});

type FlightRow = z.infer<typeof flightRowSchema>;
type Segment = FlightRow["segments"][number];
type Selection = NonNullable<FlightRow["selection"]>;

/**
 * The top-level response of `flights/search_flights`. A response that fails this schema is
 * `SCHEMA_DRIFT` (ADR-003 §6). Fields that the mapping does not read are dropped.
 */
export const searchFlightsResponseSchema = z.object({
  flights: z.array(z.unknown()).max(200),
  search_url: z.string(),
  observed_at_ms: z.number().nullable().optional(),
  price_scope: z.string(),
  stage: z.string(),
  notices: z
    .array(z.string().max(NOTICE_RAW_LENGTH_MAX))
    .max(NOTICES_RAW_MAX)
    .transform((notices) => notices.slice(0, NOTICES_MAX).map((notice) => notice.slice(0, NOTICE_LENGTH_MAX)))
    .optional(),
  skipped_results: z.number().int().min(0).optional(),
});

/** A validated `flights/search_flights` response. */
export type SearchFlightsResponse = z.infer<typeof searchFlightsResponseSchema>;

/**
 * Rebuilds the offer link from `url` (ADR-003 §8 rule 5, M2-CEO-9 H1): {@link FLIGHT_LINK_ORIGIN},
 * the checked path, and only the query keys of {@link FLIGHT_LINK_PARAMS} whose raw values match,
 * each key once. The fragment and every other key are dropped.
 *
 * @returns The rebuilt link, or null when `url` is not an https `Url` on `www.google.com` with
 *   the Google Flights path.
 */
export function checkFlightLink(url: string): Url | null {
  const parsed = urlSchema.safeParse(url);
  if (!parsed.success) {
    return null;
  }
  const { host, pathname, search } = new URL(parsed.data);
  if (host !== "www.google.com" || !FLIGHT_LINK_PATH.test(pathname)) {
    return null;
  }
  const kept = new Map<string, string>();
  for (const pair of search.slice(1).split("&")) {
    const equals = pair.indexOf("=");
    const name = pair.slice(0, Math.max(0, equals));
    const value = pair.slice(equals + 1);
    const pattern = Object.hasOwn(FLIGHT_LINK_PARAMS, name) ? FLIGHT_LINK_PARAMS[name] : undefined;
    if (pattern?.test(value) === true && !kept.has(name)) {
      kept.set(name, value);
    }
  }
  const query = [...kept].map(([name, value]) => `${name}=${value}`).join("&");
  return `${FLIGHT_LINK_ORIGIN}${pathname}${query === "" ? "" : `?${query}`}`;
}

/**
 * True when the response has an `observed_at_ms` that `fetched_at` does not use: negative, more
 * than 2 minutes ahead, or not a whole millisecond (M2-CEO-9 L6).
 */
function providerTimeInvalid(response: Pick<SearchFlightsResponse, "observed_at_ms">, fetchedAt: string): boolean {
  const observed = response.observed_at_ms;
  return typeof observed === "number" && Date.parse(fetchedAt) !== observed;
}

/**
 * The stripped copy of a response that the cache stores (M2-CEO-9 M4): the top-level fields of
 * the schema, and each row as its row schema keeps it. A row that fails its schema becomes null,
 * so a cache hit counts it in `skipped` again.
 */
function stripResponse(data: SearchFlightsResponse): SearchFlightsResponse {
  return {
    ...data,
    flights: data.flights.map((row) => {
      const parsed = flightRowSchema.safeParse(row);
      return parsed.success ? parsed.data : null;
    }),
  };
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
  /** True for the parties that the recording priced: 1 or 2 adults and no children (M2-CEO-21 rule 2). */
  readonly recordedParty: boolean;
  /** One passenger in all, lap infants included (the M2-CEO-9 basis rule). */
  readonly single: boolean;
  readonly outboundOfferId: string | undefined;
  /** The catalog options of the first call. */
  readonly options: Readonly<Record<string, unknown>>;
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
  throw invalidInput(FLIGHTS_SOURCE_ID);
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
    throw invalidInput(FLIGHTS_SOURCE_ID);
  }
  const query = parsed.data;
  const regionId = query.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(regionId);
  if (locale === undefined) {
    throw invalidInput(FLIGHTS_SOURCE_ID);
  }
  const origin = airportOf(query.origin, regionId);
  const destination = airportOf(query.destination, regionId);
  if (origin === destination) {
    throw invalidInput(FLIGHTS_SOURCE_ID);
  }
  const ages = query.children_ages ?? [];
  const infants = ages.filter((age) => age < INFANT_AGE).length;
  const currency = query.currency ?? locale.currency;
  const cabin = query.cabin ?? "economy";
  const options: Record<string, unknown> = {
    origin,
    destination,
    departure_date: query.date_from,
    adults: query.adults,
    children: ages.length - infants,
    infants_on_lap: infants,
    cabin_class: cabin,
    currency,
    market: locale.marketCountry,
    limit: FLIGHT_RESULT_LIMIT,
  };
  if (query.date_to !== undefined) {
    options.return_date = query.date_to;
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
    recordedParty: query.adults <= RECORDED_ADULTS_MAX && ages.length === 0,
    single: query.adults + ages.length === 1,
    outboundOfferId: query.outbound_offer_id,
    options,
  };
}

/** One call's stripped response. */
type FetchedFlights = Fetched<SearchFlightsResponse>;

/** Runs one call through the shared fetch flow (TIP-219). */
async function fetchFlights(options: Readonly<Record<string, unknown>>, plan: Plan, ctx: SourceContext, spend: Spend): Promise<FetchedFlights> {
  const call = alexandriaFlow({
    source: FLIGHTS_SOURCE_ID,
    provider: FLIGHTS_PROVIDER,
    capability: SEARCH_FLIGHTS,
    options,
    regionId: plan.regionId,
    kind: "firecrawl_flight",
    credits: searchFlightsCredits,
    schema: searchFlightsResponseSchema,
    strip: stripResponse,
  });
  return fetchFlow(call, ctx, spend);
}

/** The text flags of `flags` (ADR-003 §8 rule 2). */
function textFlagsOf(flags: SanitizeFlags): TextFlag[] {
  const found: TextFlag[] = [];
  const pairs: readonly (readonly [boolean, TextFlag])[] = [
    [flags.looks_like_instruction, "INSTRUCTION_LIKE"],
    [flags.had_url, "URL"],
    [flags.had_markup, "MARKUP"],
    [flags.had_hidden_chars, "HIDDEN_CHARS"],
    [flags.truncated, "TRUNCATED"],
    [flags.empty_after_clean, "EMPTY"],
  ];
  for (const [set, flag] of pairs) {
    if (set) {
      found.push(flag);
    }
  }
  return found;
}

/** Adds the text flags of `flags` to `set`. */
function addFlags(set: Set<TextFlag>, flags: SanitizeFlags): void {
  for (const flag of textFlagsOf(flags)) {
    set.add(flag);
  }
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
 * The title (ADR-003 §8, M2-CEO-9 M5): up to 2 airline names and the structured part, for
 * example "Delta · DL 742 JFK→LAX 07:00". A code in the region's carrier table shows the table
 * name, and a provider name that differs gives `NAME_MISMATCH`. Another code shows the sanitized
 * provider name. When a provider name looks like an instruction or holds a URL, no provider
 * name is shown, and the flags are kept.
 */
function titleOf(segments: readonly Segment[], structured: string, carriers: ReadonlyMap<string, string>): Title {
  const flags = new Set<TextFlag>();
  const names: { text: string; fromProvider: boolean }[] = [];
  let nameMismatch = false;
  for (const segment of segments) {
    const known = carriers.get(segment.airline);
    let providerText = "";
    if (segment.airline_name !== undefined) {
      const cleaned = sanitizeText(segment.airline_name, AIRLINE_NAME_MAX);
      addFlags(flags, cleaned.flags);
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
  addFlags(flags, final.flags);
  return { title: final.title, flags: [...flags], nameMismatch };
}

/** One direction of a search: its offers and the selections of its rows. */
interface Mapped {
  readonly offers: FlightOffer[];
  readonly skipped: number;
  readonly coverage: boolean;
  /** offer_id → the provider `selection` of that row. In memory only, never in output. */
  readonly selections: Map<string, Selection>;
}

type Direction = FlightOffer["details"]["direction"];

/** Maps the rows of one response to offers (ADR-003 §3 and §11). */
function mapResponse(fetched: FetchedFlights, direction: Direction, plan: Plan, now: Date, outboundId: string): Mapped {
  const { data } = fetched;
  const link = checkFlightLink(data.search_url);
  const coverage = (data.skipped_results ?? 0) > 0 || (data.notices ?? []).length > 0;
  const partyScope = PARTY_TOTAL_SCOPES[direction];
  const scopeTotal = plan.recordedParty && partyScope !== undefined && data.price_scope === partyScope;
  // The date that the first segment of a row must have for the total rule (M2-CEO-21 rule 2).
  const queryDate = direction === "return" ? plan.dateTo : plan.dateFrom;
  const fetchedLocal = toLocalTimestamp(fetched.fetchedAt, plan.locale.timeZone);
  const timeInvalid = providerTimeInvalid(data, fetched.fetchedAt);
  const label = freshnessOf(fetched.fetchedAt, now);
  // An offer whose provider time could not be used is never fresh (M2-CEO-9 L6).
  const freshness: Freshness = timeInvalid && label === "fresh" ? "aging" : label;
  const providerTime = typeof data.observed_at_ms === "number" ? { field: "observed_at_ms", raw: data.observed_at_ms } : null;
  // The return leg flies back, so its row ends must be the query ends swapped.
  const [from, to] = direction === "return" ? [plan.destination, plan.origin] : [plan.origin, plan.destination];
  const offers: FlightOffer[] = [];
  const selections = new Map<string, Selection>();
  let skipped = 0;
  for (const raw of data.flights) {
    const offer = link === null ? undefined : mapRow(raw, link);
    if (offer === undefined) {
      skipped += 1;
      continue;
    }
    offers.push(offer.offer);
    if (offer.selection !== undefined) {
      selections.set(offer.offer.offer_id, offer.selection);
    }
  }
  return { offers, skipped, coverage, selections };

  function mapRow(raw: unknown, url: Url): { offer: FlightOffer; selection: Selection | undefined } | undefined {
    const parsed = flightRowSchema.safeParse(raw);
    if (!parsed.success) {
      return undefined;
    }
    const row = parsed.data;
    const price = row.price;
    if (price?.currency !== plan.currency) {
      return undefined;
    }
    const amountMinor = majorToMinor(price.amount);
    if (amountMinor === null) {
      return undefined;
    }
    const [first] = row.segments as [Segment, ...Segment[]];
    const [last] = row.segments.slice(-1) as [Segment];
    const departLocal = first.departure_local.slice(0, 16);
    const arriveLocal = last.arrival_local.slice(0, 16);
    // Row cross-checks (M2-CEO-9 L7). Local times compare as text: both are YYYY-MM-DDTHH:MM.
    if (
      !isCalendarDate(departLocal.slice(0, 10)) ||
      !isCalendarDate(arriveLocal.slice(0, 10)) ||
      arriveLocal <= departLocal ||
      row.origin !== from ||
      row.destination !== to ||
      row.stops !== row.segments.length - 1
    ) {
      return undefined;
    }
    const flightNumbers = row.segments.map((segment) => `${segment.airline}${segment.flight_number}`);
    const more = row.segments.length > 1 ? ` +${String(row.segments.length - 1)}` : "";
    const structured = `${first.airline} ${first.flight_number}${more} ${row.origin}→${row.destination} ${departLocal.slice(11)}`;
    const { title, flags, nameMismatch } = titleOf(row.segments, structured, plan.carriers);
    // M2-CEO-21 rule 2: a total of the recorded parties, for a row that departs on the query date.
    // Else the M2-CEO-9 basis: one passenger, one way, `one_way_total`.
    const oldRule = direction === "one_way" && plan.single;
    const partyTotal = scopeTotal && (departLocal.slice(0, 10) === queryDate || oldRule);
    // Google Flights shows prices with taxes and fees, but no provider field states it (M2-CEO-9 M2).
    const warnings: OfferWarning[] = ["TAX_UNVERIFIED"];
    if (direction === "outbound") {
      warnings.push("PRICE_FROM");
    }
    if (!partyTotal) {
      warnings.push("PRICE_BASIS_UNKNOWN");
    }
    if (direction === "return") {
      // The catalog: return prices cover the selected pair (M2-CEO-9 M3).
      warnings.push("PRICE_COVERS_ROUND_TRIP");
    }
    if (row.cabin_matches_request === false) {
      warnings.push("CABIN_MISMATCH");
    }
    if (first.cabin_class === undefined) {
      warnings.push("CABIN_UNVERIFIED");
    }
    if (nameMismatch) {
      warnings.push("NAME_MISMATCH");
    }
    if (coverage) {
      warnings.push("PARTIAL_COVERAGE");
    }
    if (timeInvalid) {
      warnings.push("PROVIDER_TIME_INVALID");
    }
    const id = offerId([
      FLIGHTS_SOURCE_ID,
      direction,
      plan.dateFrom,
      plan.dateTo ?? "",
      outboundId,
      ...row.segments.map((segment) => `${segment.airline}${segment.flight_number}@${segment.departure_local.slice(0, 16)}`),
    ]);
    const candidate: Offer = {
      offer_id: id,
      kind: "flight",
      title,
      price: { amount_minor: amountMinor, currency: plan.currency, basis: partyTotal ? "party_total" : "unknown", tax_included: true, raw_amount: price.amount },
      source: { backend: "firecrawl", provider: FLIGHTS_PROVIDER, label: FLIGHTS_LABEL },
      fetched_at: fetched.fetchedAt,
      fetched_at_local: fetchedLocal,
      provider_time: providerTime,
      freshness,
      link: url,
      link_kind: "search",
      logged_by_user: false,
      details: {
        direction,
        origin: row.origin,
        destination: row.destination,
        depart_local: departLocal,
        arrive_local: arriveLocal,
        stops: row.stops,
        duration_min: row.duration_minutes,
        carriers: [...new Set(row.segments.map((segment) => segment.airline))],
        flight_numbers: flightNumbers,
        // A cabin that the provider did not report is the requested cabin, with CABIN_UNVERIFIED.
        cabin: first.cabin_class ?? plan.cabin,
      },
      warnings,
      text_flags: flags,
    };
    // The last check: an offer that fails the contract is dropped, never guessed.
    const checked = offerSchema.safeParse(candidate);
    if (!checked.success || offers.some((offer) => offer.offer_id === id)) {
      return undefined;
    }
    return { offer: checked.data as FlightOffer, selection: row.selection };
  }
}

/** The outbound to search returns for: the named offer, or the cheapest with a selection. */
function pickOutbound(mapped: Mapped, wanted: string | undefined): { id: string; selection: Selection } | undefined {
  if (wanted !== undefined) {
    const selection = mapped.selections.get(wanted);
    return selection === undefined ? undefined : { id: wanted, selection };
  }
  let best: { id: string; selection: Selection; amount: number } | undefined;
  for (const offer of mapped.offers) {
    const selection = mapped.selections.get(offer.offer_id);
    if (selection !== undefined && (best === undefined || offer.price.amount_minor < best.amount)) {
      best = { id: offer.offer_id, selection, amount: offer.price.amount_minor };
    }
  }
  return best;
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** Builds the result of one or two calls. */
function resultOf(fetched: readonly FetchedFlights[], mapped: readonly Mapped[], errors: SourceError[], spend: Spend, extra: SourceWarning[] = []): SourceResult {
  const warnings: SourceWarning[] = mapped.some((part) => part.coverage) ? ["PARTIAL_COVERAGE"] : [];
  return {
    offers: mapped.flatMap((part) => part.offers),
    skipped: mapped.reduce((sum, part) => sum + part.skipped, 0),
    warnings: [...warnings, ...extra],
    cost: { firecrawl_credits: spend.credits, serpapi_searches: 0 },
    cache_hit: fetched.every((part) => part.cacheHit),
    partial: errors.length > 0,
    errors,
    budget_warnings: unique(fetched.flatMap((part) => part.warnings)),
  };
}

/** The Google Flights price source (ADR-003 §2, region `in` primary flight source). */
export const googleFlightsSource: PriceSource<FlightQuery> = {
  id: FLIGHTS_SOURCE_ID,
  kind: "flight",
  backend: "firecrawl",
  label: FLIGHTS_LABEL,

  configured(env: Env): boolean {
    return firecrawlConfigured(env);
  },

  estimate(query: FlightQuery): Cost {
    const calls = query.date_to === undefined ? 1 : 2;
    return { firecrawl_credits: calls * searchFlightsCredits(), serpapi_searches: 0 };
  },

  async search(query: FlightQuery, ctx: SourceContext): Promise<SourceResult> {
    const plan = planOf(query);
    const spend = newSpend();
    const first = await fetchFlights(plan.options, plan, ctx, spend);
    const outbound = mapResponse(first, plan.dateTo === undefined ? "one_way" : "outbound", plan, ctx.now(), "");
    if (plan.dateTo === undefined) {
      return resultOf([first], [outbound], [], spend);
    }
    const pick = pickOutbound(outbound, plan.outboundOfferId);
    if (pick === undefined) {
      if (plan.outboundOfferId === undefined) {
        // No outbound offer can be used for a return search (M2-CEO-9 CR2).
        return resultOf([first], [outbound], [], spend, ["RETURNS_NOT_SEARCHED"]);
      }
      // A named outbound that the search does not have: "search again" (ADR-003 §9 rule 2).
      return resultOf([first], [outbound], [{ code: "NOT_FOUND", source: FLIGHTS_SOURCE_ID, retryable: false }], spend);
    }
    let second: FetchedFlights;
    try {
      second = await fetchFlights({ ...plan.options, selected_outbound: pick.selection }, plan, ctx, spend);
    } catch (error: unknown) {
      // The outbound offers still return. The error names the failed return call (ADR-003 §6).
      // A value with no Tipster code is a code bug: sourceError throws it on (M2-CEO-17).
      return resultOf([first], [outbound], [sourceError(error, FLIGHTS_SOURCE_ID)], spend);
    }
    const returns = mapResponse(second, "return", plan, ctx.now(), pick.id);
    return resultOf([first, second], [outbound, returns], [], spend);
  },
};
