// TIP-202: budget guard, reserve before the call and settle after it (ADR-003 §5).
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ContractError } from "../../src/contracts/errors.js";
import {
  BudgetGuard,
  DEFAULT_LIMITS,
  PRICE_LOOKUP_CREDIT_CAP,
  FIRECRAWL_WARN_RATIO,
  GUARD_PLAN_MAX,
  TREND_RUN_CREDIT_CAP,
  firecrawlWarnLevel,
  limitsFromSettings,
  type BudgetLimitsInput,
  type GoogleCallKind,
  type MeteredRequest,
} from "../../src/net/budget/guard.js";
import { DEFAULT_SETTINGS, readSettings } from "../../src/settings.js";
import { UsageLog, usageFileName, type UsageFs, type UsageRecord } from "../../src/net/budget/usage-log.js";
import { ClientError } from "../../src/net/clients/errors.js";
import { callAlexandria } from "../../src/net/clients/firecrawl.js";
import { callSerpApi } from "../../src/net/clients/serpapi.js";
import { clientError, replySequence, testDeps } from "./support.js";

const NOW = new Date("2026-12-02T10:00:00.000Z");
/** The usage log of the month of NOW (M2-CEO-8 N3). */
const FILE = usageFileName("2026-12");

function setup(limits: BudgetLimitsInput = {}, now: () => Date = () => NOW) {
  const dir = mkdtempSync(path.join(tmpdir(), "tipster-guard-"));
  const usage = new UsageLog(dir);
  let tick = 0;
  const guard = new BudgetGuard({ usage, limits, now, clock: () => (tick += 5) });
  const lines = (): UsageRecord[] =>
    readFileSync(usage.fileFor("2026-12"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as UsageRecord);
  return { dir, usage, guard, lines };
}

const FC = (credits = 10, extra: Partial<MeteredRequest> = {}): MeteredRequest => ({
  provider: "booking-com",
  capability: "hotels/search",
  charge: { backend: "firecrawl", credits },
  ...extra,
});
const SERP = (extra: Partial<MeteredRequest> = {}): MeteredRequest => ({
  provider: "google_flights",
  capability: "search",
  charge: { backend: "serpapi" },
  ...extra,
});
let placesPlan = 0;
/** A Google call. Each call gets its own plan_id unless `extra` names one (M3-CEO-2 rule 2: a Google call needs a plan_id). */
const PLACES = (
  sku: "text_search_pro" | "place_details_enterprise" = "text_search_pro",
  extra: Partial<MeteredRequest> = {},
  kind: GoogleCallKind = sku.startsWith("text") ? "text_search" : "details_rating",
): MeteredRequest => {
  placesPlan += 1;
  return {
    provider: "places",
    capability: sku.startsWith("text") ? "text_search" : "place_details",
    charge: { backend: "google_places", sku, kind },
    planId: `pln_places_${String(placesPlan)}`,
    ...extra,
  };
};

const ok = <T>(value: T, creditsUsed?: number | null) => () => Promise.resolve({ value, creditsUsed });
const fail = (error: Error) => () => Promise.reject(error);

/** A usage record for a past call, written straight into the usage log. */
function pastRecord(patch: Partial<UsageRecord>): string {
  const base: UsageRecord = {
    v: 1,
    ts: "2026-12-01T00:00:00.000Z",
    backend: "serpapi",
    provider: "google_flights",
    capability: "search",
    outcome: "OK",
    sent: true,
    attempts: 1,
    cache_hit: false,
    credits: 0,
    searches: 1,
    google_sku: null,
    google_calls: 0,
    duration_ms: 1,
  };
  return JSON.stringify({ ...base, ...patch });
}

function brokenFs(patch: Partial<UsageFs>): UsageFs {
  return {
    mkdir: () => Promise.resolve(undefined),
    chmod: () => Promise.resolve(),
    appendFile: () => Promise.resolve(),
    readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
    ...patch,
  };
}

describe("defaults", () => {
  it("match ADR-003 §5 and plan §4.6", () => {
    expect(PRICE_LOOKUP_CREDIT_CAP).toBe(50);
    expect(TREND_RUN_CREDIT_CAP).toBe(300);
    expect(DEFAULT_LIMITS).toMatchObject({ planCredits: 350, serpapiMonthlyWarn: 200, serpapiMonthlyMax: 250, serpapiPerPlan: 4 });
    // M2-CEO-13 item 2: Firecrawl credits per UTC month, warn at 80%. TIP-220 makes them configurable.
    expect(DEFAULT_LIMITS).toMatchObject({ firecrawlMonthlyWarn: 400, firecrawlMonthlyMax: 500 });
    // M3-CEO-2 rule 1: the global free caps (Google pricing page, 2026-12-06). IDs Only has no cap, so it uses the Essentials value.
    expect(DEFAULT_LIMITS.googleMonthly).toEqual({
      essentials_ids: 10_000,
      essentials: 10_000,
      pro: 5_000,
      enterprise: 1_000,
      enterprise_atmosphere: 1_000,
    });
    expect(DEFAULT_LIMITS).toMatchObject({ googleWarnRatio: 0.8, googleRefuseRatio: 0.9 });
    // M3-CEO-2 rule 2: per-plan caps per call kind.
    expect(DEFAULT_LIMITS.googlePerPlan).toEqual({ text_search: 13, details_rating: 10, details_phone: 8 });
    const { guard } = setup();
    expect(guard.openRun().cap).toBe(50);
    expect(guard.openRun(TREND_RUN_CREDIT_CAP).cap).toBe(300);
  });

  it("take the plan, trend run and monthly Firecrawl defaults from the plugin settings (TIP-220)", () => {
    expect(DEFAULT_LIMITS).toMatchObject({
      planCredits: DEFAULT_SETTINGS.plan_credit_cap,
      trendRunCredits: DEFAULT_SETTINGS.trend_run_credit_cap,
      firecrawlMonthlyMax: DEFAULT_SETTINGS.firecrawl_monthly_credit_cap,
    });
    expect(FIRECRAWL_WARN_RATIO).toBe(0.8);
    expect(setup().guard.openTrendRun().cap).toBe(300);
  });

  it("uses the real clocks when none are given", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tipster-guard-"));
    const guard = new BudgetGuard({ usage: new UsageLog(dir) });
    await guard.run(FC(), ok(1));
    const [name] = readdirSync(dir);
    expect(name).toMatch(/^usage-20\d\d-\d\d\.jsonl$/);
    const [line] = readFileSync(path.join(dir, name ?? ""), "utf8").split("\n");
    expect((JSON.parse(line ?? "") as UsageRecord).ts.slice(0, 4)).toMatch(/^20\d\d$/);
  });
});

