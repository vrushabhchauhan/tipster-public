// Booking.com stay price source through Firecrawl Alexandria (TIP-205, ADR-003 §2 to §8 and §11).
//
// Catalog: provider `booking-com`, capability `hotels/search` (free catalog search,
// docs/notes/tip-205.md). One call per search, with the destination id of the city
// (`CityConfig.booking_dest`). A city without one gives a `NOT_FOUND` result with no call: the
// source never guesses an id and does not send a free-text `query` (TIP-209 fills the ids).
//
// The flow is the flights flow (TIP-204, `stays.ts`): cache (15 min, kind `firecrawl_stay`),
// budget guard with `beforeRetry`, strict response schema (`SCHEMA_DRIFT`), row checks with
// `skipped`, amounts in minor units, `fetched_at` from `observed_at_ms`, sanitized names and
// rebuilt links (M2-CEO-9). Rulings M2-CEO-10 (code review and Red Team of PR #34) are applied.
import { z } from "zod";
import { majorToMinor } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { firecrawlConfigured } from "../../net/clients/firecrawl.js";
import type { Cost, PriceSource, SourceContext, SourceResult, StayQuery } from "../../prices/source.js";
import {
  LINK_RAW_MAX,
  NAME_RAW_MAX,
  STAY_RESULT_LIMIT,
  STAY_ROWS_RAW_MAX,
  echoesAll,
  echoesQuery,
  fetchStay,
  mapStayRows,
  rebuildLink,
  sourceNotAvailable,
  stayCredits,
  stayPlanOf,
  stayPlanOrUndefined,
  stayResultOf,
  type LinkRule,
  type PropertyType,
  newSpend,
  type StayPlan,
  type StayRow,
  type StaySource,
} from "./stays.js";

/** The catalog provider. */
export const BOOKING_PROVIDER = "booking-com";

/** The catalog capability. */
export const BOOKING_SEARCH = "hotels/search";

/** The source id (ADR-003 §2). */
export const BOOKING_SOURCE_ID = "firecrawl:booking-com" as const;

/** The label that the user sees. */
export const BOOKING_LABEL = "Booking.com";

/**
 * Booking.com `accommodation_type_id` values and their property types. 201 and 204 are in the
 * catalog example, but their meaning is (unverified). 203 (hostel) is the ADR-003 §11 hostel
 * token, and 216 (guest house) is the Booking.com filter id: both are (unverified) until
 * TIP-209. Every other id is `other`.
 */
export const BOOKING_PROPERTY_TYPES: ReadonlyMap<number, PropertyType> = new Map<number, PropertyType>([
  [201, "apartment"],
  [203, "hostel"],
  [204, "hotel"],
  [216, "guesthouse"],
]);

/** The property types whose recommended units can show a party total (M2-CEO-10 L2): ids 204 and 201. */
const UNIT_RULE_TYPES: ReadonlySet<PropertyType> = new Set<PropertyType>(["hotel", "apartment"]);

/** The `filters` token of each stay type (ADR-003 §11: `ht_id`). `any` sends no filter. */
export const BOOKING_STAY_FILTERS: ReadonlyMap<string, string> = new Map([
  ["hostel", "ht_id=203"],
  ["hotel", "ht_id=204"],
  ["apartment", "ht_id=201"],
]);

/**
 * The rules of a Booking.com property link (ADR-003 §8 rule 5, M2-CEO-9 H1): `www.booking.com`,
 * the path `/hotel/<country>/<page>.html` (with an optional language part, as in
 * `<page>.en-gb.html`), and only `selected_currency` and `lang` from the provider, with strict
 * values. The dated keys come from the plan only ({@link bookingPlanKeys}, M2-CEO-10 M1). The
 * catalog example links have no query. Which keys Booking.com reads is (unverified).
 */
export const BOOKING_LINK_RULE: LinkRule = Object.freeze({
  host: "www.booking.com",
  path: /^\/hotel\/[a-z]{2}\/[a-z0-9][a-z0-9-]{0,199}(?:\.[a-z]{2}(?:-[a-z]{2})?)?\.html$/,
  params: Object.freeze({
    selected_currency: /^[A-Z]{3}$/,
    lang: /^[a-z]{2}(?:-[a-z]{2})?$/,
  }),
});

