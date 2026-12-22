// The source runner: the one seam that decides which price sources a `price_search` call runs,
// and in which order (TIP-207). TIP-218 gives the full fallback chain of ADR-003 §6,
// `fallbackChainRunner`, with the review rulings of M2-CEO-17:
// 1. It walks the region's tiers in order: primary (Firecrawl), then fallback (SerpApi), then
//    opt_in (trvl). Inside a tier, every source runs, one after the other, also when an earlier
//    source of the tier answered. For stays that is Booking.com and Agoda (ADR-003 §6).
// 2. It stops at the first tier that gives an answer: at least one offer, or a valid empty
//    result (a result with no error, for example `NO_RESULTS`). An empty answer is an answer
//    (ADR-003 A4), so no fallback quota is spent on it.
// 3. It goes to the next tier only when every source of the tier failed with a fallback
//    trigger. Only an error with a Tipster code (a ContractError, for example a ClientError)
//    can be a trigger:
//    - T1 no key: the source is not configured, or it throws `AUTH_MISSING`.
//    - T2 budget refusal: `BUDGET_EXCEEDED` (lookup limit, plan cap, Firecrawl monthly cap,
//      SerpApi monthly or per-plan limit).
//    - T3 provider error after retries: `AUTH_FAILED`, `RATE_LIMITED`, `UPSTREAM_ERROR`,
//      `TIMEOUT`, `SCHEMA_DRIFT`.
//    - A source that cannot serve the query: a returned result with no offers and a `NOT_FOUND`
//      error (M2-CEO-10). With `outbound_offer_id` in the query, `NOT_FOUND` means "search
//      again", so it is an answer. A thrown `NOT_FOUND` (the provider says that the place does
//      not exist) is also an answer. Both stop the chain.
// 4. It stops at once at a thrown `LIVE_CALL_BLOCKED` or `INVALID_INPUT`. Neither is a fallback
//    trigger, and the next source would fail in the same way. The sources after it do not run.
//    When the live gate is closed and fixture mode is off, a source with no key also gives
//    `LIVE_CALL_BLOCKED`, so the user first learns that live prices are off.
// 5. A throw with no Tipster code (a code bug, for example a TypeError) stops the chain. The
//    runner throws it on, and the tool answers with its fixed text.
// 6. T4: an `opt_in` source that is not configured (trvl is off, the default) does not run and
//    gives no error. Off is the user's choice, not a failure.
// 7. A primary or fallback source with no key sends no request. When a later source answers,
//    it goes into `sources_skipped`, not into `errors` (M2-CEO-17). When no source answers, it
//    gives `AUTH_MISSING`, so the skill can name the missing key (J8). Every other failure of a
//    skipped tier stays in `errors`, so the result is partial.
// 8. It stops at the time limit of the call (M2-CEO-13 item 11). It aborts `ctx.signal`, so no
//    retry and no new HTTP attempt starts. The source that is still running and the sources of
//    its tier that did not start get `TIMEOUT`, and no later tier starts. The cost that the run
//    budget shows for the running source is counted. Its reservation settles when the call
//    ends, which can be after the tool returns, so a paid source adds `COST_MAY_BE_INCOMPLETE`.
// 9. It counts the cost of every source that ended, also of one that threw (M2-CEO-13 item 8).
// 10. It sorts the offers by amount within each kind and flight direction, and drops a repeated
//     offer id (M2-CEO-13 item 7).
import { isContractError, type ErrorCode, type Offer } from "../contracts/index.js";
import type { BudgetWarning, RunBudget } from "../net/budget/guard.js";
import { ClientError } from "../net/clients/errors.js";
import { isFixtureMode, isLiveAllowed } from "../net/live-gate.js";
import type { PriceTier } from "../regions/prices.js";
import type { Cost, PriceSource, PriceSourceId, SourceContext, SourceError, SourceResult, SourceWarning } from "./source.js";

/** One source of a region with its tier. */
export interface TieredSource<Q> {
  readonly source: PriceSource<Q>;
  readonly tier: PriceTier;
}

/** What a runner runs: the region's sources for one kind, in order, and the query. */
export interface RunRequest<Q extends object> {
  readonly sources: readonly TieredSource<Q>[];
  readonly query: Q;
  readonly ctx: SourceContext;
  /** Milliseconds that the run may take. No limit when undefined. 0 or less starts no source. */
  readonly timeoutMs?: number;
}

