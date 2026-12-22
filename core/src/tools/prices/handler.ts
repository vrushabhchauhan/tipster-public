// The `price_search` handler (ADR-003 §9, TIP-207).
//
// - Flights and stays: the source runner (`core/src/prices/runner.ts`) runs the region's price
//   sources. Offers come back with their freshness computed at response time (ADR-003 §4). A
//   stale offer is never returned. Each returned offer is also stored in the price cache for
//   15 minutes (kind `price_offer`), so that a later `keep` writes exactly what the user saw.
// - Trains and buses: route links from the region (TIP-206). No price (S1-1).
// - `keep` with `trip_id` and `plan_id`: no search runs. Each kept id must have been shown under
//   that plan (M2-CEO-13 item 3). The kept offers come from the price cache (flights, stays) or
//   from the same route links (trains, buses), and go into the trip in one change as
//   `shortlisted` items (ADR-003 §9 rules 1 to 4 and 6).
// - Plan ids: the server issues them and keeps them for 2 hours (`plans.ts`, M2-CEO-13 item 2).
// - A search stops after 90 seconds and returns what finished (M2-CEO-13 item 11).
//
// The tool never books or pays (SEC-1). Provider text in the output is sanitized and wrapped in
// `<untrusted>` tags (ADR-003 §8). Errors hold source ids, codes and fixed text only (SEC-2).
import { randomBytes } from "node:crypto";
import {
  ContractError,
  envelopeError,
  fail,
  isContractError,
  offerId,
  offerSchema,
  ok,
  partial,
  type Envelope,
  type EnvelopeError,
  type ErrorCode,
  type FailEnvelope,
  type MetaOptions,
  type Offer,
  type RandomIndex,
  type TripId,
} from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { shortlistItems, type ShortlistDraft, type ShortlistEntry } from "../../ledger/ops/index.js";
import { describeIssue, pick } from "../../ledger/ops/result.js";
import { openTripStore, type SaveResult, type TripStoreOptions } from "../../ledger/store/index.js";
import type { BudgetGuard } from "../../net/budget/guard.js";
import { openPriceCache, type CacheSpec, type PriceCache } from "../../net/cache/cache.js";
import { FLIGHT_SOURCES, STAY_SOURCES, tieredSources } from "../../prices/catalog.js";
import { offerFreshness } from "../../prices/freshness.js";
import type { RunOutcome, SourceRunner, TieredSource } from "../../prices/runner.js";
import { flightQuerySchema, stayQuerySchema, type FixtureReplay, type SourceContext } from "../../prices/source.js";
import {
  DEFAULT_REGION_ID,
  RouteLinkError,
  cityById,
  cityByIdOrAirport,
  regionLocale,
  regionPrices,
  regionRouteSources,
  type RegionPrices,
  type RouteMode,
} from "../../regions/index.js";
import { LEDGER_SOURCE, UNEXPECTED_ERROR, errorFrom, restoredPartial } from "../ledger/envelope.js";
import type { PlanRegistry } from "./plans.js";
import { RULES, kindInputSchema, priceSearchInputSchema, type KindInput } from "./schemas.js";
import {
  ROUTE_PRICE_NOTE,
  keptOffer,
  keptRoute,
  offerDraft,
  offerView,
  routeDraft,
  warningViews,
  type KeptView,
  type OfferView,
  type PriceWarning,
  type RouteLinkView,
  type WarningView,
} from "./view.js";

/** The `source` of an error of this tool that no price source or ledger step gave. */
export const PRICE_SEARCH_SOURCE = "price_search";

/** The cache capability name of a shown offer (cache kind `price_offer`). */
export const OFFER_CAPABILITY = "offer";

/** The time limit of one `price_search` call: 90 seconds (M2-CEO-13 item 11). */
export const PRICE_SEARCH_TIMEOUT_MS = 90_000;

