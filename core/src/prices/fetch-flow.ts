// The shared fetch flow of the price sources (TIP-219, M2-CEO-10 follow-up, ADR-003 §4 to §7).
//
// Every call of a Firecrawl or SerpApi price source runs the same steps:
// 1. Fixture mode (live gate): replay the saved response and never call a provider. No saved
//    response is `LIVE_CALL_BLOCKED`.
// 2. Cache read (ADR-003 §7) with the key of the call and the TTL of its kind. A hit keeps the
//    original `fetched_at`, costs 0 and writes one cache-hit line to the usage log.
// 3. A closed live gate is `LIVE_CALL_BLOCKED` here, before the budget guard (M2-CEO-18).
//    Else the budget guard reserves the estimate, the client sends the request with `beforeRetry`,
//    and the guard settles (ADR-003 §5). The settled cost goes into the spend also when the call
//    throws (M2-CEO-13).
// 4. Cache write of the stripped response (M2-CEO-9 M4). A failed write is not an error.
//
// A source gives only its own parts in a {@link FlowCall}: the request, the response check, the
// client call and the `fetched_at` rule. The row mapping and the link rebuild stay in the source.
import type { z } from "zod";
import type { BudgetWarning, CallOutcome, Charge, MeteredRequest } from "../net/budget/guard.js";
import type { CacheKind, CacheSpec } from "../net/cache/cache.js";
import { isContractError } from "../contracts/errors.js";
import { ClientError } from "../net/clients/errors.js";
import type { HttpDeps } from "../net/clients/http.js";
import { isFixtureMode, isLiveAllowed } from "../net/live-gate.js";
import type { PriceBackend, PriceSourceId, ReplayResponse, SourceContext, SourceError } from "./source.js";

/** One call's stripped response, its `fetched_at`, the cache flag and the guard warnings. */
export interface Fetched<T> {
  readonly data: T;
  readonly fetchedAt: string;
  readonly cacheHit: boolean;
  readonly warnings: readonly BudgetWarning[];
}

/**
 * What a search spent: the Firecrawl credits and the SerpApi searches that the budget guard
 * settled (M2-CEO-9 L9). One spend can cover several calls of one search.
 */
export interface Spend {
  credits: number;
  searches: number;
}

/** A spend of 0 credits and 0 searches. */
export function newSpend(): Spend {
  return { credits: 0, searches: 0 };
}

/** One provider call of a price source, with the parts that depend on the source. */
export interface FlowCall<T> {
  /** The source that makes the call. Its errors name it. */
  readonly source: PriceSourceId;
  readonly backend: PriceBackend;
  /** The catalog provider or the SerpApi engine. */
  readonly provider: string;
  /** The catalog capability, or `search` for SerpApi. */
  readonly capability: string;
  /** The request options. They go into the fixture match and the cache key. */
  readonly options: Readonly<Record<string, unknown>>;
  readonly regionId: string;
  /** The cache kind, which sets the TTL (ADR-003 §7). */
  readonly kind: CacheKind;
  /**
   * The estimate of one attempt for the budget guard. The flow reads it only outside fixture
   * mode, before the cache read, so fixture mode needs no cost row.
   */
  readonly charge: () => Charge;
  /** The stored shape. The cache read checks a cached value with it. */
  readonly schema: z.ZodType<T>;
  /**
   * Reads a saved fixture response as the client reads a live one, then checks and strips it.
   *
   * @throws ClientError for an error status or a response that fails its schema.
   */
  readonly replay: (saved: ReplayResponse) => T;
  /**
   * Sends the request through the TIP-202 client with `deps`, then checks and strips the
   * response. It returns the attempts and the credits that the response states.
   *
   * @throws ClientError for a failed request or a response that fails its schema.
   */
  readonly send: (deps: HttpDeps) => Promise<CallOutcome<T>>;
  /** The `fetched_at` of a response that arrived at `arrived` (ADR-003 §4). */
  readonly fetchedAt: (data: T, arrived: Date) => string;
}