/** A source that the chain skipped with no request, because it has no key (M2-CEO-17). */
export interface SkippedSource {
  readonly source: PriceSourceId;
  readonly code: "AUTH_MISSING";
}

/** The merged result of the sources that a runner ran. */
export interface RunOutcome {
  /** Sorted by amount within each kind and flight direction. Each offer id once. */
  readonly offers: Offer[];
  /** Provider rows dropped by validation, over all sources. */
  readonly skipped: number;
  /** Search warnings, each code once. */
  readonly warnings: SourceWarning[];
  /** Budget guard warnings, each code once. */
  readonly budget_warnings: BudgetWarning[];
  /** One entry per failed call or source, the failed sources of skipped tiers included. Codes only. */
  readonly errors: SourceError[];
  /** Sources that returned a result with offers, or a result with no error. */
  readonly sources_ok: PriceSourceId[];
  /** Sources in `errors`: they threw, timed out, returned errors and no offers, or had no key while no source answered. */
  readonly sources_failed: PriceSourceId[];
  /** Sources with no key that sent no request, while a later source answered (M2-CEO-17). */
  readonly sources_skipped: SkippedSource[];
  /**
   * What the sources cost: the cost of each result, and the credits and searches that the
   * guard settled for a source that threw or timed out (M2-CEO-13 item 8, M2-CEO-17).
   */
  readonly cost: Cost;
  /** True when at least one source returned a result and every returned result came from the cache. */
  readonly cache_hit: boolean;
}

/** Decides which sources run, and runs them. */
export interface SourceRunner {
  /** @throws the error of a source that threw a value with no Tipster code (M2-CEO-17). */
  run<Q extends object>(request: RunRequest<Q>): Promise<RunOutcome>;
}

/** The tiers in chain order (ADR-003 §6). */
export const TIER_ORDER: readonly PriceTier[] = ["primary", "fallback", "opt_in"];

/** Thrown codes that stop the run at once. They are not fallback triggers (ADR-003 §6). */
export const HALT_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["LIVE_CALL_BLOCKED", "INVALID_INPUT"]);

/** Codes of a failed source that send the chain to the next tier: T1, T2 and T3 (ADR-003 §6). */
export const TRIGGER_CODES: ReadonlySet<ErrorCode> = new Set<ErrorCode>([
  "AUTH_MISSING",
  "BUDGET_EXCEEDED",
  "AUTH_FAILED",
  "RATE_LIMITED",
  "UPSTREAM_ERROR",
  "TIMEOUT",
  "SCHEMA_DRIFT",
]);