/** What the handler reads besides its input. Tests inject each part. */
export interface PriceDeps {
  readonly env: Env;
  readonly now: () => Date;
  /** Random source for new item ids. */
  readonly random: RandomIndex;
  readonly store: Omit<TripStoreOptions, "dataDir" | "now">;
  /** The budget guard of the server process (ADR-003 §5). Called only when a search runs. */
  readonly guard: () => BudgetGuard;
  readonly runner: SourceRunner;
  /** Fixture mode replays these responses (ADR-003 §2). Without them, fixture mode blocks every source. */
  readonly fixtures?: FixtureReplay;
  /** HTTP timing values. Tests replace them. */
  readonly http?: SourceContext["http"];
  /** The plan ids that this server issued, and the ids shown under each one (ADR-003 §5). */
  readonly plans: PlanRegistry;
  /** The time limit of one call, in milliseconds. */
  readonly timeoutMs: number;
}

/** A new plan id: `plan_` and 12 hex characters. */
export function newPlanId(): string {
  return `plan_${randomBytes(6).toString("hex")}`;
}

/** The fixed text of each source error code. It holds no provider text and no input (SEC-2). */
export const SOURCE_ERROR_TEXT: Readonly<Record<ErrorCode, string>> = Object.freeze({
  AUTH_MISSING: "No API key is set for this source.",
  AUTH_FAILED: "The source did not accept the API key.",
  BUDGET_EXCEEDED: "A budget limit stopped this call. Nothing more was spent.",
  RATE_LIMITED: "The source asked for fewer requests. Try again later.",
  UPSTREAM_ERROR: "The source failed or could not be reached.",
  TIMEOUT: "The source did not answer in time.",
  STORAGE_ERROR: "A local file could not be read or written.",
  NOT_FOUND: "This source cannot serve this search, or the named outbound offer is not in it. Search again.",
  INVALID_INPUT: "The source did not accept the search input.",
  SCHEMA_DRIFT: "The source answered in an unexpected form. Its data was not used.",
  LIVE_CALL_BLOCKED: "Live price calls are off, so this source was not called. The Live prices setting turns them on.",
  ILLEGAL_TRANSITION: "The source could not complete the call.",
  LEDGER_CORRUPT: "The source could not complete the call.",
});

/**
 * The message of a kept id that was not shown under the plan, or is no longer in the price cache
 * or the route links (ADR-003 §9 rule 2, M2-CEO-13 item 3).
 */
export function notFoundText(id: string): string {
  return `Offer ${id} was not shown under this plan_id in the last 15 minutes, or its price is too old. Search again, then keep.`;
}

/** The message of a plan id that this server did not issue, or that expired (M2-CEO-13 item 2). */
export const PLAN_TEXT =
  "Not valid at plan_id: use the plan_id of an earlier result from this server, at most 2 hours old. Leave plan_id out to start a new plan.";

/** The message of a place that is not a city id of the region or an allowed airport code. */
export function placeText(field: "origin" | "destination", anyAirport: boolean): string {
  const codes = anyAirport ? "an IATA airport code" : "the code of one of its airports";
  return `Not valid at ${field}: must be a city id of the region or ${codes}.`;
}

/** The message of an unknown region id. */
export const UNKNOWN_REGION = "Not valid at region: the region is not registered.";

/** The message of a route whose links cannot be built, with the link error code only. */
export function routeText(code: string): string {
  return `The train or bus links could not be built (${code}).`;
}

/** The data of every `price_search` result. */
export interface PriceSearchData {
  readonly plan_id: string;
  readonly region: string;
  readonly kind: KindInput["kind"];
  /** The currency that the sources were asked for. Null for trains, buses and a keep step. */
  readonly currency: string | null;
  readonly offers: OfferView[];
  readonly route_links: RouteLinkView[];
  readonly saved_item_ids: string[];
  readonly kept: KeptView[];
  readonly change: { readonly trip_id: string; readonly version: number; readonly summary: string; readonly changed: boolean } | null;
  readonly warnings: WarningView[];
  readonly budget_warnings: string[];
  /** Provider rows dropped by validation, and stale offers that were not returned. */
  readonly skipped: number;
  readonly cost: { readonly firecrawl_credits: number; readonly serpapi_searches: number };
}

