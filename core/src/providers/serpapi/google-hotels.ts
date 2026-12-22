// Google Hotels price source through SerpApi, the stay fallback (TIP-213, ADR-003 §2 to §8 and
// §11). Facts from the public docs page https://serpapi.com/google-hotels-api (read on
// 2026-12-03, docs/notes/tip-213.md):
// - Parameters `q`, `check_in_date`, `check_out_date`, `adults`, `children`, `children_ages`
//   (1 to 17, under 1 counts as 1), `currency`, `gl`, `hl`, `sort_by` (3 = lowest price).
// - Rows are in `properties[]`: `type` ("hotel", "vacation rental"), `name`, `sponsored`,
//   `property_token`, and `total_rate` for the whole stay with `extracted_lowest`,
//   `extracted_before_taxes_fees` and `extracted_after_taxes_fees`.
// - A property `link` is the property's own website, on any host, so it is never used. The
//   Google page of the search is `search_metadata.google_hotels_url`. In the current docs
//   example it is Google's `batchexecute` data endpoint with `source-path=/travel/search`.
//
// One search per query. The offer link is the Google Hotels search page, rebuilt from the
// checked `google_hotels_url` with Tipster's own `q`.
import { z } from "zod";
import {
  majorToMinor,
  perNightMinor,
  offerId,
  offerSchema,
  toLocalTimestamp,
  type Offer,
  type OfferWarning,
  type StayOffer,
  type Url,
} from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { serpApiConfigured, type SerpApiResult } from "../../net/clients/serpapi.js";
import {
  nightsBetween,
  stayQuerySchema,
  type Cost,
  type PriceSource,
  type STAY_TYPES,
  type SourceContext,
  type SourceResult,
  type StayQuery,
} from "../../prices/source.js";
import { DEFAULT_REGION_ID, cityById, regionLocale, type RegionLocale } from "../../regions/index.js";
import { sanitizeTitle } from "../../text/sanitize.js";
import {
  fetchSearch,
  invalidInput,
  newSpend,
  metadataSchema,
  rebuildGoogleLink,
  requireConfigured,
  resultOf,
  textFlagsOf,
  timeFieldsOf,
  timeWarnings,
  type Fetched,
  type LinkRule,
  type TimeFields,
} from "./common.js";

/** The SerpApi engine. */
export const HOTELS_ENGINE = "google_hotels";

/** The source id (ADR-003 §2). */
export const SERP_HOTELS_SOURCE_ID = "serpapi:google_hotels" as const;

/** The label that the user sees (ADR-003 §3 `source.label`). */
export const SERP_HOTELS_LABEL = "Google Hotels via SerpApi";

/** Most rows of `properties`. A longer list is `SCHEMA_DRIFT`. */
export const PROPERTY_ROWS_MAX = 200;

/** One stay type of the query. */
type StayType = (typeof STAY_TYPES)[number];

/** SerpApi `sort_by` value for the lowest price first. */
const SORT_LOWEST_PRICE = 3;

/** SerpApi takes child ages from 1 to 17. A child under 1 counts as 1 (docs). */
const MIN_CHILD_AGE = 1;

/** The search text in front of `CityConfig.stay_query` for each stay type (ADR-003 §11). */
const STAY_TYPE_TEXT: Readonly<Record<StayType, string>> = {
  any: "",
  hostel: "hostels in ",
  hotel: "hotels in ",
  apartment: "apartments in ",
};

/**
 * The link rule (ADR-003 §8 rule 5, M2-CEO-9 H1): the Google Hotels search page
 * (`/travel/search`, or `/travel/hotels`), also when `google_hotels_url` is the `batchexecute`
 * data endpoint whose `source-path` names that page. The link keys are the keys that the recorded
 * links have (M2-CEO-20 rule 7): `q`, `hl` and `gl`. Only `hl` and `gl` are kept from the provider
 * URL. Tipster adds its own `q`. Every other key, for example `curr` or `utm_source`, is dropped.
 */
export const SERP_HOTEL_LINK: LinkRule = Object.freeze({
  paths: /^\/travel\/(?:search|hotels)$/,
  dataPath: /^\/_\/TravelFrontendUi\/data\/batchexecute$/,
  params: Object.freeze({
    hl: /^[A-Za-z]{2}(?:-[A-Za-z]{2})?$/,
    gl: /^[A-Za-z]{2}$/,
  }),
});

