// Agoda stay price source through Firecrawl Alexandria (TIP-205, ADR-003 §2 to §8 and §11).
//
// Catalog: provider `agoda-com`, capability `hotels/search` (free catalog search,
// docs/notes/tip-205.md). One call per search, with the Agoda city id of the city
// (`CityConfig.agoda_city_id`). A city without one, or a stay of more than 30 nights, gives a
// `NOT_FOUND` result with no call: the source never guesses an id and makes no `suggest` call
// (TIP-209 fills the ids).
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
import { sanitizeText } from "../../text/sanitize.js";
import {
  LINK_RAW_MAX,
  NAME_RAW_MAX,
  STAY_RESULT_LIMIT,
  STAY_ROWS_RAW_MAX,
  coversAllNights,
  datePartOf,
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
export const AGODA_PROVIDER = "agoda-com";

/** The catalog capability. */
export const AGODA_SEARCH = "hotels/search";

/** The source id (ADR-003 §2). */
export const AGODA_SOURCE_ID = "firecrawl:agoda-com" as const;

/** The label that the user sees. */
export const AGODA_LABEL = "Agoda";

/** Most nights of one Agoda search (catalog: `nights` 1 to 30). */
export const AGODA_NIGHTS_MAX = 30;

/** Most characters of a provider property type that the mapping reads. */
const PROPERTY_TYPE_MAX = 60;

/**
 * Agoda `property_type` texts, folded (lower case, no space, `-` or `_`), and their property
 * types. `hotel` is in the catalog example. The others are (unverified) until TIP-209: the
 * example also shows `NonHotel` and `SingleRoom`, which map to `other`.
 */
export const AGODA_PROPERTY_TYPES: ReadonlyMap<string, PropertyType> = new Map<string, PropertyType>([
  ["hotel", "hotel"],
  ["hostel", "hostel"],
  ["apartment", "apartment"],
  ["servicedapartment", "apartment"],
  ["guesthouse", "guesthouse"],
]);

/**
 * The rules of an Agoda property link (ADR-003 §8 rule 5, M2-CEO-9 H1): `www.agoda.com`, the
 * path `/<page>/hotel/[<area>/]<city>.html` with an optional `/<lang>-<country>` part in front.
 * No provider query key is kept: the dated keys come from the plan only ({@link agodaPlanKeys},
 * M2-CEO-10 M1). The catalog example links have no query. Which keys Agoda reads is (unverified).
 */
export const AGODA_LINK_RULE: LinkRule = Object.freeze({
  host: "www.agoda.com",
  path: /^\/(?:[a-z]{2}-[a-z]{2}\/)?[a-z0-9][a-z0-9-]{0,199}\/hotel\/(?:[a-z0-9][a-z0-9-]{0,99}\/)?[a-z0-9][a-z0-9-]{0,99}\.html$/,
  params: Object.freeze({}),
});

/** The dated link keys, from the plan values only (M2-CEO-10 M1). */
export function agodaPlanKeys(plan: StayPlan): [string, string][] {
  return [
    ["checkIn", plan.checkIn],
    ["checkOut", plan.checkOut],
    ["los", String(plan.nights)],
    ["adults", String(plan.adults)],
    ["children", String(plan.childrenAges.length)],
    ["rooms", String(plan.rooms)],
  ];
}

const SOURCE: StaySource = { id: AGODA_SOURCE_ID, provider: AGODA_PROVIDER, label: AGODA_LABEL };

/** The credit estimate of one call (ADR-003 §5). */
export function agodaSearchCredits(): number {
  return stayCredits(AGODA_PROVIDER, AGODA_SEARCH);
}

/** True when this source cannot search the plan: no Agoda city id, or more than 30 nights. */
function notSearchable(plan: StayPlan): boolean {
  return plan.city.agoda_city_id === null || plan.nights > AGODA_NIGHTS_MAX;
}

/** The price block of one property: the cheapest offer for the stay, and its per-night amounts. */
const agodaPriceSchema = z.object({
  currency: z.string(),
  total_inclusive: z.number().nullable().optional(),
  total_exclusive: z.number().nullable().optional(),
  per_night_inclusive: z.number().nullable().optional(),
  per_night_exclusive: z.number().nullable().optional(),
});

/**
 * One property row as the catalog contract and example show it. `z.object` drops every other
 * field (address, images, coordinates), so the cache keeps only what the mapping reads. `url` is
 * the raw provider link in a response, and the rebuilt link (or null) in the cached copy.
 */
const agodaRowSchema = z.object({
  property_id: z.number().int().positive(),
  name: z.string().max(NAME_RAW_MAX),
  url: z.string().max(LINK_RAW_MAX).nullable(),
  property_type: z.string().max(NAME_RAW_MAX).nullable().optional(),
  price: agodaPriceSchema.nullable().optional(),
  is_available: z.boolean().nullable().optional(),
  result_type: z.string().max(NAME_RAW_MAX).nullable().optional(),
  is_sponsored: z.boolean().nullable().optional(),
  cancellation_type: z.string().max(NAME_RAW_MAX).nullable().optional(),
  free_cancellation_until: z.string().max(NAME_RAW_MAX).nullable().optional(),
  agoda_review_score: z.number().nullable().optional(),
});

/**
 * The top-level response of `hotels/search`. A response that fails this schema is
 * `SCHEMA_DRIFT` (ADR-003 §6). Fields that the mapping does not read are dropped. The catalog
 * example echoes `check_in`, `check_out`, `nights`, `adults` and `children`. It is cut before
 * any field after `properties`, so whether Agoda echoes `rooms` is (unverified).
 */
export const agodaSearchResponseSchema = z.object({
  properties: z.array(z.unknown()).max(STAY_ROWS_RAW_MAX),
  observed_at_ms: z.number().nullable().optional(),
  check_in: z.string().nullable().optional(),
  check_out: z.string().nullable().optional(),
  nights: z.number().nullable().optional(),
  adults: z.number().nullable().optional(),
  children: z.number().nullable().optional(),
  rooms: z.number().nullable().optional(),
  is_complete: z.boolean().nullable().optional(),
});

/** A validated `hotels/search` response. */
export type AgodaSearchResponse = z.infer<typeof agodaSearchResponseSchema>;

/**
 * The stripped copy that the cache stores (M2-CEO-9 M4): a row that fails its schema becomes
 * null, and the link is the rebuilt link without the plan keys, or null. The raw provider link
 * is never stored (M2-CEO-10 M2).
 */
function stripResponse(data: AgodaSearchResponse): AgodaSearchResponse {
  return {
    ...data,
    properties: data.properties.map((raw) => {
      const parsed = agodaRowSchema.safeParse(raw);
      if (!parsed.success) {
        return null;
      }
      const { url } = parsed.data;
      return { ...parsed.data, url: url === null ? null : rebuildLink(url, AGODA_LINK_RULE) };
    }),
  };
}

/** The catalog options of one search (ADR-003 §11). Agoda has no property-type filter. */
function optionsOf(plan: StayPlan, cityId: number): Record<string, unknown> {
  const options: Record<string, unknown> = {
    city_id: cityId,
    check_in: plan.checkIn,
    nights: plan.nights,
    adults: plan.adults,
    children: plan.childrenAges.length,
    rooms: plan.rooms,
    currency: plan.currency,
    sort: "price_asc",
    page_size: STAY_RESULT_LIMIT,
  };
  if (plan.childrenAges.length > 0) {
    options.child_ages = [...plan.childrenAges];
  }
  return options;
}

/** The property type of a provider text. The text is sanitized before it is read. */
export function agodaPropertyType(text: string | null | undefined): PropertyType {
  const folded = sanitizeText(text ?? "", PROPERTY_TYPE_MAX)
    .text.toLowerCase()
    .replace(/[\s_-]+/gu, "");
  return AGODA_PROPERTY_TYPES.get(folded) ?? "other";
}

/** `FreeCancellation` is true, `NonRefundable` is false, any other value is unknown. */
function freeCancellationOf(value: string | null | undefined): boolean | null {
  if (value === "FreeCancellation") {
    return true;
  }
  return value === "NonRefundable" ? false : null;
}

/**
 * Reads one raw row. Undefined drops it: a failed schema, not available, sold out, or no price.
 * `partyEchoed` is true when the response echoes the asked adults, children and rooms.
 */
function rowOf(raw: unknown, plan: StayPlan, partyEchoed: boolean): StayRow | undefined {
  const parsed = agodaRowSchema.safeParse(raw);
  if (!parsed.success || parsed.data.is_available !== true || parsed.data.result_type === "SoldOutProperty") {
    return undefined;
  }
  const row = parsed.data;
  const price = row.price;
  const inclusive = price?.total_inclusive;
  const taxIncluded = inclusive !== null && inclusive !== undefined;
  const amount = taxIncluded ? inclusive : price?.total_exclusive;
  if (price === null || price === undefined || amount === null || amount === undefined) {
    return undefined;
  }
  // The per-night amount on the same tax basis as the total (M2-CEO-10 H).
  const perNight = taxIncluded ? price.per_night_inclusive : price.per_night_exclusive;
  const freeCancellation = freeCancellationOf(row.cancellation_type);
  return {
    propertyId: row.property_id,
    name: row.name,
    link: row.url === null ? null : rebuildLink(row.url, AGODA_LINK_RULE, agodaPlanKeys(plan)),
    amount,
    currency: price.currency,
    taxIncluded,
    // M2-CEO-20 rule 5 and M2-CEO-21 rule 3: the recording showed `total_inclusive` above
    // `total_exclusive`. Only a row with both totals, the inclusive one higher, shows the tax.
    taxVerified: taxIncluded && typeof price.total_exclusive === "number" && inclusive > price.total_exclusive,
    // The catalog does not say whether a price covers several guests or rooms, or one bed of
    // a hostel: only one guest in one room, echoed, for every night, is the party total. No spot
    // check opened an Agoda price, so M2-CEO-20 rule 5 keeps this rule.
    partyTotal: partyEchoed && plan.party === 1 && plan.rooms === 1 && coversAllNights(majorToMinor(amount) ?? 0, perNight, plan.nights),
    propertyType: agodaPropertyType(row.property_type),
    freeCancellation,
    freeCancelUntil: freeCancellation === true ? datePartOf(row.free_cancellation_until) : null,
    reviewScore: row.agoda_review_score ?? null,
    sponsored: row.is_sponsored === true,
  };
}

/** The Agoda price source (ADR-003 §2, region `in` primary stay source with Booking.com). */
export const agodaStaySource: PriceSource<StayQuery> = {
  id: AGODA_SOURCE_ID,
  kind: "stay",
  backend: "firecrawl",
  label: AGODA_LABEL,

  configured(env: Env): boolean {
    return firecrawlConfigured(env);
  },

  estimate(query: StayQuery): Cost {
    // A search that this source cannot run makes no call. Any other query is counted at full cost.
    const plan = stayPlanOrUndefined(query);
    const calls = plan !== undefined && notSearchable(plan) ? 0 : 1;
    return { firecrawl_credits: calls * agodaSearchCredits(), serpapi_searches: 0 };
  },

  async search(query: StayQuery, ctx: SourceContext): Promise<SourceResult> {
    const plan = stayPlanOf(query, AGODA_SOURCE_ID);
    const cityId = plan.city.agoda_city_id;
    // More than 30 nights is a partial NOT_FOUND, never a throw, so the chain still reaches
    // Booking.com (M2-CEO-10, CR Major).
    if (cityId === null || notSearchable(plan)) {
      return sourceNotAvailable(AGODA_SOURCE_ID);
    }
    const spend = newSpend();
    const call = { sourceId: AGODA_SOURCE_ID, provider: AGODA_PROVIDER, capability: AGODA_SEARCH, options: optionsOf(plan, cityId), schema: agodaSearchResponseSchema, strip: stripResponse };
    const fetched = await fetchStay(call, plan.regionId, ctx, spend);
    const { data } = fetched;
    // A response for other dates or guests prices another stay: every row is dropped.
    const echoed = echoesQuery([
      [data.check_in, plan.checkIn],
      [data.check_out, plan.checkOut],
      [data.nights, plan.nights],
      [data.adults, plan.adults],
      [data.children, plan.childrenAges.length],
      [data.rooms, plan.rooms],
    ]);
    // A party total needs the echoed guests and rooms (M2-CEO-10 M3).
    const partyEchoed = echoesAll([
      [data.adults, plan.adults],
      [data.children, plan.childrenAges.length],
      [data.rooms, plan.rooms],
    ]);
    const coverage = data.is_complete === false;
    const response = { fetchedAt: fetched.fetchedAt, providerTime: data.observed_at_ms, coverage };
    const mapped = mapStayRows(data.properties, echoed, (raw) => rowOf(raw, plan, partyEchoed), SOURCE, plan, response, ctx.now());
    return stayResultOf(fetched, mapped, coverage, spend);
  },
};
