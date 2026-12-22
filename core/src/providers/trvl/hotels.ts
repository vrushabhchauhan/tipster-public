// Stay prices through trvl, the last stay fallback (TIP-211, ADR-003 §2, §3, §8 and §11).
// Off by default: the source runs only when the `trvl_enabled` setting is on, the live gate is
// open, and the TIP-218 chain reaches it (tier `opt_in`, after the SerpApi tier failed).
//
// Facts from trvl's public docs (docs/notes/tip-211.md, read on 2026-12-04):
// - Command: `trvl hotels "LOCATION" --checkin DATE --checkout DATE --format json`, with
//   `--guests`, `--children`, `--currency`, `--sort`, `--property-type` and `--enrich-rooms`
//   (docs/CLI.md, cmd/trvl/hotels.go, capabilities/trvl_search_hotels.yaml).
// - Output: `{success, count, hotels[], error}`. A row has `name`, `hotel_id`, `price`,
//   `currency`, `property_type`, `price_basis` and `booking_url`.
// - `search_hotels` lists nightly prices, and these are lead-in prices until verified
//   (docs/MCP-TOOLS-REFERENCE.md). So every offer has basis "unknown" and `PRICE_FROM`.
//   Whether the CLI gives the same nightly figure is (unverified).
//
// Tipster asks for headline prices only (`--enrich-rooms=false`): room-level lookups make more
// provider calls and do not prove a party total either. trvl has no option for rooms, so a
// query for more than 1 room cannot be served.
import { z } from "zod";
import { majorToMinor, offerId, toLocalTimestamp, type Offer, type OfferWarning, type StayOffer, type Url } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { invalidInput } from "../../prices/fetch-flow.js";
import { freshnessOf } from "../../prices/freshness.js";
import { nightsBetween, stayQuerySchema, type Cost, type PriceSource, type SourceContext, type SourceResult, type StayQuery } from "../../prices/source.js";
import { DEFAULT_REGION_ID, cityById, regionLocale, type RegionLocale } from "../../regions/index.js";
import type { CityConfig } from "../../regions/city-config.js";
import { isTrvlEnabled } from "../../settings.js";
import { sanitizeTitle } from "../../text/sanitize.js";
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
export const TRVL_HOTELS_SOURCE_ID = "trvl:hotels" as const;

/** The provider id of a trvl stay offer (ADR-003 §3 `source.provider`). */
export const TRVL_HOTELS_PROVIDER = "hotels";

/** The path of a Google Hotels `booking_url`: `/travel/hotels` or `/travel/hotels/{location}`. */
const HOTELS_PATH = /^\/travel\/hotels(?:\/[^/]+)?$/;

type PropertyType = StayOffer["details"]["property_type"];
type StayType = NonNullable<StayQuery["stay_type"]>;

/**
 * Tipster's property type of each trvl `property_type` value (docs/MCP-TOOLS-REFERENCE.md and
 * internal/models/hotel.go: hotel, hostel, apartment, vacation_rental, resort, bnb, villa).
 */
const PROPERTY_TYPE_OF: ReadonlyMap<string, PropertyType> = new Map([
  ["hotel", "hotel"],
  ["hostel", "hostel"],
  ["apartment", "apartment"],
  ["vacation_rental", "apartment"],
  ["bnb", "guesthouse"],
  ["guesthouse", "guesthouse"],
  ["resort", "other"],
  ["villa", "other"],
]);

