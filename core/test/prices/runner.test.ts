// TIP-207 and TIP-218: the source runner seam and the fallback chain (ADR-003 §6). Fake sources
// only: no provider, no network. The budget refusals (T2) come from a real budget guard on a temp
// usage log.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ContractError, type ErrorCode } from "../../src/contracts/index.js";
import type { Env } from "../../src/env.js";
import { BudgetGuard, RunBudget, type BudgetLimitsInput, type MeteredRequest } from "../../src/net/budget/guard.js";
import { UsageLog } from "../../src/net/budget/usage-log.js";
import { ClientError } from "../../src/net/clients/errors.js";
import { FLIGHT_SOURCES, STAY_SOURCES, tieredSources } from "../../src/prices/catalog.js";
import { fallbackChainRunner, HALT_CODES, TIER_ORDER, TRIGGER_CODES, type TieredSource } from "../../src/prices/runner.js";
import type { PriceSource, PriceSourceId, SourceContext, SourceResult } from "../../src/prices/source.js";
import { TrvlError } from "../../src/providers/trvl/common.js";
import { regionIds, regionPrices } from "../../src/regions/index.js";

interface Query {
  q: number;
  outbound_offer_id?: string;
}

function result(extra: Partial<SourceResult> = {}): SourceResult {
  return {
    offers: [],
    skipped: 0,
    warnings: [],
    cost: { firecrawl_credits: 0, serpapi_searches: 0 },
    cache_hit: false,
    partial: false,
    errors: [],
    budget_warnings: [],
    ...extra,
  };
}

/** A priced fake offer: the runner sorts by kind, flight direction and amount. */
function priced(id: string, amount: number, kind: "flight" | "stay" = "stay", direction?: "outbound" | "return"): SourceResult["offers"][number] {
  const details = kind === "flight" ? { direction } : {};
  return { offer_id: id, kind, price: { amount_minor: amount }, details } as unknown as SourceResult["offers"][number];
}

/** A fake stay offer. Equal amounts keep their order. */
function fakeOffer(id: string): SourceResult["offers"][number] {
  return priced(id, 100);
}

/** A result that says that the source cannot serve the query (M2-CEO-10). */
function notServed(id: PriceSourceId): SourceResult {
  return result({ partial: true, errors: [{ code: "NOT_FOUND", source: id, retryable: false }] });
}

interface Fake extends PriceSource<Query> {
  calls: number;
}

/** The ids of the sources in the order of their calls, over one test. */
let callLog: PriceSourceId[] = [];

function backendOf(id: PriceSourceId): Fake["backend"] {
  return id.startsWith("serpapi") ? "serpapi" : id.startsWith("trvl") ? "trvl" : "firecrawl";
}

function fake(id: PriceSourceId, outcome: SourceResult | Error, configuredKey = id.split(":")[0] ?? ""): Fake {
  const source: Fake = {
    id,
    kind: "stay",
    backend: backendOf(id),
    label: id,
    calls: 0,
    configured: (env: Env) => env[configuredKey] === "1",
    estimate: () => ({ firecrawl_credits: 0, serpapi_searches: 0 }),
    search: () => {
      source.calls += 1;
      callLog.push(id);
      return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(outcome);
    },
  };
  return source;
}

/** A source whose search runs `body`. */
function custom(id: PriceSourceId, body: (ctx: SourceContext) => Promise<SourceResult>): Fake {
  const source: Fake = {
    ...fake(id, result()),
    search: (_query, context) => {
      source.calls += 1;
      callLog.push(id);
      return body(context);
    },
  };
  return source;
}

/** A context in fixture mode, so the closed live gate does not apply (fake sources call no provider). */
function ctx(env: Env): SourceContext {
  return rawCtx({ TIPSTER_FIXTURE_MODE: "1", ...env });
}

/** A context with exactly `env`. */
function rawCtx(env: Env): SourceContext {
  callLog = [];
  return { env, run: new RunBudget(50) } as unknown as SourceContext;
}

