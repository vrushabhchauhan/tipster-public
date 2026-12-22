// The Firecrawl Maps source of the rating trend (TIP-317, plan §4.6 step 6, M3-CEO-8).
//
// Catalog (Firecrawl library, catalogue 4f40988d, read on 2026-12-07): provider `firecrawl-maps`,
// capabilities `businesses/search` and `businesses/rating_trend`.
// - `businesses/search` finds places by free text, at most 20 per page. A row has a
//   `feature_id` (the input of `businesses/rating_trend`), a `place_id`, the coordinates, the
//   review count and the business status. When the first page has no place in the requested
//   area, the call fails with `not_found` (issue `outside_requested_area`).
// - `businesses/rating_trend` reads the newest 60 reviews of one place and counts them per UTC
//   month.
//
// Every call runs the shared fetch flow (TIP-219, `prices/fetch-flow.ts`): fixture replay, the
// cache (24 h, plan §4.7), the live gate before any reserve, the budget guard with 10 credits per
// call (`costs.ts`, unverified until TIP-311) and the usage log. There is no new HTTP path.
//
// What the cache and the result keep: per place only the feature id, the place id when it has
// the Google form, the cleaned Maps name (internal, for the name match), the coordinates, the
// review count and the business status. Per trend only the monthly counts and `complete_from`.
// The address, phone, website, URLs, categories, opening hours, average ratings and owner
// responses are never kept.
import { z } from "zod";
import { TEXT120_MAX, googlePlaceIdSchema } from "../../contracts/formats.js";
import type { BudgetWarning } from "../../net/budget/guard.js";
import { ClientError, isClientError, isRecord } from "../../net/clients/errors.js";
import { callAlexandria, readAlexandriaResponse, type AlexandriaResult } from "../../net/clients/firecrawl.js";
import { fetchFlow, invalidInput, newSpend, schemaDrift, type FlowCall, type Spend } from "../../prices/fetch-flow.js";
import type { Cost, SourceContext } from "../../prices/source.js";
import { cityConfigSchema, type CityConfig } from "../../regions/city-config.js";
import { regionLocale } from "../../regions/index.js";
import type { RegionLocale } from "../../regions/locale.js";
import { MAPS_MONTHS_MAX, MAPS_SAMPLE_FULL, MONTH_PATTERN, RATING_COUNT_MAX, mapsTrendSchema, type MapsMonth, type MapsTrend } from "../../trends/contracts.js";
import { CATEGORY_PATTERN } from "../google-places/index.js";
import { inBounds } from "../google-places/places.js";
import { firecrawlCost } from "./costs.js";
import { cleanSocialText } from "./social.js";

/** The catalog provider. */
export const MAPS_PROVIDER = "firecrawl-maps";

/** The backend id (ADR-003 §2). Errors name it. */
export const MAPS_SOURCE_ID = "firecrawl:firecrawl-maps" as const;

/** The catalog capabilities. */
export const MAPS_CAPABILITIES = {
  search: "businesses/search",
  trend: "businesses/rating_trend",
} as const;

/** One catalog capability of the Maps source. */
export type MapsCapability = (typeof MAPS_CAPABILITIES)[keyof typeof MAPS_CAPABILITIES];

/** A Maps feature id (catalog input pattern of `businesses/rating_trend`). */
export const FEATURE_ID_PATTERN = /^0x[0-9a-fA-F]{1,16}:0x[0-9a-fA-F]{1,16}$/;

/** Places per category search: the catalog maximum of one page. */
export const MAPS_CATEGORY_LIMIT = 20;

/** Places per name search. The caller pairs one place, so a short list is enough. */
export const MAPS_NAME_LIMIT = 5;

/** Most rows in one search response: one catalog page. More is `SCHEMA_DRIFT`. */
export const MAPS_SEARCH_ROWS_MAX = 20;

/** Most characters of a name, in a name search and in the cleaned Maps name. */
export const MAPS_NAME_MAX = TEXT120_MAX;

/** The catalog's largest search radius in km. */
export const MAPS_RADIUS_MAX_KM = 1000;

/** The mean radius of the Earth in metres (IUGG). */
const EARTH_RADIUS_M = 6_371_008.8;

/** The business statuses that a kept place can have. `permanently_closed` rows are dropped. */
export const MAPS_STATUSES = ["operational", "temporarily_closed"] as const;