describe("Firecrawl credits per run and per plan", () => {
  it("lets a 5-call lookup set of 10 credits through and refuses the sixth before any request", async () => {
    const { guard, lines } = setup();
    const run = guard.openRun();
    for (let i = 0; i < 5; i += 1) {
      await guard.run(FC(10, { run }), ok(i));
    }
    expect(run).toMatchObject({ spent: 50, reserved: 0 });
    const captured = replySequence("https://api.firecrawl.dev", [[200, {}]]);
    const error = await clientError(
      guard.run(FC(10, { run }), () => callAlexandria({ provider: "booking-com", capability: "hotels/search", options: {} }, testDeps()).then((r) => ({ value: r }))),
    );
    expect(error).toMatchObject({ code: "BUDGET_EXCEEDED", sent: false, source: "firecrawl:booking-com", message: "firecrawl:booking-com: BUDGET_EXCEEDED" });
    expect(captured).toEqual([]);
    expect(lines().at(-1)).toMatchObject({ outcome: "BUDGET_EXCEEDED", sent: false, credits: 0 });
    // Use up the interceptor.
    await callAlexandria({ provider: "booking-com", capability: "hotels/search", options: {} }, testDeps()).catch(() => undefined);
  });

  it("counts reservations that have not settled", async () => {
    const { guard } = setup();
    const run = guard.openRun(20);
    const first = await guard.reserve(FC(10, { run }));
    await guard.reserve(FC(10, { run }));
    expect(run.reserved).toBe(20);
    await expect(guard.reserve(FC(1, { run }))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await guard.settle(first, { outcome: "OK", sent: true, durationMs: 1 });
    expect(run).toMatchObject({ spent: 10, reserved: 10 });
  });

  it("checks plan_credit_cap across runs, on its own", async () => {
    const { guard } = setup({ planCredits: 25 });
    await guard.run(FC(10, { planId: "pln_a", run: guard.openRun() }), ok(1));
    await guard.run(FC(10, { planId: "pln_a", run: guard.openRun() }), ok(1));
    expect(guard.planCredits("pln_a")).toBe(20);
    expect(guard.planCredits("pln_other")).toBe(0);
    await expect(guard.run(FC(10, { planId: "pln_a", run: guard.openRun() }), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // Another plan has its own cap.
    await guard.run(FC(10, { planId: "pln_b" }), ok(1));
  });

  it("records the stated credits, else the estimate; a call that never left costs 0", async () => {
    const { guard, lines } = setup();
    const run = guard.openRun(1_000);
    await guard.run(FC(10, { run }), ok(1, 3));
    await guard.run(FC(10, { run }), ok(1, 2.2));
    await guard.run(FC(10, { run }), ok(1, null));
    await guard.run(FC(10, { run }), ok(1, Number.NaN));
    await guard.run(FC(10, { run }), ok(1, -1));
    await guard.run(FC(10, { run }), ok(1));
    await expect(guard.run(FC(10, { run }), fail(new ClientError("TIMEOUT", "firecrawl:booking-com", { sent: true })))).rejects.toThrow();
    await expect(guard.run(FC(10, { run }), fail(new ClientError("AUTH_MISSING", "firecrawl:booking-com", { sent: false })))).rejects.toThrow();
    await expect(guard.run(FC(10, { run }), fail(new Error("bug")))).rejects.toThrow("bug");
    expect(lines().map((line) => [line.outcome, line.sent, line.credits])).toEqual([
      ["OK", true, 3],
      ["OK", true, 3],
      ["OK", true, 10],
      ["OK", true, 10],
      ["OK", true, 10],
      ["OK", true, 10],
      ["TIMEOUT", true, 10],
      ["AUTH_MISSING", false, 0],
      ["UPSTREAM_ERROR", true, 10],
    ]);
    expect(run).toMatchObject({ spent: 66, reserved: 0 });
    expect(lines()[0]).toMatchObject({ duration_ms: 5, cache_hit: false, searches: 0, google_sku: null, google_calls: 0 });
  });

  it("reports the credits it settled, on success and on failure (M2-CEO-9 L9)", async () => {
    const { guard } = setup();
    const run = guard.openRun(1_000);
    const seen: number[] = [];
    const onSettled = (credits: number): void => {
      seen.push(credits);
    };
    const success = await guard.run(FC(10, { run }), () => Promise.resolve({ value: 1, creditsUsed: 2.2, attempts: 2 }), onSettled);
    expect(success.credits).toBe(13);
    await expect(guard.run(FC(10, { run }), fail(new ClientError("TIMEOUT", "firecrawl:booking-com", { sent: true, attempts: 3 })), onSettled)).rejects.toThrow();
    await expect(guard.run(FC(10, { run }), fail(new ClientError("LIVE_CALL_BLOCKED", "firecrawl:booking-com", { sent: false })), onSettled)).rejects.toThrow();
    await expect(guard.run(FC(10, { run }), fail(new TypeError("bug")), onSettled)).rejects.toThrow("bug");
    await expect(guard.run(FC(10, { run: guard.openRun(0) }), ok(1), onSettled)).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect((await guard.run(SERP(), ok(1))).credits).toBe(0);
    // The refused call never settles, so it reports nothing.
    expect(seen).toEqual([13, 30, 0, 10]);
    expect(run.spent).toBe(53);
  });

  it("warns COST_ABOVE_ESTIMATE when a Firecrawl call states more credits than the estimate (M2-CEO-21 rule 5)", async () => {
    const { guard } = setup();
    const run = guard.openRun(1_000);
    const above = await guard.run(FC(5, { run }), ok(1, 7));
    expect(above.credits).toBe(7);
    expect(above.warnings).toContain("COST_ABOVE_ESTIMATE");
    expect(run.warnings).toContain("COST_ABOVE_ESTIMATE");
    for (const stated of [5, 2, null, undefined]) {
      const fine = await guard.run(FC(5, { run: guard.openRun(1_000) }), ok(1, stated));
      expect(fine.warnings).not.toContain("COST_ABOVE_ESTIMATE");
    }
    // A failed call settles the estimate, never more.
    await expect(guard.run(FC(5, { run }), fail(new ClientError("TIMEOUT", "firecrawl:booking-com", { sent: true })))).rejects.toThrow();
    expect((await guard.run(SERP(), ok(1))).warnings).not.toContain("COST_ABOVE_ESTIMATE");
  });

  it("reports the SerpApi searches it settled, on success and on failure (TIP-213)", async () => {
    const { guard } = setup();
    const seen: [number, number][] = [];
    const onSettled = (credits: number, searches: number): void => {
      seen.push([credits, searches]);
    };
    await guard.run(SERP(), () => Promise.resolve({ value: 1, attempts: 2 }), onSettled);
    await expect(guard.run(SERP(), fail(new ClientError("RATE_LIMITED", "serpapi:google_flights", { sent: true, attempts: 3 })), onSettled)).rejects.toThrow();
    await expect(guard.run(SERP(), fail(new ClientError("AUTH_MISSING", "serpapi:google_flights", { sent: false })), onSettled)).rejects.toThrow();
    await guard.run(FC(10), ok(1), onSettled);
    expect(seen).toEqual([
      [0, 2],
      [0, 3],
      [0, 0],
      [10, 0],
    ]);
  });

  it("property: with stated credits at or below the estimate, spent never passes the run or plan cap", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 120 }),
        fc.integer({ min: 1, max: 200 }),
        fc.array(fc.tuple(fc.integer({ min: 0, max: 40 }), fc.integer({ min: 0, max: 40 }), fc.boolean()), { maxLength: 15 }),
        async (runCap, planCap, calls) => {
          const { guard } = setup({ planCredits: planCap });
          const run = guard.openRun(runCap);
          for (const [estimate, stated, succeed] of calls) {
            await guard
              .run(FC(estimate, { run, planId: "pln_p" }), succeed ? ok(1, Math.min(stated, estimate)) : fail(new ClientError("UPSTREAM_ERROR", "s", { sent: true })))
              .catch((error: unknown) => {
                expect(error).toBeInstanceOf(ContractError);
              });
            expect(run.spent).toBeLessThanOrEqual(runCap);
            expect(guard.planCredits("pln_p")).toBeLessThanOrEqual(planCap);
            expect(run.reserved).toBe(0);
          }
        },
      ),
      { numRuns: 40 },
    );
  });
});

