// Shared parts of the Firecrawl stay sources (TIP-205, ADR-003 §2 to §8 and §11).
//
// `booking-com.ts` and `agoda-com.ts` each map one catalog provider. The query is checked and
// resolved through the region registry, and a city without the provider's destination id gives a
// `NOT_FOUND` result with no call. Every call runs the shared fetch flow (`prices/fetch-flow.ts`,
// TIP-219): fixture replay, or the cache (15 min, kind `firecrawl_stay`), or the budget guard and
// the TIP-202 client. This module holds the parts that do not depend on the provider: the plan,
// the call, the link rebuild, the title and the offer check.
import type { z } from "zod";
import {
  isCalendarDate,
  majorToMinor,
  offerId,
  offerSchema,
  perNightMinor,
  toLocalTimestamp,
  urlSchema,
  type Freshness,
  type OfferWarning,
  type StayDetails,
  type StayOffer,
  type TextFlag,
  type Url,
} from "../../contracts/index.js";
import { fetchFlow, invalidInput, type Fetched, type Spend } from "../../prices/fetch-flow.js";
import { freshnessOf } from "../../prices/freshness.js";
import {
  nightsBetween,
  stayQuerySchema,
  type PriceSourceId,
  type SourceContext,
  type SourceResult,
  type StayQuery,
} from "../../prices/source.js";
import { DEFAULT_REGION_ID, cityById, regionLocale, type CityConfig, type RegionLocale } from "../../regions/index.js";
import { sanitizeTitle, type SanitizeFlags } from "../../text/sanitize.js";
import { firecrawlCost } from "./costs.js";
import { alexandriaFlow, type ObservedAt } from "./flow.js";

export { invalidInput, newSpend, type Fetched, type Spend } from "../../prices/fetch-flow.js";

/** Rows per call (ADR-003 §11: `rows` and `page_size` 10). */
export const STAY_RESULT_LIMIT = 10;

/** Most raw rows in one response. A response with more is `SCHEMA_DRIFT`. */
export const STAY_ROWS_RAW_MAX = 200;

/** Most characters of a raw property name. A longer name fails its row schema. */
export const NAME_RAW_MAX = 2_000;

/** Most characters of a raw property link. A longer link fails its row schema. */
export const LINK_RAW_MAX = 4_096;

/** The kind of property, as the contract names it. */
export type PropertyType = StayDetails["property_type"];

/** The query after checks, with the region values and the city. */
export interface StayPlan {
  readonly regionId: string;
  readonly locale: Readonly<RegionLocale>;
  readonly city: CityConfig;
  readonly checkIn: string;
  readonly checkOut: string;
  readonly nights: number;
  readonly adults: number;
  readonly childrenAges: readonly number[];
  readonly rooms: number;
  /** Guests in all: adults and children. */
  readonly party: number;
  readonly currency: string;
  readonly stayType: NonNullable<StayQuery["stay_type"]>;
}

/**
 * The credit estimate of one call (ADR-003 §5).
 *
 * @throws Error when the cost table has no row for the call. That is a bug: the guard cannot
 *   reserve for a call without an estimate.
 */
export function stayCredits(provider: string, capability: string): number {
  const credits = firecrawlCost(provider, capability);
  if (credits === undefined) {
    throw new Error(`The Firecrawl cost table has no row for ${provider} ${capability}.`);
  }
  return credits;
}

/**
 * Checks the query and resolves the region values and the city.
 *
 * @throws ClientError `INVALID_INPUT` for a bad query, an unknown region or an unknown city id.
 */
export function stayPlanOf(input: StayQuery, sourceId: PriceSourceId): StayPlan {
  const parsed = stayQuerySchema.safeParse(input);
  if (!parsed.success) {
    throw invalidInput(sourceId);
  }
  const query = parsed.data;
  const regionId = query.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(regionId);
  const city = cityById(query.destination, regionId);
  if (locale === undefined || city === undefined) {
    throw invalidInput(sourceId);
  }
  const childrenAges = query.children_ages ?? [];
  return {
    regionId,
    locale,
    city,
    checkIn: query.date_from,
    checkOut: query.date_to,
    nights: nightsBetween(query.date_from, query.date_to),
    adults: query.adults,
    childrenAges,
    rooms: query.rooms ?? 1,
    party: query.adults + childrenAges.length,
    currency: query.currency ?? locale.currency,
    stayType: query.stay_type ?? "any",
  };
}

/** The plan of a valid query, for the estimate. Undefined when the query is not valid. */
export function stayPlanOrUndefined(input: StayQuery): StayPlan | undefined {
  try {
    return stayPlanOf(input, "firecrawl:estimate");
  } catch {
    return undefined;
  }
}