function toolError(code: ErrorCode, message: string, now: Date): FailEnvelope {
  return fail(envelopeError(code, message, { source: PRICE_SEARCH_SOURCE }), { now, sources_failed: [PRICE_SEARCH_SOURCE] });
}

/**
 * A ledger failure with its envelope: a keep failure from the ledger operation (carried through
 * the store as a `ContractError`), or a trip store error with its ledger code.
 */
class LedgerFailure extends ContractError {
  readonly envelope: FailEnvelope;

  constructor(envelope: FailEnvelope) {
    super("INVALID_INPUT", "The ledger step failed.");
    this.envelope = envelope;
  }
}

/** Runs a trip store call. A store error becomes its ledger failure envelope (source `ledger`). */
async function ledgerStep<T>(deps: PriceDeps, step: () => Promise<T>): Promise<T> {
  try {
    return await step();
  } catch (error: unknown) {
    if (error instanceof LedgerFailure) {
      throw error;
    }
    throw new LedgerFailure(fail(errorFrom(error), { now: deps.now(), sources_failed: [LEDGER_SOURCE] }));
  }
}

/** Writes the drafts as shortlisted items in one change (ADR-003 §9 rule 2). */
async function writeKeep(deps: PriceDeps, tripId: TripId, drafts: readonly ShortlistDraft[]): Promise<{ save: SaveResult; entries: ShortlistEntry[]; summary: string }> {
  let entries: ShortlistEntry[] = [];
  let summary = "";
  const save = await ledgerStep(deps, () =>
    openTripStore(deps.env, { ...deps.store, now: deps.now }).update(tripId, (current) => {
      const result = shortlistItems(current, drafts, { now: deps.now, random: deps.random });
      if (!result.ok) {
        throw new LedgerFailure(result);
      }
      entries = result.entries;
      summary = result.op.summary;
      return result.op;
    }),
  );
  return { save, entries, summary };
}

/** The envelope of a keep step. `views` builds the output from the entry of each draft. */
async function keepResult(
  deps: PriceDeps,
  base: PriceSearchData,
  tripId: TripId,
  drafts: readonly ShortlistDraft[],
  views: (entries: readonly ShortlistEntry[]) => Pick<PriceSearchData, "offers" | "route_links" | "kept">,
): Promise<Envelope<PriceSearchData>> {
  const { save, entries, summary } = await writeKeep(deps, tripId, drafts);
  const now = deps.now();
  const data: PriceSearchData = {
    ...base,
    ...views(entries),
    saved_item_ids: [...new Set(entries.map((entry) => entry.item_id))],
    change: { trip_id: save.trip.id, version: save.trip.version, summary, changed: save.changed },
  };
  if (save.restoredFrom !== null) {
    return restoredPartial(data, save.restoredFrom, now);
  }
  return ok(data, { now, sources_ok: [LEDGER_SOURCE] });
}

/** The keep step of a call: the trip and the ids to keep. */
interface KeepStep {
  readonly tripId: TripId;
  readonly ids: readonly string[];
}