/** A context with a real budget guard on a temp usage log. */
function guarded(env: Env, limits: BudgetLimitsInput = {}): SourceContext {
  callLog = [];
  const guard = new BudgetGuard({ usage: new UsageLog(mkdtempSync(path.join(tmpdir(), "tipster-runner-"))), now: () => new Date("2026-12-03T10:00:00.000Z"), limits });
  return { env: { TIPSTER_FIXTURE_MODE: "1", ...env }, guard, run: guard.openRun(), planId: "plan_0123456789ab" } as unknown as SourceContext;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: Error) => void } {
  let resolve: (value: T) => void = () => undefined;
  let reject: (error: Error) => void = () => undefined;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

const FC_REQUEST = (context: SourceContext, credits = 10): MeteredRequest => ({
  provider: "booking-com",
  capability: "hotels/search",
  charge: { backend: "firecrawl", credits },
  planId: context.planId,
  run: context.run,
});

const SERP_REQUEST = (context: SourceContext): MeteredRequest => ({
  provider: "google_hotels",
  capability: "search",
  charge: { backend: "serpapi" },
  planId: context.planId,
  run: context.run,
});

/** A source that makes one metered call through the guard, and returns one offer when the guard lets it. */
function metered(id: PriceSourceId, request: (context: SourceContext) => MeteredRequest): Fake {
  return custom(id, async (context) => {
    let credits = 0;
    let searches = 0;
    await context.guard.run(
      request(context),
      () => Promise.resolve({ value: 1, attempts: 1 }),
      (c, s) => {
        credits += c;
        searches += s;
      },
    );
    return result({ offers: [fakeOffer(`ofr_${id.replace(/\W/gu, "")}`)], cost: { firecrawl_credits: credits, serpapi_searches: searches } });
  });
}

const ALL: Env = { firecrawl: "1", serpapi: "1", trvl: "1" };
const BOTH: Env = { firecrawl: "1", serpapi: "1" };

/** The J5 stay chain: Booking.com and Agoda, SerpApi Google Hotels, trvl hotels. */
function stayChain(booking: Fake, agoda: Fake, serp: Fake, trvl: Fake = fake("trvl:hotels", result())): TieredSource<Query>[] {
  return [
    { source: booking, tier: "primary" },
    { source: agoda, tier: "primary" },
    { source: serp, tier: "fallback" },
    { source: trvl, tier: "opt_in" },
  ];
}

const codesOf = (errors: readonly { code: string; source: string }[]): string[][] => errors.map((error) => [error.code, error.source]);

describe("fallback chain constants (ADR-003 §6)", () => {
  it("walks primary, fallback, opt_in, halts on LIVE_CALL_BLOCKED and INVALID_INPUT, and falls back on T1 to T3", () => {
    expect(TIER_ORDER).toEqual(["primary", "fallback", "opt_in"]);
    expect([...HALT_CODES]).toEqual(["LIVE_CALL_BLOCKED", "INVALID_INPUT"]);
    expect([...TRIGGER_CODES].sort()).toEqual(["AUTH_FAILED", "AUTH_MISSING", "BUDGET_EXCEEDED", "RATE_LIMITED", "SCHEMA_DRIFT", "TIMEOUT", "UPSTREAM_ERROR"]);
    for (const code of HALT_CODES) {
      expect(TRIGGER_CODES.has(code)).toBe(false);
    }
  });
});

describe("fallbackChainRunner: one tier answers", () => {
  it("runs both stay primaries and merges their offers, costs, warnings and cache flags, and never starts the fallback", async () => {
    const a = fake(
      "firecrawl:a",
      result({ offers: [fakeOffer("ofr_a")], skipped: 1, warnings: ["PARTIAL_COVERAGE"], cost: { firecrawl_credits: 10, serpapi_searches: 0 }, cache_hit: true, budget_warnings: ["USAGE_LOG_CORRUPT"] }),
    );
    const b = fake(
      "firecrawl:b",
      result({ offers: [fakeOffer("ofr_b")], skipped: 2, warnings: ["PARTIAL_COVERAGE", "NO_RESULTS"], cost: { firecrawl_credits: 10, serpapi_searches: 0 }, cache_hit: true, budget_warnings: ["USAGE_LOG_CORRUPT"] }),
    );
    const s = fake("serpapi:s", result());
    const t = fake("trvl:t", result());
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s, t), query: { q: 1 }, ctx: ctx(ALL) });
    expect(outcome).toEqual({
      offers: [fakeOffer("ofr_a"), fakeOffer("ofr_b")],
      skipped: 3,
      warnings: ["PARTIAL_COVERAGE", "NO_RESULTS"],
      budget_warnings: ["USAGE_LOG_CORRUPT"],
      errors: [],
      sources_ok: ["firecrawl:a", "firecrawl:b"],
      sources_failed: [],
      sources_skipped: [],
      cost: { firecrawl_credits: 20, serpapi_searches: 0 },
      cache_hit: true,
    });
    expect(s.calls + t.calls).toBe(0);
  });

  it("keeps the offers of one primary when the other fails (partial), and does not fall back", async () => {
    const a = fake("firecrawl:a", new ClientError("UPSTREAM_ERROR", "firecrawl:a", { sent: true, httpStatus: 500 }));
    const b = fake("firecrawl:b", result({ offers: [fakeOffer("ofr_b")] }));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: ctx(BOTH) });
    expect(outcome.offers).toEqual([fakeOffer("ofr_b")]);
    expect(outcome.errors).toEqual([{ code: "UPSTREAM_ERROR", source: "firecrawl:a", retryable: true }]);
    expect(outcome.sources_ok).toEqual(["firecrawl:b"]);
    expect(outcome.sources_failed).toEqual(["firecrawl:a"]);
    expect(outcome.cache_hit).toBe(false);
    expect(s.calls).toBe(0);
  });

  it("counts a source with errors and no offers as failed, and one with offers and errors as ok", async () => {
    const a = fake("firecrawl:a", notServed("firecrawl:a"));
    const b = fake("firecrawl:b", result({ offers: [fakeOffer("ofr_b")], partial: true, errors: [{ code: "BUDGET_EXCEEDED", source: "firecrawl:b", retryable: false }] }));
    const s = fake("serpapi:s", result());
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: ctx(BOTH) });
    expect(outcome.sources_failed).toEqual(["firecrawl:a"]);
    expect(outcome.sources_ok).toEqual(["firecrawl:b"]);
    expect(outcome.errors.map((error) => error.code)).toEqual(["NOT_FOUND", "BUDGET_EXCEEDED"]);
    expect(s.calls).toBe(0);
  });

  it("stops at a valid empty answer (NO_RESULTS): no fallback quota is spent on it (ADR-003 A4)", async () => {
    const a = fake("firecrawl:a", result({ warnings: ["NO_RESULTS"] }));
    const b = fake("firecrawl:b", notServed("firecrawl:b"));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: ctx(BOTH) });
    expect(s.calls).toBe(0);
    expect(outcome.offers).toEqual([]);
    expect(outcome.warnings).toEqual(["NO_RESULTS"]);
    expect(outcome.sources_ok).toEqual(["firecrawl:a"]);
    expect(codesOf(outcome.errors)).toEqual([["NOT_FOUND", "firecrawl:b"]]);
  });

  it("stops at a thrown NOT_FOUND (the provider has no such place), and at a code that is not a trigger", async () => {
    for (const code of ["NOT_FOUND", "STORAGE_ERROR"] as const) {
      const a = fake("firecrawl:a", new ClientError(code, "firecrawl:a", { sent: true }));
      const b = fake("firecrawl:b", new ClientError("UPSTREAM_ERROR", "firecrawl:b", { sent: true }));
      const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
      const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: ctx(BOTH) });
      expect(b.calls).toBe(1);
      expect(s.calls).toBe(0);
      expect(codesOf(outcome.errors)).toEqual([
        [code, "firecrawl:a"],
        ["UPSTREAM_ERROR", "firecrawl:b"],
      ]);
    }
  });

  it("stops at a returned result with no offers whose error is not a trigger", async () => {
    const a = fake("firecrawl:a", result({ partial: true, errors: [{ code: "INVALID_INPUT", source: "firecrawl:a", retryable: false }] }));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }, { source: s, tier: "fallback" }], query: { q: 1 }, ctx: ctx(BOTH) });
    expect(s.calls).toBe(0);
    expect(outcome.sources_failed).toEqual(["firecrawl:a"]);
  });

  it("returns an empty outcome when the region has no sources", async () => {
    const outcome = await fallbackChainRunner.run({ sources: [], query: { q: 1 }, ctx: ctx(ALL) });
    expect(outcome).toEqual({
      offers: [],
      skipped: 0,
      warnings: [],
      budget_warnings: [],
      errors: [],
      sources_ok: [],
      sources_failed: [],
      sources_skipped: [],
      cost: { firecrawl_credits: 0, serpapi_searches: 0 },
      cache_hit: false,
    });
  });

  it("runs every source of a tier, also after an earlier source of the tier answered", async () => {
    const a = fake("firecrawl:a", result({ offers: [fakeOffer("ofr_a")] }));
    const b = fake("firecrawl:b", new ClientError("UPSTREAM_ERROR", "firecrawl:b", { sent: true }));
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, fake("serpapi:s", result())), query: { q: 1 }, ctx: ctx(BOTH) });
    expect(callLog).toEqual(["firecrawl:a", "firecrawl:b"]);
    expect(codesOf(outcome.errors)).toEqual([["UPSTREAM_ERROR", "firecrawl:b"]]);
  });
});

