// The `google-places` adapter (TIP-305, S2-3, plan §4.6 and §4.7, ADR-003 §1 `PlaceLookup`).
//
// - `seedSearch(city, category)`: one Text Search for a category, restricted to the city bounds
//   (trend run step 2).
// - `search(name, city)`: one Text Search that resolves a name to places inside the city bounds
//   (trend run step 5).
// - `details(placeId, kind)`: one Place Details call. Kind `rating` gives the current rating and
//   review count for the top 10 (trend run step 6). Kind `phone` gives the phone numbers for
//   `place_lookup` (TIP-402).
//
// Each call kind has one field mask from the plan §4.6 SKU table, so each call stays at its SKU.
// Requests go through the TIP-202 client, the live gate and the Google SKU counters of the
// budget guard, and a live call needs a `plan_id` (M3-CEO-2 rule 2). Nothing is cached: a caller
// may store only `place_id` (plan §4.7). Google text comes back already wrapped as untrusted.
import { cityConfigSchema, type CityConfig } from "../../regions/city-config.js";
import { regionLocale } from "../../regions/index.js";
import type { RegionLocale } from "../../regions/locale.js";
import { googlePlaceIdSchema, type GooglePlaceId } from "../../contracts/formats.js";
import type { BudgetWarning } from "../../net/budget/guard.js";
import { ClientError } from "../../net/clients/errors.js";
import type { GoogleSku, PlacesCall, TextSearchCall } from "../../net/clients/google-places.js";
import { sanitizeText } from "../../text/sanitize.js";
import { placesFlow, type PlacesContext, type PlacesFetched } from "./flow.js";
import {
  GOOGLE_MAPS_ATTRIBUTION,
  PLACES_MASKS,
  cleanName,
  mapSearchRows,
  mapsLink,
  openingHours,
  phoneDetailsSchema,
  phoneNumber,
  ratingDetailsSchema,
  textSearchResponseSchema,
  type CityBounds,
  type DroppedRows,
  type OpeningHours,
  type PlaceSummary,
  attributionNames,
} from "./places.js";

export { createPlacesFixtureReplay } from "./replay.js";
export { PLACES_USAGE_PROVIDER, type PlacesContext, type PlacesReplay, type PlacesReplayRequest } from "./flow.js";
export {
  BUSINESS_STATUSES,
  GOOGLE_MAPS_ATTRIBUTION,
  PLACES_MASKS,
  PLACES_SKUS,
  PLACES_TEXT_SOURCE,
  PHONE_DIGITS_MIN,
  WEEKDAY_LINES_MAX,
  placeText,
  type BusinessStatus,
  type DroppedRows,
  type OpeningHours,
  type PlaceSummary,
  type WeekPoint,
} from "./places.js";

/** Rows per seed search: the Text Search maximum per page (Text Search docs). */
export const SEED_PAGE_SIZE = 20;

/** Rows per name search. The caller picks one place, so a short list is enough. */
export const SEARCH_PAGE_SIZE = 5;

/** A seed category, for example "cafes" or "new restaurants". The Maps search (TIP-317) uses it too. */
export const CATEGORY_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} &'-]{1,59}$/u;

/** Most characters of a name to resolve, after cleaning. */
export const SEARCH_NAME_MAX = 120;

/** What every call returns besides its data. */
interface CallFacts {
  /** The SKU that the call billed. */
  readonly sku: GoogleSku;
  readonly fetched_at: string;
  /** Budget guard warnings, for example `GOOGLE_MONTHLY_WARN`. */
  readonly budget_warnings: readonly BudgetWarning[];
  /**
   * Output that shows Google content must show this text, the `attributions` next to it, and the
   * `google_maps_uri` link when present.
   */
  readonly attribution: typeof GOOGLE_MAPS_ATTRIBUTION;
  /**
   * The third-party data providers that Google names for this result, each wrapped as untrusted
   * (M3-CEO-2 rule 3). For a search, every name of the kept places, each name once.
   */
  readonly attributions: readonly string[];
}

/** The places of one Text Search inside the city bounds, in Google's order. */
export interface PlaceSearchResult extends CallFacts {
  readonly places: readonly PlaceSummary[];
  readonly dropped: DroppedRows;
}

/**
 * The current rating of one place (trend run step 6), with its name and location (M3-CEO-13). The
 * name and the opening hours text are wrapped as untrusted. All of it stays in memory.
 */