/** Trains and buses: route links, and their keep step. */
async function routeSearch(
  input: Extract<KindInput, { kind: "train" | "bus" }>,
  deps: PriceDeps,
  base: PriceSearchData,
  keep: KeepStep | undefined,
): Promise<Envelope<PriceSearchData>> {
  const now = deps.now();
  const mode: RouteMode = input.kind;
  const from = cityByIdOrAirport(input.origin, base.region);
  if (from === undefined) {
    return toolError("INVALID_INPUT", placeText("origin", false), now);
  }
  const to = cityByIdOrAirport(input.destination, base.region);
  if (to === undefined) {
    return toolError("INVALID_INPUT", placeText("destination", false), now);
  }
  const route = { from: from.id, to: to.id, date: input.date_from };
  let views: RouteLinkView[];
  try {
    views = regionRouteSources(base.region)
      .filter((source) => source.modes.includes(mode))
      .flatMap((source) => source.links(route))
      .map((link) => ({
        offer_id: offerId(["link", link.provider, route.from, route.to, route.date, mode]),
        kind: mode,
        title: `${from.name} → ${to.name} ${mode}`,
        provider: link.provider,
        label: link.label,
        url: link.url,
        link_kind: link.link_kind,
        enter_on_site: link.enter_on_site,
        from: route.from,
        to: route.to,
        date: route.date,
        price: null,
        price_note: ROUTE_PRICE_NOTE,
      }));
  } catch (error: unknown) {
    if (error instanceof RouteLinkError) {
      return toolError("INVALID_INPUT", routeText(error.code), now);
    }
    throw error;
  }
  if (keep === undefined) {
    deps.plans.show(base.plan_id, views.map((view) => view.offer_id));
    // No link source of the region serves this mode (M2-CEO-13 item 10).
    const warnings = views.length === 0 ? warningViews(["NO_ROUTE_LINKS"]) : [];
    return ok({ ...base, route_links: views, warnings }, { now, sources_ok: [...new Set(views.map((view) => view.provider))] });
  }
  const kept: RouteLinkView[] = [];
  for (const id of keep.ids) {
    const view = views.find((entry) => entry.offer_id === id);
    if (view === undefined || !deps.plans.wasShown(base.plan_id, id)) {
      return toolError("NOT_FOUND", notFoundText(id), now);
    }
    kept.push(view);
  }
  return keepResult(deps, base, keep.tripId, kept.map(routeDraft), (entries) => ({
    offers: [],
    route_links: kept,
    kept: kept.map((view, index) => keptRoute(view, pick(entries, index))),
  }));
}

/** The cache spec of one shown offer (kind `price_offer`). It holds no trip content and no key. */
export function offerSpec(backend: Offer["source"]["backend"], provider: string, region: string, id: string): CacheSpec {
  return { kind: "price_offer", backend, provider, capability: OFFER_CAPABILITY, region_id: region, options: { offer_id: id } };
}

/** Finds a shown offer of one of `sources` in the price cache. */
async function findOffer<Q>(cache: PriceCache, sources: readonly TieredSource<Q>[], region: string, id: string, now: Date): Promise<Offer | undefined> {
  for (const { source } of sources) {
    const provider = source.id.slice(source.id.indexOf(":") + 1);
    const read = await cache.get(offerSpec(source.backend, provider, region, id), offerSchema, now);
    if (read.hit) {
      return read.value;
    }
  }
  return undefined;
}

/**
 * The keep step of flights and stays: each id must have been shown under the plan, and the kept
 * offers come from the price cache (rule 2).
 */
async function keepOffers<Q>(deps: PriceDeps, base: PriceSearchData, sources: readonly TieredSource<Q>[], keep: KeepStep): Promise<Envelope<PriceSearchData>> {
  const cache = openPriceCache(deps.env);
  const now = deps.now();
  const offers: Offer[] = [];
  for (const id of keep.ids) {
    const offer = deps.plans.wasShown(base.plan_id, id) ? await findOffer(cache, sources, base.region, id, now) : undefined;
    if (offer === undefined || offerFreshness(offer, now) === "stale") {
      return toolError("NOT_FOUND", notFoundText(id), now);
    }
    offers.push(offer);
  }
  return keepResult(deps, base, keep.tripId, offers.map(offerDraft), (entries) => ({
    offers: offers.map((offer) => offerView(offer, offerFreshness(offer, now))),
    route_links: [],
    kept: offers.map((offer, index) => keptOffer(offer, pick(entries, index))),
  }));
}

