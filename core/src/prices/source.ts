// Price source interfaces (ADR-003 §2), the flight query and the stay query (ADR-003 §9).
//
// A price source turns one query into offers. It reads region values (currency, time zone,
// market, airports) through the region registry, never from constants of its own (ADR-003 §1
// rule 3). The `price_search` tool (TIP-207) runs the sources through the fallback chain
// (`runner.ts`, TIP-218).
import { z } from "zod";
import {
  CABIN_CLASSES,
  STAY_NIGHTS_MAX,
  currencySchema,
  dateSchema,
  offerIdSchema,
  type ErrorCode,
  type Offer,
  type OfferWarning,
} from "../contracts/index.js";
import type { Env } from "../env.js";
import type { BudgetGuard, BudgetWarning, RunBudget } from "../net/budget/guard.js";
import type { PriceCache } from "../net/cache/cache.js";
import type { HttpDeps } from "../net/clients/http.js";

/** The backends of a price source (ADR-003 §2). */
export type PriceBackend = "firecrawl" | "serpapi" | "trvl";

/** A price source id, for example `firecrawl:flights-google-com` (ADR-003 §2). */
export type PriceSourceId = `${PriceBackend}:${string}`;

/** What a call costs or would cost (ADR-003 §2). */
export interface Cost {
  readonly firecrawl_credits: number;
  readonly serpapi_searches: number;
}

/** One failed provider call inside a partial result. Codes only, no provider text (SEC-2). */
export interface SourceError {
  readonly code: ErrorCode;
  readonly source: PriceSourceId;
  readonly retryable: boolean;
}

/**
 * Warnings of a whole search: the offer warnings, and:
 * - `RETURNS_NOT_SEARCHED`: the return call of a round trip did not run, because no outbound was
 *   named and no outbound offer can be used for a return search (M2-CEO-9).
 * - `NO_RESULTS`: the provider said that the search has no results. A valid empty search, not an
 *   error (M2-CEO-11).
 * - `LINK_WITHHELD`: the provider's link could hold the API key, so it was not used and the rows
 *   that need it were dropped (M2-CEO-11).
 * - `COST_MAY_BE_INCOMPLETE`: the time limit stopped a paid call that can still settle after the
 *   tool returns, so the reported cost can be too low (M2-CEO-17).
 */
export type SourceWarning = OfferWarning | "RETURNS_NOT_SEARCHED" | "NO_RESULTS" | "LINK_WITHHELD" | "COST_MAY_BE_INCOMPLETE";

/**
 * The result of one search (ADR-003 §2). TIP-204 adds `partial`, `errors` and `budget_warnings`:
 * a round-trip search makes two calls, and when the second fails, the offers of the first still
 * return with the error of the second.
 */
export interface SourceResult {
  readonly offers: Offer[];
  /** Provider rows dropped by validation (ADR-003 §3 rules). */
  readonly skipped: number;
  /** Warnings that apply to the whole search, each code once. */
  readonly warnings: SourceWarning[];
  /** What the search cost: the credits that the budget guard settled. 0 for a cache hit and in fixture mode. */
  readonly cost: Cost;
  /** True when every call of the search was a cache hit. */
  readonly cache_hit: boolean;
  /**
   * True when part of the search did not run or failed, and `errors` names why. A round trip
   * gives `partial: true` when the return call fails (for example `BUDGET_EXCEEDED`), and when
   * the named `outbound_offer_id` is not in the outbound search (`NOT_FOUND`: search again).
   * The outbound offers still return in both cases.
   */
  readonly partial: boolean;
  readonly errors: SourceError[];
  /** Budget guard warnings, each code once. */
  readonly budget_warnings: BudgetWarning[];
}

/** One provider call that fixture mode replays. */
export interface ReplayRequest {
  readonly backend: PriceBackend;
  readonly provider: string;
  readonly capability: string;
  readonly options: Readonly<Record<string, unknown>>;
}

/** A saved HTTP response: the status and the parsed JSON body. */
export interface ReplayResponse {
  readonly status: number;
  readonly body: unknown;
}

/** Finds the saved response for a call, or undefined when no fixture matches. */
export type FixtureReplay = (request: ReplayRequest) => ReplayResponse | undefined;

/**
 * What a source needs for one search (ADR-003 §2): the env, the clock, the budget guard and its
 * run budget, the cache, and the plan id. Every request goes through the TIP-202 clients, which
 * use undici and the live gate.
 */
export interface SourceContext {
  readonly env: Env;
  /** The wall clock. */
  readonly now: () => Date;
  readonly guard: BudgetGuard;
  /** The credit budget of this `price_search` call (50 credits). */
  readonly run: RunBudget;
  /** The price cache, or null when the data folder is not set. */
  readonly cache: PriceCache | null;
  readonly planId?: string;
  /** True skips the cache read and writes the new response (ADR-003 §7). */
  readonly refresh?: boolean;
  /** Fixture mode replays these responses and never calls a provider (ADR-003 §2). */
  readonly fixtures?: FixtureReplay;
  /** Timing values of the HTTP client. Tests replace them. */
  readonly http?: Pick<HttpDeps, "sleep" | "timeoutMs" | "retryDelaysMs">;
  /**
   * Aborts when the time limit of the tool call passes (M2-CEO-17). The source runner sets it.
   * After the abort, no retry and no new HTTP attempt starts, and the running attempt ends.
   */
  readonly signal?: AbortSignal;
  /** The milliseconds left before the time limit of the tool call. The source runner sets it. A retry wait never passes it (M2-CEO-21 rule 4). */
  readonly timeLeftMs?: () => number;
}