/** One catalog call of a stay source. */
export interface StayCall<T> {
  readonly sourceId: PriceSourceId;
  readonly provider: string;
  readonly capability: string;
  readonly options: Readonly<Record<string, unknown>>;
  /** The top-level response schema. A response that fails it is `SCHEMA_DRIFT` (ADR-003 §6). */
  readonly schema: z.ZodType<T>;
  /** The stripped copy that the cache stores (M2-CEO-9 M4). */
  readonly strip: (data: T) => T;
}

/** Runs one call through the shared fetch flow (TIP-219), with the cache kind `firecrawl_stay`. */
export async function fetchStay<T extends ObservedAt>(call: StayCall<T>, regionId: string, ctx: SourceContext, spend: Spend): Promise<Fetched<T>> {
  const flow = alexandriaFlow({
    source: call.sourceId,
    provider: call.provider,
    capability: call.capability,
    options: call.options,
    regionId,
    kind: "firecrawl_stay",
    credits: () => stayCredits(call.provider, call.capability),
    schema: call.schema,
    strip: call.strip,
  });
  return fetchFlow(flow, ctx, spend);
}

/** The rules of one link host (ADR-003 §8 rule 5, M2-CEO-9 H1). */
export interface LinkRule {
  /** The only host, lower case, with no port. */
  readonly host: string;
  /** The paths that the link may have. */
  readonly path: RegExp;
  /** The query keys that a rebuilt link keeps, and the raw value that each may have. */
  readonly params: Readonly<Record<string, RegExp>>;
}

/**
 * Rebuilds a provider link (ADR-003 §8 rule 5, M2-CEO-9 H1), as `checkFlightLink` does:
 * `https://` and the rule's host, the checked path, then the `planKeys` (Tipster's own values,
 * M2-CEO-10 M1), then only the query keys of the rule whose raw values match, each key once, in
 * the order given. The fragment and every other key are dropped. The provider link never passes
 * through raw. The rule's `params` must not name a key of `planKeys`, so a provider value never
 * replaces a plan value.
 *
 * @returns The rebuilt link, or null when `url` is not an https `Url` on the rule's host with a
 *   path that the rule allows.
 */
export function rebuildLink(url: string, rule: LinkRule, planKeys: readonly (readonly [string, string])[] = []): Url | null {
  const parsed = urlSchema.safeParse(url);
  if (!parsed.success) {
    return null;
  }
  const { host, pathname, search } = new URL(parsed.data);
  if (host !== rule.host || !rule.path.test(pathname)) {
    return null;
  }
  const kept = new Map<string, string>(planKeys);
  for (const pair of search.slice(1).split("&")) {
    const equals = pair.indexOf("=");
    const name = pair.slice(0, Math.max(0, equals));
    const value = pair.slice(equals + 1);
    const pattern = Object.hasOwn(rule.params, name) ? rule.params[name] : undefined;
    if (pattern?.test(value) === true && !kept.has(name)) {
      kept.set(name, value);
    }
  }
  const query = [...kept].map(([name, value]) => `${name}=${value}`).join("&");
  return `https://${rule.host}${pathname}${query === "" ? "" : `?${query}`}`;
}

/** The text flags of `flags` (ADR-003 §8 rule 2). */
function textFlagsOf(flags: SanitizeFlags): TextFlag[] {
  const pairs: readonly (readonly [boolean, TextFlag])[] = [
    [flags.looks_like_instruction, "INSTRUCTION_LIKE"],
    [flags.had_url, "URL"],
    [flags.had_markup, "MARKUP"],
    [flags.had_hidden_chars, "HIDDEN_CHARS"],
    [flags.truncated, "TRUNCATED"],
    [flags.empty_after_clean, "EMPTY"],
  ];
  return pairs.filter(([set]) => set).map(([, flag]) => flag);
}

/** The word of a property type in a structured title. */
const TYPE_WORDS: Readonly<Record<PropertyType, string>> = {
  hotel: "Hotel",
  hostel: "Hostel",
  apartment: "Apartment",
  guesthouse: "Guesthouse",
  other: "Stay",
};

/**
 * The title of a stay (ADR-003 §8 rule 4): the sanitized property name. When the name looks
 * like an instruction, holds a URL, or is empty after cleaning, the title is the structured
 * title "<type> in <city name>" (the city name from CityConfig), and the flags are kept.
 */
export function stayTitleOf(name: string, type: PropertyType, cityName: string): { title: string; flags: TextFlag[] } {
  const structured = `${TYPE_WORDS[type]} in ${cityName}`;
  const provider = sanitizeTitle(name, structured);
  const title = provider.flags.had_url ? sanitizeTitle(structured).title : provider.title;
  return { title, flags: textFlagsOf(provider.flags) };
}