describe("fallbackChainRunner: stop codes", () => {
  it.each(["LIVE_CALL_BLOCKED", "INVALID_INPUT"] as const)("%s stops the tier and the chain at once", async (code) => {
    const a = fake("firecrawl:a", new ClientError(code, "firecrawl:a", { sent: false }));
    const b = fake("firecrawl:b", result());
    const s = fake("serpapi:s", result());
    const t = fake("trvl:t", result());
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s, t), query: { q: 1 }, ctx: ctx(ALL) });
    expect(outcome.errors).toEqual([{ code, source: "firecrawl:a", retryable: false }]);
    expect(outcome.sources_failed).toEqual(["firecrawl:a"]);
    expect(b.calls + s.calls + t.calls).toBe(0);
  });

  it("LIVE_CALL_BLOCKED in the fallback tier stops the chain before trvl", async () => {
    const a = fake("firecrawl:a", new ClientError("UPSTREAM_ERROR", "firecrawl:a", { sent: true }));
    const s = fake("serpapi:s", new ClientError("LIVE_CALL_BLOCKED", "serpapi:s", { sent: false }));
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: a, tier: "primary" },
        { source: s, tier: "fallback" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: ctx(ALL),
    });
    expect(t.calls).toBe(0);
    expect(codesOf(outcome.errors)).toEqual([
      ["UPSTREAM_ERROR", "firecrawl:a"],
      ["LIVE_CALL_BLOCKED", "serpapi:s"],
    ]);
  });

  it("a throw with no Tipster code (a code bug) stops the chain and passes on: it is not a fallback trigger (M2-CEO-17)", async () => {
    const bug = new TypeError("x is undefined");
    const odd = fake("firecrawl:a", bug);
    const b = fake("firecrawl:b", result({ offers: [fakeOffer("ofr_b")] }));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    await expect(fallbackChainRunner.run({ sources: stayChain(odd, b, s), query: { q: 1 }, ctx: ctx(BOTH) })).rejects.toBe(bug);
    expect(b.calls + s.calls).toBe(0);
  });

  it("a ContractError with a trigger code is a client error: the chain falls back", async () => {
    const a = fake("firecrawl:a", new ContractError("UPSTREAM_ERROR", "fixed text"));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }, { source: s, tier: "fallback" }], query: { q: 1 }, ctx: ctx(BOTH) });
    expect(outcome.errors).toEqual([{ code: "UPSTREAM_ERROR", source: "firecrawl:a", retryable: true }]);
    expect(outcome.sources_ok).toEqual(["serpapi:s"]);
  });

  it("the closed live gate gives LIVE_CALL_BLOCKED before any AUTH_MISSING, with no keys (M2-CEO-17)", async () => {
    const a = fake("firecrawl:a", result());
    const b = fake("firecrawl:b", result());
    const s = fake("serpapi:s", result());
    const none = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: rawCtx({}) });
    expect(none.errors).toEqual([{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:a", retryable: false }]);
    expect(none.sources_failed).toEqual(["firecrawl:a"]);
    // Only a SerpApi key: still LIVE_CALL_BLOCKED first, and SerpApi does not run.
    const serpOnly = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: rawCtx({ serpapi: "1" }) });
    expect(serpOnly.errors).toEqual([{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:a", retryable: false }]);
    expect(a.calls + b.calls + s.calls).toBe(0);
    // A source with its key keeps its own LIVE_CALL_BLOCKED from the live gate.
    const keyed = fake("firecrawl:k", new ClientError("LIVE_CALL_BLOCKED", "firecrawl:k", { sent: false }));
    const own = await fallbackChainRunner.run({
      sources: [
        { source: keyed, tier: "primary" },
        { source: s, tier: "fallback" },
      ],
      query: { q: 1 },
      ctx: rawCtx({ firecrawl: "1", serpapi: "1" }),
    });
    expect(own.errors).toEqual([{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:k", retryable: false }]);
    // With the live gate open, a source with no key is T1 again.
    const open = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: rawCtx({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" }) });
    expect(open.errors.map((error) => error.code)).toEqual(["AUTH_MISSING", "AUTH_MISSING", "AUTH_MISSING"]);
  });
});

describe("fallbackChainRunner: T1 no key", () => {
  it("skips the primaries with no Firecrawl key with no request, lists them in sources_skipped, and returns the SerpApi offers with no error (M2-CEO-17)", async () => {
    const a = fake("firecrawl:a", result());
    const b = fake("firecrawl:b", result());
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")], cost: { firecrawl_credits: 0, serpapi_searches: 1 } }));
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: ctx({ serpapi: "1" }) });
    expect(a.calls + b.calls).toBe(0);
    expect(outcome.offers).toEqual([fakeOffer("ofr_s")]);
    expect(outcome.errors).toEqual([]);
    expect(outcome.sources_skipped).toEqual([
      { source: "firecrawl:a", code: "AUTH_MISSING" },
      { source: "firecrawl:b", code: "AUTH_MISSING" },
    ]);
    expect(outcome.sources_ok).toEqual(["serpapi:s"]);
    expect(outcome.sources_failed).toEqual([]);
    expect(outcome.cost).toEqual({ firecrawl_credits: 0, serpapi_searches: 1 });
  });

  it("keeps a T3 failure of a skipped tier in errors while a no-key source is only skipped", async () => {
    const a = fake("firecrawl:a", result());
    const s = fake("serpapi:s", new ClientError("UPSTREAM_ERROR", "serpapi:s", { sent: true }));
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: a, tier: "primary" },
        { source: s, tier: "fallback" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: ctx({ serpapi: "1", trvl: "1" }),
    });
    expect(codesOf(outcome.errors)).toEqual([["UPSTREAM_ERROR", "serpapi:s"]]);
    expect(outcome.sources_failed).toEqual(["serpapi:s"]);
    expect(outcome.sources_skipped).toEqual([{ source: "firecrawl:a", code: "AUTH_MISSING" }]);
  });

  it("falls back when a configured source throws AUTH_MISSING", async () => {
    const a = fake("firecrawl:a", new ClientError("AUTH_MISSING", "firecrawl:a", { sent: false }));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }, { source: s, tier: "fallback" }], query: { q: 1 }, ctx: ctx(BOTH) });
    expect(outcome.sources_ok).toEqual(["serpapi:s"]);
    expect(codesOf(outcome.errors)).toEqual([["AUTH_MISSING", "firecrawl:a"]]);
  });

  it("names every primary and fallback source AUTH_MISSING with no key, and never names trvl while it is off (J8, T4)", async () => {
    const a = fake("firecrawl:a", result());
    const s = fake("serpapi:s", result());
    const t = fake("trvl:t", result());
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: a, tier: "primary" },
        { source: s, tier: "fallback" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: ctx({}),
    });
    expect(outcome.errors).toEqual([
      { code: "AUTH_MISSING", source: "firecrawl:a", retryable: false },
      { code: "AUTH_MISSING", source: "serpapi:s", retryable: false },
    ]);
    expect(outcome.sources_failed).toEqual(["firecrawl:a", "serpapi:s"]);
    expect(outcome.sources_ok).toEqual([]);
    expect(outcome.sources_skipped).toEqual([]);
    expect(outcome.cache_hit).toBe(false);
    expect(a.calls + s.calls + t.calls).toBe(0);
  });
});