/** A business status of a kept place. */
export type MapsStatus = (typeof MAPS_STATUSES)[number];

/** One kept Maps place, as the cache stores it. */
export const mapsPlaceSchema = z.strictObject({
  /** In lower case. */
  feature_id: z.string().regex(FEATURE_ID_PATTERN),
  /** The `place_id` when it has the Google place id form, else null. That it equals the Google id is (unverified: TIP-318). */
  place_id: googlePlaceIdSchema.nullable(),
  /** The sanitized Maps name. Internal: only the name match reads it. Null when empty. */
  name: z.string().max(MAPS_NAME_MAX * 2).nullable(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  review_count: z.number().int().min(0).max(RATING_COUNT_MAX).nullable(),
  business_status: z.enum(MAPS_STATUSES).nullable(),
});

/** One kept Maps place. */
export type MapsPlace = z.infer<typeof mapsPlaceSchema>;

/** The reasons a search row is dropped. */
export const MAPS_DROP_REASONS = ["invalid", "feature_id", "no_location", "out_of_bounds", "closed_permanently", "status", "duplicate"] as const;

/** One reason a search row is dropped. */
export type MapsDropReason = (typeof MAPS_DROP_REASONS)[number];

const count = z.number().int().min(0);

/** The counts of dropped search rows, per reason. */
export const mapsDroppedSchema = z.strictObject({
  /** Not an object. */
  invalid: count,
  /** No `feature_id` of the catalog pattern. */
  feature_id: count,
  /** A latitude or longitude that is not a finite number. */
  no_location: count,
  /** The coordinates are outside the city box. */
  out_of_bounds: count,
  /** `business_status` is `permanently_closed` or `closed_permanently`, after trim and lower case. */
  closed_permanently: count,
  /** Any other `business_status` that is not `operational`, `temporarily_closed` or null (item 28). */
  status: count,
  /** A row before it has the same feature id (the catalog says a page can repeat a place). */
  duplicate: count,
});

/** The counts of dropped search rows. */
export type MapsDropped = z.infer<typeof mapsDroppedSchema>;

/** One cleaned search page: what the cache stores and the flow returns. */
export const mapsSearchPageSchema = z.strictObject({
  places: z.array(mapsPlaceSchema).max(MAPS_SEARCH_ROWS_MAX),
  dropped: mapsDroppedSchema,
});

/** One cleaned search page. */
export type MapsSearchPage = z.infer<typeof mapsSearchPageSchema>;

/**
 * The top-level search response (catalog contract: records under `results`). A response that
 * fails it is `SCHEMA_DRIFT` (ADR-003 §6). The rows are checked one by one.
 */
export const mapsSearchEnvelopeSchema = z.object({
  results: z.array(z.unknown()).max(MAPS_SEARCH_ROWS_MAX),
});

/**
 * The top-level rating trend response (catalog contract: records under `months`). A response
 * that fails it, repeats a month or echoes another feature id is `SCHEMA_DRIFT`.
 */
export const mapsTrendEnvelopeSchema = z.object({
  feature_id: z.string(),
  months: z
    .array(
      z.object({
        month: z.string().regex(MONTH_PATTERN),
        review_count: z.number().int().min(0).max(RATING_COUNT_MAX),
      }),
    )
    .max(MAPS_MONTHS_MAX),
  sample_size: count.nullable().optional(),
  sample_oldest_published_at_ms: z.number().nullable().optional(),
  summary: z.object({ sample_size: count.nullable().optional() }).nullable().optional(),
});

/** A validated rating trend response. */
export type MapsTrendEnvelope = z.infer<typeof mapsTrendEnvelopeSchema>;

/** A category search (`"<category> in <city>"`, 20 places) or a name search (`"<name>, <city>"`, 5 places). */
export type MapsSearchQuery = { readonly kind: "category"; readonly category: string } | { readonly kind: "name"; readonly name: string };

/** What every Maps call returns besides its data. */
interface CallFacts {
  /** The credits that the budget guard settled. 0 for a cache hit and in fixture mode. */
  readonly cost: Cost;
  readonly cache_hit: boolean;
  readonly budget_warnings: BudgetWarning[];
}

/** The result of one search: the kept places in provider order and the dropped rows. */
export interface MapsSearchResult extends CallFacts {
  readonly places: MapsPlace[];
  readonly dropped: MapsDropped;
}

/** The result of one rating trend call. */
export interface MapsTrendCallResult extends CallFacts {
  readonly trend: MapsTrend;
}

/**
 * The credit estimate of one call (ADR-003 §5).
 *
 * @throws Error when the cost table has no row for the call. That is a bug: the guard cannot
 *   reserve for a call without an estimate.
 */
export function mapsCredits(capability: MapsCapability): number {
  const credits = firecrawlCost(MAPS_PROVIDER, capability);
  if (credits === undefined) {
    throw new Error(`The Firecrawl cost table has no row for ${MAPS_PROVIDER} ${capability}.`);
  }
  return credits;
}

/** The great-circle distance in metres between two points (haversine). */
export function greatCircleMeters(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }): number {
  const toRad = Math.PI / 180;
  const dLat = (b.latitude - a.latitude) * toRad;
  const dLon = (b.longitude - a.longitude) * toRad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.latitude * toRad) * Math.cos(b.latitude * toRad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The checked city and its region locale. */
function cityFacts(city: CityConfig): { city: CityConfig; locale: Readonly<RegionLocale> } {
  const parsed = cityConfigSchema.safeParse(city);
  const locale = parsed.success ? regionLocale(parsed.data.region) : undefined;
  if (!parsed.success || locale === undefined) {
    throw invalidInput(MAPS_SOURCE_ID);
  }
  return { city: parsed.data, locale };
}

/**
 * The search area of a city box: its centre, and half its diagonal rounded up to 0.1 km, at most
 * {@link MAPS_RADIUS_MAX_KM}.
 */
export function searchArea(box: CityConfig["bbox"]): { latitude: number; longitude: number; radius_km: number } {
  const halfKm = greatCircleMeters({ latitude: box.south, longitude: box.west }, { latitude: box.north, longitude: box.east }) / 2_000;
  return {
    latitude: (box.south + box.north) / 2,
    longitude: (box.west + box.east) / 2,
    radius_km: Math.min(MAPS_RADIUS_MAX_KM, Math.ceil(halfKm * 10) / 10),
  };
}

/**
 * The options of one search (TIP-317 item 7): the region market as `country` (lower case), the
 * region language, the centre and radius of the city box, and no opening hours. A category must
 * pass the TIP-305 {@link CATEGORY_PATTERN} of the Google seed search. A name is untrusted Google
 * text: {@link cleanMapsName} cleans it first.
 *
 * @throws ClientError `INVALID_INPUT` for a city that fails `CityConfig`, a bad category, or a
 *   name that is empty after cleaning.
 */
export function mapsSearchOptions(city: CityConfig, query: MapsSearchQuery): Record<string, unknown> {
  const checked = cityFacts(city);
  let text: string;
  let limit: number;
  if (query.kind === "category") {
    if (!CATEGORY_PATTERN.test(query.category)) {
      throw invalidInput(MAPS_SOURCE_ID);
    }
    text = `${query.category} in ${checked.city.name}`;
    limit = MAPS_CATEGORY_LIMIT;
  } else {
    const cleaned = cleanMapsName(query.name);
    if (cleaned === "") {
      throw invalidInput(MAPS_SOURCE_ID);
    }
    text = `${cleaned}, ${checked.city.name}`;
    limit = MAPS_NAME_LIMIT;
  }
  return {
    query: text,
    country: checked.locale.marketCountry.toLowerCase(),
    language: checked.locale.language,
    ...searchArea(checked.city.bbox),
    limit,
    include_opening_hours: false,
  };
}

/** A finite number, else undefined. */
function finiteOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * A cleaned place name (item 29, RT-3): the social adapter's cleaning (`cleanSocialText`), so it
 * is sanitized and NFKC-folded, and its e-mail addresses, phone numbers, user names and @handles
 * become placeholders. At most {@link MAPS_NAME_MAX} characters. A name search sends only this
 * form, and the search cache stores only this form of a Maps name.
 */
export function cleanMapsName(raw: string): string {
  return cleanSocialText(raw, MAPS_NAME_MAX).text;
}

/** The cleaned Maps name, or null when it is missing or empty after cleaning. */
function nameOf(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const text = cleanMapsName(value);
  return text === "" ? null : text;
}

/** The statuses that mean closed for good, after trim and lower case. */
const CLOSED_FOR_GOOD: ReadonlySet<string> = new Set(["permanently_closed", "closed_permanently"]);

/**
 * The business status of a row (item 28, RT-2): null when it is missing or null, else the
 * trimmed, lower-case text when it is a kept status. A status that means closed for good drops
 * the row as `closed_permanently`. Any other value drops it as `status` (fail closed).
 */
function statusOf(value: unknown): { readonly status: MapsStatus | null } | MapsDropReason {
  if (value === null || value === undefined) {
    return { status: null };
  }
  const folded = typeof value === "string" ? value.trim().toLowerCase() : "";
  const kept = MAPS_STATUSES.find((status) => status === folded);
  if (kept !== undefined) {
    return { status: kept };
  }
  return CLOSED_FOR_GOOD.has(folded) ? "closed_permanently" : "status";
}

/** A review count from 0 up, or null. */
function reviewCountOf(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= RATING_COUNT_MAX ? value : null;
}

/**
 * Reads one search row (TIP-317 item 8). A row is kept only with a valid `feature_id`, finite
 * coordinates inside the city box and a status that is `operational`, `temporarily_closed` or
 * null after trim and lower case (item 28). `place_id` is kept only in the Google place id form.
 * The name is cleaned ({@link cleanMapsName}) and stays internal. Every other field is dropped.
 */
export function mapsPlaceOf(raw: unknown, box: CityConfig["bbox"]): MapsPlace | MapsDropReason {
  if (!isRecord(raw)) {
    return "invalid";
  }
  const featureId = typeof raw.feature_id === "string" && FEATURE_ID_PATTERN.test(raw.feature_id) ? raw.feature_id.toLowerCase() : undefined;
  if (featureId === undefined) {
    return "feature_id";
  }
  const latitude = finiteOf(raw.latitude);
  const longitude = finiteOf(raw.longitude);
  if (latitude === undefined || longitude === undefined) {
    return "no_location";
  }
  if (!inBounds({ latitude, longitude }, box)) {
    return "out_of_bounds";
  }
  const status = statusOf(raw.business_status);
  if (typeof status === "string") {
    return status;
  }
  const placeId = googlePlaceIdSchema.safeParse(raw.place_id);
  return {
    feature_id: featureId,
    place_id: placeId.success ? placeId.data : null,
    name: nameOf(raw.name),
    latitude,
    longitude,
    review_count: reviewCountOf(raw.review_count),
    business_status: status.status,
  };
}

/** The empty page: no place and no dropped row. */
function emptyPage(): MapsSearchPage {
  return { places: [], dropped: { invalid: 0, feature_id: 0, no_location: 0, out_of_bounds: 0, closed_permanently: 0, status: 0, duplicate: 0 } };
}

/** Reads the rows of a validated search response in provider order. A repeated feature id is dropped. */
export function mapsSearchPageOf(envelope: z.infer<typeof mapsSearchEnvelopeSchema>, box: CityConfig["bbox"]): MapsSearchPage {
  const page = emptyPage();
  const seen = new Set<string>();
  for (const raw of envelope.results) {
    const read = mapsPlaceOf(raw, box);
    const reason = typeof read === "string" ? read : seen.has(read.feature_id) ? "duplicate" : undefined;
    if (reason !== undefined) {
      page.dropped[reason] += 1;
      continue;
    }
    seen.add((read as MapsPlace).feature_id);
    page.places.push(read as MapsPlace);
  }
  return page;
}

/** The UTC month number (year × 12 + month − 1) of a time in ms. */
function utcMonthNumber(ms: number): number {
  const date = new Date(ms);
  return date.getUTCFullYear() * 12 + date.getUTCMonth();
}

/** The month number of a `YYYY-MM` month: year × 12 + month − 1. */
function monthNumberOf(month: string): number {
  return Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;
}

/** The `YYYY-MM` text of a month number. */
function monthText(number: number): string {
  return `${String(Math.floor(number / 12)).padStart(4, "0")}-${String((number % 12) + 1).padStart(2, "0")}`;
}

/**
 * The first complete month of a full sample (TIP-317 item 3), as a month number, or undefined
 * for a sample that holds every review. A sample is full when `sample_size` (or
 * `summary.sample_size`) is {@link MAPS_SAMPLE_FULL} or more. Then the first complete month is
 * the month after the UTC month of `sample_oldest_published_at_ms`, or, when that time is
 * missing, the month after the oldest listed month. A full sample with neither has no month to
 * start from: undefined.
 *
 * Item 27 (RT-1): the oldest time is used only when it is from 0 to `responseMs` and its UTC
 * month is the oldest listed month or earlier. Any other value gives null: the response is
 * `SCHEMA_DRIFT`. So the result is never after the newest listed month plus one.
 */
export function completeFromOf(envelope: MapsTrendEnvelope, responseMs: number): number | null | undefined {
  const sample = envelope.sample_size ?? envelope.summary?.sample_size ?? 0;
  if (sample < MAPS_SAMPLE_FULL) {
    return undefined;
  }
  const listed = envelope.months.map((entry) => monthNumberOf(entry.month));
  const oldestListed = Math.min(...listed);
  const oldest = envelope.sample_oldest_published_at_ms;
  if (oldest === null || oldest === undefined) {
    return listed.length === 0 ? undefined : oldestListed + 1;
  }
  // With no listed month, Math.min gives Infinity, so the last check refuses the time.
  const valid = oldest >= 0 && oldest <= responseMs && utcMonthNumber(oldest) <= oldestListed && listed.length > 0;
  return valid ? utcMonthNumber(oldest) + 1 : null;
}

/**
 * Maps a validated rating trend response to a `MapsTrend` (TIP-317 item 9): `ratings` is the
 * `review_count` of each month. Months before `complete_from` are left out: they are unknown,
 * not 0. Average ratings and owner responses are not kept. Provider months are UTC, and Tipster
 * uses them as local months (unverified: up to 5.5 hours of drift at a month edge for India).
 *
 * `responseMs` is the time the response arrived (the run clock).
 *
 * @throws ClientError `SCHEMA_DRIFT` for another feature id, a repeated month, an oldest review
 *   time that {@link completeFromOf} refuses (item 27), or a first complete month that is not a
 *   `YYYY-MM` month.
 */
export function mapsTrendOf(envelope: MapsTrendEnvelope, featureId: string, sent: boolean, attempts: number, responseMs: number): MapsTrend {
  const months = envelope.months.map((entry): MapsMonth => ({ month: entry.month, ratings: entry.review_count }));
  const from = completeFromOf(envelope, responseMs);
  if (from === null) {
    throw schemaDrift(MAPS_SOURCE_ID, sent, attempts);
  }
  const completeFrom = from === undefined ? undefined : monthText(from);
  const echo = envelope.feature_id.toLowerCase() === featureId.toLowerCase();
  const unique = new Set(months.map((entry) => entry.month)).size === months.length;
  if (!echo || !unique || (completeFrom !== undefined && !MONTH_PATTERN.test(completeFrom))) {
    throw schemaDrift(MAPS_SOURCE_ID, sent, attempts);
  }
  if (completeFrom === undefined) {
    return { months };
  }
  return { months: months.filter((entry) => entry.month >= completeFrom), complete_from: completeFrom };
}

/** A `not_found` answer of a search: an empty page, not an error (catalog: `outside_requested_area`). */
function isNotFound(error: unknown): error is ClientError {
  return isClientError(error) && error.code === "NOT_FOUND";
}

/** One Maps call: the capability, the options, the region and the stored shape. */
interface MapsCall<T> {
  readonly capability: MapsCapability;
  readonly options: Readonly<Record<string, unknown>>;
  readonly regionId: string;
  readonly kind: "firecrawl_maps_search" | "firecrawl_maps_trend";
  readonly schema: z.ZodType<T>;
  /** Checks and strips the provider data. It throws `SCHEMA_DRIFT` on a bad shape. */
  readonly parse: (data: unknown, sent: boolean, attempts: number) => T;
  /** The value of a `not_found` answer, or undefined when `not_found` is an error. */
  readonly notFound?: () => T;
}

/**
 * The shared flow of one Maps call (TIP-219). The flow checks the response (`SCHEMA_DRIFT` on
 * failure) and strips it before the cache write. `fetched_at` is the response time.
 */
function mapsFlow<T>(call: MapsCall<T>): FlowCall<T> {
  const request = { provider: MAPS_PROVIDER, capability: call.capability, options: call.options };
  // A `not_found` answer of a call that allows it becomes its value. Every other error passes.
  const notFoundValue = (error: unknown): T => {
    if (call.notFound !== undefined && isNotFound(error)) {
      return call.notFound();
    }
    throw error;
  };
  return {
    source: MAPS_SOURCE_ID,
    backend: "firecrawl",
    ...request,
    regionId: call.regionId,
    kind: call.kind,
    charge: () => ({ backend: "firecrawl", credits: mapsCredits(call.capability) }),
    schema: call.schema,
    replay: (saved) => {
      let answer: AlexandriaResult;
      try {
        answer = readAlexandriaResponse(MAPS_SOURCE_ID, { ...saved, attempts: 0 });
      } catch (error) {
        return notFoundValue(error);
      }
      return call.parse(answer.data, false, 0);
    },
    send: async (deps) => {
      let answer: AlexandriaResult;
      try {
        answer = await callAlexandria(request, deps);
      } catch (error) {
        // The response states no cost, so the guard settles the estimate.
        return { value: notFoundValue(error), creditsUsed: null, attempts: (error as ClientError).attempts };
      }
      return { value: call.parse(answer.data, true, answer.attempts), creditsUsed: answer.creditsCost, attempts: answer.attempts };
    },
    fetchedAt: (_data, arrived) => arrived.toISOString(),
  };
}

/** The call facts of a fetched call. */
function factsOf(spend: Spend, before: number, cacheHit: boolean, warnings: readonly BudgetWarning[]): CallFacts {
  return { cost: { firecrawl_credits: spend.credits - before, serpapi_searches: 0 }, cache_hit: cacheHit, budget_warnings: [...warnings] };
}

/**
 * Searches Maps places in a city (10 credits, unverified until TIP-311). `spend` gets the settled
 * credits, also when the call throws.
 *
 * @throws ClientError `INVALID_INPUT` for a bad city, category or name, before any request. Any
 *   other code of ADR-003 §6 from the call. `not_found` is an empty page, not an error.
 */
export async function searchMapsPlaces(city: CityConfig, query: MapsSearchQuery, ctx: SourceContext, spend: Spend = newSpend()): Promise<MapsSearchResult> {
  const options = mapsSearchOptions(city, query);
  const box = city.bbox;
  const before = spend.credits;
  const fetched = await fetchFlow(
    mapsFlow({
      capability: MAPS_CAPABILITIES.search,
      options,
      regionId: city.region,
      kind: "firecrawl_maps_search",
      schema: mapsSearchPageSchema,
      parse: (data, sent, attempts) => {
        const parsed = mapsSearchEnvelopeSchema.safeParse(data);
        if (!parsed.success) {
          throw schemaDrift(MAPS_SOURCE_ID, sent, attempts);
        }
        return mapsSearchPageOf(parsed.data, box);
      },
      notFound: emptyPage,
    }),
    ctx,
    spend,
  );
  return { places: fetched.data.places, dropped: fetched.data.dropped, ...factsOf(spend, before, fetched.cacheHit, fetched.warnings) };
}

/**
 * Reads the monthly rating counts of one Maps place (10 credits, unverified until TIP-311).
 * `spend` gets the settled credits, also when the call throws.
 *
 * @throws ClientError `INVALID_INPUT` for a bad feature id or city, before any request. Any other
 *   code of ADR-003 §6 from the call.
 */
export async function mapsRatingTrend(featureId: string, city: CityConfig, ctx: SourceContext, spend: Spend = newSpend()): Promise<MapsTrendCallResult> {
  if (!FEATURE_ID_PATTERN.test(featureId)) {
    throw invalidInput(MAPS_SOURCE_ID);
  }
  const checked = cityFacts(city);
  const before = spend.credits;
  const fetched = await fetchFlow(
    mapsFlow({
      capability: MAPS_CAPABILITIES.trend,
      options: { feature_id: featureId, language: checked.locale.language },
      regionId: checked.city.region,
      kind: "firecrawl_maps_trend",
      schema: mapsTrendSchema,
      parse: (data, sent, attempts) => {
        const parsed = mapsTrendEnvelopeSchema.safeParse(data);
        if (!parsed.success) {
          throw schemaDrift(MAPS_SOURCE_ID, sent, attempts);
        }
        return mapsTrendOf(parsed.data, featureId, sent, attempts, ctx.now().getTime());
      },
    }),
    ctx,
    spend,
  );
  return { trend: fetched.data, ...factsOf(spend, before, fetched.cacheHit, fetched.warnings) };
}

/** The Maps calls, as one object, so a caller can replace them in tests. */
export const firecrawlMaps = { search: searchMapsPlaces, trend: mapsRatingTrend } as const;
