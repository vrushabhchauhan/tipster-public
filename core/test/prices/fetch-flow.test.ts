// TIP-219: the shared fetch flow of the price sources (fixture replay, cache, budget guard).
// Offline: the guard, the cache and the client call are fakes that record what the flow does.
import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { Env } from "../../src/env.js";
import type { AttemptMeter, CallOutcome, MeteredRequest } from "../../src/net/budget/guard.js";
import type { CacheSpec } from "../../src/net/cache/cache.js";
import { ClientError } from "../../src/net/clients/errors.js";
import { send, type HttpDeps } from "../../src/net/clients/http.js";
import { fetchFlow, invalidInput, newSpend, schemaDrift, sourceError, type FlowCall } from "../../src/prices/fetch-flow.js";
import type { FixtureReplay, ReplayResponse, SourceContext } from "../../src/prices/source.js";
import { replySequence } from "../net/support.js";

const NOW = new Date("2026-12-03T10:00:00.000Z");
const CACHED_AT = "2026-12-03T09:50:00.000Z";
const SOURCE = "firecrawl:test-provider" as const;
/** An open live gate. The fake send makes no request. */
const OPEN: Env = { TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" };

interface Data {
  readonly n: number;
}

const schema = z.object({ n: z.number() });

/** What the fakes saw, in order. */
type Step = readonly [string, ...unknown[]];

interface Kit {
  readonly steps: Step[];
  readonly ctx: SourceContext;
}

interface KitOptions {
  readonly fixtureMode?: boolean;
  readonly fixtures?: FixtureReplay;
  readonly cache?: "none" | "miss" | "hit";
  readonly refresh?: boolean;
  /** The credits and searches that the fake guard settles. */
  readonly settle?: readonly [number, number];
  /** False: the cache-hit usage line fails to write. */
  readonly hitLogged?: boolean;
  /** True closes the live gate. Defaults to an open gate (the developer switch, NODE_ENV production). */
  readonly gateClosed?: boolean;
}

function kit(options: KitOptions = {}): Kit {
  const steps: Step[] = [];
  const [credits, searches] = options.settle ?? [3, 0];
  const guard = {
    async recordCacheHit(request: MeteredRequest): Promise<boolean> {
      steps.push(["recordCacheHit", request]);
      return Promise.resolve(options.hitLogged ?? true);
    },
    async run<T>(request: MeteredRequest, call: (meter: AttemptMeter) => Promise<CallOutcome<T>>, onSettled?: (c: number, s: number) => void) {
      steps.push(["reserve", request]);
      const meter: AttemptMeter = { reserveRetry: () => Promise.resolve(true) };
      try {
        const outcome = await call(meter);
        steps.push(["settle", "OK", outcome.creditsUsed, outcome.attempts]);
        onSettled?.(credits, searches);
        return { value: outcome.value, warnings: ["SERPAPI_MONTHLY_WARN"], credits };
      } catch (error: unknown) {
        steps.push(["settle", "failed"]);
        onSettled?.(credits, searches);
        throw error;
      }
    },
  };
  const cache =
    options.cache === undefined || options.cache === "none"
      ? null
      : {
          async get(spec: CacheSpec, _schema: unknown, now: Date, getOptions: { refresh?: boolean }) {
            steps.push(["cacheGet", spec, now.toISOString(), getOptions.refresh]);
            return Promise.resolve(options.cache === "hit" ? { hit: true, value: { n: 7 }, fetched_at: CACHED_AT } : { hit: false, reason: "missing" });
          },
          async set(spec: CacheSpec, value: unknown, fetchedAt: string) {
            steps.push(["cacheSet", spec, value, fetchedAt]);
            return Promise.resolve({ stored: true });
          },
        };
  const env: Env = options.fixtureMode === true ? { TIPSTER_FIXTURE_MODE: "1" } : options.gateClosed === true ? {} : OPEN;
  const ctx = {
    env,
    now: () => NOW,
    guard,
    run: { cap: 50 },
    cache,
    planId: "plan-1",
    ...(options.refresh === undefined ? {} : { refresh: options.refresh }),
    ...(options.fixtures === undefined ? {} : { fixtures: options.fixtures }),
    http: { timeoutMs: 5 },
  } as unknown as SourceContext;
  return { steps, ctx };
}

interface CallOptions {
  readonly send?: (deps: HttpDeps) => Promise<CallOutcome<Data>>;
  readonly replay?: (saved: ReplayResponse) => Data;
}

function call(steps: Step[], options: CallOptions = {}): FlowCall<Data> {
  return {
    source: SOURCE,
    backend: "firecrawl",
    provider: "test-provider",
    capability: "test/search",
    options: { q: "x" },
    regionId: "in",
    kind: "firecrawl_flight",
    charge: () => {
      steps.push(["charge"]);
      return { backend: "firecrawl", credits: 2 };
    },
    schema,
    replay:
      options.replay ??
      ((saved) => {
        steps.push(["replay", saved]);
        return { n: 1 };
      }),
    send:
      options.send ??
      (async (deps) => {
        steps.push(["send", deps.env, deps.timeoutMs, typeof deps.beforeRetry]);
        return Promise.resolve({ value: { n: 2 }, creditsUsed: 4, attempts: 1 });
      }),
    fetchedAt: (data, arrived) => new Date(arrived.getTime() - data.n * 60_000).toISOString(),
  };
}

const SPEC: CacheSpec = { kind: "firecrawl_flight", backend: "firecrawl", provider: "test-provider", capability: "test/search", region_id: "in", options: { q: "x" } };
const REQUEST: MeteredRequest = { provider: "test-provider", capability: "test/search", charge: { backend: "firecrawl", credits: 2 }, planId: "plan-1", run: { cap: 50 } as never };

describe("fetchFlow in fixture mode", () => {
  it("replays the saved response and never reads the cost, the cache or the guard", async () => {
    const asked: unknown[] = [];
    const { steps, ctx } = kit({
      fixtureMode: true,
      cache: "hit",
      fixtures: (request) => {
        asked.push(request);
        return { status: 200, body: "saved" };
      },
    });
    const spend = newSpend();
    const fetched = await fetchFlow(call(steps), ctx, spend);
    expect(asked).toEqual([{ backend: "firecrawl", provider: "test-provider", capability: "test/search", options: { q: "x" } }]);
    expect(steps).toEqual([["replay", { status: 200, body: "saved" }]]);
    expect(fetched).toEqual({ data: { n: 1 }, fetchedAt: "2026-12-03T09:59:00.000Z", cacheHit: false, warnings: [] });
    expect(spend).toEqual({ credits: 0, searches: 0 });
  });

  it.each([
    ["no saved response matches", (): undefined => undefined],
    ["the context has no replay", undefined],
  ])("is LIVE_CALL_BLOCKED with no request when %s", async (_label, fixtures) => {
    const { steps, ctx } = kit({ fixtureMode: true, ...(fixtures === undefined ? {} : { fixtures }) });
    const error = await fetchFlow(call(steps), ctx, newSpend()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({ code: "LIVE_CALL_BLOCKED", source: SOURCE, sent: false });
    expect(steps).toEqual([]);
  });

  it("passes a replay error through", async () => {
    const { steps, ctx } = kit({ fixtureMode: true, fixtures: () => ({ status: 200, body: {} }) });
    const replay = (): Data => {
      throw schemaDrift(SOURCE, false, 0);
    };
    await expect(fetchFlow(call(steps, { replay }), ctx, newSpend())).rejects.toMatchObject({ code: "SCHEMA_DRIFT", sent: false });
  });
});

describe("fetchFlow with the cache", () => {
  it("answers a cache hit with the cached fetched_at, cost 0 and one cache-hit line", async () => {
    const { steps, ctx } = kit({ cache: "hit" });
    const spend = newSpend();
    const fetched = await fetchFlow(call(steps), ctx, spend);
    expect(steps).toEqual([["charge"], ["cacheGet", SPEC, NOW.toISOString(), false], ["recordCacheHit", REQUEST]]);
    expect(fetched).toEqual({ data: { n: 7 }, fetchedAt: CACHED_AT, cacheHit: true, warnings: [] });
    expect(spend).toEqual({ credits: 0, searches: 0 });
  });

  it("warns USAGE_LOG_WRITE_FAILED when the cache-hit line fails to write (TIP-212)", async () => {
    const { ctx, steps } = kit({ cache: "hit", hitLogged: false });
    const fetched = await fetchFlow(call(steps), ctx, newSpend());
    expect(fetched).toEqual({ data: { n: 7 }, fetchedAt: CACHED_AT, cacheHit: true, warnings: ["USAGE_LOG_WRITE_FAILED"] });
  });

  it("with the live gate closed: a cache hit still answers, a miss is LIVE_CALL_BLOCKED before the guard (M2-CEO-18)", async () => {
    const hit = kit({ cache: "hit", gateClosed: true });
    expect((await fetchFlow(call(hit.steps), hit.ctx, newSpend())).cacheHit).toBe(true);
    const miss = kit({ cache: "miss", gateClosed: true });
    const spend = newSpend();
    await expect(fetchFlow(call(miss.steps), miss.ctx, spend)).rejects.toMatchObject({ code: "LIVE_CALL_BLOCKED", source: SOURCE, sent: false });
    expect(miss.steps.map((step) => step[0])).toEqual(["charge", "cacheGet"]);
    expect(spend).toEqual({ credits: 0, searches: 0 });
  });

  it("passes refresh to the cache read", async () => {
    const { steps, ctx } = kit({ cache: "miss", refresh: true });
    await fetchFlow(call(steps), ctx, newSpend());
    expect(steps[1]).toEqual(["cacheGet", SPEC, NOW.toISOString(), true]);
  });

  it("on a miss: reserves, sends with the HTTP values and beforeRetry, settles, then writes the cache", async () => {
    const { steps, ctx } = kit({ cache: "miss", settle: [3, 1] });
    const spend = newSpend();
    const fetched = await fetchFlow(call(steps), ctx, spend);
    expect(steps).toEqual([
      ["charge"],
      ["cacheGet", SPEC, NOW.toISOString(), false],
      ["reserve", REQUEST],
      ["send", OPEN, 5, "function"],
      ["settle", "OK", 4, 1],
      ["cacheSet", SPEC, { n: 2 }, "2026-12-03T09:58:00.000Z"],
    ]);
    expect(fetched).toEqual({ data: { n: 2 }, fetchedAt: "2026-12-03T09:58:00.000Z", cacheHit: false, warnings: ["SERPAPI_MONTHLY_WARN"] });
    expect(spend).toEqual({ credits: 3, searches: 1 });
  });
});

describe("fetchFlow with no cache", () => {
  it("reserves, sends and settles, and adds the settled cost to the spend of earlier calls", async () => {
    const { steps, ctx } = kit({ settle: [0, 1] });
    const spend = { credits: 5, searches: 1 };
    const fetched = await fetchFlow(call(steps), ctx, spend);
    expect(steps.map(([name]) => name)).toEqual(["charge", "reserve", "send", "settle"]);
    expect(fetched.cacheHit).toBe(false);
    expect(spend).toEqual({ credits: 5, searches: 2 });
  });

  it("adds the settled cost when the call throws, and passes the error through", async () => {
    const { steps, ctx } = kit({ settle: [6, 0] });
    const spend = newSpend();
    const send = async (): Promise<CallOutcome<Data>> => Promise.reject(new ClientError("RATE_LIMITED", SOURCE, { sent: true, attempts: 2 }));
    await expect(fetchFlow(call(steps, { send }), ctx, spend)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(steps.map(([name]) => name)).toEqual(["charge", "reserve", "settle"]);
    expect(spend).toEqual({ credits: 6, searches: 0 });
  });

  it("throws the charge error before any cache read or reserve", async () => {
    const { steps, ctx } = kit({ cache: "hit" });
    const failing: FlowCall<Data> = {
      ...call(steps),
      charge: () => {
        throw new Error("no cost row");
      },
    };
    await expect(fetchFlow(failing, ctx, newSpend())).rejects.toThrow("no cost row");
    expect(steps).toEqual([]);
  });
});

describe("error helpers", () => {
  it("invalidInput is INVALID_INPUT, not sent", () => {
    expect(invalidInput(SOURCE)).toMatchObject({ code: "INVALID_INPUT", source: SOURCE, sent: false });
  });

  it("schemaDrift keeps sent and attempts", () => {
    expect(schemaDrift(SOURCE, true, 2)).toMatchObject({ code: "SCHEMA_DRIFT", source: SOURCE, sent: true, attempts: 2 });
  });

  it("sourceError keeps the code of a client error and throws any other value on (TIP-212, M2-CEO-17)", () => {
    expect(sourceError(new ClientError("TIMEOUT", SOURCE, { sent: true }), SOURCE)).toEqual({ code: "TIMEOUT", source: SOURCE, retryable: true });
    const bug = new Error("boom");
    expect(() => sourceError(bug, SOURCE)).toThrow(bug);
  });
});

describe("fetchFlow and the abort signal of the tool call (M2-CEO-17)", () => {
  it("passes the signal to the client, and beforeRetry holds no retry after the abort", async () => {
    const { steps, ctx } = kit();
    const controller = new AbortController();
    const seen: unknown[] = [];
    const flow = call(steps, {
      send: async (deps) => {
        seen.push(deps.signal, await deps.beforeRetry());
        controller.abort();
        seen.push(await deps.beforeRetry());
        return { value: { n: 2 }, attempts: 1 };
      },
    });
    await fetchFlow(flow, { ...ctx, signal: controller.signal }, newSpend());
    expect(seen).toEqual([controller.signal, true, false]);
  });
});

describe("fetchFlow and the time limit of the tool call (TIP-226 RT-7)", () => {
  it("gives TIMEOUT with 1 request when the retry wait reaches the time left", async () => {
    const origin = "https://api.example.test";
    const { steps, ctx } = kit();
    const captured = replySequence(origin, [[503, {}]]);
    const flow = call(steps, {
      // The real HTTP client: only the reply and the wait are fakes.
      send: async (deps) => {
        const response = await send({ source: SOURCE, method: "GET", url: new URL(`${origin}/x`), headers: {} }, deps);
        return { value: { n: response.status }, attempts: response.attempts };
      },
    });
    const timed = { ...ctx, timeLeftMs: () => 100, http: { timeoutMs: 2_000, retryDelaysMs: [1_000], sleep: () => Promise.resolve() } };
    const error = await fetchFlow(flow, timed, newSpend()).then(
      () => undefined,
      (reason: unknown) => reason,
    );
    expect(error).toMatchObject({ code: "TIMEOUT", source: SOURCE, attempts: 1 });
    expect(captured).toHaveLength(1);
  });
});