/** True when every value that the provider echoes is absent or equals the query value. */
export function echoesQuery(pairs: readonly (readonly [unknown, unknown])[]): boolean {
  return pairs.every(([echoed, asked]) => echoed === undefined || echoed === null || echoed === asked);
}

/**
 * True when the provider echoes every value and each equals the query value (M2-CEO-10 M3).
 * A price can be a party total only when the provider echoes the guests and the rooms.
 */
export function echoesAll(pairs: readonly (readonly [unknown, unknown])[]): boolean {
  return pairs.every(([echoed, asked]) => echoed === asked);
}

/**
 * True when a total covers every night of the stay (M2-CEO-10 H): the stay is 1 night, or the
 * provider gives a per-night amount and the total equals nights × that amount, to 1 minor unit
 * per night (the tolerance of the Booking.com unit check).
 */
export function coversAllNights(totalMinor: number, perNight: number | null | undefined, nights: number): boolean {
  if (nights === 1) {
    return true;
  }
  const perNightMinor = typeof perNight === "number" ? majorToMinor(perNight) : null;
  return perNightMinor !== null && Math.abs(totalMinor - perNightMinor * nights) <= nights;
}

/** One provider row in the shape that the offer check needs. */
export interface StayRow {
  /** The provider's own property id. It goes into the offer id. */
  readonly propertyId: number;
  readonly name: string;
  /** The rebuilt link, or null when the provider link fails the rule. */
  readonly link: Url | null;
  /** The provider amount in major units. */
  readonly amount: number;
  readonly currency: string;
  readonly taxIncluded: boolean;
  /** True when the provider states that the amount includes taxes and fees, false when Tipster assumes it. */
  readonly taxVerified: boolean;
  /** True only when the provider data shows that the price covers the whole party and stay. */
  readonly partyTotal: boolean;
  readonly propertyType: PropertyType;
  readonly freeCancellation: boolean | null;
  readonly freeCancelUntil: string | null;
  readonly reviewScore: number | null;
  readonly sponsored: boolean;
}

/** Where the offers of a stay source come from. */
export interface StaySource {
  readonly id: PriceSourceId;
  readonly provider: string;
  readonly label: string;
}

/** The response-level facts that every row of one response shares. */
export interface StayResponse {
  readonly fetchedAt: string;
  readonly providerTime: number | null | undefined;
  /** True when the provider said that the results are not complete. */
  readonly coverage: boolean;
}

/** The provider time could not be used for `fetched_at` (M2-CEO-9 L6). */
function providerTimeInvalid(response: StayResponse): boolean {
  return typeof response.providerTime === "number" && Date.parse(response.fetchedAt) !== response.providerTime;
}

/**
 * Builds and checks the offer of one row (ADR-003 §3). Undefined drops the row: another
 * currency, an amount that does not convert, a link that failed its rule, or an offer that fails
 * the contract.
 */
