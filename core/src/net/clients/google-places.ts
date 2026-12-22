// Google Places API (New) client (TIP-202, S2-3, plan §4.6).
//
// From Google's public docs (docs/notes/tip-202.md):
//   Text Search:   POST https://places.googleapis.com/v1/places:searchText, body {"textQuery", ...}
//   Place Details: GET  https://places.googleapis.com/v1/places/PLACE_ID
// Both take the key in the X-Goog-Api-Key header and the field mask in X-Goog-FieldMask
// (no spaces, no default). The field mask sets the SKU: the call bills at the highest tier
// of any field in the mask (that a mixed mask bills at the highest tier is unverified).
import { ClientError, codeForStatus, isRecord } from "./errors.js";
import { send, type HttpDeps } from "./http.js";
import { isConfigured, requireKey } from "./keys.js";
import type { Env } from "../../env.js";
import type { ErrorCode } from "../../contracts/errors.js";

/** The Places API (New) base URL. */
export const PLACES_BASE_URL = "https://places.googleapis.com/v1/";

/** The two Places operations that Tipster uses. */
export type PlacesOperation = "text_search" | "place_details";

/** SKU tiers, cheapest first. */
export const SKU_TIERS = ["essentials_ids", "essentials", "pro", "enterprise", "enterprise_atmosphere"] as const;

/** One SKU tier. */
export type SkuTier = (typeof SKU_TIERS)[number];

/** One Google billing SKU, for example `text_search_pro`. */
export type GoogleSku = `${PlacesOperation}_${SkuTier}`;

function tierMap(groups: Partial<Record<SkuTier, readonly string[]>>): ReadonlyMap<string, SkuTier> {
  const map = new Map<string, SkuTier>();
  for (const tier of SKU_TIERS) {
    for (const field of groups[tier] ?? []) {
      map.set(field, tier);
    }
  }
  return map;
}

const COMMON_PRO = [
  "accessibilityOptions", "businessStatus", "containingPlaces", "displayName", "googleMapsLinks", "googleMapsTypeLabel",
  "googleMapsUri", "iconBackgroundColor", "iconMaskBaseUri", "openingDate", "primaryType", "primaryTypeDisplayName",
  "pureServiceAreaBusiness", "subDestinations", "timeZone", "utcOffsetMinutes",
];
const ESSENTIALS = [
  "addressComponents", "addressDescriptor", "adrFormatAddress", "formattedAddress", "location", "plusCode",
  "postalAddress", "shortFormattedAddress", "types", "viewport",
];
const ENTERPRISE = [
  "currentOpeningHours", "currentSecondaryOpeningHours", "internationalPhoneNumber", "nationalPhoneNumber", "priceLevel",
  "priceRange", "rating", "regularOpeningHours", "regularSecondaryOpeningHours", "transitStation", "userRatingCount",
  "websiteUri",
];
const ATMOSPHERE = [
  "allowsDogs", "curbsidePickup", "delivery", "dineIn", "editorialSummary", "evChargeAmenitySummary", "evChargeOptions",
  "fuelOptions", "generativeSummary", "goodForChildren", "goodForGroups", "goodForWatchingSports", "liveMusic",
  "menuForChildren", "neighborhoodSummary", "parkingOptions", "paymentOptions", "outdoorSeating", "reservable", "restroom",
  "reviews", "reviewSummary", "servesBeer", "servesBreakfast", "servesBrunch", "servesCocktails", "servesCoffee",
  "servesDessert", "servesDinner", "servesLunch", "servesVegetarianFood", "servesWine", "takeout",
];

/** Text Search (New) fields per SKU (Text Search docs, 2026-12-02). Text Search has no plain Essentials tier. */
const TEXT_SEARCH_FIELDS = tierMap({
  essentials_ids: ["attributions", "id", "consumerAlert", "name", "movedPlace", "movedPlaceId"],
  pro: [...COMMON_PRO, ...ESSENTIALS, "photos", "searchUri"],
  enterprise: ENTERPRISE,
  enterprise_atmosphere: [...ATMOSPHERE, "routingSummaries"],
});

/** Place Details (New) fields per SKU (Place Details docs, 2026-12-02). */
const PLACE_DETAILS_FIELDS = tierMap({
  essentials_ids: ["attributions", "consumerAlert", "id", "movedPlace", "movedPlaceId", "name", "photos"],
  essentials: ESSENTIALS,
  pro: COMMON_PRO,
  enterprise: ENTERPRISE,
  enterprise_atmosphere: ATMOSPHERE,
});

const PLACE_ID = /^[A-Za-z0-9_-]{1,512}$/;
const MAX_TEXT_QUERY = 512;

/** A Text Search call. `options` holds the other documented body fields, such as `pageSize` or `locationBias`. */
export interface TextSearchCall {
  readonly operation: "text_search";
  readonly textQuery: string;
  /** Field names, with or without the `places.` prefix. `nextPageToken` is allowed as is. */
  readonly fieldMask: readonly string[];
  readonly options?: Readonly<Record<string, unknown>>;
}

/** A Place Details call. */
export interface PlaceDetailsCall {
  readonly operation: "place_details";
  readonly placeId: string;
  readonly fieldMask: readonly string[];
  readonly languageCode?: string;
  readonly regionCode?: string;
}

/** One Places call. */
export type PlacesCall = TextSearchCall | PlaceDetailsCall;