describe("fallbackChainRunner: T2 budget refusal (real budget guard)", () => {
  const cases: [string, Env, BudgetLimitsInput, number][] = [
    ["the 50-credit lookup limit", BOTH, {}, 60],
    ["plan_credit_cap", BOTH, { planCredits: 5 }, 10],
    ["the Firecrawl monthly cap", BOTH, { firecrawlMonthlyMax: 5, firecrawlMonthlyWarn: 4 }, 10],
  ];

  it.each(cases)("Firecrawl refused by %s falls back to SerpApi", async (_name, env, limits, credits) => {
    const context = guarded(env, limits);
    const a = metered("firecrawl:a", (inner) => FC_REQUEST(inner, credits));
    const b = metered("firecrawl:b", (inner) => FC_REQUEST(inner, credits));
    const s = metered("serpapi:s", SERP_REQUEST);
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: context });
    expect(codesOf(outcome.errors)).toEqual([
      ["BUDGET_EXCEEDED", "firecrawl:a"],
      ["BUDGET_EXCEEDED", "firecrawl:b"],
    ]);
    expect(outcome.sources_ok).toEqual(["serpapi:s"]);
    expect(outcome.offers.map((offer) => offer.offer_id)).toEqual(["ofr_serpapis"]);
    expect(outcome.cost).toEqual({ firecrawl_credits: 0, serpapi_searches: 1 });
  });

  it.each([
    ["the SerpApi monthly quota", { serpapiMonthlyMax: 0, serpapiMonthlyWarn: 0 }],
    ["the SerpApi per-plan limit", { serpapiPerPlan: 0 }],
  ])("SerpApi refused by %s falls back to trvl when trvl is on", async (_name, limits: BudgetLimitsInput) => {
    const context = guarded(ALL, limits);
    const a = fake("firecrawl:a", notServed("firecrawl:a"));
    const s = metered("serpapi:s", SERP_REQUEST);
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: a, tier: "primary" },
        { source: s, tier: "fallback" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: context,
    });
    expect(codesOf(outcome.errors)).toEqual([
      ["NOT_FOUND", "firecrawl:a"],
      ["BUDGET_EXCEEDED", "serpapi:s"],
    ]);
    expect(outcome.sources_ok).toEqual(["trvl:t"]);
    expect(outcome.offers).toEqual([fakeOffer("ofr_t")]);
    expect(outcome.cost).toEqual({ firecrawl_credits: 0, serpapi_searches: 0 });
  });
});