/** The dated link keys, from the plan values only (M2-CEO-10 M1). */
export function bookingPlanKeys(plan: StayPlan): [string, string][] {
  return [
    ["checkin", plan.checkIn],
    ["checkout", plan.checkOut],
    ["group_adults", String(plan.adults)],
    ["group_children", String(plan.childrenAges.length)],
    ["no_rooms", String(plan.rooms)],
  ];
}

const SOURCE: StaySource = { id: BOOKING_SOURCE_ID, provider: BOOKING_PROVIDER, label: BOOKING_LABEL };

/** The credit estimate of one call (ADR-003 §5). */
export function bookingSearchCredits(): number {
  return stayCredits(BOOKING_PROVIDER, BOOKING_SEARCH);
}

const moneySchema = z.object({ amount: z.number(), currency: z.string() });

/**
 * One result row as the catalog contract and example show it. `z.object` drops every other
 * field (address, photo, discounts), so the cache keeps only what the mapping reads. `url` is
 * the raw provider link in a response, and the rebuilt link (or null) in the cached copy.
 */
const bookingRowSchema = z.object({
  hotel_id: z.number().int().positive(),
  name: z.string().max(NAME_RAW_MAX),
  url: z.string().max(LINK_RAW_MAX).nullable(),
  accommodation_type_id: z.number().int().nullable().optional(),
  price: moneySchema.nullable().optional(),
  price_including_excluded_charges: moneySchema.nullable().optional(),
  excluded_charges_all_priced: z.boolean().nullable().optional(),
  recommended_units: z
    // The recording has units with `occupancy` null (M2-CEO-21 rule 1): the row stays.
    .array(z.object({ occupancy: z.number().int().min(0).nullable().optional(), quantity: z.number().int().min(0), price_per_unit: moneySchema.nullable().optional() }))
    .max(30)
    .nullable()
    .optional(),
  free_cancellation: z.boolean().nullable().optional(),
  review_score: z.number().nullable().optional(),
  is_sold_out: z.boolean().nullable().optional(),
  is_closed: z.boolean().nullable().optional(),
  is_sponsored: z.boolean().nullable().optional(),
});

type BookingRow = z.infer<typeof bookingRowSchema>;

/**
 * The top-level response of `hotels/search`. A response that fails this schema is
 * `SCHEMA_DRIFT` (ADR-003 §6). Fields that the mapping does not read are dropped. The catalog
 * lists `checkin`, `checkout`, `adults`, `children_ages` and `rooms` as echoed values.
 */
export const bookingSearchResponseSchema = z.object({
  results: z.array(z.unknown()).max(STAY_ROWS_RAW_MAX),
  observed_at_ms: z.number().nullable().optional(),
  checkin: z.string().nullable().optional(),
  checkout: z.string().nullable().optional(),
  adults: z.number().nullable().optional(),
  children_ages: z.array(z.number()).max(30).nullable().optional(),
  rooms: z.number().nullable().optional(),
});

/** A validated `hotels/search` response. */
export type BookingSearchResponse = z.infer<typeof bookingSearchResponseSchema>;

/**
 * The stripped copy that the cache stores (M2-CEO-9 M4): a row that fails its schema becomes
 * null, and the link is the rebuilt link without the plan keys, or null. The raw provider link
 * is never stored (M2-CEO-10 M2).
 */
function stripResponse(data: BookingSearchResponse): BookingSearchResponse {
  return {
    ...data,
    results: data.results.map((raw) => {
      const parsed = bookingRowSchema.safeParse(raw);
      if (!parsed.success) {
        return null;
      }
      const { url } = parsed.data;
      return { ...parsed.data, url: url === null ? null : rebuildLink(url, BOOKING_LINK_RULE) };
    }),
  };
}

