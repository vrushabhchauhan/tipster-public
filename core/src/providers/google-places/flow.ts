// The call flow of the Google Places adapter (TIP-305, ADR-003 §5 and §6, plan §4.7).
//
// Every Places call runs these steps. Unlike the price fetch flow (TIP-219), it has no cache
// step: Google's policy does not let Tipster store Places content (plan §4.7).
// 1. Fixture mode (live gate): replay the saved response and never call Google. No saved
//    response is `LIVE_CALL_BLOCKED`.
// 2. A closed live gate is `LIVE_CALL_BLOCKED`, before the key check and the budget guard
//    (ADR-003 §6, M2-CEO-18).
// 3. No key is `AUTH_MISSING`, with no request and no usage line.
// 4. The budget guard reserves one call of the SKU of the mask and of its call kind, the TIP-202
//    client sends it with `beforeRetry`, and the guard settles. The SKU counter counts every
//    attempt that was sent. A live call needs a `plan_id`: the guard refuses one without it with
//    `INVALID_INPUT`, before any request (M3-CEO-2 rule 2).
import type { Env } from "../../env.js";
import type { BudgetGuard, BudgetWarning, GoogleCallKind, MeteredRequest, RunBudget } from "../../net/budget/guard.js";
import { ClientError, isRecord } from "../../net/clients/errors.js";
import { callPlaces, googlePlacesConfigured, placesFailureCode, placesSku, type GoogleSku, type PlacesCall, type PlacesResult } from "../../net/clients/google-places.js";
import type { HttpDeps } from "../../net/clients/http.js";
import { isFixtureMode, isLiveAllowed } from "../../net/live-gate.js";
import type { ReplayResponse } from "../../prices/source.js";

/** The usage-log provider name of every Places call (ADR-003 §5). */
export const PLACES_USAGE_PROVIDER = "places";

/** One Places call that fixture mode replays: the operation, the joined mask and the request. */
export interface PlacesReplayRequest {
  readonly operation: PlacesCall["operation"];
  /** The `X-Goog-FieldMask` header value. */
  readonly fieldMask: string;
  /** Text Search: the JSON body. Place Details: the place id and the query parameters. */
  readonly request: Readonly<Record<string, unknown>>;
}

/** Finds the saved response of a Places call, or undefined when no fixture matches. */
export type PlacesReplay = (request: PlacesReplayRequest) => ReplayResponse | undefined;

/** What the adapter needs for one call. It has no cache on purpose (plan §4.7). */
export interface PlacesContext {
  readonly env: Env;
  /** The wall clock. */
  readonly now: () => Date;
  readonly guard: BudgetGuard;
  /** The run budget of a trend run. Places calls cost no credits, but the run keeps the warnings. */
  readonly run?: RunBudget;
  readonly planId?: string;
  /** Fixture mode replays these responses and never calls Google. */
  readonly fixtures?: PlacesReplay;
  /** Timing values of the HTTP client. Tests replace them. */
  readonly http?: Pick<HttpDeps, "sleep" | "timeoutMs" | "retryDelaysMs">;
  /** Aborts at the time limit of the tool call. After the abort, no retry starts. */
  readonly signal?: AbortSignal;
  /** The milliseconds left before the time limit of the tool call. */
  readonly timeLeftMs?: () => number;
}

/** A checked response, the SKU of the call, `fetched_at` and the guard warnings. */
export interface PlacesFetched<T> {
  readonly value: T;
  readonly sku: GoogleSku;
  readonly fetchedAt: string;
  readonly warnings: readonly BudgetWarning[];
}

/** The source id of a call, as the TIP-202 client names it. */
export function placesSource(call: PlacesCall): string {
  return `google_places:${call.operation}`;
}

/** The `X-Goog-FieldMask` value of a call. The adapter masks are already in the wire form. */
export function maskHeader(call: PlacesCall): string {
  return call.fieldMask.join(",");
}

/** The replay request of a call. It holds the same values as the live request. */
export function replayRequestOf(call: PlacesCall): PlacesReplayRequest {
  if (call.operation === "text_search") {
    return { operation: call.operation, fieldMask: maskHeader(call), request: { ...call.options, textQuery: call.textQuery } };
  }
  const query: Record<string, string> = {};
  if (call.languageCode !== undefined) {
    query.languageCode = call.languageCode;
  }
  if (call.regionCode !== undefined) {
    query.regionCode = call.regionCode;
  }
  return { operation: call.operation, fieldMask: maskHeader(call), request: { placeId: call.placeId, query } };
}

/**
 * Runs one Places call of the call kind `kind` and checks the response with `parse`. `parse` returns undefined when the
 * response fails its schema: that is `SCHEMA_DRIFT`. `send` is the TIP-202 client. Tests replace it.
 *
 * @throws ClientError `LIVE_CALL_BLOCKED` (fixture mode with no saved response, or a closed live
 *   gate), `AUTH_MISSING` (no key), `SCHEMA_DRIFT`, `INVALID_INPUT` (no `plan_id`), or any code
 *   of the guard and the client.
 */
export async function placesFlow<T>(
  call: PlacesCall,
  kind: GoogleCallKind,
  ctx: PlacesContext,
  parse: (data: Record<string, unknown>) => T | undefined,
  send: (call: PlacesCall, deps: HttpDeps) => Promise<PlacesResult> = callPlaces,
): Promise<PlacesFetched<T>> {
  const source = placesSource(call);
  const sku = placesSku(call);
  if (isFixtureMode(ctx.env)) {
    const saved = ctx.fixtures?.(replayRequestOf(call));
    if (saved === undefined) {
      throw new ClientError("LIVE_CALL_BLOCKED", source, { sent: false });
    }
    if (saved.status < 200 || saved.status > 299) {
      throw new ClientError(placesFailureCode(saved.status, saved.body), source, { sent: false, httpStatus: saved.status });
    }
    const value = isRecord(saved.body) ? parse(saved.body) : undefined;
    if (value === undefined) {
      throw new ClientError("SCHEMA_DRIFT", source, { sent: false });
    }
    return { value, sku, fetchedAt: ctx.now().toISOString(), warnings: [] };
  }
  if (!isLiveAllowed(ctx.env)) {
    throw new ClientError("LIVE_CALL_BLOCKED", source, { sent: false });
  }
  if (!googlePlacesConfigured(ctx.env)) {
    throw new ClientError("AUTH_MISSING", source, { sent: false });
  }
  const request: MeteredRequest = {
    provider: PLACES_USAGE_PROVIDER,
    capability: call.operation,
    charge: { backend: "google_places", sku, kind },
    planId: ctx.planId,
    run: ctx.run,
  };
  const metered = await ctx.guard.run(request, async (meter) => {
    const result = await send(call, {
      ...ctx.http,
      env: ctx.env,
      signal: ctx.signal,
      timeLeftMs: ctx.timeLeftMs,
      beforeRetry: () => (ctx.signal?.aborted === true ? Promise.resolve(false) : meter.reserveRetry()),
    });
    const value = parse(result.data);
    if (value === undefined) {
      throw new ClientError("SCHEMA_DRIFT", source, { sent: true, attempts: result.attempts });
    }
    return { value, attempts: result.attempts };
  });
  return { value: metered.value, sku, fetchedAt: ctx.now().toISOString(), warnings: metered.warnings };
}