describe("fallbackChainRunner: T3 provider error after retries", () => {
  it.each(["AUTH_FAILED", "RATE_LIMITED", "UPSTREAM_ERROR", "TIMEOUT", "SCHEMA_DRIFT"] as const satisfies readonly ErrorCode[])(
    "%s from both primaries falls back to SerpApi",
    async (code) => {
      const a = fake("firecrawl:a", new ClientError(code, "firecrawl:a", { sent: true }));
      const b = fake("firecrawl:b", new ClientError(code, "firecrawl:b", { sent: true }));
      const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
      const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: ctx(BOTH) });
      expect(codesOf(outcome.errors)).toEqual([
        [code, "firecrawl:a"],
        [code, "firecrawl:b"],
      ]);
      expect(outcome.sources_ok).toEqual(["serpapi:s"]);
      expect(outcome.sources_failed).toEqual(["firecrawl:a", "firecrawl:b"]);
    },
  );

  it("a trigger in a returned result with no offers also falls back", async () => {
    const a = fake("firecrawl:a", result({ partial: true, errors: [{ code: "BUDGET_EXCEEDED", source: "firecrawl:a", retryable: false }] }));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }, { source: s, tier: "fallback" }], query: { q: 1 }, ctx: ctx(BOTH) });
    expect(outcome.sources_ok).toEqual(["serpapi:s"]);
  });
});

describe("fallbackChainRunner: a source that cannot serve the query (M2-CEO-10)", () => {
  it("a Goa stay with a Firecrawl key: both primaries have no Goa id, so SerpApi answers", async () => {
    const booking = fake("firecrawl:booking-com", notServed("firecrawl:booking-com"));
    const agoda = fake("firecrawl:agoda-com", notServed("firecrawl:agoda-com"));
    const serp = fake("serpapi:google_hotels", result({ offers: [fakeOffer("ofr_goa")], cost: { firecrawl_credits: 0, serpapi_searches: 1 } }));
    const outcome = await fallbackChainRunner.run({ sources: stayChain(booking, agoda, serp), query: { q: 1 }, ctx: ctx(ALL) });
    expect(outcome.offers).toEqual([fakeOffer("ofr_goa")]);
    expect(codesOf(outcome.errors)).toEqual([
      ["NOT_FOUND", "firecrawl:booking-com"],
      ["NOT_FOUND", "firecrawl:agoda-com"],
    ]);
    expect(outcome.sources_ok).toEqual(["serpapi:google_hotels"]);
    expect(callLog).toEqual(["firecrawl:booking-com", "firecrawl:agoda-com", "serpapi:google_hotels"]);
  });

  it("with outbound_offer_id, a NOT_FOUND is an answer: search again, no fallback (M2-CEO-17)", async () => {
    const a = fake("firecrawl:a", notServed("firecrawl:a"));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const sources: TieredSource<Query>[] = [
      { source: a, tier: "primary" },
      { source: s, tier: "fallback" },
    ];
    const pinned = await fallbackChainRunner.run({ sources, query: { q: 1, outbound_offer_id: "ofr_0123456789ab" }, ctx: ctx(BOTH) });
    expect(s.calls).toBe(0);
    expect(codesOf(pinned.errors)).toEqual([["NOT_FOUND", "firecrawl:a"]]);
    // A trigger still falls back with outbound_offer_id.
    const budget = fake("firecrawl:a", result({ partial: true, errors: [{ code: "BUDGET_EXCEEDED", source: "firecrawl:a", retryable: false }] }));
    const next = await fallbackChainRunner.run({
      sources: [
        { source: budget, tier: "primary" },
        { source: s, tier: "fallback" },
      ],
      query: { q: 1, outbound_offer_id: "ofr_0123456789ab" },
      ctx: ctx(BOTH),
    });
    expect(next.sources_ok).toEqual(["serpapi:s"]);
  });

  it("one primary that cannot serve and one that throws a trigger: the chain falls back", async () => {
    const a = fake("firecrawl:a", notServed("firecrawl:a"));
    const b = fake("firecrawl:b", new ClientError("RATE_LIMITED", "firecrawl:b", { sent: true }));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: stayChain(a, b, s), query: { q: 1 }, ctx: ctx(BOTH) });
    expect(outcome.sources_ok).toEqual(["serpapi:s"]);
  });
});

describe("fallbackChainRunner: trvl (opt_in, T4)", () => {
  it("runs trvl only when it is on and only after the SerpApi tier failed", async () => {
    const a = fake("firecrawl:a", new ClientError("UPSTREAM_ERROR", "firecrawl:a", { sent: true }));
    const s = fake("serpapi:s", new ClientError("RATE_LIMITED", "serpapi:s", { sent: true }));
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const sources: TieredSource<Query>[] = [
      { source: a, tier: "primary" },
      { source: s, tier: "fallback" },
      { source: t, tier: "opt_in" },
    ];
    const on = await fallbackChainRunner.run({ sources, query: { q: 1 }, ctx: ctx(ALL) });
    expect(callLog).toEqual(["firecrawl:a", "serpapi:s", "trvl:t"]);
    expect(on.offers).toEqual([fakeOffer("ofr_t")]);
    expect(on.sources_ok).toEqual(["trvl:t"]);
    expect(on.sources_failed).toEqual(["firecrawl:a", "serpapi:s"]);

    // T4: trvl off (the default). The chain ends with the SerpApi error, and trvl gives no error.
    const off = await fallbackChainRunner.run({ sources, query: { q: 1 }, ctx: ctx(BOTH) });
    expect(callLog).toEqual(["firecrawl:a", "serpapi:s"]);
    expect(codesOf(off.errors)).toEqual([
      ["UPSTREAM_ERROR", "firecrawl:a"],
      ["RATE_LIMITED", "serpapi:s"],
    ]);
    expect(off.sources_failed).toEqual(["firecrawl:a", "serpapi:s"]);
  });

  it("does not run trvl when SerpApi answers, or when the primary answers", async () => {
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const serpAnswers = await fallbackChainRunner.run({
      sources: [
        { source: fake("firecrawl:a", notServed("firecrawl:a")), tier: "primary" },
        { source: fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] })), tier: "fallback" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: ctx(ALL),
    });
    expect(serpAnswers.sources_ok).toEqual(["serpapi:s"]);
    const primaryAnswers = await fallbackChainRunner.run({
      sources: [
        { source: fake("firecrawl:a", result({ offers: [fakeOffer("ofr_a")] })), tier: "primary" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: ctx(ALL),
    });
    expect(primaryAnswers.sources_ok).toEqual(["firecrawl:a"]);
    expect(t.calls).toBe(0);
  });

  it("names trvl when it is on but not installed (AUTH_MISSING, NOT_INSTALLED), and the chain ends there", async () => {
    const s = fake("serpapi:s", result({ partial: true, errors: [{ code: "AUTH_MISSING", source: "serpapi:s", retryable: false }] }));
    const t = fake("trvl:t", new TrvlError("NOT_INSTALLED", "trvl:t"));
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: fake("firecrawl:a", result()), tier: "primary" },
        { source: s, tier: "fallback" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: ctx({ serpapi: "1", trvl: "1" }),
    });
    expect(codesOf(outcome.errors)).toEqual([
      ["AUTH_MISSING", "firecrawl:a"],
      ["AUTH_MISSING", "serpapi:s"],
      ["AUTH_MISSING", "trvl:t"],
    ]);
    expect(outcome.sources_ok).toEqual([]);
  });
});