export interface RatingDetails extends CallFacts {
  readonly kind: "rating";
  readonly place_id: GooglePlaceId;
  /** 1.0 to 5.0, or null when Google has no rating. */
  readonly rating: number | null;
  readonly user_rating_count: number | null;
  readonly opening_hours: OpeningHours | null;
  readonly name: string | null;
  readonly location: { readonly latitude: number; readonly longitude: number } | null;
  /** Rebuilt from ids only. */
  readonly google_maps_uri: string;
  readonly text_flagged: boolean;
}

/**
 * The phone numbers of one place (TIP-402). Phone numbers come from Google data only (plan §9 T8).
 * The name and the opening hours text are wrapped as untrusted.
 */
export interface PhoneDetails extends CallFacts {
  readonly kind: "phone";
  readonly place_id: GooglePlaceId;
  readonly name: string | null;
  readonly national_phone: string | null;
  readonly international_phone: string | null;
  readonly opening_hours: OpeningHours | null;
  readonly google_maps_uri: string | null;
  readonly text_flagged: boolean;
}

/** The kinds of a Place Details call. */
export type DetailsKind = "rating" | "phone";

/** The field mask of each details kind. */
const DETAILS_MASKS: Readonly<Record<DetailsKind, readonly string[]>> = {
  rating: PLACES_MASKS.details_rating,
  phone: PLACES_MASKS.details_phone,
};

/** Options of {@link details}. */
export interface DetailsOptions {
  /** The region whose language and country format the response. Defaults to the default region. */
  readonly region?: string;
}

function invalidInput(operation: PlacesCall["operation"]): ClientError {
  return new ClientError("INVALID_INPUT", `google_places:${operation}`, { sent: false });
}

/** The checked city and its region locale. */
function cityFacts(city: CityConfig, operation: PlacesCall["operation"]): { city: CityConfig; locale: Readonly<RegionLocale> } {
  const parsed = cityConfigSchema.safeParse(city);
  const locale = parsed.success ? regionLocale(parsed.data.region) : undefined;
  if (!parsed.success || locale === undefined) {
    throw invalidInput(operation);
  }
  return { city: parsed.data, locale };
}

/** The Text Search rectangle of a city box: `low` is the south-west corner, `high` the north-east corner. */
function rectangle(box: CityBounds): Record<string, unknown> {
  return { rectangle: { low: { latitude: box.south, longitude: box.west }, high: { latitude: box.north, longitude: box.east } } };
}

function facts<T>(fetched: PlacesFetched<T>, attributions: readonly string[]): CallFacts {
  return { sku: fetched.sku, fetched_at: fetched.fetchedAt, budget_warnings: fetched.warnings, attribution: GOOGLE_MAPS_ATTRIBUTION, attributions };
}

async function textSearch(call: TextSearchCall, box: CityBounds, ctx: PlacesContext): Promise<PlaceSearchResult> {
  const fetched = await placesFlow(call, "text_search", ctx, (data) => {
    const parsed = textSearchResponseSchema.safeParse(data);
    return parsed.success ? mapSearchRows(parsed.data.places ?? [], box) : undefined;
  });
  const names = [...new Set(fetched.value.places.flatMap((place) => place.attributions))];
  return { ...fetched.value, ...facts(fetched, names) };
}

/**
 * Text Search for one category in a city (trend run step 2). The request restricts results to
 * the city box (`locationRestriction`, for categorical queries), and the adapter checks the box
 * again.
 *
 * @throws ClientError `INVALID_INPUT` for a city that fails `CityConfig` or a bad category, or a
 *   code from {@link placesFlow}.
 */
export async function seedSearch(city: CityConfig, category: string, ctx: PlacesContext): Promise<PlaceSearchResult> {
  const checked = cityFacts(city, "text_search");
  if (!CATEGORY_PATTERN.test(category)) {
    throw invalidInput("text_search");
  }
  const call: TextSearchCall = {
    operation: "text_search",
    textQuery: `${category} in ${checked.city.name}`,
    fieldMask: PLACES_MASKS.text_search,
    options: {
      pageSize: SEED_PAGE_SIZE,
      languageCode: checked.locale.language,
      regionCode: checked.locale.marketCountry,
      locationRestriction: rectangle(checked.city.bbox),
    },
  };
  return textSearch(call, checked.city.bbox, ctx);
}

