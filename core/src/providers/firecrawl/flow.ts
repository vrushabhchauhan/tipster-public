// The Firecrawl (Alexandria) parts of the shared fetch flow (TIP-219, `prices/fetch-flow.ts`).
//
// The flights source and the stay sources call one catalog capability per call. This module
// turns such a call into a `FlowCall`: the fixture read and the live call through the TIP-202
// client, the schema check (`SCHEMA_DRIFT` on failure), the stripped copy for the cache, the
// credit estimate and the `fetched_at` rule of ADR-003 §4.
import type { z } from "zod";
import type { CacheKind } from "../../net/cache/cache.js";
import { callAlexandria, readAlexandriaResponse } from "../../net/clients/firecrawl.js";
import { schemaDrift, type FlowCall } from "../../prices/fetch-flow.js";
import type { PriceSourceId } from "../../prices/source.js";

/** An `observed_at_ms` later than the response time plus this is not used (ADR-003 §4 rule 1). */
export const OBSERVED_FUTURE_MS = 2 * 60_000;

/** A response with the provider time of ADR-003 §4. */
export interface ObservedAt {
  readonly observed_at_ms?: number | null | undefined;
}

/**
 * The `fetched_at` of a response (ADR-003 §4): `observed_at_ms` when it is a number from 0 to
 * the response time plus {@link OBSERVED_FUTURE_MS}, else the response time.
 */
export function fetchedAtOf(response: ObservedAt, arrived: Date): string {
  const observed = response.observed_at_ms;
  if (typeof observed === "number" && observed >= 0 && observed <= arrived.getTime() + OBSERVED_FUTURE_MS) {
    return new Date(observed).toISOString();
  }
  return arrived.toISOString();
}

/** One catalog call of a Firecrawl price source. */
export interface AlexandriaCall<T> {
  readonly source: PriceSourceId;
  readonly provider: string;
  readonly capability: string;
  readonly options: Readonly<Record<string, unknown>>;
  readonly regionId: string;
  readonly kind: Extract<CacheKind, `firecrawl_${string}`>;
  /** The credit estimate of one attempt. It throws when the cost table has no row. */
  readonly credits: () => number;
  /** The top-level response schema. A response that fails it is `SCHEMA_DRIFT` (ADR-003 §6). */
  readonly schema: z.ZodType<T>;
  /** The stripped copy that the cache stores (M2-CEO-9 M4). */
  readonly strip: (data: T) => T;
}

/** The shared flow of one catalog call. */
export function alexandriaFlow<T extends ObservedAt>(call: AlexandriaCall<T>): FlowCall<T> {
  const request = { provider: call.provider, capability: call.capability, options: call.options };
  // Checks the provider data. `SCHEMA_DRIFT` when the top-level shape fails (ADR-003 §6).
  const parse = (data: unknown, attempts: number): T => {
    const parsed = call.schema.safeParse(data);
    if (!parsed.success) {
      throw schemaDrift(call.source, attempts > 0, attempts);
    }
    return call.strip(parsed.data);
  };
  return {
    source: call.source,
    backend: "firecrawl",
    ...request,
    regionId: call.regionId,
    kind: call.kind,
    charge: () => ({ backend: "firecrawl", credits: call.credits() }),
    schema: call.schema,
    replay: (saved) => parse(readAlexandriaResponse(call.source, { ...saved, attempts: 0 }).data, 0),
    send: async (deps) => {
      const result = await callAlexandria(request, deps);
      return { value: parse(result.data, result.attempts), creditsUsed: result.creditsCost, attempts: result.attempts };
    },
    fetchedAt: fetchedAtOf,
  };
}