describe("fallbackChainRunner: order", () => {
  it("walks the tiers in order whatever the list order, runs each source once, and never goes back to an earlier tier", async () => {
    const a = fake("firecrawl:a", notServed("firecrawl:a"));
    const b = fake("firecrawl:b", new ClientError("SCHEMA_DRIFT", "firecrawl:b", { sent: true }));
    const s = fake("serpapi:s", new ClientError("TIMEOUT", "serpapi:s", { sent: true }));
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: t, tier: "opt_in" },
        { source: s, tier: "fallback" },
        { source: a, tier: "primary" },
        { source: b, tier: "primary" },
      ],
      query: { q: 1 },
      ctx: ctx(ALL),
    });
    expect(callLog).toEqual(["firecrawl:a", "firecrawl:b", "serpapi:s", "trvl:t"]);
    expect([a.calls, b.calls, s.calls, t.calls]).toEqual([1, 1, 1, 1]);
    expect(codesOf(outcome.errors)).toEqual([
      ["NOT_FOUND", "firecrawl:a"],
      ["SCHEMA_DRIFT", "firecrawl:b"],
      ["TIMEOUT", "serpapi:s"],
    ]);
  });

  it("goes from the primary tier to the opt_in tier when the region has no fallback tier", async () => {
    const a = fake("firecrawl:a", new ClientError("UPSTREAM_ERROR", "firecrawl:a", { sent: true }));
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }, { source: t, tier: "opt_in" }], query: { q: 1 }, ctx: ctx(ALL) });
    expect(outcome.sources_ok).toEqual(["trvl:t"]);
  });

  it("item 7: sorts by amount within each kind and flight direction, stably, and drops repeated offer ids", async () => {
    const a = fake(
      "firecrawl:a",
      result({ offers: [priced("ofr_s1", 900), priced("ofr_f1", 500, "flight", "outbound"), priced("ofr_s2", 300), priced("ofr_r1", 100, "flight", "return")] }),
    );
    const b = fake(
      "firecrawl:b",
      result({ offers: [priced("ofr_s3", 300), priced("ofr_s1", 1), priced("ofr_f2", 400, "flight", "outbound"), priced("ofr_r2", 50, "flight", "return")] }),
    );
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: a, tier: "primary" },
        { source: b, tier: "primary" },
      ],
      query: { q: 1 },
      ctx: ctx(BOTH),
    });
    expect(outcome.offers.map((offer) => offer.offer_id)).toEqual(["ofr_s2", "ofr_s3", "ofr_s1", "ofr_f2", "ofr_f1", "ofr_r2", "ofr_r1"]);
    expect(outcome.offers.find((offer) => offer.offer_id === "ofr_s1")?.price.amount_minor).toBe(900);
  });
});

describe("fallbackChainRunner: cost and warnings over tiers (M2-CEO-13 item 8)", () => {
  it("reports the settled cost of a source that throws SCHEMA_DRIFT after a paid call, and adds the fallback cost", async () => {
    const drift = (sourceId: PriceSourceId, request: (context: SourceContext) => MeteredRequest) =>
      custom(sourceId, async (context) => {
        await context.guard.run(request(context), () => Promise.reject(new ClientError("SCHEMA_DRIFT", sourceId, { sent: true, attempts: 1 })));
        return result();
      });
    const a = drift("firecrawl:a", FC_REQUEST);
    const b = fake("firecrawl:b", result({ offers: [priced("ofr_b", 100)], cost: { firecrawl_credits: 5, serpapi_searches: 0 } }));
    const one = await fallbackChainRunner.run({ sources: stayChain(a, b, fake("serpapi:s", result())), query: { q: 1 }, ctx: guarded(BOTH) });
    expect(one.errors).toEqual([{ code: "SCHEMA_DRIFT", source: "firecrawl:a", retryable: false }]);
    expect(one.cost).toEqual({ firecrawl_credits: 15, serpapi_searches: 0 });

    // Both primaries throw after paid calls, SerpApi answers after a paid search.
    const both = await fallbackChainRunner.run({
      sources: stayChain(drift("firecrawl:a", FC_REQUEST), drift("firecrawl:b", FC_REQUEST), metered("serpapi:s", SERP_REQUEST)),
      query: { q: 1 },
      ctx: guarded(BOTH),
    });
    expect(both.cost).toEqual({ firecrawl_credits: 20, serpapi_searches: 1 });
    expect(both.sources_ok).toEqual(["serpapi:s"]);

    const s = drift("serpapi:s", SERP_REQUEST);
    const serp = await fallbackChainRunner.run({ sources: [{ source: s, tier: "fallback" }], query: { q: 1 }, ctx: guarded({ serpapi: "1" }) });
    expect(serp.cost).toEqual({ firecrawl_credits: 0, serpapi_searches: 1 });
  });

  it("keeps the warnings, skipped rows and budget warnings of every tier that ran, and the cache flag of every result", async () => {
    const a = fake("firecrawl:a", result({ partial: true, skipped: 2, budget_warnings: ["FIRECRAWL_MONTHLY_WARN"], errors: [{ code: "BUDGET_EXCEEDED", source: "firecrawl:a", retryable: false }] }));
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")], skipped: 1, warnings: ["LINK_NO_DATES"], cache_hit: true, budget_warnings: ["SERPAPI_MONTHLY_WARN"] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }, { source: s, tier: "fallback" }], query: { q: 1 }, ctx: ctx(BOTH) });
    expect(outcome.budget_warnings).toEqual(["FIRECRAWL_MONTHLY_WARN", "SERPAPI_MONTHLY_WARN"]);
    expect(outcome.warnings).toEqual(["LINK_NO_DATES"]);
    expect(outcome.skipped).toBe(3);
    expect(outcome.cache_hit).toBe(false);
  });
});