/**
 * Runs one call: fixture replay in fixture mode, else the cache, else the budget guard and the
 * HTTP client, then the cache write. The guard adds the settled credits and searches to `spend`,
 * on success and on failure.
 *
 * @throws ClientError `LIVE_CALL_BLOCKED` in fixture mode when no saved response matches. Any
 *   error of `charge`, `replay`, `send` or the guard passes through unchanged.
 */
export async function fetchFlow<T>(call: FlowCall<T>, ctx: SourceContext, spend: Spend): Promise<Fetched<T>> {
  const { backend, provider, capability, options } = call;
  if (isFixtureMode(ctx.env)) {
    const saved = ctx.fixtures?.({ backend, provider, capability, options });
    if (saved === undefined) {
      throw new ClientError("LIVE_CALL_BLOCKED", call.source, { sent: false });
    }
    const data = call.replay(saved);
    return { data, fetchedAt: call.fetchedAt(data, ctx.now()), cacheHit: false, warnings: [] };
  }
  const spec: CacheSpec = { kind: call.kind, backend, provider, capability, region_id: call.regionId, options };
  const request: MeteredRequest = { provider, capability, charge: call.charge(), planId: ctx.planId, run: ctx.run };
  if (ctx.cache !== null) {
    const cached = await ctx.cache.get(spec, call.schema, ctx.now(), { refresh: ctx.refresh === true });
    if (cached.hit) {
      // A cache hit keeps the original fetched_at and costs 0 (ADR-003 §4 rule 4, §5 rule 4). A
      // failed usage line is not hidden: it gives the same warning as a failed settle (TIP-212).
      const logged = await ctx.guard.recordCacheHit(request);
      const warnings: readonly BudgetWarning[] = logged ? [] : ["USAGE_LOG_WRITE_FAILED"];
      return { data: cached.value, fetchedAt: cached.fetched_at, cacheHit: true, warnings };
    }
  }
  if (!isLiveAllowed(ctx.env)) {
    // A closed live gate comes before the budget guard (M2-CEO-18): no reserve, so no budget
    // refusal, no usage-log error and no usage line. The HTTP client checks the gate again.
    throw new ClientError("LIVE_CALL_BLOCKED", call.source, { sent: false });
  }
  const metered = await ctx.guard.run(
    request,
    // After the time limit of the tool call, no retry is held or sent (M2-CEO-17).
    (meter) =>
      call.send({
        ...ctx.http,
        env: ctx.env,
        signal: ctx.signal,
        timeLeftMs: ctx.timeLeftMs,
        beforeRetry: () => (ctx.signal?.aborted === true ? Promise.resolve(false) : meter.reserveRetry()),
      }),
    (credits, searches) => {
      spend.credits += credits;
      spend.searches += searches;
    },
  );
  const fetchedAt = call.fetchedAt(metered.value, ctx.now());
  if (ctx.cache !== null) {
    // A failed write is not an error: the cache is an optimisation (TIP-203 decision 11).
    await ctx.cache.set(spec, metered.value, fetchedAt, ctx.now());
  }
  return { data: metered.value, fetchedAt, cacheHit: false, warnings: metered.warnings };
}

/** The `INVALID_INPUT` error of a bad query, before any request. */
export function invalidInput(source: PriceSourceId): ClientError {
  return new ClientError("INVALID_INPUT", source, { sent: false });
}

/** The `SCHEMA_DRIFT` error of a response that fails its top-level schema (ADR-003 §6). */
export function schemaDrift(source: PriceSourceId, sent: boolean, attempts: number): ClientError {
  return new ClientError("SCHEMA_DRIFT", source, { sent, attempts });
}

/**
 * The error of a failed call, as codes only.
 *
 * @throws the value itself when it has no Tipster code (TIP-212). Such a value comes from a code
 *   bug, not from the provider, so it must stop the chain (M2-CEO-17). It must not hide as
 *   `UPSTREAM_ERROR` in a partial result.
 */
export function sourceError(error: unknown, source: PriceSourceId): SourceError {
  if (!isContractError(error)) {
    throw error;
  }
  const { code, retryable } = new ClientError(error.code, source, { sent: false });
  return { code, source, retryable };
}
