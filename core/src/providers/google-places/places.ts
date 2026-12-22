// Google Places API (New) field masks, response schemas and row mapping (TIP-305, plan §4.6).
//
// One field mask per call kind keeps each call at its SKU (plan §4.6 "Google Places calls and
// SKUs"). Google returns only the fields of the mask, so the schemas are strict: a field that is
// not in the mask is drift. Every Google string is untrusted text (ADR-003 §8): names, addresses,
// opening hours text and attribution names are sanitized and returned already wrapped as
// `<untrusted source="google_places:places">`, like price offer titles (M3-CEO-2 rule 4).
//
// Caching (plan §4.7, Google Places policies page, 2026-12-06): place IDs may be stored with no
// time limit. Latitude and longitude may be cached for up to 30 days. Other content is not stored.
// This module stores nothing. A caller may keep only `place_id`.
import { z } from "zod";
import { TEXT120_MAX, googlePlaceIdSchema, type GooglePlaceId } from "../../contracts/formats.js";
import type { GoogleCallKind } from "../../net/budget/guard.js";
import type { GoogleSku } from "../../net/clients/google-places.js";
import type { CityConfig } from "../../regions/city-config.js";
import { sanitizeText, wrapUntrusted } from "../../text/sanitize.js";

/** The bounds of a city (`CityConfig.bbox`). */
export type CityBounds = CityConfig["bbox"];

/** The text attribution that output with Google content must show (Google Maps attribution rules). */
export const GOOGLE_MAPS_ATTRIBUTION = "Google Maps";

/** The `source` attribute of wrapped Google text (ADR-003 §8 rule 3), as `backend:provider` like price offers. */
export const PLACES_TEXT_SOURCE = "google_places:places";

/**
 * The field mask of each call kind: the plan §4.6 SKU table plus `attributions` (Essentials IDs
 * Only, so no SKU change, M3-CEO-2 rule 3). Text Search names each field with the `places.`
 * prefix (Text Search docs). The keys are the budget guard call kinds.
 */
export const PLACES_MASKS = {
  /** `seedSearch` and `search`: Text Search, Pro. */
  text_search: [
    "places.id",
    "places.attributions",
    "places.displayName",
    "places.formattedAddress",
    "places.location",
    "places.types",
    "places.businessStatus",
    "places.googleMapsUri",
  ],
  /**
   * Top-10 details for a trend run: Place Details, Enterprise. The name, the location and the
   * Maps link come with the same call (M3-CEO-13 ruling 1): `rating` already sets the SKU.
   */
  details_rating: ["id", "attributions", "rating", "userRatingCount", "regularOpeningHours", "displayName", "location", "googleMapsUri"],
  /** `place_lookup` phone details (TIP-402): Place Details, Enterprise. */
  details_phone: ["id", "attributions", "displayName", "nationalPhoneNumber", "internationalPhoneNumber", "regularOpeningHours", "googleMapsUri"],
} as const satisfies Record<GoogleCallKind, readonly string[]>;

/** The SKU that each call kind bills (plan §4.6). A test checks it against `placesSku`. */
export const PLACES_SKUS = {
  text_search: "text_search_pro",
  details_rating: "place_details_enterprise",
  details_phone: "place_details_enterprise",
} as const satisfies Record<GoogleCallKind, GoogleSku>;

/** Business status values (Place reference, 2026-12-06). */
export const BUSINESS_STATUSES = ["OPERATIONAL", "CLOSED_TEMPORARILY", "CLOSED_PERMANENTLY", "FUTURE_OPENING"] as const;

/** One known business status. `BUSINESS_STATUS_UNSPECIFIED`, a missing value and an unknown value become null. */
export type BusinessStatus = (typeof BUSINESS_STATUSES)[number];

const latLngSchema = z.strictObject({
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
});

const localizedTextSchema = z.strictObject({
  text: z.string(),
  languageCode: z.string().optional(),
});

/** A data provider that must be shown with the result (Place reference `attributions`). */
const attributionSchema = z.strictObject({
  provider: z.string(),
  providerUri: z.string().optional(),
});

