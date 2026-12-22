// The `trend_scout` handler (TIP-309, plan §3 J6 and §4.8).
//
// It checks in this order: the input, the live gate, both keys, the plan id. A refusal makes no
// request and writes no usage line. Fixture mode replays saved responses, so it needs no gate and
// no key. Then it runs one trend run (run.ts) with a 90 second limit and the MCP cancel signal.
//
// Errors hold source ids, codes and fixed text only (SEC-2). Nothing throws out of
// {@link runTrendScout}.
import { randomInt } from "node:crypto";
import { ContractError, envelopeError, type RandomIndex, fail, isContractError, ok, partial, type Envelope, type EnvelopeError, type ErrorCode, type FailEnvelope } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import type { TripStoreOptions } from "../../ledger/store/index.js";
import { describeIssue } from "../../ledger/ops/result.js";
import type { BudgetGuard, RunBudget } from "../../net/budget/guard.js";
import { openPriceCache } from "../../net/cache/cache.js";
import { firecrawlConfigured } from "../../net/clients/firecrawl.js";
import { googlePlacesConfigured } from "../../net/clients/google-places.js";
import { isFixtureMode, isLiveAllowed } from "../../net/live-gate.js";
import type { FixtureReplay, SourceContext } from "../../prices/source.js";
import type { PlacesReplay } from "../../providers/google-places/index.js";
import { cityById } from "../../regions/index.js";
import { localDate } from "../../trends/score.js";
import { UNEXPECTED_ERROR } from "../ledger/envelope.js";
import { GOOGLE_KEY_SETUP } from "../places/handler.js";
import { PLAN_TEXT } from "../prices/handler.js";
import { keepTrends, shownFor, type TrendKeepData } from "./keep.js";
import type { PlanRegistry } from "../prices/plans.js";
import { openTrendBudget, runTrend, TREND_SCOUT_SOURCE, type TrendScoutData } from "./run.js";
import { START_AHEAD_MAX_DAYS, TREND_RULES, trendScoutInputSchema } from "./schemas.js";

/** The time limit of one `trend_scout` call: 90 seconds, as `price_search` (plan §4.8). */
export const TREND_SCOUT_TIMEOUT_MS = 90_000;

/** The setup step of a missing Firecrawl key. */
export const FIRECRAWL_KEY_SETUP =
  "Add your Firecrawl API key in the Tipster plugin settings (Firecrawl API key), then restart Claude Code. The health tool shows whether the key is set. Never paste a key into the chat.";

/** The fixed text of each error code. It holds no provider text and no input (SEC-2). */
export const TREND_ERROR_TEXT: Readonly<Record<ErrorCode, string>> = Object.freeze({
  AUTH_MISSING: "A trend run needs a Firecrawl API key and a Google Places API key in the Tipster plugin settings.",
  AUTH_FAILED: "A provider did not accept its API key. Check the keys in the Tipster plugin settings.",
  BUDGET_EXCEEDED: "A budget limit stopped part of the trend run. Nothing more was spent.",
  RATE_LIMITED: "A provider asked for fewer requests. Try again later.",
  UPSTREAM_ERROR: "A provider failed or could not be reached.",
  TIMEOUT: "The trend run did not finish in time. The result holds what finished.",
  STORAGE_ERROR: "A local file could not be read or written.",
  NOT_FOUND: "A provider found nothing for part of the trend run.",
  INVALID_INPUT: "A provider did not accept part of the trend run.",
  SCHEMA_DRIFT: "A provider answered in an unexpected form. That data was not used.",
  LIVE_CALL_BLOCKED: "Live calls are off, so no trend run started. The Live prices setting turns them on.",
  ILLEGAL_TRANSITION: "The trend run could not be completed.",
  LEDGER_CORRUPT: "The trend run could not be completed.",
});

/** What the handler reads besides its input. Tests inject each part. */
export interface TrendScoutDeps {
  readonly env: Env;
  readonly now: () => Date;
  /** The budget guard of the server process (ADR-003 §5). */
  readonly guard: () => BudgetGuard;
  /** The plan ids that this server issued, shared with the other tools (M2-CEO-13). */
  readonly plans: PlanRegistry;
  /** Random source for new item ids (the keep step). Defaults to `crypto.randomInt`. */
  readonly random?: RandomIndex | undefined;
  /** Trip store options (the keep step), for example a file system wrapper that injects faults. */
  readonly store?: Omit<TripStoreOptions, "dataDir" | "now"> | undefined;
  readonly fixtures?: FixtureReplay | undefined;
  readonly placeFixtures?: PlacesReplay | undefined;
  readonly http?: SourceContext["http"];
  /** The time limit of one call, in milliseconds. */
  readonly timeoutMs: number;
}