/** The catalog options of one search (ADR-003 §11). */
function optionsOf(plan: StayPlan, dest: { dest_id: number; dest_type: string }): Record<string, unknown> {
  const options: Record<string, unknown> = {
    dest_id: dest.dest_id,
    dest_type: dest.dest_type,
    checkin: plan.checkIn,
    checkout: plan.checkOut,
    adults: plan.adults,
    rooms: plan.rooms,
    currency: plan.currency,
    sort: "price",
    rows: STAY_RESULT_LIMIT,
    lang: plan.locale.language,
  };
  if (plan.childrenAges.length > 0) {
    options.children_ages = [...plan.childrenAges];
  }
  const filter = BOOKING_STAY_FILTERS.get(plan.stayType);
  if (filter !== undefined) {
    options.filters = filter;
  }
  return options;
}

/** What the recommended units say about the party (M2-CEO-21 rule 1). */
export type UnitCheck = "yes" | "no" | "unknown";

/** The result of the unit check, and the number of units (beds or rooms) that it counted. */
interface Units {
  readonly check: UnitCheck;
  readonly count: number;
}

/**
 * Whether the recommended units are the whole booking for the party (M2-CEO-21 rule 1):
 * - `no`: the unit prices do not add up to `price` (to one minor unit per unit), or units with a
 *   known `occupancy` house fewer guests than the party.
 * - `unknown`: no units, no base price or a unit price in the asked currency, or a unit with no
 *   `occupancy`.
 * - `yes`: every unit has an occupancy, the units house the party, and the prices add up.
 *
 * The unit count is the number of beds or rooms. A dormitory books one unit per bed, so the count
 * is not compared with the asked rooms here. The M2-CEO-10 unit rule compares it.
 */
function unitCheck(row: BookingRow, plan: StayPlan): Units {
  const units = row.recommended_units ?? [];
  // The unit prices are before tax, like `price`, so the sum is checked against `price`, not
  // against the tax-inclusive total that the offer shows. The check asks whether the units are
  // the whole booking. The inclusive total adds the excluded charges to that same booking, so
  // the answer holds for it too (M2-CEO-10, CR Minor 3).
  const priceMinor = row.price?.currency === plan.currency ? majorToMinor(row.price.amount) : null;
  if (units.length === 0 || priceMinor === null) {
    return { check: "unknown", count: 0 };
  }
  let guests = 0;
  let count = 0;
  let total = 0;
  let occupancyKnown = true;
  for (const unit of units) {
    const unitMinor = unit.price_per_unit?.currency === plan.currency ? majorToMinor(unit.price_per_unit.amount) : null;
    if (unitMinor === null) {
      return { check: "unknown", count: 0 };
    }
    if (typeof unit.occupancy === "number") {
      guests += unit.occupancy * unit.quantity;
    } else {
      occupancyKnown = false;
    }
    count += unit.quantity;
    total += unitMinor * unit.quantity;
  }
  if (Math.abs(total - priceMinor) > count || (occupancyKnown && guests < plan.party)) {
    return { check: "no", count };
  }
  return { check: occupancyKnown ? "yes" : "unknown", count };
}

/** What the response echoes of the query (M2-CEO-10 M3, M2-CEO-20 rule 4). */
interface Echo {
  /** The response echoes the asked adults, children and rooms. */
  readonly party: boolean;
  /** The response echoes the asked check-in, check-out, adults, children and rooms. */
  readonly stay: boolean;
}

/**
 * Reads one raw row. Undefined drops it: a failed schema, sold out, closed, or no price.
 */