const amount = z.number().optional();

/** The three amounts of `total_rate` and of `rate_per_night` that the mapping reads. */
const rateSchema = z
  .object({
    extracted_lowest: amount,
    extracted_before_taxes_fees: amount,
    extracted_after_taxes_fees: amount,
  })
  .optional();

/**
 * How far nights × the per-night amount may be from the total, per night, in minor units: half a
 * major unit, because the docs show per-night amounts rounded to whole units ($68 × 5 = $340
 * against a $339 total in the Google Hotels example).
 */
export const PER_NIGHT_TOLERANCE_MINOR = 50;

/** One property row as the docs show it. Fields that the mapping does not read are dropped (M2-CEO-9 M4). */
const propertyRowSchema = z.object({
  type: z.string().max(80).optional(),
  name: z.string().max(2_000),
  sponsored: z.boolean().optional(),
  /** Used only inside `offer_id`. Never output. */
  property_token: z.string().min(1).max(512).optional(),
  total_rate: rateSchema,
  rate_per_night: rateSchema,
});

type PropertyRow = z.infer<typeof propertyRowSchema>;

/**
 * The stored response: the metadata and the property rows. A response without rows is
 * `SCHEMA_DRIFT`, unless the client flagged it as a valid empty search (`empty: true`,
 * M2-CEO-11 item 1).
 */
export const serpHotelsResponseSchema = z.union([
  z.object({ meta: metadataSchema, properties: z.array(z.unknown()).max(PROPERTY_ROWS_MAX) }),
  z.object({ meta: metadataSchema, empty: z.literal(true) }),
]);

/** A response with rows. A provider field named `empty` is dropped, so it cannot pass as an empty search. */
const rowsResponseSchema = z.object({ meta: metadataSchema, properties: z.array(z.unknown()).max(PROPERTY_ROWS_MAX) });

/** A stored `google_hotels` response. */
export type SerpHotelsResponse = z.infer<typeof serpHotelsResponseSchema>;

/** Strips a client result to the stored shape, or undefined when the top-level shape fails. */
export function stripHotelsResult(result: Pick<SerpApiResult, "data" | "metadata" | "empty">): SerpHotelsResponse | undefined {
  if (result.empty) {
    return { meta: result.metadata, empty: true };
  }
  const parsed = rowsResponseSchema.safeParse({ ...result.data, meta: result.metadata });
  if (!parsed.success) {
    return undefined;
  }
  return {
    meta: parsed.data.meta,
    // A row that fails its schema becomes null, so a cache hit counts it in `skipped` again.
    properties: parsed.data.properties.map((row) => {
      const checked = propertyRowSchema.safeParse(row);
      return checked.success ? checked.data : null;
    }),
  };
}

/** The query after checks, with the region values. */
interface Plan {
  readonly regionId: string;
  readonly locale: Readonly<RegionLocale>;
  readonly cityName: string;
  readonly q: string;
  readonly checkIn: string;
  readonly checkOut: string;
  readonly nights: number;
  readonly adults: number;
  readonly rooms: number;
  readonly stayType: StayType;
  readonly currency: string;
  /** Guests in all. */
  readonly party: number;
  readonly params: Readonly<Record<string, string | number>>;
}

/**
 * Checks the query and resolves the region values.
 *
 * @throws ClientError `INVALID_INPUT` for a bad query, an unknown region or an unknown city.
 */
function planOf(input: StayQuery): Plan {
  const parsed = stayQuerySchema.safeParse(input);
  if (!parsed.success) {
    throw invalidInput(SERP_HOTELS_SOURCE_ID);
  }
  const query = parsed.data;
  const regionId = query.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(regionId);
  const city = cityById(query.destination, regionId);
  if (locale === undefined || city === undefined) {
    throw invalidInput(SERP_HOTELS_SOURCE_ID);
  }
  const stayType = query.stay_type ?? "any";
  const ages = query.children_ages ?? [];
  const currency = query.currency ?? locale.currency;
  const q = `${STAY_TYPE_TEXT[stayType]}${city.stay_query}`;
  const params: Record<string, string | number> = {
    q,
    check_in_date: query.date_from,
    check_out_date: query.date_to,
    adults: query.adults,
    children: ages.length,
    currency,
    gl: locale.marketCountry.toLowerCase(),
    hl: locale.language,
    sort_by: SORT_LOWEST_PRICE,
  };
  if (ages.length > 0) {
    params.children_ages = ages.map((age) => Math.max(MIN_CHILD_AGE, age)).join(",");
  }
  return {
    regionId,
    locale,
    cityName: city.name,
    q,
    checkIn: query.date_from,
    checkOut: query.date_to,
    nights: nightsBetween(query.date_from, query.date_to),
    adults: query.adults,
    rooms: query.rooms ?? 1,
    stayType,
    currency,
    party: query.adults + ages.length,
    params,
  };
}