/** The response and the SKU that the call billed. */
export interface PlacesResult {
  readonly data: Record<string, unknown>;
  readonly sku: GoogleSku;
  readonly attempts: number;
}

/** True when Google Places has a key. */
export function googlePlacesConfigured(env: Env): boolean {
  return isConfigured(env, "google_places");
}

function sourceOf(call: PlacesCall): string {
  return `google_places:${call.operation}`;
}

/** The field name in a mask entry, without the `places.` prefix of Text Search. */
function fieldName(operation: PlacesOperation, entry: string): string {
  return operation === "text_search" && entry.startsWith("places.") ? entry.slice("places.".length) : entry;
}

/** The documented field mask of `call`, joined with commas. */
function maskOf(call: PlacesCall): string {
  return call.fieldMask
    .map((entry) => (call.operation === "text_search" && entry !== "nextPageToken" && !entry.startsWith("places.") ? `places.${entry}` : entry))
    .join(",");
}

/**
 * The SKU that `call` bills: the highest tier of any field in its mask.
 *
 * @throws ClientError `INVALID_INPUT` for an empty mask or a field that the SKU tables do not list.
 */
export function placesSku(call: PlacesCall): GoogleSku {
  const table = call.operation === "text_search" ? TEXT_SEARCH_FIELDS : PLACE_DETAILS_FIELDS;
  if (call.fieldMask.length === 0) {
    throw new ClientError("INVALID_INPUT", sourceOf(call), { sent: false });
  }
  let highest: SkuTier = "essentials_ids";
  for (const entry of call.fieldMask) {
    const name = fieldName(call.operation, entry);
    const tier = call.operation === "text_search" && name === "nextPageToken" ? "essentials_ids" : table.get(name);
    if (tier === undefined) {
      throw new ClientError("INVALID_INPUT", sourceOf(call), { sent: false });
    }
    if (SKU_TIERS.indexOf(tier) > SKU_TIERS.indexOf(highest)) {
      highest = tier;
    }
  }
  return `${call.operation}_${highest}`;
}

/** The tier of a SKU, for the budget guard. */
export function skuTier(sku: GoogleSku): SkuTier {
  return sku.replace(/^(?:text_search|place_details)_/, "") as SkuTier;
}

/**
 * The code of a non-2xx Places response. HTTP 404 is `NOT_FOUND`. HTTP 400 with the reason
 * `API_KEY_INVALID` is `AUTH_FAILED` (unverified shape). Any other HTTP 400 is `INVALID_INPUT`,
 * which is not retryable: the same request fails again (M5-CEO-3 item 2). Fixture replay
 * (TIP-305) uses it too.
 */
export function placesFailureCode(status: number, body: unknown): ErrorCode {
  if (status === 404) {
    return "NOT_FOUND";
  }
  const details = isRecord(body) && isRecord(body.error) && Array.isArray(body.error.details) ? body.error.details : [];
  if (status === 400) {
    return details.some((detail) => isRecord(detail) && detail.reason === "API_KEY_INVALID") ? "AUTH_FAILED" : "INVALID_INPUT";
  }
  return codeForStatus(status);
}

function buildRequest(call: PlacesCall, source: string, headers: Record<string, string>) {
  if (call.operation === "text_search") {
    if (call.textQuery.trim() === "" || call.textQuery.length > MAX_TEXT_QUERY) {
      throw new ClientError("INVALID_INPUT", source, { sent: false });
    }
    let body: string;
    try {
      body = JSON.stringify({ ...call.options, textQuery: call.textQuery });
    } catch {
      throw new ClientError("INVALID_INPUT", source, { sent: false });
    }
    return {
      source,
      method: "POST" as const,
      url: new URL(`${PLACES_BASE_URL}places:searchText`),
      headers: { ...headers, "content-type": "application/json" },
      body,
    };
  }
  if (!PLACE_ID.test(call.placeId)) {
    throw new ClientError("INVALID_INPUT", source, { sent: false });
  }
  const url = new URL(`${PLACES_BASE_URL}places/${call.placeId}`);
  if (call.languageCode !== undefined) {
    url.searchParams.set("languageCode", call.languageCode);
  }
  if (call.regionCode !== undefined) {
    url.searchParams.set("regionCode", call.regionCode);
  }
  return { source, method: "GET" as const, url, headers };
}

/**
 * Runs one Places call.
 *
 * @throws ClientError with a code from ADR-003 §6. HTTP 404 is `NOT_FOUND`. HTTP 400 with the
 *   reason `API_KEY_INVALID` is `AUTH_FAILED` (unverified shape). Any other HTTP 400 is `INVALID_INPUT`.
 */
export async function callPlaces(call: PlacesCall, deps: HttpDeps): Promise<PlacesResult> {
  const source = sourceOf(call);
  const sku = placesSku(call);
  const key = requireKey(deps.env, "google_places", source);
  const request = buildRequest(call, source, { "x-goog-api-key": key, "x-goog-fieldmask": maskOf(call), accept: "application/json" });
  const response = await send(request, deps);
  const sent = { sent: true, httpStatus: response.status, attempts: response.attempts };
  if (response.status < 200 || response.status > 299) {
    throw new ClientError(placesFailureCode(response.status, response.body), source, sent);
  }
  if (!isRecord(response.body)) {
    throw new ClientError("SCHEMA_DRIFT", source, sent);
  }
  return { data: response.body, sku, attempts: response.attempts };
}