/**
 * Text Search that resolves a name to places inside the city box (trend run step 5). Google
 * applies `locationRestriction` to categorical queries only, so this call sends the box as
 * `locationBias`, and the adapter drops every place outside the box. The name is untrusted text:
 * it is sanitized before it goes into the query.
 *
 * @throws ClientError `INVALID_INPUT` for a city that fails `CityConfig` or a name that is empty
 *   after cleaning, or a code from {@link placesFlow}.
 */
export async function search(name: string, city: CityConfig, ctx: PlacesContext): Promise<PlaceSearchResult> {
  const checked = cityFacts(city, "text_search");
  const cleaned = sanitizeText(name, SEARCH_NAME_MAX).text;
  if (cleaned === "") {
    throw invalidInput("text_search");
  }
  const call: TextSearchCall = {
    operation: "text_search",
    textQuery: `${cleaned}, ${checked.city.name}`,
    fieldMask: PLACES_MASKS.text_search,
    options: {
      pageSize: SEARCH_PAGE_SIZE,
      languageCode: checked.locale.language,
      regionCode: checked.locale.marketCountry,
      locationBias: rectangle(checked.city.bbox),
    },
  };
  return textSearch(call, checked.city.bbox, ctx);
}

/**
 * Place Details for one place, with the mask of `kind` (trend run step 6 or TIP-402). The
 * response is fetched fresh each time: Google content is never cached (plan §4.7).
 *
 * @throws ClientError `INVALID_INPUT` for a bad place id, kind or region, `NOT_FOUND` when Google
 *   has no such place, or a code from {@link placesFlow}.
 */
export async function details(placeId: string, kind: "rating", ctx: PlacesContext, options?: DetailsOptions): Promise<RatingDetails>;
export async function details(placeId: string, kind: "phone", ctx: PlacesContext, options?: DetailsOptions): Promise<PhoneDetails>;
export async function details(placeId: string, kind: DetailsKind, ctx: PlacesContext, options: DetailsOptions = {}): Promise<RatingDetails | PhoneDetails> {
  const locale = regionLocale(options.region);
  if (!googlePlaceIdSchema.safeParse(placeId).success || locale === undefined || !Object.hasOwn(DETAILS_MASKS, kind)) {
    throw invalidInput("place_details");
  }
  const call: PlacesCall = {
    operation: "place_details",
    placeId,
    fieldMask: DETAILS_MASKS[kind],
    languageCode: locale.language,
    regionCode: locale.marketCountry,
  };
  if (kind === "rating") {
    const fetched = await placesFlow(call, "details_rating", ctx, (data) => {
      const parsed = ratingDetailsSchema.safeParse(data);
      return parsed.success ? parsed.data : undefined;
    });
    const place = fetched.value;
    const name = cleanName(place.displayName);
    const hours = openingHours(place.regularOpeningHours);
    const attributions = attributionNames(place.attributions);
    return {
      kind,
      place_id: place.id,
      rating: place.rating ?? null,
      user_rating_count: place.userRatingCount ?? null,
      opening_hours: hours.hours,
      name: name.text,
      location: place.location ?? null,
      google_maps_uri: mapsLink(place.googleMapsUri, place.id),
      text_flagged: name.flagged || hours.flagged || attributions.flagged,
      ...facts(fetched, attributions.names),
    };
  }
  const fetched = await placesFlow(call, "details_phone", ctx, (data) => {
    const parsed = phoneDetailsSchema.safeParse(data);
    return parsed.success ? parsed.data : undefined;
  });
  const place = fetched.value;
  const name = cleanName(place.displayName);
  const hours = openingHours(place.regularOpeningHours);
  const attributions = attributionNames(place.attributions);
  return {
    kind,
    place_id: place.id,
    name: name.text,
    national_phone: phoneNumber(place.nationalPhoneNumber, false),
    international_phone: phoneNumber(place.internationalPhoneNumber, true),
    opening_hours: hours.hours,
    google_maps_uri: mapsLink(place.googleMapsUri, place.id),
    text_flagged: name.flagged || hours.flagged || attributions.flagged,
    ...facts(fetched, attributions.names),
  };
}

/** The Google Places part of `PlaceLookup` (ADR-003 §1). TIP-317 adds the Firecrawl Maps rating trend. */
export const googlePlacesLookup = { seedSearch, search, details } as const;