/** A Text Search response with the search mask. No `places` means no results. */
export const textSearchResponseSchema = z.strictObject({
  places: z.array(z.unknown()).optional(),
});

/** One Text Search row with the search mask. A row that fails is dropped, not the whole response. */
export const searchPlaceSchema = z.strictObject({
  id: googlePlaceIdSchema,
  attributions: z.array(attributionSchema).optional(),
  displayName: localizedTextSchema.optional(),
  formattedAddress: z.string().optional(),
  location: latLngSchema.optional(),
  types: z.array(z.string()).optional(),
  businessStatus: z.string().optional(),
  googleMapsUri: z.string().optional(),
});

// The JSON form of a protocol buffer can leave out a field whose value is 0, so day, hour and
// minute default to 0 (unverified for this API).
const pointSchema = z.strictObject({
  day: z.number().int().min(0).max(6).optional(),
  hour: z.number().int().min(0).max(23).optional(),
  minute: z.number().int().min(0).max(59).optional(),
  date: z.strictObject({ year: z.number().int(), month: z.number().int(), day: z.number().int() }).optional(),
  truncated: z.boolean().optional(),
});

const openingHoursSchema = z.strictObject({
  openNow: z.boolean().optional(),
  periods: z.array(z.strictObject({ open: pointSchema, close: pointSchema.optional() })).optional(),
  weekdayDescriptions: z.array(z.string()).optional(),
  secondaryHoursType: z.string().optional(),
  specialDays: z.array(z.unknown()).optional(),
  nextOpenTime: z.string().optional(),
  nextCloseTime: z.string().optional(),
});

/** A Place Details response with the rating mask. */
export const ratingDetailsSchema = z.strictObject({
  id: googlePlaceIdSchema,
  attributions: z.array(attributionSchema).optional(),
  rating: z.number().min(1).max(5).optional(),
  userRatingCount: z.number().int().min(0).optional(),
  regularOpeningHours: openingHoursSchema.optional(),
  displayName: localizedTextSchema.optional(),
  location: latLngSchema.optional(),
  googleMapsUri: z.string().optional(),
});

/** A Place Details response with the phone mask. */
export const phoneDetailsSchema = z.strictObject({
  id: googlePlaceIdSchema,
  attributions: z.array(attributionSchema).optional(),
  displayName: localizedTextSchema.optional(),
  nationalPhoneNumber: z.string().optional(),
  internationalPhoneNumber: z.string().optional(),
  regularOpeningHours: openingHoursSchema.optional(),
  googleMapsUri: z.string().optional(),
});

/** A point in the week: day 0 is Sunday. */
export interface WeekPoint {
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
}

/** Most weekday lines that opening hours keep (M3-CEO-2 rule 5). */
export const WEEKDAY_LINES_MAX = 7;

/** Regular opening hours. */
export interface OpeningHours {
  readonly open_now: boolean | null;
  readonly periods: readonly { readonly open: WeekPoint; readonly close: WeekPoint | null }[];
  /** At most {@link WEEKDAY_LINES_MAX} lines, each sanitized and wrapped as untrusted. */
  readonly weekday_descriptions: readonly string[];
}

/** One place of a Text Search, inside the city bounds. Text fields are sanitized and wrapped as untrusted. */
export interface PlaceSummary {
  /** The only field that a caller may store (plan §4.7). */
  readonly place_id: GooglePlaceId;
  readonly name: string | null;
  readonly address: string | null;
  /** The data providers to show next to "Google Maps", each wrapped as untrusted (M3-CEO-2 rule 3). */
  readonly attributions: readonly string[];
  /** May be cached for up to 30 days. Tipster does not cache it. */
  readonly location: { readonly latitude: number; readonly longitude: number };
  readonly types: readonly string[];
  readonly business_status: BusinessStatus | null;
  readonly google_maps_uri: string | null;
  /** True when a Google text of this place looks like an instruction or held a URL. */
  readonly text_flagged: boolean;
}