describe("fallbackChainRunner: budget warnings of a call that threw (M2-CEO-18)", () => {
  it("reports the warnings that the guard kept in the run budget for a source that threw", async () => {
    const context = guarded({ serpapi: "1" }, { serpapiMonthlyWarn: 1 });
    const s = custom("serpapi:s", async (inner) => {
      await inner.guard.run(SERP_REQUEST(inner), () => Promise.reject(new ClientError("UPSTREAM_ERROR", "serpapi:s", { sent: true })));
      return result();
    });
    const outcome = await fallbackChainRunner.run({ sources: [{ source: s, tier: "fallback" }], query: { q: 1 }, ctx: context });
    expect(codesOf(outcome.errors)).toEqual([["UPSTREAM_ERROR", "serpapi:s"]]);
    expect(outcome.budget_warnings).toEqual(["SERPAPI_MONTHLY_WARN"]);
    expect(outcome.cost).toEqual({ firecrawl_credits: 0, serpapi_searches: 1 });
  });
});

describe("fallbackChainRunner: the 90 s time limit (M2-CEO-13 item 11)", () => {
  it("at the limit, returns what finished and TIMEOUT for the running and waiting sources, starts no later tier, and the running call still settles", async () => {
    const context = guarded({ firecrawl: "1", serpapi: "1", trvl: "1" });
    const done = fake("firecrawl:done", result({ offers: [priced("ofr_done", 100)], cost: { firecrawl_credits: 10, serpapi_searches: 0 } }));
    const call = deferred<{ value: number }>();
    let signal: AbortSignal | undefined;
    let leftAtStart: number | undefined;
    let timeLeft: (() => number) | undefined;
    const slow = custom("firecrawl:slow", async (inner) => {
      signal = inner.signal;
      // The retry waits of the HTTP client read the time left (M2-CEO-21 rule 4).
      timeLeft = inner.timeLeftMs;
      leftAtStart = inner.timeLeftMs?.();
      await inner.guard.run(FC_REQUEST(inner), () => call.promise);
      return result();
    });
    const waiting = fake("firecrawl:waiting", result());
    const nokey = fake("other:nokey" as PriceSourceId, result());
    const s = fake("serpapi:s", result());
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: done, tier: "primary" },
        { source: slow, tier: "primary" },
        { source: waiting, tier: "primary" },
        { source: nokey, tier: "primary" },
        { source: s, tier: "fallback" },
      ],
      query: { q: 1 },
      ctx: context,
      timeoutMs: 30,
    });
    expect(outcome.offers.map((offer) => offer.offer_id)).toEqual(["ofr_done"]);
    expect(outcome.errors).toEqual([
      { code: "TIMEOUT", source: "firecrawl:slow", retryable: true },
      { code: "TIMEOUT", source: "firecrawl:waiting", retryable: true },
    ]);
    expect(outcome.sources_ok).toEqual(["firecrawl:done"]);
    expect(outcome.sources_failed).toEqual(["firecrawl:slow", "firecrawl:waiting"]);
    expect(outcome.sources_skipped).toEqual([{ source: "other:nokey", code: "AUTH_MISSING" }]);
    expect(outcome.cost).toEqual({ firecrawl_credits: 10, serpapi_searches: 0 });
    // The abort stops retries and HTTP attempts. The paid call can still settle later (M2-CEO-17).
    expect(signal?.aborted).toBe(true);
    expect(leftAtStart).toBeGreaterThan(0);
    expect(leftAtStart).toBeLessThanOrEqual(30);
    expect(timeLeft?.()).toBe(0);
    expect(outcome.warnings).toEqual(["COST_MAY_BE_INCOMPLETE"]);
    expect(waiting.calls + s.calls).toBe(0);
    expect(context.run).toMatchObject({ reserved: 10, spent: 0 });
    // The late call fails after the limit. Its reservation settles, and nothing is unhandled.
    call.reject(new ClientError("UPSTREAM_ERROR", "firecrawl:slow", { sent: true }));
    await expect.poll(() => context.run.reserved).toBe(0);
    expect(context.run.spent).toBe(10);
  });

  it("counts what the run budget settled for a timed-out source before the limit (M2-CEO-17)", async () => {
    const context = guarded({ firecrawl: "1" });
    const hang = deferred<{ value: number }>();
    const entered = deferred<undefined>();
    const slow = custom("firecrawl:slow", async (inner) => {
      // One paid call settles, then a second one hangs past the limit.
      await inner.guard.run(FC_REQUEST(inner), () => Promise.resolve({ value: 1 }));
      await inner.guard.run(FC_REQUEST(inner), () => {
        entered.resolve(undefined);
        return hang.promise;
      });
      return result();
    });
    const outcome = await fallbackChainRunner.run({ sources: [{ source: slow, tier: "primary" }], query: { q: 1 }, ctx: context, timeoutMs: 30 });
    expect(outcome.cost).toEqual({ firecrawl_credits: 10, serpapi_searches: 0 });
    expect(outcome.warnings).toEqual(["COST_MAY_BE_INCOMPLETE"]);
    // Under load, the limit can pass before the second reserve ends. End the hanging call only
    // after the guard reserved it (TIP-212: this test failed once under full-suite load).
    await entered.promise;
    hang.reject(new ClientError("TIMEOUT", "firecrawl:slow", { sent: true }));
    await expect.poll(() => context.run.reserved).toBe(0);
    expect(context.run.spent).toBe(20);
  });

  it("adds no cost warning for a timed-out trvl source: trvl costs nothing", async () => {
    const call = deferred<SourceResult>();
    const t = custom("trvl:t", () => call.promise);
    const outcome = await fallbackChainRunner.run({ sources: [{ source: t, tier: "opt_in" }], query: { q: 1 }, ctx: ctx(ALL), timeoutMs: 20 });
    expect(codesOf(outcome.errors)).toEqual([["TIMEOUT", "trvl:t"]]);
    expect(outcome.warnings).toEqual([]);
    call.resolve(result());
  });

  it("stops the chain when the limit passes in a tier with no offers: the fallback never starts", async () => {
    const call = deferred<SourceResult>();
    const slow = custom("firecrawl:slow", () => call.promise);
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: slow, tier: "primary" }, { source: s, tier: "fallback" }], query: { q: 1 }, ctx: ctx(BOTH), timeoutMs: 20 });
    expect(s.calls).toBe(0);
    expect(codesOf(outcome.errors)).toEqual([["TIMEOUT", "firecrawl:slow"]]);
    call.resolve(result());
  });

  it("names the next tier TIMEOUT when the limit passes between tiers, and starts nothing after it", async () => {
    // The source blocks the event loop past the limit, then answers before the timer can fire.
    const a = custom("firecrawl:a", () => {
      const until = performance.now() + 30;
      while (performance.now() < until) {
        // Busy wait: the limit passes while this source runs.
      }
      return Promise.resolve(notServed("firecrawl:a"));
    });
    const s = fake("serpapi:s", result({ offers: [fakeOffer("ofr_s")] }));
    const t = fake("trvl:t", result({ offers: [fakeOffer("ofr_t")] }));
    const outcome = await fallbackChainRunner.run({
      sources: [
        { source: a, tier: "primary" },
        { source: s, tier: "fallback" },
        { source: t, tier: "opt_in" },
      ],
      query: { q: 1 },
      ctx: ctx(ALL),
      timeoutMs: 10,
    });
    expect(codesOf(outcome.errors)).toEqual([
      ["NOT_FOUND", "firecrawl:a"],
      ["TIMEOUT", "serpapi:s"],
    ]);
    expect(s.calls + t.calls).toBe(0);
    expect(outcome.sources_failed).toEqual(["firecrawl:a", "serpapi:s"]);
  });

  it("starts no source when no time is left", async () => {
    const a = fake("firecrawl:a", result());
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }], query: { q: 1 }, ctx: ctx(BOTH), timeoutMs: 0 });
    expect(a.calls).toBe(0);
    expect(outcome.errors).toEqual([{ code: "TIMEOUT", source: "firecrawl:a", retryable: true }]);
  });

  it("a run that ends in time keeps every result", async () => {
    const a = fake("firecrawl:a", result({ offers: [priced("ofr_a", 1)] }));
    const outcome = await fallbackChainRunner.run({ sources: [{ source: a, tier: "primary" }], query: { q: 1 }, ctx: ctx(BOTH), timeoutMs: 60_000 });
    expect(outcome.errors).toEqual([]);
    expect(outcome.sources_ok).toEqual(["firecrawl:a"]);
  });
});