/** The source errors of a run as envelope errors. */
function sourceErrors(outcome: RunOutcome): EnvelopeError[] {
  return outcome.errors.map((error) =>
    envelopeError(error.code, `${error.source}: ${SOURCE_ERROR_TEXT[error.code]}`, { source: error.source, retryable: error.retryable }),
  );
}

/** Runs the search through the runner, up to `deadline` (a `performance.now()` time), and builds the envelope. */
async function runSearch<Q extends object>(
  deps: PriceDeps,
  base: PriceSearchData,
  sources: readonly TieredSource<Q>[],
  query: Q,
  refresh: boolean,
  deadline: number,
): Promise<Envelope<PriceSearchData>> {
  const cache = openPriceCache(deps.env);
  const guard = deps.guard();
  const ctx: SourceContext = {
    env: deps.env,
    now: deps.now,
    guard,
    run: guard.openRun(),
    cache,
    planId: base.plan_id,
    refresh,
    fixtures: deps.fixtures,
    http: deps.http,
  };
  let outcome: RunOutcome;
  try {
    outcome = await deps.runner.run({ sources, query, ctx, timeoutMs: deadline - performance.now() });
  } catch (error: unknown) {
    // A code bug stopped the chain (M2-CEO-17). The sources before it can have spent credits, so
    // the failure still reports what the guard settled for this call (TIP-212).
    return thrownEnvelope(error, deps.now(), { credits_used: ctx.run.spent, serpapi_searches: ctx.run.searches, warnings: [...ctx.run.warnings] });
  }
  const now = deps.now();
  const views: OfferView[] = [];
  let stale = 0;
  let unstored = false;
  /** Per source: true when the source has an offer that is not stale. */
  const shownBySource = new Map<string, boolean>();
  for (const offer of outcome.offers) {
    const sourceId = `${offer.source.backend}:${offer.source.provider}`;
    const freshness = offerFreshness(offer, now);
    shownBySource.set(sourceId, shownBySource.get(sourceId) === true || freshness !== "stale");
    if (freshness === "stale") {
      // A stale price is never shown as a current price (ADR-003 §4).
      stale += 1;
      continue;
    }
    // The cache never throws. A failed write means that a later keep finds nothing, so the
    // result says so (M2-CEO-18).
    const stored = await cache.set(offerSpec(offer.source.backend, offer.source.provider, base.region, offer.offer_id), offer, offer.fetched_at, now);
    unstored ||= !stored.stored;
    views.push(offerView(offer, freshness));
  }
  // A later keep under this plan takes only these ids (M2-CEO-13 item 3).
  deps.plans.show(base.plan_id, views.map((view) => view.offer_id));
  const warnings: PriceWarning[] = [...outcome.warnings];
  if (unstored) {
    warnings.push("KEEP_UNAVAILABLE");
  }
  if ([...shownBySource.values()].includes(false)) {
    // Every offer of a source was stale. The provider answered, so no fallback ran (M2-CEO-18).
    warnings.push("ALL_STALE");
  }
  if (outcome.budget_warnings.includes("COST_ABOVE_ESTIMATE")) {
    // The budget code also gets a plain note (M2-CEO-21 rule 5).
    warnings.push("COST_ABOVE_ESTIMATE");
  }
  const data: PriceSearchData = {
    ...base,
    offers: views,
    warnings: warningViews(warnings),
    budget_warnings: outcome.budget_warnings,
    skipped: outcome.skipped + stale,
    cost: outcome.cost,
  };
  const meta = {
    now,
    credits_used: outcome.cost.firecrawl_credits,
    cache_hit: outcome.cache_hit,
    sources_ok: outcome.sources_ok,
    sources_failed: outcome.sources_failed,
    // Sources with no key that sent no request while a later source answered (M2-CEO-17).
    ...(outcome.sources_skipped.length > 0 ? { sources_skipped: outcome.sources_skipped } : {}),
    // A failure has no data, so the cost and the warning codes also go here (M2-CEO-18).
    serpapi_searches: outcome.cost.serpapi_searches,
    warnings: [...new Set<string>([...warnings, ...outcome.budget_warnings])],
  };
  const [first, ...rest] = sourceErrors(outcome);
  if (first === undefined) {
    return ok(data, meta);
  }
  if (views.length === 0 && outcome.sources_ok.length === 0) {
    return fail([first, ...rest], meta);
  }
  return partial(data, [first, ...rest], meta);
}