/** One hotel row. A row that fails this schema is dropped and counted (ADR-003 §3). */
const hotelRowSchema = z.object({
  name: z.string().max(2_000),
  hotel_id: z.string().max(500).optional(),
  price: z.number(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  property_type: z.string().max(40).optional(),
  price_basis: z.string().max(40).optional(),
  booking_url: z.string().max(2_048).optional(),
});

/**
 * The top-level shape of `trvl hotels --format json`. `hotels` is null when trvl found no hotel
 * (a Go nil list). A result that fails this shape is `SCHEMA_DRIFT`.
 */
export const trvlHotelsResultSchema = z.object({
  success: z.boolean(),
  hotels: z.array(z.unknown()).max(TRVL_ROWS_MAX).nullable(),
});

/** The query after checks, with the region values. */
interface Plan {
  readonly locale: Readonly<RegionLocale>;
  readonly city: CityConfig;
  readonly checkIn: string;
  readonly checkOut: string;
  readonly nights: number;
  readonly adults: number;
  readonly children: number;
  readonly rooms: number;
  readonly stayType: StayType;
  readonly currency: string;
}

/**
 * Checks the query and resolves the region values.
 *
 * @throws ClientError `INVALID_INPUT` for a bad query, an unknown region or an unknown city.
 */
function planOf(input: StayQuery): Plan {
  const parsed = stayQuerySchema.safeParse(input);
  if (!parsed.success) {
    throw invalidInput(TRVL_HOTELS_SOURCE_ID);
  }
  const query = parsed.data;
  const regionId = query.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(regionId);
  const city = cityById(query.destination, regionId);
  if (locale === undefined || city === undefined) {
    throw invalidInput(TRVL_HOTELS_SOURCE_ID);
  }
  return {
    locale,
    city,
    checkIn: query.date_from,
    checkOut: query.date_to,
    nights: nightsBetween(query.date_from, query.date_to),
    adults: query.adults,
    children: (query.children_ages ?? []).length,
    rooms: query.rooms ?? 1,
    stayType: query.stay_type ?? "any",
    currency: query.currency ?? locale.currency,
  };
}

/**
 * The fixed argument list of one search. The location is the city's `stay_query`, a Tipster
 * value from the region table, never tool input. Every other value is checked.
 */
function hotelArgs(plan: Plan): string[] {
  const args = [
    "hotels",
    plan.city.stay_query,
    "--checkin",
    plan.checkIn,
    "--checkout",
    plan.checkOut,
    "--guests",
    String(plan.adults + plan.children),
    "--currency",
    plan.currency,
    "--sort",
    "cheapest",
    "--enrich-rooms=false",
    "--format",
    "json",
  ];
  if (plan.children > 0) {
    args.push("--children", String(plan.children));
  }
  if (plan.stayType !== "any") {
    args.push("--property-type", plan.stayType);
  }
  return args;
}

/**
 * The link of every offer (ADR-003 §8 rule 5): the Google Hotels search page for the city,
 * rebuilt from Tipster's own `stay_query`. It carries no dates (`LINK_NO_DATES`), because the
 * dated form is (unverified), as for SerpApi (M2-CEO-11 item 4).
 */
export function hotelLink(city: CityConfig): Url {
  return `${GOOGLE_ORIGIN}/travel/hotels?q=${encodeURIComponent(city.stay_query)}`;
}

/**
 * The property type of a row and whether it fits the search. A row of a known other type is
 * dropped from a typed search. A row with no known type gets the asked type and
 * `STAY_TYPE_UNVERIFIED` (M2-CEO-10).
 */
function typeOf(raw: string | undefined, wanted: StayType): { type: PropertyType; fits: boolean; unverified: boolean } {
  const known = raw === undefined ? undefined : PROPERTY_TYPE_OF.get(raw.toLowerCase());
  if (wanted === "any") {
    return { type: known ?? "other", fits: true, unverified: false };
  }
  if (known === undefined) {
    return { type: wanted, fits: true, unverified: true };
  }
  return { type: known, fits: known === wanted, unverified: false };
}

/** Maps the rows of one trvl result to offers (ADR-003 §3 and §11). */
function mapRows(rows: readonly unknown[], plan: Plan, fetchedAt: string, now: Date): Mapped<StayOffer> {
  return collect<StayOffer>(rows, mapRow);

  function mapRow(raw: unknown): Offer | undefined {
    const parsed = hotelRowSchema.safeParse(raw);
    if (!parsed.success) {
      return undefined;
    }
    const row = parsed.data;
    const amountMinor = majorToMinor(row.price);
    const type = typeOf(row.property_type, plan.stayType);
    // A row in another currency, with no valid price, a monthly rent, a link that is not Google
    // Hotels, or a known other type is dropped (ADR-003 §3, M2-CEO-10).
    if (amountMinor === null || row.currency !== plan.currency || row.price_basis === "monthly" || !isGoogleLink(row.booking_url, HOTELS_PATH) || !type.fits) {
      return undefined;
    }
    const fallback = `Stay in ${plan.city.name}`;
    const named = sanitizeTitle(row.name, fallback);
    const warnings: OfferWarning[] = ["PRICE_BASIS_UNKNOWN", "PRICE_FROM", "TAX_UNVERIFIED", "LINK_NO_DATES"];
    if (type.unverified) {
      warnings.push("STAY_TYPE_UNVERIFIED");
    }
    const candidate: Offer = {
      offer_id: offerId([TRVL_HOTELS_SOURCE_ID, row.hotel_id ?? named.title, plan.checkIn, plan.checkOut, String(plan.adults), String(plan.children)]),
      kind: "stay",
      title: named.title,
      price: { amount_minor: amountMinor, currency: plan.currency, basis: "unknown", tax_included: true, raw_amount: row.price },
      source: { backend: "trvl", provider: TRVL_HOTELS_PROVIDER, label: TRVL_LABEL },
      fetched_at: fetchedAt,
      fetched_at_local: toLocalTimestamp(fetchedAt, plan.locale.timeZone),
      provider_time: null,
      freshness: freshnessOf(fetchedAt, now),
      link: hotelLink(plan.city),
      link_kind: "search",
      logged_by_user: false,
      details: {
        check_in: plan.checkIn,
        check_out: plan.checkOut,
        nights: plan.nights,
        adults: plan.adults,
        rooms: plan.rooms,
        property_type: type.type,
        free_cancellation: null,
        free_cancel_until: null,
        // trvl's `rating` is a Google guest rating, never the provider's own score (ADR-003 §3).
        review_score: null,
      },
      warnings,
      text_flags: textFlagsOf(named.flags),
    };
    return candidate;
  }
}

/**
 * Builds a trvl stay source. `deps` gives the process runner and the time limit. The default
 * starts the real binary. Tests give a runner that starts no process.
 */
export function createTrvlHotelsSource(deps: TrvlDeps = DEFAULT_TRVL_DEPS): PriceSource<StayQuery> {
  return {
    id: TRVL_HOTELS_SOURCE_ID,
    kind: "stay",
    backend: "trvl",
    label: TRVL_LABEL,

    /** True only when the `trvl_enabled` setting is exactly "true". */
    configured(env: Env): boolean {
      return isTrvlEnabled(env);
    },

    estimate(): Cost {
      return NO_COST;
    },

    async search(query: StayQuery, ctx: SourceContext): Promise<SourceResult> {
      const plan = planOf(query);
      if (plan.rooms > 1) {
        // trvl hotels has no option for rooms (docs/CLI.md). The chain goes on (M2-CEO-10).
        return cannotServe(TRVL_HOTELS_SOURCE_ID);
      }
      const output = await runTrvl(TRVL_HOTELS_SOURCE_ID, hotelArgs(plan), ctx.env, deps);
      const parsed = trvlHotelsResultSchema.safeParse(output);
      if (!parsed.success) {
        throw new TrvlError("BAD_OUTPUT", TRVL_HOTELS_SOURCE_ID);
      }
      if (!parsed.data.success) {
        throw new TrvlError("PROVIDER_FAILED", TRVL_HOTELS_SOURCE_ID);
      }
      const now = ctx.now();
      return resultOf([mapRows(parsed.data.hotels ?? [], plan, now.toISOString(), now)], []);
    },
  };
}

/** The trvl stay source of region `in` (ADR-003 §2, tier `opt_in`). */
export const trvlHotelsSource: PriceSource<StayQuery> = createTrvlHotelsSource();