export function stayOfferOf(row: StayRow, source: StaySource, plan: StayPlan, response: StayResponse, now: Date): StayOffer | undefined {
  const amountMinor = majorToMinor(row.amount);
  // A typed search drops a row whose known type is another type (M2-CEO-10 L1).
  const typeUnverified = plan.stayType !== "any" && row.propertyType === "other";
  const otherType = plan.stayType !== "any" && !typeUnverified && row.propertyType !== plan.stayType;
  if (row.link === null || row.currency !== plan.currency || amountMinor === null || otherType) {
    return undefined;
  }
  const timeInvalid = providerTimeInvalid(response);
  const label = freshnessOf(response.fetchedAt, now);
  // An offer whose provider time could not be used is never fresh (M2-CEO-9 L6).
  const freshness: Freshness = timeInvalid && label === "fresh" ? "aging" : label;
  const warnings: OfferWarning[] = [];
  const flags: [boolean, OfferWarning][] = [
    [!row.taxIncluded, "TAX_EXCLUDED"],
    [row.taxIncluded && !row.taxVerified, "TAX_UNVERIFIED"],
    [!row.partyTotal, "PRICE_BASIS_UNKNOWN"],
    [typeUnverified, "STAY_TYPE_UNVERIFIED"],
    [row.sponsored, "SPONSORED"],
    [response.coverage, "PARTIAL_COVERAGE"],
    [timeInvalid, "PROVIDER_TIME_INVALID"],
  ];
  for (const [set, warning] of flags) {
    if (set) {
      warnings.push(warning);
    }
  }
  const { title, flags: textFlags } = stayTitleOf(row.name, row.propertyType, plan.city.name);
  const candidate = {
    offer_id: offerId([
      source.id,
      plan.checkIn,
      plan.checkOut,
      String(plan.adults),
      plan.childrenAges.join(","),
      String(plan.rooms),
      String(row.propertyId),
    ]),
    kind: "stay",
    title,
    price: { amount_minor: amountMinor, currency: plan.currency, basis: row.partyTotal ? "party_total" : "unknown", tax_included: row.taxIncluded, raw_amount: row.amount },
    source: { backend: "firecrawl", provider: source.provider, label: source.label },
    fetched_at: response.fetchedAt,
    fetched_at_local: toLocalTimestamp(response.fetchedAt, plan.locale.timeZone),
    provider_time: typeof response.providerTime === "number" ? { field: "observed_at_ms", raw: response.providerTime } : null,
    freshness,
    link: row.link,
    link_kind: "property",
    logged_by_user: false,
    details: {
      check_in: plan.checkIn,
      check_out: plan.checkOut,
      nights: plan.nights,
      adults: plan.adults,
      rooms: plan.rooms,
      property_type: row.propertyType,
      free_cancellation: row.freeCancellation,
      free_cancel_until: row.freeCancelUntil,
      review_score: row.reviewScore,
      per_night_minor: perNightMinor(amountMinor, plan.nights),
    },
    warnings,
    text_flags: textFlags,
  };
  // The last check: an offer that fails the contract is dropped, never guessed.
  const checked = offerSchema.safeParse(candidate);
  return checked.success ? (checked.data as StayOffer) : undefined;
}

/**
 * Maps the raw rows of one response to offers. `toRow` reads one raw row, or gives undefined
 * for a row that fails its schema or is sold out. Each dropped row adds 1 to `skipped`, and so
 * does a second row with the same offer id. When `echoed` is false (the provider answered for
 * other dates or guests), every row is dropped. At most {@link STAY_RESULT_LIMIT} offers are
 * kept, in the provider's order (price order): the rows after the limit also count in `skipped`
 * (M2-CEO-10, CR Minor 2). A provider can add sponsored rows to the asked page size.
 */
export function mapStayRows(
  rows: readonly unknown[],
  echoed: boolean,
  toRow: (raw: unknown) => StayRow | undefined,
  source: StaySource,
  plan: StayPlan,
  response: StayResponse,
  now: Date,
): { offers: StayOffer[]; skipped: number } {
  const offers: StayOffer[] = [];
  for (const raw of rows) {
    const row = echoed ? toRow(raw) : undefined;
    const offer = row === undefined ? undefined : stayOfferOf(row, source, plan, response, now);
    if (offer !== undefined && !offers.some((kept) => kept.offer_id === offer.offer_id)) {
      offers.push(offer);
    }
  }
  const kept = offers.slice(0, STAY_RESULT_LIMIT);
  return { offers: kept, skipped: rows.length - kept.length };
}

/** The result of one stay search. */
export function stayResultOf(fetched: Fetched<unknown>, mapped: { offers: StayOffer[]; skipped: number }, coverage: boolean, spend: Spend): SourceResult {
  return {
    offers: mapped.offers,
    skipped: mapped.skipped,
    warnings: coverage ? ["PARTIAL_COVERAGE"] : [],
    cost: { firecrawl_credits: spend.credits, serpapi_searches: 0 },
    cache_hit: fetched.cacheHit,
    partial: false,
    errors: [],
    budget_warnings: [...new Set(fetched.warnings)],
  };
}

/**
 * The result for a search that this source cannot run (TIP-205, M2-CEO-10): a city that has no
 * destination id for this source, or a stay longer than the source allows. No call runs and
 * nothing is spent. The error is `NOT_FOUND` inside a partial result, not a thrown error: the
 * fallback chain (ADR-003 §6) stops on a thrown `NOT_FOUND`, but another source can still serve
 * the search.
 */
export function sourceNotAvailable(sourceId: PriceSourceId): SourceResult {
  return {
    offers: [],
    skipped: 0,
    warnings: [],
    cost: { firecrawl_credits: 0, serpapi_searches: 0 },
    cache_hit: false,
    partial: true,
    errors: [{ code: "NOT_FOUND", source: sourceId, retryable: false }],
    budget_warnings: [],
  };
}

/** The `YYYY-MM-DD` date at the start of a provider date or timestamp, or null when it has none. */
export function datePartOf(value: string | null | undefined): string | null {
  const date = (value ?? "").slice(0, 10);
  return isCalendarDate(date) ? date : null;
}