/** What a flight or stay call does: search up to the deadline, or the keep step. */
interface Step {
  readonly keep: KeepStep | undefined;
  readonly refresh: boolean;
  /** A `performance.now()` time. */
  readonly deadline: number;
}

/** Runs the search, or the keep step when the call has `keep`. */
async function searchOrKeep<Q extends object>(deps: PriceDeps, base: PriceSearchData, sources: readonly TieredSource<Q>[], query: Q, step: Step): Promise<Envelope<PriceSearchData>> {
  if (step.keep === undefined) {
    return runSearch(deps, base, sources, query, step.refresh, step.deadline);
  }
  return keepOffers(deps, base, sources, step.keep);
}

/** Flights: checks the query with the flight source schema, then searches or keeps. */
async function flightSearch(input: Extract<KindInput, { kind: "flight" }>, deps: PriceDeps, base: PriceSearchData, prices: RegionPrices, step: Step): Promise<Envelope<PriceSearchData>> {
  const now = deps.now();
  const parsed = flightQuerySchema.safeParse({
    kind: "flight",
    origin: input.origin,
    destination: input.destination,
    date_from: input.date_from,
    date_to: input.date_to,
    adults: input.adults,
    children_ages: input.children_ages,
    currency: base.currency ?? undefined,
    region: base.region,
    outbound_offer_id: input.outbound_offer_id,
  });
  if (!parsed.success) {
    return toolError("INVALID_INPUT", describeIssue(parsed.error), now);
  }
  // A flight place is a city id of the region, or any IATA airport code (the source takes both).
  for (const field of ["origin", "destination"] as const) {
    const value = parsed.data[field];
    if (cityById(value, base.region) === undefined && !/^[A-Z]{3}$/.test(value)) {
      return toolError("INVALID_INPUT", placeText(field, true), now);
    }
  }
  const sources = tieredSources(prices.flight, FLIGHT_SOURCES);
  return searchOrKeep(deps, base, sources, parsed.data, step);
}

/** Stays: resolves the city, checks the query with the stay source schema, then searches or keeps. */
async function staySearch(input: Extract<KindInput, { kind: "stay" }>, deps: PriceDeps, base: PriceSearchData, prices: RegionPrices, step: Step): Promise<Envelope<PriceSearchData>> {
  const now = deps.now();
  const city = cityByIdOrAirport(input.destination, base.region);
  if (city === undefined) {
    return toolError("INVALID_INPUT", placeText("destination", false), now);
  }
  const parsed = stayQuerySchema.safeParse({
    kind: "stay",
    destination: city.id,
    date_from: input.date_from,
    date_to: input.date_to,
    adults: input.adults,
    children_ages: input.children_ages,
    rooms: input.rooms,
    stay_type: input.stay_type,
    currency: base.currency ?? undefined,
    region: base.region,
  });
  if (!parsed.success) {
    return toolError("INVALID_INPUT", describeIssue(parsed.error), now);
  }
  const sources = tieredSources(prices.stay, STAY_SOURCES);
  return searchOrKeep(deps, base, sources, parsed.data, step);
}

/**
 * The currency to ask for (ADR-003 §9 rule 5): the trip currency with a `trip_id`, else the
 * region currency. Null for a keep step: it asks no source.
 */
async function currencyOf(input: KindInput, deps: PriceDeps, regionCurrency: string): Promise<string | null> {
  const tripId = input.trip_id;
  if (input.keep !== undefined) {
    return null;
  }
  if (tripId === undefined) {
    return regionCurrency;
  }
  const loaded = await ledgerStep(deps, () => openTripStore(deps.env, { ...deps.store, now: deps.now }).load(tripId));
  return loaded.trip.currency;
}