/**
 * The price of a row (ADR-003 §3, TIP-213 decision): the stated total with taxes and fees; else
 * `extracted_lowest` when it is above the before-tax total or no before-tax total is given,
 * assumed with taxes (`TAX_UNVERIFIED`); else the before-tax total (`TAX_EXCLUDED`).
 */
function priceOf(rate: PropertyRow["total_rate"]): { amount: number; field: RateField; taxIncluded: boolean; warnings: OfferWarning[] } | undefined {
  const { extracted_after_taxes_fees: after, extracted_lowest: lowest, extracted_before_taxes_fees: before } = rate ?? {};
  if (after !== undefined) {
    return { amount: after, field: "extracted_after_taxes_fees", taxIncluded: true, warnings: [] };
  }
  if (lowest !== undefined && (before === undefined || lowest > before)) {
    return { amount: lowest, field: "extracted_lowest", taxIncluded: true, warnings: ["TAX_UNVERIFIED"] };
  }
  return before === undefined ? undefined : { amount: before, field: "extracted_before_taxes_fees", taxIncluded: false, warnings: ["TAX_EXCLUDED"] };
}

/** One amount field of a rate. */
type RateField = keyof NonNullable<PropertyRow["total_rate"]>;

/**
 * True when the row's per-night amount of the same field, times the nights, equals the total
 * within {@link PER_NIGHT_TOLERANCE_MINOR} per night (M2-CEO-10, M2-CEO-11 item 2).
 */
function perNightMatches(row: PropertyRow, field: RateField, totalMinor: number, nights: number): boolean {
  const perNight = row.rate_per_night?.[field];
  const perNightMinor = perNight === undefined ? null : majorToMinor(perNight);
  return perNightMinor !== null && Math.abs(perNightMinor * nights - totalMinor) <= PER_NIGHT_TOLERANCE_MINOR * nights;
}

/**
 * The property type of a row: "hostel" when the type or the name says so, "hotel" for the type
 * "hotel", else "other" (a "vacation rental" can be a villa, a flat or a house).
 */
function propertyTypeOf(row: PropertyRow): StayOffer["details"]["property_type"] {
  const type = (row.type ?? "").toLowerCase();
  if (type.includes("hostel") || /\bhostel\b/iu.test(row.name)) {
    return "hostel";
  }
  if (type === "hotel") {
    return "hotel";
  }
  return "other";
}