function rowOf(raw: unknown, plan: StayPlan, echo: Echo): StayRow | undefined {
  const parsed = bookingRowSchema.safeParse(raw);
  if (!parsed.success || parsed.data.is_sold_out === true || parsed.data.is_closed === true) {
    return undefined;
  }
  const row = parsed.data;
  // The tax-inclusive total only when Booking.com priced every excluded charge (ADR-003 §11).
  const inclusive = row.excluded_charges_all_priced === true ? row.price_including_excluded_charges : null;
  const taxIncluded = inclusive !== null && inclusive !== undefined;
  const money = taxIncluded ? inclusive : row.price;
  if (money === null || money === undefined) {
    return undefined;
  }
  const propertyType = BOOKING_PROPERTY_TYPES.get(row.accommodation_type_id ?? 0) ?? "other";
  // A hostel price can be per bed: only one guest in one room, or the units of a hotel or an
  // apartment, show the party.
  const single = plan.party === 1 && plan.rooms === 1;
  const units = unitCheck(row, plan);
  const party = single || (UNIT_RULE_TYPES.has(propertyType) && units.check === "yes" && units.count === plan.rooms);
  // Search results give no per-night amount, so only a 1-night stay shows that the total covers
  // every night (M2-CEO-10 H).
  const oneNight = echo.party && party && plan.nights === 1;
  // M2-CEO-20 rule 4 and M2-CEO-21 rule 1: the TIP-210 spot check matched the tax-inclusive price
  // to the whole stay for the whole party, hostels included (2 beds × 3 nights), for 1 room and no
  // children. So that shape, echoed, with every excluded charge priced and units that do not say
  // no, is the party total for any number of nights and any property type.
  const recordedShape = plan.rooms === 1 && plan.childrenAges.length === 0;
  const recordedRule = recordedShape && echo.stay && taxIncluded && units.check !== "no";
  return {
    propertyId: row.hotel_id,
    name: row.name,
    link: row.url === null ? null : rebuildLink(row.url, BOOKING_LINK_RULE, bookingPlanKeys(plan)),
    amount: money.amount,
    currency: money.currency,
    taxIncluded,
    // Booking.com states that every excluded charge is priced.
    taxVerified: taxIncluded,
    partyTotal: oneNight || recordedRule,
    propertyType,
    freeCancellation: row.free_cancellation ?? null,
    freeCancelUntil: null,
    reviewScore: row.review_score ?? null,
    sponsored: row.is_sponsored === true,
  };
}

/** The Booking.com price source (ADR-003 §2, region `in` primary stay source with Agoda). */
export const bookingStaySource: PriceSource<StayQuery> = {
  id: BOOKING_SOURCE_ID,
  kind: "stay",
  backend: "firecrawl",
  label: BOOKING_LABEL,

  configured(env: Env): boolean {
    return firecrawlConfigured(env);
  },

  estimate(query: StayQuery): Cost {
    // A city without a destination id makes no call. Any other query is counted at full cost.
    const calls = stayPlanOrUndefined(query)?.city.booking_dest === null ? 0 : 1;
    return { firecrawl_credits: calls * bookingSearchCredits(), serpapi_searches: 0 };
  },

  async search(query: StayQuery, ctx: SourceContext): Promise<SourceResult> {
    const plan = stayPlanOf(query, BOOKING_SOURCE_ID);
    const dest = plan.city.booking_dest;
    if (dest === null) {
      return sourceNotAvailable(BOOKING_SOURCE_ID);
    }
    const spend = newSpend();
    const call = { sourceId: BOOKING_SOURCE_ID, provider: BOOKING_PROVIDER, capability: BOOKING_SEARCH, options: optionsOf(plan, dest), schema: bookingSearchResponseSchema, strip: stripResponse };
    const fetched = await fetchStay(call, plan.regionId, ctx, spend);
    const { data } = fetched;
    const children = data.children_ages?.join(",");
    // A response for other dates or guests prices another stay: every row is dropped.
    const echoed = echoesQuery([
      [data.checkin, plan.checkIn],
      [data.checkout, plan.checkOut],
      [data.adults, plan.adults],
      [children, plan.childrenAges.join(",")],
      [data.rooms, plan.rooms],
    ]);
    // A party total needs the echoed guests and rooms (M2-CEO-10 M3).
    const party = echoesAll([
      [data.adults, plan.adults],
      [children, plan.childrenAges.join(",")],
      [data.rooms, plan.rooms],
    ]);
    // M2-CEO-20 rule 4 also needs the echoed check-in and check-out.
    const stay = party && echoesAll([
      [data.checkin, plan.checkIn],
      [data.checkout, plan.checkOut],
    ]);
    const response = { fetchedAt: fetched.fetchedAt, providerTime: data.observed_at_ms, coverage: false };
    const mapped = mapStayRows(data.results, echoed, (raw) => rowOf(raw, plan, { party, stay }), SOURCE, plan, response, ctx.now());
    return stayResultOf(fetched, mapped, false, spend);
  },
};