/**
 * The keep step of the input, or the fixed text of a missing `trip_id` or `plan_id`. A keep
 * needs both: the trip to write, and the plan whose search showed the ids (M2-CEO-13 item 3).
 */
function keepStepOf(input: KindInput): KeepStep | string | undefined {
  const { keep, trip_id: tripId } = input;
  if (keep === undefined) {
    return undefined;
  }
  if (tripId === undefined) {
    return RULES.keepTrip;
  }
  return input.plan_id === undefined ? RULES.keepPlan : { tripId, ids: keep };
}

/** `price_search` (ADR-003 §9). */
export async function priceSearch(raw: unknown, deps: PriceDeps): Promise<Envelope<PriceSearchData>> {
  const deadline = performance.now() + deps.timeoutMs;
  const now = deps.now();
  const checked = priceSearchInputSchema.safeParse(raw);
  if (!checked.success) {
    return toolError("INVALID_INPUT", describeIssue(checked.error), now);
  }
  const input = kindInputSchema.parse(checked.data);
  const keep = keepStepOf(input);
  if (typeof keep === "string") {
    return toolError("INVALID_INPUT", keep, now);
  }
  // The server owns plan ids (M2-CEO-13 item 2).
  if (input.plan_id !== undefined && !deps.plans.isLive(input.plan_id, now)) {
    return toolError("INVALID_INPUT", PLAN_TEXT, now);
  }
  const region = input.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(region);
  const prices = regionPrices(region);
  if (locale === undefined || prices === undefined) {
    return toolError("INVALID_INPUT", UNKNOWN_REGION, now);
  }
  const base: PriceSearchData = {
    plan_id: input.plan_id ?? deps.plans.issue(now),
    region,
    kind: input.kind,
    currency: null,
    offers: [],
    route_links: [],
    saved_item_ids: [],
    kept: [],
    change: null,
    warnings: [],
    budget_warnings: [],
    skipped: 0,
    cost: { firecrawl_credits: 0, serpapi_searches: 0 },
  };
  if (input.kind === "train" || input.kind === "bus") {
    return routeSearch(input, deps, base, keep);
  }
  const priced = { ...base, currency: await currencyOf(input, deps, locale.currency) };
  const step: Step = { keep, refresh: input.refresh === true, deadline };
  return input.kind === "flight" ? flightSearch(input, deps, priced, prices, step) : staySearch(input, deps, priced, prices, step);
}

/**
 * Runs {@link priceSearch}. Any throw becomes a failure envelope, never a raw error
 * (M1-CEO-12): a trip store error keeps its ledger code and fixed message (source `ledger`), a
 * keep failure returns the operation's own envelope, a `ContractError` keeps its code and fixed
 * message, and anything else is `INVALID_INPUT` with fixed text.
 */
export async function runPriceSearch(raw: unknown, deps: PriceDeps): Promise<Envelope<unknown>> {
  try {
    return await priceSearch(raw, deps);
  } catch (error: unknown) {
    if (error instanceof LedgerFailure) {
      return error.envelope;
    }
    return thrownEnvelope(error, deps.now(), {});
  }
}

/**
 * The failure envelope of a thrown value: a `ContractError` keeps its code and fixed message, and
 * anything else is `INVALID_INPUT` with fixed text. `spent` is what the call spent before the
 * throw, when it ran price sources.
 */
function thrownEnvelope(error: unknown, now: Date, spent: Pick<MetaOptions, "credits_used" | "serpapi_searches" | "warnings">): FailEnvelope {
  const known = isContractError(error) ? error : new ContractError("INVALID_INPUT", UNEXPECTED_ERROR);
  return fail(envelopeError(known.code, known.message, { source: PRICE_SEARCH_SOURCE, retryable: known.retryable }), {
    now,
    ...spent,
    sources_failed: [PRICE_SEARCH_SOURCE],
  });
}