describe("source catalog", () => {
  it("resolves the region's source ids in order and skips ids that have no source", () => {
    const prices = regionPrices();
    expect(tieredSources(prices?.flight ?? [], FLIGHT_SOURCES).map((entry) => [entry.source.id, entry.tier])).toEqual([
      ["firecrawl:flights-google-com", "primary"],
      ["serpapi:google_flights", "fallback"],
      ["trvl:flights", "opt_in"],
    ]);
    expect(tieredSources(prices?.stay ?? [], STAY_SOURCES).map((entry) => [entry.source.id, entry.tier])).toEqual([
      ["firecrawl:booking-com", "primary"],
      ["firecrawl:agoda-com", "primary"],
      ["serpapi:google_hotels", "fallback"],
      ["trvl:hotels", "opt_in"],
    ]);
    expect(tieredSources([{ source: "trvl:trains", tier: "opt_in" }], FLIGHT_SOURCES)).toEqual([]);
  });

  // TIP-212: the runner orders by the tier that the region gives. So every region must give
  // Firecrawl `primary`, SerpApi `fallback` and trvl `opt_in`, or trvl could run before SerpApi.
  it("gives each backend its fixed tier in every region (ADR-003 §6 order)", () => {
    const tierOf: Readonly<Record<string, string>> = { firecrawl: "primary", serpapi: "fallback", trvl: "opt_in" };
    for (const regionId of regionIds()) {
      const prices = regionPrices(regionId);
      for (const ref of [...(prices?.flight ?? []), ...(prices?.stay ?? [])]) {
        expect([regionId, ref.source, ref.tier]).toEqual([regionId, ref.source, tierOf[ref.source.split(":")[0] ?? ""]]);
      }
    }
  });
});