/** Counts of the Text Search rows that were dropped, per reason. */
export interface DroppedRows {
  /** The row failed its schema, or a row before it has the same place id. */
  invalid: number;
  /** `CLOSED_PERMANENTLY`. */
  closed_permanently: number;
  /** No `location`, so the bounds check cannot run. */
  no_location: number;
  /** The location is outside the city bounds. */
  out_of_bounds: number;
}

/** Cleaned text, and true when it looks like an instruction or held a URL. */
interface CleanText {
  readonly text: string | null;
  readonly flagged: boolean;
}

/** Wraps sanitized Google text for tool output (ADR-003 §8 rule 3). */
export function placeText(text: string): string {
  return wrapUntrusted(text, PLACES_TEXT_SOURCE);
}

/** The sanitized and wrapped text, or null when it is missing or empty after cleaning. */
function clean(value: string | undefined, limit: number): CleanText {
  if (value === undefined) {
    return { text: null, flagged: false };
  }
  const { text, flags } = sanitizeText(value, limit);
  return { text: text === "" ? null : placeText(text), flagged: flags.looks_like_instruction || flags.had_url };
}

/** Google name text, cut to 120 characters and wrapped. */
export function cleanName(value: { text: string } | undefined): CleanText {
  return clean(value?.text, TEXT120_MAX);
}

/** Google address text, cut to 200 characters and wrapped. */
export function cleanAddress(value: string | undefined): CleanText {
  return clean(value, 200);
}

/** The provider names of the attributions, cut to 120 characters, wrapped, each name once. */
export function attributionNames(values: readonly { provider: string }[] | undefined): { names: string[]; flagged: boolean } {
  const names: string[] = [];
  let flagged = false;
  for (const value of values ?? []) {
    const cleaned = clean(value.provider, TEXT120_MAX);
    flagged ||= cleaned.flagged;
    if (cleaned.text !== null && !names.includes(cleaned.text)) {
      names.push(cleaned.text);
    }
  }
  return { names, flagged };
}

/** A known business status, or null. */
export function businessStatus(value: string | undefined): BusinessStatus | null {
  return BUSINESS_STATUSES.find((status) => status === value) ?? null;
}

const PLACE_TYPE = /^[a-z0-9_]{1,64}$/;

/** The place types that have the documented form. Other values are dropped. */
export function placeTypes(values: readonly string[] | undefined): string[] {
  return (values ?? []).filter((value) => PLACE_TYPE.test(value));
}

/** Hosts of a Google Maps link (ADR-003 §8 rule 5). Only a link on these hosts gives its `cid`. */
const MAPS_HOSTS: ReadonlySet<string> = new Set(["maps.google.com", "www.google.com", "google.com"]);

/** A Google Maps customer id (`cid`): 1 to 20 digits. */
const MAPS_CID = /^[0-9]{1,20}$/;

/**
 * A Google Maps link rebuilt from ids only (TIP-402, M4-CEO-1 item 16, red team RT-1). No path,
 * query or fragment text of the provider link stays, because a path can hold a place name.
 *
 * - `https://maps.google.com/?cid=<cid>` when `raw` is an https link on a Google Maps host with
 *   exactly one `cid` of 1 to 20 digits.
 * - Else `https://www.google.com/maps/search/?api=1&query=Google%20Maps&query_place_id=<placeId>`
 *   (the Maps URLs form for a place id).
 */
export function mapsLink(raw: string | undefined, placeId: GooglePlaceId): string {
  const url = raw === undefined ? null : URL.parse(raw);
  // Two cid values join with a comma, so they fail the pattern.
  const cid = url?.protocol === "https:" && MAPS_HOSTS.has(url.host) ? url.searchParams.getAll("cid").join(",") : "";
  if (MAPS_CID.test(cid)) {
    return `https://maps.google.com/?cid=${cid}`;
  }
  return `https://www.google.com/maps/search/?api=1&query=Google%20Maps&query_place_id=${encodeURIComponent(placeId)}`;
}