describe("SerpApi monthly counter (S2-2)", () => {
  it("reads this UTC month from the usage log, warns from 200 and refuses at 250", async () => {
    const { dir, guard, lines } = setup();
    const past = [
      ...Array.from({ length: 198 }, () => pastRecord({})),
      pastRecord({ ts: "2026-11-30T23:59:59.000Z" }),
      pastRecord({ sent: false, attempts: 0, searches: 0 }),
      pastRecord({ backend: "firecrawl", provider: "booking-com", capability: "hotels/search", searches: 0, credits: 10 }),
    ];
    writeFileSync(path.join(dir, FILE), `${past.join("\n")}\n`);
    expect(await guard.serpapiThisMonth()).toBe(198);
    await expect(guard.run(SERP(), ok("a"))).resolves.toEqual({ value: "a", warnings: [], credits: 0 });
    await expect(guard.run(SERP(), ok("b"))).resolves.toEqual({ value: "b", warnings: ["SERPAPI_MONTHLY_WARN"], credits: 0 });
    expect(await guard.serpapiThisMonth()).toBe(200);
    for (let i = 0; i < 50; i += 1) {
      await guard.run(SERP(), ok(i));
    }
    expect(await guard.serpapiThisMonth()).toBe(250);
    await expect(guard.run(SERP(), ok("x"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED", source: "serpapi:google_flights" });
    expect(lines().at(-2)).toMatchObject({ backend: "serpapi", searches: 1, sent: true });
    expect(lines().at(-1)).toMatchObject({ outcome: "BUDGET_EXCEEDED", searches: 0, sent: false });
  });

  it("counts a search that failed after it left, but not one that never left", async () => {
    const { guard } = setup();
    await expect(guard.run(SERP(), fail(new ClientError("UPSTREAM_ERROR", "s", { sent: true })))).rejects.toThrow();
    await expect(guard.run(SERP(), fail(new ClientError("LIVE_CALL_BLOCKED", "s", { sent: false })))).rejects.toThrow();
    expect(await guard.serpapiThisMonth()).toBe(1);
  });

  it("allows at most 4 per plan_id; a search that never left gives its place back", async () => {
    const { guard } = setup();
    await expect(guard.run(SERP({ planId: "pln_a" }), fail(new ClientError("AUTH_MISSING", "s", { sent: false })))).rejects.toThrow();
    for (let i = 0; i < 4; i += 1) {
      await guard.run(SERP({ planId: "pln_a" }), ok(i));
    }
    await expect(guard.run(SERP({ planId: "pln_a" }), ok(5))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await guard.run(SERP({ planId: "pln_b" }), ok(1));
  });

  it("starts a new count in a new UTC month", async () => {
    let now = new Date("2026-12-31T23:59:00.000Z");
    const { guard } = setup({ serpapiMonthlyMax: 1 }, () => now);
    await guard.run(SERP(), ok(1));
    await expect(guard.run(SERP(), ok(2))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    now = new Date("2027-01-01T00:00:01.000Z");
    await guard.run(SERP(), ok(3));
    expect(await guard.serpapiThisMonth()).toBe(1);
  });
});

describe("Firecrawl monthly counter (M2-CEO-13 item 2)", () => {
  it("reads this UTC month's credits from the usage log, warns from 400 and refuses past 500", async () => {
    const { dir, guard, lines } = setup();
    const past = [
      ...Array.from({ length: 39 }, () => pastRecord({ backend: "firecrawl", provider: "booking-com", capability: "hotels/search", searches: 0, credits: 10 })),
      pastRecord({ backend: "firecrawl", provider: "booking-com", capability: "hotels/search", searches: 0, credits: 10, ts: "2026-11-30T23:59:59.000Z" }),
      pastRecord({ backend: "firecrawl", provider: "booking-com", capability: "hotels/search", searches: 0, credits: 0, sent: false, attempts: 0 }),
      pastRecord({}),
    ];
    writeFileSync(path.join(dir, FILE), `${past.join("\n")}\n`);
    expect(await guard.firecrawlThisMonth()).toBe(390);
    await expect(guard.run(FC(9), ok("a"))).resolves.toEqual({ value: "a", warnings: [], credits: 9 });
    await expect(guard.run(FC(1), ok("b"))).resolves.toEqual({ value: "b", warnings: ["FIRECRAWL_MONTHLY_WARN"], credits: 1 });
    expect(await guard.firecrawlThisMonth()).toBe(400);
    for (let i = 0; i < 10; i += 1) {
      await guard.run(FC(10), ok(i));
    }
    expect(await guard.firecrawlThisMonth()).toBe(500);
    await expect(guard.run(FC(1), ok("x"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED", source: "firecrawl:booking-com" });
    expect(lines().at(-1)).toMatchObject({ outcome: "BUDGET_EXCEEDED", credits: 0, sent: false });
    // A call that costs no credits still runs at the cap.
    await expect(guard.run(FC(0), ok("free"))).resolves.toMatchObject({ value: "free" });
  });

  it("counts held credits, credits of a failed call that left, and nothing for a call that never left", async () => {
    const { guard } = setup({ firecrawlMonthlyMax: 30 });
    const held = await guard.reserve(FC(20));
    await expect(guard.reserve(FC(11))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await guard.settle(held, { outcome: "LIVE_CALL_BLOCKED", sent: false, durationMs: 1 });
    expect(await guard.firecrawlThisMonth()).toBe(0);
    await expect(guard.run(FC(20), fail(new ClientError("SCHEMA_DRIFT", "firecrawl:booking-com", { sent: true, attempts: 1 })))).rejects.toThrow();
    expect(await guard.firecrawlThisMonth()).toBe(20);
    await expect(guard.run(FC(11), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("counts a settled call in memory when its usage line cannot be written", async () => {
    const usage = new UsageLog(mkdtempSync(path.join(tmpdir(), "tipster-guard-")), brokenFs({ appendFile: () => Promise.reject(new Error("disk full")) }));
    const guard = new BudgetGuard({ usage, limits: { firecrawlMonthlyMax: 10 }, now: () => NOW });
    await expect(guard.run(FC(10), ok(1))).resolves.toMatchObject({ warnings: ["USAGE_LOG_WRITE_FAILED"] });
    expect(await guard.firecrawlThisMonth()).toBe(10);
    await expect(guard.run(FC(1), ok(2))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("counts the SerpApi searches of a run budget, and no searches for Firecrawl", async () => {
    const { guard } = setup();
    const run = guard.openRun();
    await guard.run(SERP({ run }), () => Promise.resolve({ value: 1, attempts: 2 }));
    await expect(guard.run(SERP({ run }), fail(new ClientError("SCHEMA_DRIFT", "serpapi:google_flights", { sent: true })))).rejects.toThrow();
    await guard.run(FC(10, { run }), ok(1));
    expect(run).toMatchObject({ spent: 10, searches: 3 });
  });
});

describe("caps from the plugin settings (TIP-220)", () => {
  it("maps the settings to the plan, trend run and monthly Firecrawl limits, with the warning at 80% rounded up", () => {
    const { settings } = readSettings({
      TIPSTER_PLAN_CREDIT_CAP: "40",
      TIPSTER_TREND_RUN_CREDIT_CAP: "25",
      TIPSTER_FIRECRAWL_MONTHLY_CAP: "33",
    });
    expect(limitsFromSettings(settings)).toEqual({ planCredits: 40, trendRunCredits: 25, firecrawlMonthlyMax: 33, firecrawlMonthlyWarn: 27, googleDailyCap: 30 });
    expect(limitsFromSettings(DEFAULT_SETTINGS)).toEqual({ planCredits: 350, trendRunCredits: 300, firecrawlMonthlyMax: 500, firecrawlMonthlyWarn: 400, googleDailyCap: 30 });
  });

  it("enforces each configured cap, and keeps every other default", async () => {
    const { settings } = readSettings({ TIPSTER_PLAN_CREDIT_CAP: "20", TIPSTER_TREND_RUN_CREDIT_CAP: "15", TIPSTER_FIRECRAWL_MONTHLY_CAP: "50" });
    const { guard } = setup(limitsFromSettings(settings));
    expect(guard.limits).toMatchObject({ planCredits: 20, trendRunCredits: 15, firecrawlMonthlyMax: 50, firecrawlMonthlyWarn: 40, serpapiMonthlyMax: 250 });
    // Trend run cap 15: a second call of 10 credits would pass it.
    const trend = guard.openTrendRun();
    expect(trend.cap).toBe(15);
    await guard.run(FC(10, { run: trend }), ok(1));
    await expect(guard.run(FC(10, { run: trend }), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // Plan cap 20.
    await guard.run(FC(10, { planId: "pln_a", run: guard.openRun() }), ok(1));
    await guard.run(FC(10, { planId: "pln_a", run: guard.openRun() }), ok(1));
    await expect(guard.run(FC(10, { planId: "pln_a", run: guard.openRun() }), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // Monthly cap 50, warning from 40: 30 credits are spent.
    await expect(guard.run(FC(10, { run: guard.openRun() }), ok("w"))).resolves.toMatchObject({ warnings: ["FIRECRAWL_MONTHLY_WARN"] });
    await guard.run(FC(10, { run: guard.openRun() }), ok(1));
    expect(await guard.firecrawlThisMonth()).toBe(50);
    await expect(guard.run(FC(1, { run: guard.openRun() }), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it.each([
    [0, 0],
    [1, 1],
    [5, 4],
    [500, 400],
  ])("sets the warning level of a monthly cap of %i to %i (80%, rounded up, M2-CEO-14)", (cap, warn) => {
    expect(firecrawlWarnLevel(cap)).toBe(warn);
    const { settings } = readSettings({ TIPSTER_FIRECRAWL_MONTHLY_CAP: String(cap) });
    expect(limitsFromSettings(settings)).toMatchObject({ firecrawlMonthlyMax: cap, firecrawlMonthlyWarn: warn });
  });

  it("warns at 4 and refuses past 5 with a monthly cap of 5", async () => {
    const { settings } = readSettings({ TIPSTER_FIRECRAWL_MONTHLY_CAP: "5" });
    const { guard } = setup(limitsFromSettings(settings));
    await expect(guard.run(FC(3), ok("a"))).resolves.toMatchObject({ warnings: [] });
    await expect(guard.run(FC(1), ok("b"))).resolves.toMatchObject({ warnings: ["FIRECRAWL_MONTHLY_WARN"] });
    await expect(guard.run(FC(1), ok("c"))).resolves.toMatchObject({ warnings: ["FIRECRAWL_MONTHLY_WARN"] });
    await expect(guard.run(FC(1), ok("d"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("warns at the first credit with a monthly cap of 1", async () => {
    const { settings } = readSettings({ TIPSTER_FIRECRAWL_MONTHLY_CAP: "1" });
    const { guard } = setup(limitsFromSettings(settings));
    await expect(guard.run(FC(1), ok("a"))).resolves.toMatchObject({ warnings: ["FIRECRAWL_MONTHLY_WARN"] });
    await expect(guard.run(FC(1), ok("b"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("refuses every Firecrawl call that costs credits with a monthly cap of 0, and gives no warning", async () => {
    const { settings } = readSettings({ TIPSTER_FIRECRAWL_MONTHLY_CAP: "0" });
    const { guard } = setup(limitsFromSettings(settings));
    expect(guard.limits).toMatchObject({ firecrawlMonthlyMax: 0, firecrawlMonthlyWarn: 0 });
    await expect(guard.run(FC(1), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // A call that costs no credits still runs, with no warning.
    await expect(guard.run(FC(0), ok("free"))).resolves.toEqual({ value: "free", warnings: [], credits: 0 });
  });

  it("uses a cap of 0 for a bad setting value that is set, and refuses every Firecrawl call (M2-CEO-14)", async () => {
    const { settings } = readSettings({
      TIPSTER_PLAN_CREDIT_CAP: "-1",
      TIPSTER_TREND_RUN_CREDIT_CAP: "1e9",
      TIPSTER_FIRECRAWL_MONTHLY_CAP: "${user_config.firecrawl_monthly_credit_cap}",
    });
    const { guard } = setup(limitsFromSettings(settings));
    expect(guard.limits).toMatchObject({ planCredits: 0, trendRunCredits: 0, firecrawlMonthlyMax: 0, firecrawlMonthlyWarn: 0 });
    await expect(guard.run(FC(1), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("uses the default caps for unset or empty setting values", () => {
    const { settings } = readSettings({ TIPSTER_PLAN_CREDIT_CAP: "", TIPSTER_TREND_RUN_CREDIT_CAP: "  " });
    expect(setup(limitsFromSettings(settings)).guard.limits).toMatchObject({ planCredits: 350, trendRunCredits: 300, firecrawlMonthlyMax: 500, firecrawlMonthlyWarn: 400 });
  });
});

describe("Google Places SKU counters", () => {
  it("counts per SKU and month from the usage log, warns at 80% and refuses past 90% of the free cap", async () => {
    const { dir, guard, lines } = setup({ googleMonthly: { ...DEFAULT_LIMITS.googleMonthly, pro: 10 } });
    const past = [
      ...Array.from({ length: 7 }, () => pastRecord({ backend: "google_places", provider: "places", capability: "text_search", searches: 0, google_sku: "text_search_pro", google_calls: 1 })),
      pastRecord({ backend: "google_places", provider: "places", capability: "place_details", searches: 0, google_sku: "place_details_enterprise", google_calls: 1 }),
    ];
    writeFileSync(path.join(dir, FILE), past.join("\n"));
    expect(await guard.googleThisMonth("text_search_pro")).toBe(7);
    expect(await guard.googleThisMonth("place_details_enterprise")).toBe(1);
    expect(await guard.googleThisMonth("place_details_pro")).toBe(0);
    // Cap 10: call 8 warns (80%), call 9 is the last one allowed (90%), call 10 is refused.
    await expect(guard.run(PLACES(), ok(1))).resolves.toEqual({ value: 1, warnings: ["GOOGLE_MONTHLY_WARN"], credits: 0 });
    await guard.run(PLACES(), ok(1));
    await expect(guard.run(PLACES(), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED", source: "google_places:places" });
    // Another SKU has its own counter, below its warning level.
    await expect(guard.run(PLACES("place_details_enterprise"), ok(2))).resolves.toEqual({ value: 2, warnings: [], credits: 0 });
    expect(lines().at(-1)).toMatchObject({ google_sku: "place_details_enterprise", google_calls: 1, credits: 0, searches: 0 });
  });

  it("does not count a call that never left", async () => {
    const { guard } = setup();
    await expect(guard.run(PLACES(), fail(new ClientError("AUTH_MISSING", "s", { sent: false })))).rejects.toThrow();
    await expect(guard.run(PLACES(), fail(new ClientError("TIMEOUT", "s", { sent: true })))).rejects.toThrow();
    expect(await guard.googleThisMonth("text_search_pro")).toBe(1);
  });

  it("allows at most 13 Text Search, 10 rating details and 8 phone details calls per plan_id (M3-CEO-2 rule 2)", async () => {
    const { guard } = setup();
    const plan = { planId: "pln_a" };
    await expect(guard.run(PLACES("place_details_enterprise", plan), fail(new ClientError("AUTH_MISSING", "s", { sent: false })))).rejects.toThrow();
    await expect(guard.run(PLACES("text_search_pro", plan), fail(new ClientError("AUTH_MISSING", "s", { sent: false })))).rejects.toThrow();
    const kinds = [
      ["place_details_enterprise", "details_rating", 10],
      ["place_details_enterprise", "details_phone", 8],
      ["text_search_pro", "text_search", 13],
    ] as const;
    for (const [sku, kind, cap] of kinds) {
      for (let i = 0; i < cap; i += 1) {
        await guard.run(PLACES(sku, plan, kind), ok(i));
      }
      await expect(guard.run(PLACES(sku, plan, kind), ok(0))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    }
    // Another plan has its own counts.
    await expect(guard.run(PLACES("place_details_enterprise", { planId: "pln_b" }, "details_phone"), ok(1))).resolves.toMatchObject({ value: 1 });
  });

  it.each([
    ["no plan_id", { planId: undefined }, "details_rating"],
    ["a bad plan_id", { planId: "bad plan" }, "details_rating"],
    ["a Text Search kind on a Place Details SKU", {}, "text_search"],
    ["an unknown kind", {}, "reviews"],
  ] as const)("refuses a Google call with %s: INVALID_INPUT, no usage line", async (_label, extra, kind) => {
    const { guard, dir } = setup();
    const request = PLACES("place_details_enterprise", extra, kind as GoogleCallKind);
    await expect(guard.run(request, ok(1))).rejects.toMatchObject({ code: "INVALID_INPUT", sent: false });
    await expect(guard.recordCacheHit(request)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toEqual([]);
  });

  it("refuses a details kind on a Text Search SKU", async () => {
    const { guard } = setup();
    await expect(guard.run(PLACES("text_search_pro", {}, "details_phone"), ok(1))).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("a settle of a Google call whose plan was dropped changes no plan entry", async () => {
    const { usage } = memoryUsage();
    const guard = new BudgetGuard({ usage, limits: { googlePerPlan: { details_rating: 1 } }, now: () => NOW });
    const held = await guard.reserve(PLACES("place_details_enterprise", { planId: "plan_old" }));
    for (let index = 0; index < GUARD_PLAN_MAX; index += 1) {
      await guard.reserve(FC(0, { planId: `plan_${String(index)}` }));
    }
    await guard.settle(held, { outcome: "OK", sent: true, attempts: 2, durationMs: 1 });
    expect(await guard.googleThisMonth("place_details_enterprise")).toBe(2);
    // A new entry for plan_old starts at 0: one call fits, the second does not.
    await guard.reserve(PLACES("place_details_enterprise", { planId: "plan_old" }));
    await expect(guard.reserve(PLACES("place_details_enterprise", { planId: "plan_old" }))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });
});

describe("input checks, cache hits and failures", () => {
  it.each([
    ["free text as provider", { ...FC(), provider: "Example Town" }, "firecrawl"],
    ["a bad capability", { ...FC(), capability: "a b" }, "firecrawl"],
    ["a bad plan id", { ...SERP(), planId: "pln/../x" }, "serpapi"],
    ["a fractional estimate", FC(1.5), "firecrawl"],
    ["a negative estimate", FC(-1), "firecrawl"],
  ])("refuses %s with INVALID_INPUT and logs nothing", async (_label, request, source) => {
    const { guard, usage } = setup();
    await expect(guard.run(request, ok(1))).rejects.toMatchObject({ code: "INVALID_INPUT", message: `${source}: INVALID_INPUT` });
    await expect(guard.recordCacheHit(request)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(usage.read("2026-12")).resolves.toEqual({ records: [], skipped: 0 });
  });

  it("logs a cache hit at cost 0 and reserves nothing", async () => {
    const { guard, lines } = setup();
    const run = guard.openRun();
    await expect(guard.recordCacheHit(FC(10, { run }))).resolves.toBe(true);
    expect(run).toMatchObject({ spent: 0, reserved: 0 });
    expect(lines()).toEqual([expect.objectContaining({ cache_hit: true, sent: false, credits: 0, outcome: "OK", duration_ms: 0 })]);
  });

  it("returns USAGE_LOG_WRITE_FAILED when the line cannot be written, and still counts the call", async () => {
    const guard = new BudgetGuard({
      usage: new UsageLog("/x", brokenFs({ appendFile: () => Promise.reject(new Error("disk full")) })),
      now: () => NOW,
    });
    await expect(guard.run(SERP(), ok(1))).resolves.toEqual({ value: 1, warnings: ["USAGE_LOG_WRITE_FAILED"], credits: 0 });
    expect(await guard.serpapiThisMonth()).toBe(1);
    await expect(guard.recordCacheHit(SERP())).resolves.toBe(false);
  });

  it("keeps the reserve and settle warnings of a call that throws in its run budget (M2-CEO-18)", async () => {
    const { dir, guard } = setup({ serpapiMonthlyWarn: 1 });
    const run = guard.openRun();
    const boom = new ClientError("UPSTREAM_ERROR", "serpapi:google_flights", { sent: true });
    await expect(guard.run(SERP({ run }), fail(boom))).rejects.toBe(boom);
    expect(run.warnings).toEqual(["SERPAPI_MONTHLY_WARN"]);
    const broken = new BudgetGuard({
      usage: new UsageLog(dir, brokenFs({ appendFile: () => Promise.reject(new Error("disk full")) })),
      limits: { serpapiMonthlyWarn: 1 },
      now: () => NOW,
    });
    await expect(broken.run(SERP({ run }), fail(boom))).rejects.toBe(boom);
    expect(run.warnings).toEqual(["SERPAPI_MONTHLY_WARN", "USAGE_LOG_WRITE_FAILED"]);
    // Without a run budget, the warnings have no place, and the error still passes through.
    await expect(guard.run(SERP(), fail(boom))).rejects.toBe(boom);
    // A call that succeeds also keeps its warnings in the run budget (TIP-212 review).
    const fresh = guard.openRun();
    await expect(guard.run(SERP({ run: fresh }), ok(1))).resolves.toMatchObject({ warnings: ["SERPAPI_MONTHLY_WARN"] });
    expect(fresh.warnings).toEqual(["SERPAPI_MONTHLY_WARN"]);
  });

  it("refuses with STORAGE_ERROR when the usage log cannot be read, before any request", async () => {
    const guard = new BudgetGuard({ usage: new UsageLog("/x", brokenFs({ readFile: () => Promise.reject(new Error("EACCES")) })), now: () => NOW });
    const error = await clientError(guard.run(SERP(), ok(1)));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", sent: false, message: "usage: STORAGE_ERROR" });
  });

  it("still settles when the month rolls over and the usage log cannot be read at settle time", async () => {
    let now = new Date("2026-12-31T23:59:00.000Z");
    let readable = true;
    const guard = new BudgetGuard({
      usage: new UsageLog(
        "/x",
        brokenFs({
          readFile: () => (readable ? Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })) : Promise.reject(new Error("EACCES"))),
        }),
      ),
      now: () => now,
    });
    const serp = await guard.reserve(SERP());
    const places = await guard.reserve(PLACES());
    now = new Date("2027-01-01T00:00:01.000Z");
    readable = false;
    await expect(guard.settle(serp, { outcome: "OK", sent: true, durationMs: 1 })).resolves.toEqual(["USAGE_LOG_WRITE_FAILED"]);
    await expect(guard.settle(places, { outcome: "OK", sent: true, durationMs: 1 })).resolves.toEqual(["USAGE_LOG_WRITE_FAILED"]);
  });
});

/** A deferred promise for the in-memory file system. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** the usage log in memory. A gate holds every read or append until it opens. */
function memoryUsage() {
  const state = { text: "", reads: 0, readGate: undefined as Promise<void> | undefined, appendGate: undefined as Promise<void> | undefined };
  const appendEntered = deferred();
  const fs: UsageFs = {
    mkdir: () => Promise.resolve(undefined),
    chmod: () => Promise.resolve(),
    appendFile: async (_file, data) => {
      appendEntered.resolve();
      await state.appendGate;
      state.text += data;
    },
    readFile: async () => {
      state.reads += 1;
      const snapshot = state.text;
      await state.readGate;
      return snapshot;
    },
  };
  return { state, appendEntered, usage: new UsageLog("/mem", fs) };
}

describe("plan entries (M2-CEO-18)", () => {
  it("keeps at most GUARD_PLAN_MAX plans, drops the oldest first, and a settle of a dropped plan adds no hold", async () => {
    const { usage } = memoryUsage();
    const guard = new BudgetGuard({ usage, limits: { planCredits: 10 }, now: () => NOW });
    const held = await guard.reserve(FC(10, { planId: "plan_old" }));
    await expect(guard.reserve(FC(10, { planId: "plan_old" }))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    for (let index = 0; index < GUARD_PLAN_MAX; index += 1) {
      await guard.reserve(FC(0, { planId: `plan_${String(index)}` }));
    }
    // plan_old was the oldest entry, so it is gone. Its settle changes no plan entry.
    await guard.settle(held, { outcome: "OK", sent: true, durationMs: 1 });
    expect(guard.planCredits("plan_old")).toBe(0);
    // A new entry for plan_old starts at 0 with no negative hold: one call fits, the second does not.
    await guard.reserve(FC(10, { planId: "plan_old" }));
    await expect(guard.reserve(FC(10, { planId: "plan_old" }))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // The monthly counter still counts the settled call of the dropped plan.
    expect(await guard.firecrawlThisMonth()).toBe(10);
  });
});

describe("Red Team fixes (M2-CEO-7)", () => {
  it("1: counts each unreadable line of the usage log as one SerpApi search and warns USAGE_LOG_CORRUPT", async () => {
    const { dir, guard, usage } = setup({ serpapiMonthlyMax: 5 });
    const whole = pastRecord({});
    // Two good lines, one garbage line and a half-written last line.
    writeFileSync(path.join(dir, FILE), `${whole}\n${whole}\n\u0000garbage\n${whole.slice(0, 30)}`);
    expect(await guard.serpapiThisMonth()).toBe(4);
    await expect(guard.run(SERP(), ok(1))).resolves.toEqual({ value: 1, warnings: ["USAGE_LOG_CORRUPT"], credits: 0 });
    expect(await guard.serpapiThisMonth()).toBe(5);
    await expect(guard.run(SERP(), ok(2))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    // The first new line starts on its own line, so the half-written line stays one skipped line.
    const read = await usage.read("2026-12");
    expect(read.skipped).toBe(2);
    expect(read.records.at(-1)).toMatchObject({ outcome: "BUDGET_EXCEEDED" });
    // Firecrawl calls carry the warning too.
    await expect(guard.run(FC(), ok(3))).resolves.toEqual({ value: 3, warnings: ["USAGE_LOG_CORRUPT"], credits: 10 });
  });

  it("2: two guards on one data folder: each reserve reads the usage log again", async () => {
    // A free cap of 3 allows floor(3 × 0.9) = 2 Google calls.
    const { usage, guard: first } = setup({ serpapiMonthlyMax: 3, googleMonthly: { pro: 3 } });
    const second = new BudgetGuard({ usage: new UsageLog(usage.dir), limits: { serpapiMonthlyMax: 3, googleMonthly: { pro: 3 } }, now: () => NOW });
    expect(await second.serpapiThisMonth()).toBe(0);
    await first.run(SERP(), ok(1));
    await first.run(SERP(), ok(2));
    expect(await second.serpapiThisMonth()).toBe(2);
    await second.run(SERP(), ok(3));
    await expect(second.run(SERP(), ok(4))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await expect(first.run(SERP(), ok(5))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await second.run(PLACES(), ok(6));
    await first.run(PLACES(), ok(7));
    await expect(second.run(PLACES(), ok(8))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("2: the per-plan caps count per guard, so per server process", async () => {
    const { usage, guard: first } = setup({ planCredits: 10 });
    const second = new BudgetGuard({ usage: new UsageLog(usage.dir), limits: { planCredits: 10 }, now: () => NOW });
    await first.run(FC(10, { planId: "pln_a" }), ok(1));
    await expect(first.run(FC(10, { planId: "pln_a" }), ok(2))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await expect(second.run(FC(10, { planId: "pln_a" }), ok(3))).resolves.toMatchObject({ value: 3 });
  });

  it("3: holds each retry through the guard and charges every attempt that left", async () => {
    const { guard, lines } = setup({ serpapiMonthlyMax: 2 });
    const result = await guard.run(SERP({ planId: "pln_r" }), async (meter) => {
      expect(await meter.reserveRetry()).toBe(true);
      // The monthly cap of 2 refuses a third attempt.
      expect(await meter.reserveRetry()).toBe(false);
      return { value: "v", attempts: 2 };
    });
    expect(result).toEqual({ value: "v", warnings: [], credits: 0 });
    expect(lines().at(-1)).toMatchObject({ outcome: "OK", sent: true, attempts: 2, searches: 2 });
    expect(await guard.serpapiThisMonth()).toBe(2);
  });

  it("3: charges the estimate for each failed attempt and the stated credits for the last one", async () => {
    const { guard, lines } = setup({ planCredits: 100 });
    const run = guard.openRun(30);
    await guard.run(FC(10, { run, planId: "pln_f" }), async (meter) => {
      expect(await meter.reserveRetry()).toBe(true);
      expect(await meter.reserveRetry()).toBe(true);
      expect(run.reserved).toBe(30);
      // The run cap of 30 refuses a fourth attempt.
      expect(await meter.reserveRetry()).toBe(false);
      return { value: 1, attempts: 3, creditsUsed: 4 };
    });
    expect(run).toMatchObject({ spent: 24, reserved: 0 });
    expect(guard.planCredits("pln_f")).toBe(24);
    expect(lines().at(-1)).toMatchObject({ credits: 24, attempts: 3 });
    // Held retries that were not sent are given back.
    const spare = guard.openRun(30);
    await guard.run(FC(10, { run: spare }), async (meter) => {
      await meter.reserveRetry();
      return { value: 1 };
    });
    expect(spare).toMatchObject({ spent: 10, reserved: 0 });
  });

  it("3: charges the attempts that a ClientError reports, also past the held ones", async () => {
    const { guard, lines } = setup({ serpapiPerPlan: 2 });
    await expect(guard.run(SERP({ planId: "pln_e" }), fail(new ClientError("RATE_LIMITED", "s", { sent: true, attempts: 3 })))).rejects.toThrow();
    expect(lines().at(-1)).toMatchObject({ outcome: "RATE_LIMITED", attempts: 3, searches: 3 });
    expect(await guard.serpapiThisMonth()).toBe(3);
    // The plan holds 3 of 2 now, so the next search of the plan is refused.
    await expect(guard.run(SERP({ planId: "pln_e" }), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("3: Google retries count per SKU and per plan, Enterprise too", async () => {
    const { guard, lines } = setup({ googlePerPlan: { details_rating: 2 } });
    await guard.run(PLACES("place_details_enterprise", { planId: "pln_g" }), async (meter) => {
      expect(await meter.reserveRetry()).toBe(true);
      expect(await meter.reserveRetry()).toBe(false);
      return { value: 1, attempts: 2 };
    });
    expect(lines().at(-1)).toMatchObject({ google_calls: 2, attempts: 2, google_sku: "place_details_enterprise" });
    expect(await guard.googleThisMonth("place_details_enterprise")).toBe(2);
    await expect(guard.run(PLACES("place_details_enterprise", { planId: "pln_g" }), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("3: a retry near the warning level warns once", async () => {
    const { guard } = setup({ serpapiMonthlyWarn: 1 });
    const result = await guard.run(SERP(), async (meter) => {
      await meter.reserveRetry();
      return { value: 1, attempts: 2 };
    });
    expect(result.warnings).toEqual(["SERPAPI_MONTHLY_WARN"]);
  });

  it("3: uses only whole attempt counts of 0 or more", async () => {
    const { guard, lines } = setup();
    for (const [attempts, sent] of [
      [Number.NaN, true],
      [1.5, true],
      [0, true],
      [-1, false],
      [2, false],
    ] as const) {
      const reservation = await guard.reserve(SERP());
      await guard.settle(reservation, { outcome: "UPSTREAM_ERROR", sent, attempts, durationMs: 1 });
    }
    expect(lines().map((line) => [line.attempts, line.searches, line.sent])).toEqual([
      [1, 1, true],
      [1, 1, true],
      [1, 1, true],
      [0, 0, false],
      [2, 2, true],
    ]);
  });

  it("3: refuses a retry of an unknown or settled reservation, or when the usage log cannot be read", async () => {
    const { guard } = setup();
    await expect(guard.reserveRetry({ request: SERP(), warnings: [] })).resolves.toBe(false);
    const done = await guard.reserve(SERP());
    await guard.settle(done, { outcome: "OK", sent: true, durationMs: 1 });
    await expect(guard.reserveRetry(done)).resolves.toBe(false);
    // Settled while the retry waits for its read.
    const racing = await guard.reserve(SERP());
    const retry = guard.reserveRetry(racing);
    await guard.settle(racing, { outcome: "OK", sent: true, durationMs: 1 });
    await expect(retry).resolves.toBe(false);
    let readable = true;
    const broken = new BudgetGuard({
      usage: new UsageLog(
        "/x",
        brokenFs({ readFile: () => (readable ? Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })) : Promise.reject(new Error("EACCES"))) }),
      ),
      now: () => NOW,
    });
    const held = await broken.reserve(SERP());
    readable = false;
    await expect(broken.reserveRetry(held)).resolves.toBe(false);
  });

  it("3: a retry on a corrupt the usage log carries USAGE_LOG_CORRUPT", async () => {
    const { dir, guard } = setup();
    const reservation = await guard.reserve(SERP());
    writeFileSync(path.join(dir, FILE), "garbage\n");
    await expect(guard.reserveRetry(reservation)).resolves.toBe(true);
    expect(reservation.warnings).toEqual(["USAGE_LOG_CORRUPT"]);
  });

  it("4: a second settle of one reservation, or a reservation of another guard, changes nothing", async () => {
    const { guard, lines } = setup();
    const run = guard.openRun();
    const firecrawl = await guard.reserve(FC(10, { run, planId: "pln_s" }));
    await expect(guard.settle(firecrawl, { outcome: "OK", sent: true, durationMs: 1 })).resolves.toEqual([]);
    await expect(guard.settle(firecrawl, { outcome: "OK", sent: true, durationMs: 1 })).resolves.toEqual([]);
    expect(run).toMatchObject({ spent: 10, reserved: 0 });
    expect(guard.planCredits("pln_s")).toBe(10);
    const serp = await guard.reserve(SERP({ planId: "pln_s" }));
    await guard.settle(serp, { outcome: "OK", sent: true, durationMs: 1 });
    await guard.settle(serp, { outcome: "OK", sent: false, durationMs: 1 });
    expect(await guard.serpapiThisMonth()).toBe(1);
    await expect(guard.settle({ request: SERP(), warnings: [] }, { outcome: "OK", sent: true, durationMs: 1 })).resolves.toEqual([]);
    expect(lines()).toHaveLength(2);
    // The plan counted the search once: 3 more fit the per-plan cap of 4.
    for (let i = 0; i < 3; i += 1) {
      await guard.run(SERP({ planId: "pln_s" }), ok(i));
    }
    await expect(guard.run(SERP({ planId: "pln_s" }), ok(9))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1])("5: openRun refuses the cap %s", (cap) => {
    const { guard } = setup();
    expect(() => guard.openRun(cap)).toThrow(expect.objectContaining({ code: "INVALID_INPUT", message: "budget: INVALID_INPUT" }));
  });

  it("5: a run cap of 0 refuses every Firecrawl call that costs credits", async () => {
    const { guard } = setup();
    const run = guard.openRun(0);
    await expect(guard.run(FC(10, { run }), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await expect(guard.run(FC(0, { run }), ok(2))).resolves.toMatchObject({ value: 2 });
  });

  it("5: a limit given as undefined keeps its default", () => {
    const { guard } = setup({
      planCredits: undefined,
      serpapiMonthlyMax: undefined,
      googleMonthly: { pro: undefined, enterprise: 5 },
      googlePerPlan: { text_search: undefined, details_phone: 2 },
    });
    expect(guard.limits).toMatchObject({ planCredits: 350, serpapiMonthlyMax: 250 });
    expect(guard.limits.googleMonthly).toMatchObject({ pro: 5_000, enterprise: 5, essentials: 10_000 });
    expect(guard.limits.googlePerPlan).toEqual({ text_search: 13, details_rating: 10, details_phone: 2 });
  });

  it.each([
    ["a NaN plan cap", { planCredits: Number.NaN }],
    ["a negative trend run cap", { trendRunCredits: -1 }],
    ["a negative monthly cap", { serpapiMonthlyMax: -1 }],
    ["a negative Firecrawl monthly cap", { firecrawlMonthlyMax: -1 }],
    ["a NaN Firecrawl warning level", { firecrawlMonthlyWarn: Number.NaN }],
    ["an infinite Google cap", { googleMonthly: { pro: Number.POSITIVE_INFINITY } }],
    ["a string per-plan cap", { serpapiPerPlan: "4" as unknown as number }],
    ["a warning ratio of 0", { googleWarnRatio: 0 }],
    ["a warning ratio above 1", { googleWarnRatio: 1.5 }],
    ["a NaN warning ratio", { googleWarnRatio: Number.NaN }],
    ["a refuse ratio of 0", { googleRefuseRatio: 0 }],
    ["a refuse ratio above 1", { googleRefuseRatio: 1.01 }],
    ["a negative per-plan Google cap", { googlePerPlan: { text_search: -1 } }],
  ])("5: refuses %s", (_label, limits: BudgetLimitsInput) => {
    expect(() => setup(limits)).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }));
  });

  it("5: a monthly cap of 0 refuses every SerpApi search; a warning ratio of 1 is allowed", async () => {
    const { guard } = setup({ serpapiMonthlyMax: 0, googleWarnRatio: 1 });
    await expect(guard.run(SERP(), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("7: settle counts in memory first; a failed write never loses the count", async () => {
    let readable = true;
    const guard = new BudgetGuard({
      usage: new UsageLog(
        "/x",
        brokenFs({ readFile: () => (readable ? Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })) : Promise.reject(new Error("EACCES"))) }),
      ),
      limits: { serpapiMonthlyMax: 1, googleMonthly: { pro: 1 }, googleRefuseRatio: 1 },
      now: () => NOW,
    });
    const reservation = await guard.reserve(SERP());
    const places = await guard.reserve(PLACES());
    // The append reads the file tail first, so the write fails.
    readable = false;
    await expect(guard.settle(reservation, { outcome: "OK", sent: true, durationMs: 1 })).resolves.toEqual(["USAGE_LOG_WRITE_FAILED"]);
    await expect(guard.settle(places, { outcome: "OK", sent: true, durationMs: 1 })).resolves.toEqual(["USAGE_LOG_WRITE_FAILED"]);
    readable = true;
    expect(await guard.serpapiThisMonth()).toBe(1);
    expect(await guard.googleThisMonth("text_search_pro")).toBe(1);
    await expect(guard.run(SERP(), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await expect(guard.run(PLACES(), ok(1))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("8: overlapping month reads share one file read", async () => {
    const { state, usage } = memoryUsage();
    const guard = new BudgetGuard({ usage, now: () => NOW });
    await expect(Promise.all([guard.serpapiThisMonth(), guard.serpapiThisMonth(), guard.reserve(SERP())])).resolves.toHaveLength(3);
    expect(state.reads).toBe(1);
    await guard.serpapiThisMonth();
    expect(state.reads).toBe(2);
  });

  it("8: a send counts while its line is being written, and once after", async () => {
    const { state, appendEntered, usage } = memoryUsage();
    const guard = new BudgetGuard({ usage, now: () => NOW });
    const gate = deferred();
    state.appendGate = gate.promise;
    const running = guard.run(SERP(), ok(1));
    await appendEntered.promise;
    expect(await guard.serpapiThisMonth()).toBe(1);
    gate.resolve();
    await running;
    expect(await guard.serpapiThisMonth()).toBe(1);
  });

  it("8: a line written during a read still counts for that read", async () => {
    const { state, usage } = memoryUsage();
    const guard = new BudgetGuard({ usage, now: () => NOW });
    // The first write checks the file tail. Later writes do not read.
    await guard.run(SERP(), ok(0));
    const reservation = await guard.reserve(SERP());
    const gate = deferred();
    state.readGate = gate.promise;
    const counting = guard.serpapiThisMonth();
    await guard.settle(reservation, { outcome: "OK", sent: true, durationMs: 1 });
    gate.resolve();
    // The read saw 1 line. The second send was written after the read started.
    await expect(counting).resolves.toBe(2);
    state.readGate = undefined;
    await expect(guard.serpapiThisMonth()).resolves.toBe(2);
  });
});

describe("guard and client together (Red Team 3)", () => {
  it("a SerpApi retry that the monthly cap refuses is not sent, and the sent attempts are charged", async () => {
    const { guard, lines } = setup({ serpapiMonthlyMax: 2 });
    const captured = replySequence("https://serpapi.com", [
      [503, {}],
      [503, {}],
      [200, {}],
    ]);
    const call = { engine: "google_flights" as const, params: { departure_id: "BOM" } };
    const error = await clientError(
      guard.run(SERP(), async (meter) => {
        const result = await callSerpApi(call, testDeps(undefined, { beforeRetry: meter.reserveRetry }));
        return { value: result.data, attempts: result.attempts };
      }),
    );
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", attempts: 2 });
    expect(captured).toHaveLength(2);
    expect(lines().at(-1)).toMatchObject({ outcome: "UPSTREAM_ERROR", attempts: 2, searches: 2, sent: true });
    expect(await guard.serpapiThisMonth()).toBe(2);
    // Use up the interceptor.
    await callSerpApi(call, testDeps());
  });
});

describe("monthly usage logs (M2-CEO-8 N3)", () => {
  it("reads only the current month's file: other months and their corrupt lines do not count", async () => {
    let now = new Date("2026-12-31T23:59:00.000Z");
    const { dir, guard } = setup({ serpapiMonthlyMax: 3 }, () => now);
    writeFileSync(path.join(dir, usageFileName("2026-11")), `${pastRecord({ ts: "2026-11-15T00:00:00.000Z" })}\ngarbage\n`);
    writeFileSync(path.join(dir, FILE), `${pastRecord({})}\n`);
    expect(await guard.serpapiThisMonth()).toBe(1);
    await guard.run(SERP(), ok(1));
    now = new Date("2027-01-01T00:00:01.000Z");
    expect(await guard.serpapiThisMonth()).toBe(0);
    await guard.run(SERP(), ok(2));
    expect(readdirSync(dir).sort()).toEqual(["usage-2026-11.jsonl", "usage-2026-12.jsonl", "usage-2027-01.jsonl"]);
    expect(readFileSync(path.join(dir, FILE), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("a read of a new month that starts while the old month's read is in flight stays shared", async () => {
    const { state, usage } = memoryUsage();
    let now = new Date("2026-12-31T23:59:00.000Z");
    const guard = new BudgetGuard({ usage, now: () => now });
    const gate = deferred();
    state.readGate = gate.promise;
    const december = guard.serpapiThisMonth();
    now = new Date("2027-01-01T00:00:01.000Z");
    const january = guard.serpapiThisMonth();
    const januaryAgain = guard.serpapiThisMonth();
    gate.resolve();
    await expect(Promise.all([december, january, januaryAgain])).resolves.toEqual([0, 0, 0]);
    // December's read, and one shared read of January and of December (TIP-319: at 2027-01-01T00:00Z the Google day is still 2026-12-31).
    expect(state.reads).toBe(3);
  });
});