/** The error of a source, as codes only. */
function errorOf(code: ErrorCode, source: PriceSourceId): SourceError {
  const { retryable } = new ClientError(code, source, { sent: false });
  return { code, source, retryable };
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** The group of an offer for sorting: its kind, and the direction of a flight. */
function groupOf(offer: Offer): string {
  return offer.kind === "flight" ? `flight:${offer.details.direction}` : offer.kind;
}

/**
 * The offers with each offer id once (the first one), sorted by amount within each group. The
 * groups keep the order in which they first appear. `Array.prototype.sort` is stable, so equal
 * amounts keep their order.
 */
export function orderOffers(offers: readonly Offer[]): Offer[] {
  const seen = new Set<string>();
  const kept: Offer[] = [];
  for (const offer of offers) {
    if (!seen.has(offer.offer_id)) {
      seen.add(offer.offer_id);
      kept.push(offer);
    }
  }
  const groups = unique(kept.map(groupOf));
  return kept.sort((a, b) => groups.indexOf(groupOf(a)) - groups.indexOf(groupOf(b)) || a.price.amount_minor - b.price.amount_minor);
}

const TIMED_OUT = Symbol("timed out");

/** The time limit of one run. */
interface Deadline {
  /** Resolves when the limit passes. Never resolves without a limit. */
  readonly expired: Promise<typeof TIMED_OUT>;
  readonly passed: () => boolean;
  /** The milliseconds left before the limit, never below 0. Infinity without a limit. */
  readonly left: () => number;
  readonly clear: () => void;
}

/**
 * The time limit of a run. `passed` also reads the clock, so a source that ends after the limit
 * but before the timer fires does not let the next tier start. `onExpire` runs when the timer
 * fires.
 */
function deadlineOf(timeoutMs: number | undefined, onExpire: () => void): Deadline {
  const end = performance.now() + (timeoutMs ?? Number.POSITIVE_INFINITY);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<typeof TIMED_OUT>((resolve) => {
    if (timeoutMs !== undefined && timeoutMs > 0) {
      timer = setTimeout(() => {
        onExpire();
        resolve(TIMED_OUT);
      }, timeoutMs);
    }
  });
  return {
    expired,
    passed: () => performance.now() >= end,
    left: () => Math.max(0, end - performance.now()),
    clear: () => {
      clearTimeout(timer);
    },
  };
}

/** The settled credits and searches of a run budget. */
function spendOf(run: RunBudget): Cost {
  return { firecrawl_credits: run.spent, serpapi_searches: run.searches };
}

type Settled = { readonly ok: true; readonly result: SourceResult } | { readonly ok: false; readonly error: unknown };

/** Runs one search. The returned promise never rejects, so a call that ends after the limit leaves no unhandled rejection. */
async function settle<Q>(source: PriceSource<Q>, query: Q, ctx: SourceContext): Promise<Settled> {
  try {
    return { ok: true, result: await source.search(query, ctx) };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

/**
 * How a tier ended:
 * - `answer`: a source gave offers, a valid empty result or another answer. The chain stops.
 * - `next`: every source failed with a fallback trigger. The chain goes to the next tier.
 * - `halt`: a stop code or the time limit. The chain stops.
 */
type TierEnd = "answer" | "next" | "halt";

/** The state of one run over all tiers. */
class ChainRun<Q extends object> {
  private readonly results: SourceResult[] = [];
  private readonly errors: SourceError[] = [];
  private readonly ok: PriceSourceId[] = [];
  private readonly failed: PriceSourceId[] = [];
  private readonly warnings: SourceWarning[] = [];
  /** The `AUTH_MISSING` errors of sources with no key. They move to `sources_skipped` when a source answers. */
  private readonly noKey = new Set<SourceError>();
  private thrown: Cost = { firecrawl_credits: 0, serpapi_searches: 0 };
  /** True when the live gate is closed and fixture mode is off: no source can call a provider. */
  private readonly blocked: boolean;
  /** True when the query names an outbound offer: a `NOT_FOUND` then means "search again". */
  private readonly pinned: boolean;

  constructor(
    private readonly query: Q,
    private readonly ctx: SourceContext,
    private readonly deadline: Deadline,
  ) {
    this.blocked = !isLiveAllowed(ctx.env) && !isFixtureMode(ctx.env);
    this.pinned = (query as { readonly outbound_offer_id?: unknown }).outbound_offer_id !== undefined;
  }

  /**
   * Runs the sources of one tier in order, and says how the tier ended.
   *
   * @throws the error of a source that threw a value with no Tipster code.
   */
  async tier(entries: readonly TieredSource<Q>[]): Promise<TierEnd> {
    let end: TierEnd = "next";
    for (const { source, tier } of entries) {
      if (!source.configured(this.ctx.env)) {
        if (tier === "opt_in") {
          // T4: an opt-in source that is off gives no error.
          continue;
        }
        if (this.blocked) {
          // Live prices are off: say that first (M2-CEO-17).
          this.fail(errorOf("LIVE_CALL_BLOCKED", source.id));
          return "halt";
        }
        // T1: no key, so no request.
        const error = errorOf("AUTH_MISSING", source.id);
        this.noKey.add(error);
        this.fail(error);
        continue;
      }
      if (end === "halt") {
        // The time limit passed: no other source starts.
        this.fail(errorOf("TIMEOUT", source.id));
        continue;
      }
      const before = spendOf(this.ctx.run);
      if (this.deadline.passed()) {
        end = "halt";
        this.fail(errorOf("TIMEOUT", source.id));
        continue;
      }
      const settled = await Promise.race([settle(source, this.query, this.ctx), this.deadline.expired]);
      if (settled === TIMED_OUT) {
        // The call still runs. Count what the run budget shows now, and warn that a paid call
        // can still settle after the tool returns (M2-CEO-17).
        this.addSpend(before);
        if (source.backend !== "trvl") {
          this.warnings.push("COST_MAY_BE_INCOMPLETE");
        }
        end = "halt";
        this.fail(errorOf("TIMEOUT", source.id));
        continue;
      }
      if (!settled.ok) {
        if (!isContractError(settled.error)) {
          // A code bug, not a provider failure: stop the chain (M2-CEO-17).
          throw settled.error;
        }
        // The guard settled what the call spent before it threw: count it (M2-CEO-13 item 8).
        this.addSpend(before);
        const { code } = settled.error;
        this.fail(errorOf(code, source.id));
        if (HALT_CODES.has(code)) {
          return "halt";
        }
        if (!TRIGGER_CODES.has(code)) {
          end = "answer";
        }
        continue;
      }
      const { result } = settled;
      this.results.push(result);
      this.errors.push(...result.errors);
      if (result.offers.length === 0 && result.errors.length > 0) {
        this.failed.push(source.id);
        if (!this.cannotServe(result)) {
          end = "answer";
        }
      } else {
        this.ok.push(source.id);
        end = "answer";
      }
    }
    return end;
  }

  /** True when a returned result with no offers is a trigger: each error is a trigger, or `NOT_FOUND` for a query with no outbound offer (M2-CEO-10). */
  private cannotServe(result: SourceResult): boolean {
    return result.errors.every((error) => TRIGGER_CODES.has(error.code) || (error.code === "NOT_FOUND" && !this.pinned));
  }

  /** Adds what the run budget settled since `before` to the cost of the sources that threw or timed out. */
  private addSpend(before: Cost): void {
    const after = spendOf(this.ctx.run);
    this.thrown = {
      firecrawl_credits: this.thrown.firecrawl_credits + after.firecrawl_credits - before.firecrawl_credits,
      serpapi_searches: this.thrown.serpapi_searches + after.serpapi_searches - before.serpapi_searches,
    };
  }

  private fail(error: SourceError): void {
    this.errors.push(error);
    this.failed.push(error.source);
  }

  /** The merged outcome of every source that ran. */
  outcome(): RunOutcome {
    const { results, thrown } = this;
    // A source with no key is skipped, not failed, when a source answered (M2-CEO-17).
    const skipped = this.ok.length > 0 ? [...this.noKey] : [];
    const skippedIds = new Set(skipped.map((error) => error.source));
    return {
      offers: orderOffers(results.flatMap((result) => result.offers)),
      skipped: results.reduce((sum, result) => sum + result.skipped, 0),
      warnings: unique([...results.flatMap((result) => result.warnings), ...this.warnings]),
      // The warnings of calls that threw come from the run budget (M2-CEO-18).
      budget_warnings: unique([...results.flatMap((result) => result.budget_warnings), ...this.ctx.run.warnings]),
      errors: this.errors.filter((error) => !skipped.includes(error)),
      sources_ok: this.ok,
      sources_failed: this.failed.filter((id) => !skippedIds.has(id)),
      sources_skipped: skipped.map((error) => ({ source: error.source, code: "AUTH_MISSING" })),
      cost: {
        firecrawl_credits: results.reduce((sum, result) => sum + result.cost.firecrawl_credits, thrown.firecrawl_credits),
        serpapi_searches: results.reduce((sum, result) => sum + result.cost.serpapi_searches, thrown.serpapi_searches),
      },
      cache_hit: results.length > 0 && results.every((result) => result.cache_hit),
    };
  }
}

/** The fallback chain of ADR-003 §6 (TIP-218, M2-CEO-17). The comment at the top of this file gives the rules. */
export const fallbackChainRunner: SourceRunner = {
  async run<Q extends object>({ sources, query, ctx, timeoutMs }: RunRequest<Q>): Promise<RunOutcome> {
    const controller = new AbortController();
    const deadline = deadlineOf(timeoutMs, () => {
      controller.abort();
    });
    const chain = new ChainRun(query, { ...ctx, signal: controller.signal, timeLeftMs: deadline.left }, deadline);
    try {
      for (const tier of TIER_ORDER) {
        const entries = sources.filter((entry) => entry.tier === tier);
        if (entries.length > 0 && (await chain.tier(entries)) !== "next") {
          break;
        }
      }
    } finally {
      deadline.clear();
    }
    return chain.outcome();
  },
};