const INTERNATIONAL_PHONE = /^\+[0-9][0-9 ()-]{3,30}$/;
const NATIONAL_PHONE = /^[0-9(][0-9 ()-]{3,30}$/;

/** Fewest digits in a phone number (M3-CEO-2 rule 5). */
export const PHONE_DIGITS_MIN = 7;

/**
 * A Google phone number with the documented characters only and at least
 * {@link PHONE_DIGITS_MIN} digits, or null (plan §9 T8: Google data only).
 */
export function phoneNumber(value: string | undefined, international: boolean): string | null {
  const text = value?.trim();
  if (text === undefined || text.replace(/[^0-9]/g, "").length < PHONE_DIGITS_MIN) {
    return null;
  }
  return (international ? INTERNATIONAL_PHONE : NATIONAL_PHONE).test(text) ? text : null;
}

type Point = z.infer<typeof pointSchema>;

function weekPoint(point: Point): WeekPoint {
  return { day: point.day ?? 0, hour: point.hour ?? 0, minute: point.minute ?? 0 };
}

/** The opening hours, with at most 7 wrapped weekday lines. Null when Google sent none. */
export function openingHours(value: z.infer<typeof openingHoursSchema> | undefined): { hours: OpeningHours | null; flagged: boolean } {
  if (value === undefined) {
    return { hours: null, flagged: false };
  }
  let flagged = false;
  const descriptions: string[] = [];
  for (const line of value.weekdayDescriptions ?? []) {
    const cleaned = clean(line, 200);
    flagged ||= cleaned.flagged;
    if (cleaned.text !== null && descriptions.length < WEEKDAY_LINES_MAX) {
      descriptions.push(cleaned.text);
    }
  }
  const periods = (value.periods ?? []).map((period) => ({
    open: weekPoint(period.open),
    close: period.close === undefined ? null : weekPoint(period.close),
  }));
  return { hours: { open_now: value.openNow ?? null, periods, weekday_descriptions: descriptions }, flagged };
}

/** True when `location` is inside the box, edges included. */
export function inBounds(location: { latitude: number; longitude: number }, box: CityBounds): boolean {
  return location.latitude >= box.south && location.latitude <= box.north && location.longitude >= box.west && location.longitude <= box.east;
}

/**
 * Maps the Text Search rows to the places inside `box`. Rows keep Google's order. A row is
 * dropped when it fails its schema, is `CLOSED_PERMANENTLY`, has no location, or is outside the
 * box. The first row of a place id wins. A later row with that id counts as invalid.
 */
export function mapSearchRows(rows: readonly unknown[], box: CityBounds): { places: PlaceSummary[]; dropped: DroppedRows } {
  const dropped: DroppedRows = { invalid: 0, closed_permanently: 0, no_location: 0, out_of_bounds: 0 };
  const places: PlaceSummary[] = [];
  const seen = new Set<string>();
  for (const raw of rows) {
    const parsed = searchPlaceSchema.safeParse(raw);
    if (!parsed.success || seen.has(parsed.data.id)) {
      dropped.invalid += 1;
      continue;
    }
    const row = parsed.data;
    const status = businessStatus(row.businessStatus);
    if (status === "CLOSED_PERMANENTLY") {
      dropped.closed_permanently += 1;
      continue;
    }
    if (row.location === undefined) {
      dropped.no_location += 1;
      continue;
    }
    if (!inBounds(row.location, box)) {
      dropped.out_of_bounds += 1;
      continue;
    }
    seen.add(row.id);
    const name = cleanName(row.displayName);
    const address = cleanAddress(row.formattedAddress);
    const attributions = attributionNames(row.attributions);
    places.push({
      place_id: row.id,
      name: name.text,
      address: address.text,
      attributions: attributions.names,
      location: row.location,
      types: placeTypes(row.types),
      business_status: status,
      google_maps_uri: mapsLink(row.googleMapsUri, row.id),
      text_flagged: name.flagged || address.flagged || attributions.flagged,
    });
  }
  return { places, dropped };
}