/** A price source (ADR-003 §2). */
export interface PriceSource<Q> {
  readonly id: PriceSourceId;
  readonly kind: "flight" | "stay";
  readonly backend: PriceBackend;
  /** Shown to the user, for example "Google Flights". */
  readonly label: string;
  /** True when the key is present (Firecrawl, SerpApi) or trvl is on. */
  configured(env: Env): boolean;
  /** The cost before the call, for the budget guard (ADR-003 §5). It ignores the cache. */
  estimate(query: Q): Cost;
  /**
   * Runs the search.
   *
   * @throws ClientError with a code from ADR-003 §6 when the first call fails. The fallback
   *   chain uses the code.
   */
  search(query: Q, ctx: SourceContext): Promise<SourceResult>;
}

/** Most passengers in one flight search (Google Flights: 9 in all). */
export const MAX_PASSENGERS = 9;

/** A child younger than this flies as an infant on a lap (ADR-003 §11, (unverified) age split). */
export const INFANT_AGE = 2;

/**
 * A flight query (ADR-003 §9 `price_search` input, flight part). `origin` and `destination` are
 * a city id of the region or an IATA airport code. With `date_to`, the search is a round trip:
 * the outbound options, then the returns for one outbound (`outbound_offer_id`, or the cheapest
 * outbound when it is not given).
 */
export const flightQuerySchema = z
  .strictObject({
    kind: z.literal("flight"),
    origin: z.string().min(2).max(40),
    destination: z.string().min(2).max(40),
    date_from: dateSchema,
    date_to: dateSchema.optional(),
    adults: z.number().int().min(1).max(MAX_PASSENGERS),
    children_ages: z.array(z.number().int().min(0).max(17)).max(MAX_PASSENGERS - 1).optional(),
    cabin: z.enum(CABIN_CLASSES).optional(),
    /** The trip currency. Defaults to the region currency. */
    currency: currencySchema.optional(),
    /** Region id. Defaults to the default region. */
    region: z.string().optional(),
    /** The outbound offer whose returns to search. Needs `date_to`. */
    outbound_offer_id: offerIdSchema.optional(),
  })
  .superRefine((query, ctx) => {
    if (query.date_to !== undefined && query.date_to < query.date_from) {
      ctx.addIssue({ code: "custom", path: ["date_to"], message: "date_to must not be before date_from." });
    }
    if (query.outbound_offer_id !== undefined && query.date_to === undefined) {
      ctx.addIssue({ code: "custom", path: ["outbound_offer_id"], message: "outbound_offer_id needs date_to." });
    }
    const ages = query.children_ages ?? [];
    const infants = ages.filter((age) => age < INFANT_AGE).length;
    if (query.adults + ages.length > MAX_PASSENGERS || infants > query.adults) {
      ctx.addIssue({ code: "custom", path: ["children_ages"], message: "At most 9 passengers and one lap infant per adult." });
    }
  });

/** A flight query. */
export type FlightQuery = z.input<typeof flightQuerySchema>;

/** Most guests in one stay search: adults and children (StayDetails allows 9 adults). */
export const MAX_GUESTS = 9;

/** What kind of property a stay search asks for (ADR-003 §9 `stay_type`). */
export const STAY_TYPES = ["any", "hostel", "hotel", "apartment"] as const;

/** Days from one `YYYY-MM-DD` date to a later one. */
export function nightsBetween(checkIn: string, checkOut: string): number {
  return Math.round((Date.parse(checkOut) - Date.parse(checkIn)) / 86_400_000);
}

/**
 * A stay query (ADR-003 §9 `price_search` input, stay part, TIP-205). `destination` is a city id
 * of the region. `date_from` is the check-in date and `date_to` the check-out date, 1 to 90
 * nights later. A source reads its own destination id from the city (`CityConfig.booking_dest`,
 * `CityConfig.agoda_city_id`) and never guesses one.
 */
export const stayQuerySchema = z
  .strictObject({
    kind: z.literal("stay"),
    destination: z.string().min(2).max(40),
    date_from: dateSchema,
    date_to: dateSchema,
    adults: z.number().int().min(1).max(MAX_GUESTS),
    children_ages: z.array(z.number().int().min(0).max(17)).max(MAX_GUESTS - 1).optional(),
    /** Rooms. Defaults to 1. At most one room per adult. */
    rooms: z.number().int().min(1).max(MAX_GUESTS).optional(),
    /** The kind of property. Defaults to `any`. */
    stay_type: z.enum(STAY_TYPES).optional(),
    /** The trip currency. Defaults to the region currency. */
    currency: currencySchema.optional(),
    /** Region id. Defaults to the default region. */
    region: z.string().optional(),
  })
  .superRefine((query, ctx) => {
    const nights = nightsBetween(query.date_from, query.date_to);
    if (nights < 1 || nights > STAY_NIGHTS_MAX) {
      ctx.addIssue({ code: "custom", path: ["date_to"], message: "date_to must be 1 to 90 nights after date_from." });
    }
    if (query.adults + (query.children_ages ?? []).length > MAX_GUESTS) {
      ctx.addIssue({ code: "custom", path: ["children_ages"], message: "At most 9 guests." });
    }
    if ((query.rooms ?? 1) > query.adults) {
      ctx.addIssue({ code: "custom", path: ["rooms"], message: "At most one room per adult." });
    }
  });

/** A stay query. */
export type StayQuery = z.input<typeof stayQuerySchema>;