/** Maps the rows of one response to offers (ADR-003 §3 and §11). */
function mapResponse(fetched: Fetched<SerpHotelsResponse>, plan: Plan, now: Date): { offers: StayOffer[]; skipped: number } {
  const { data } = fetched;
  const link = data.meta.google_url === null ? null : rebuildGoogleLink(data.meta.google_url, SERP_HOTEL_LINK, { q: plan.q });
  const time = timeFieldsOf(data.meta.processed_at, fetched.fetchedAt, now);
  const fetchedLocal = toLocalTimestamp(fetched.fetchedAt, plan.locale.timeZone);
  const offers: StayOffer[] = [];
  let skipped = 0;
  for (const raw of "properties" in data ? data.properties : []) {
    const offer = link === null ? undefined : mapRow(raw, link, time);
    if (offer === undefined) {
      skipped += 1;
    } else {
      offers.push(offer);
    }
  }
  return { offers, skipped };

  function mapRow(raw: unknown, url: Url, times: TimeFields): StayOffer | undefined {
    const parsed = propertyRowSchema.safeParse(raw);
    if (!parsed.success) {
      return undefined;
    }
    const row = parsed.data;
    const price = priceOf(row.total_rate);
    const amountMinor = price === undefined ? null : majorToMinor(price.amount);
    if (price === undefined || amountMinor === null) {
      return undefined;
    }
    const propertyType = propertyTypeOf(row);
    // The sanitized property name (ADR-003 §8 rule 4). A name that looks like an instruction or
    // holds a URL gives a structured title, and its flags are kept (§8 rule 2).
    const fallback = `Stay in ${plan.cityName}, ${plan.checkIn}`;
    const named = sanitizeTitle(row.name, fallback);
    const title = named.flags.had_url ? sanitizeTitle(fallback).title : named.title;
    // A hostel price can be per bed or per room, and the party and room rules are unverified:
    // only one guest in one room in a property that is not a hostel, with a total that matches
    // the per-night amount times the nights, gets `party_total` (M2-CEO-10, M2-CEO-11 item 2).
    const partyTotal =
      plan.party === 1 &&
      plan.rooms === 1 &&
      propertyType !== "hostel" &&
      plan.stayType !== "hostel" &&
      perNightMatches(row, price.field, amountMinor, plan.nights);
    const warnings: OfferWarning[] = [...price.warnings];
    if (!partyTotal) {
      warnings.push("PRICE_BASIS_UNKNOWN");
    }
    // A typed search keeps a row of another type with a warning: SerpApi's types ("hotel",
    // "vacation rental") are too coarse to drop a row (a hostel can be typed "hotel").
    if (plan.stayType !== "any" && propertyType !== plan.stayType) {
      warnings.push("STAY_TYPE_UNVERIFIED");
    }
    if (row.sponsored === true) {
      warnings.push("SPONSORED");
    }
    // The link opens a search without the dates or the guests: the Google URL form for them is
    // unverified (M2-CEO-11 item 3). Rows state no currency (item 6).
    warnings.push("LINK_NO_DATES", "CURRENCY_ASSUMED", ...timeWarnings(times));
    const candidate: Offer = {
      offer_id: offerId([SERP_HOTELS_SOURCE_ID, plan.checkIn, plan.checkOut, row.property_token ?? "", row.name]),
      kind: "stay",
      title,
      price: { amount_minor: amountMinor, currency: plan.currency, basis: partyTotal ? "party_total" : "unknown", tax_included: price.taxIncluded, raw_amount: price.amount },
      source: { backend: "serpapi", provider: HOTELS_ENGINE, label: SERP_HOTELS_LABEL },
      fetched_at: times.fetchedAt,
      fetched_at_local: fetchedLocal,
      provider_time: times.providerTime,
      freshness: times.freshness,
      link: url,
      link_kind: "search",
      logged_by_user: false,
      details: {
        check_in: plan.checkIn,
        check_out: plan.checkOut,
        nights: plan.nights,
        adults: plan.adults,
        rooms: plan.rooms,
        property_type: propertyType,
        // The docs give cancellation per booking site, with a date without a year: not used.
        free_cancellation: null,
        free_cancel_until: null,
        // `overall_rating` is a Google rating, never a review score (ADR-003 §3).
        review_score: null,
        // The offer price for one night (TIP-205 contract).
        per_night_minor: perNightMinor(amountMinor, plan.nights),
      },
      warnings,
      text_flags: textFlagsOf(named.flags),
    };
    // The last check: an offer that fails the contract is dropped, never guessed.
    const checked = offerSchema.safeParse(candidate);
    if (!checked.success || offers.some((offer) => offer.offer_id === candidate.offer_id)) {
      return undefined;
    }
    return checked.data as StayOffer;
  }
}

/** The Google Hotels price source through SerpApi (ADR-003 §2, region `in` stay fallback). */
export const serpGoogleHotelsSource: PriceSource<StayQuery> = {
  id: SERP_HOTELS_SOURCE_ID,
  kind: "stay",
  backend: "serpapi",
  label: SERP_HOTELS_LABEL,

  configured(env: Env): boolean {
    return serpApiConfigured(env);
  },

  estimate(): Cost {
    return { firecrawl_credits: 0, serpapi_searches: 1 };
  },

  async search(query: StayQuery, ctx: SourceContext): Promise<SourceResult> {
    const plan = planOf(query);
    requireConfigured(ctx.env, SERP_HOTELS_SOURCE_ID);
    const spend = newSpend();
    const fetched = await fetchSearch(
      {
        source: SERP_HOTELS_SOURCE_ID,
        engine: HOTELS_ENGINE,
        params: plan.params,
        regionId: plan.regionId,
        schema: serpHotelsResponseSchema,
        strip: stripHotelsResult,
      },
      ctx,
      spend,
    );
    return resultOf([fetched], [mapResponse(fetched, plan, ctx.now())], [], spend);
  },
};