/** The local date of `now` in `timeZone`, plus `days`, as `YYYY-MM-DD`. */
export function dateIn(now: Date, timeZone: string, days = 0): string {
  const { year, month, day } = localDate(now.getTime(), timeZone);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

/** `date` plus `days`, as `YYYY-MM-DD`. */
export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function refused(code: ErrorCode, message: string, now: Date, source: string = TREND_SCOUT_SOURCE): FailEnvelope {
  return fail(envelopeError(code, message, { source }), { now, sources_failed: [source] });
}

/** The errors of the missing keys, each with its setup step. */
function missingKeys(env: Env): EnvelopeError[] {
  const keys = [
    { configured: firecrawlConfigured(env), source: "firecrawl", message: `No Firecrawl API key is set. ${FIRECRAWL_KEY_SETUP}` },
    { configured: googlePlacesConfigured(env), source: "google_places", message: `No Google Places API key is set. ${GOOGLE_KEY_SETUP}` },
  ];
  return keys.filter((key) => !key.configured).map((key) => envelopeError("AUTH_MISSING", key.message, { source: key.source }));
}

/** The abort signal and the time left of one call. */
interface CallLimit {
  readonly signal: AbortSignal;
  readonly timeLeftMs: () => number;
}

/** `trend_scout`. `spent` gets the run budget before the first call, so a failure still reports credits. */
async function scout(raw: unknown, deps: TrendScoutDeps, limit: CallLimit, spent: { budget?: RunBudget }): Promise<Envelope<TrendScoutData | TrendKeepData>> {
  const now = deps.now();
  const checked = trendScoutInputSchema.safeParse(raw);
  if (!checked.success) {
    return refused("INVALID_INPUT", describeIssue(checked.error), now);
  }
  const input = checked.data;
  // The keep step (TIP-230): no live gate, no key, no budget and no cache, because no provider runs.
  if (input.keep !== undefined) {
    if (input.trip_id === undefined) {
      return refused("INVALID_INPUT", TREND_RULES.keepTrip, now);
    }
    if (input.plan_id === undefined) {
      return refused("INVALID_INPUT", TREND_RULES.keepPlan, now);
    }
    if (!deps.plans.isLive(input.plan_id, now)) {
      return refused("INVALID_INPUT", PLAN_TEXT, now);
    }
    const keepDeps = { env: deps.env, now: deps.now, random: deps.random ?? ((size: number) => randomInt(size)), store: deps.store ?? {}, shown: shownFor(deps.plans) };
    return keepTrends(keepDeps, input.trip_id, input.plan_id, input.keep);
  }
  if (input.trip_id !== undefined) {
    return refused("INVALID_INPUT", TREND_RULES.tripOnly, now);
  }
  if (input.city === undefined || input.window_days === undefined) {
    return refused("INVALID_INPUT", TREND_RULES.search, now);
  }
  const city = cityById(input.city);
  if (city === undefined) {
    return refused("INVALID_INPUT", TREND_RULES.city, now);
  }
  const today = dateIn(now, city.time_zone);
  const start = input.start ?? today;
  if (start < today || start > dateIn(now, city.time_zone, START_AHEAD_MAX_DAYS)) {
    return refused("INVALID_INPUT", TREND_RULES.start, now);
  }
  if (!isFixtureMode(deps.env)) {
    if (!isLiveAllowed(deps.env)) {
      return refused("LIVE_CALL_BLOCKED", TREND_ERROR_TEXT.LIVE_CALL_BLOCKED, now);
    }
    const [first, ...rest] = missingKeys(deps.env);
    if (first !== undefined) {
      return fail([first, ...rest], { now, sources_failed: [first, ...rest].map((error) => error.source) });
    }
  }
  // The server owns plan ids (M2-CEO-13 item 2).
  if (input.plan_id !== undefined && !deps.plans.isLive(input.plan_id, now)) {
    return refused("INVALID_INPUT", PLAN_TEXT, now);
  }
  const planId = input.plan_id ?? deps.plans.issue(now);
  const guard = deps.guard();
  const budget = openTrendBudget(guard);
  spent.budget = budget;
  const report = await runTrend(
    {
      city,
      window: { start, end: addDays(start, input.window_days - 1) },
      windowDays: input.window_days,
      start: input.start,
      category: input.category,
      limit: input.limit ?? 10,
      planId,
    },
    {
      env: deps.env,
      now: deps.now,
      guard,
      budget,
      cache: openPriceCache(deps.env),
      refresh: input.refresh,
      fixtures: deps.fixtures,
      placeFixtures: deps.placeFixtures,
      http: deps.http,
      ...limit,
    },
  );
  const meta = {
    now: deps.now(),
    credits_used: budget.spent,
    cache_hit: report.cacheHit,
    sources_ok: report.sourcesOk,
    sources_failed: report.sourcesFailed,
    warnings: report.warnings,
  };
  const errors = report.errors.map((error) =>
    envelopeError(error.code, TREND_ERROR_TEXT[error.code], { source: error.source, retryable: error.retryable }),
  );
  if (report.data === null) {
    // No social search answered, so at least one call failed and the list is not empty.
    return fail(errors as [EnvelopeError, ...EnvelopeError[]], meta);
  }
  // A later keep takes only what this run showed (M2-CEO-13 item 3).
  shownFor(deps.plans).show(planId, report.shown, deps.now());
  const [first, ...rest] = errors;
  return first === undefined ? ok(report.data, meta) : partial(report.data, [first, ...rest], meta);
}

/**
 * Runs `trend_scout`. Any throw becomes a failure envelope, never a raw error (M1-CEO-12): a
 * `ContractError` keeps its code and its own fixed message, for example that the data folder is
 * not set, and anything else is `INVALID_INPUT` with fixed text.
 */
export async function runTrendScout(raw: unknown, deps: TrendScoutDeps, cancel?: AbortSignal): Promise<Envelope<TrendScoutData | TrendKeepData>> {
  const end = performance.now() + deps.timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, deps.timeoutMs);
  const limit: CallLimit = {
    signal: cancel === undefined ? controller.signal : AbortSignal.any([controller.signal, cancel]),
    timeLeftMs: () => Math.max(0, end - performance.now()),
  };
  const spent: { budget?: RunBudget } = {};
  try {
    return await scout(raw, deps, limit, spent);
  } catch (error: unknown) {
    const known = isContractError(error) ? error : new ContractError("INVALID_INPUT", UNEXPECTED_ERROR);
    return fail(envelopeError(known.code, known.message, { source: TREND_SCOUT_SOURCE, retryable: known.retryable }), {
      now: deps.now(),
      credits_used: spent.budget?.spent ?? 0,
      sources_failed: [TREND_SCOUT_SOURCE],
    });
  } finally {
    clearTimeout(timer);
  }
}
