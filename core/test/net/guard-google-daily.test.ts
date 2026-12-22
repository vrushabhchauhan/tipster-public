// TIP-319: the Google daily cap of the budget guard (spec items 2, 3 and 4).
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BudgetGuard, DEFAULT_LIMITS, limitsFromSettings, type BudgetLimitsInput, type GoogleCallKind, type MeteredRequest } from "../../src/net/budget/guard.js";
import { GoogleDailyCapError } from "../../src/net/budget/google-day.js";
import { UsageLog, usageFileName, type UsageFs, type UsageRecord } from "../../src/net/budget/usage-log.js";
import { ClientError } from "../../src/net/clients/errors.js";
import { DEFAULT_SETTINGS } from "../../src/settings.js";

/** 2026-12-02 02:00 in Los Angeles. The Google day is 2026-12-02, which began at 08:00 UTC. */
const NOW = new Date("2026-12-02T10:00:00.000Z");
const TODAY = "2026-12-02T09:00:00.000Z";

let planCount = 0;
/** A Google call. Each call gets its own plan_id unless `extra` names one. */
function places(kind: GoogleCallKind = "text_search", extra: Partial<MeteredRequest> = {}): MeteredRequest {
  planCount += 1;
  const search = kind === "text_search";
  return {
    provider: "places",
    capability: search ? "text_search" : "place_details",
    charge: { backend: "google_places", sku: search ? "text_search_pro" : "place_details_enterprise", kind },
    planId: `pln_daily_${String(planCount)}`,
    ...extra,
  };
}

const ok = <T>(value: T) => () => Promise.resolve({ value });

function line(patch: Partial<UsageRecord> = {}): string {
  const record: UsageRecord = {
    v: 1,
    ts: TODAY,
    backend: "google_places",
    provider: "places",
    capability: "text_search",
    outcome: "OK",
    sent: true,
    attempts: 1,
    cache_hit: false,
    credits: 0,
    searches: 0,
    google_sku: "text_search_pro",
    google_calls: 1,
    duration_ms: 1,
    ...patch,
  };
  return JSON.stringify(record);
}

const detailsLine = (patch: Partial<UsageRecord> = {}): string => line({ capability: "place_details", google_sku: "place_details_enterprise", ...patch });
const many = (count: number, make: () => string): string[] => Array.from({ length: count }, make);

function setup(limits: BudgetLimitsInput = {}, files: Record<string, string[]> = {}, now: () => Date = () => NOW) {
  const dir = mkdtempSync(path.join(tmpdir(), "tipster-gdaily-"));
  for (const [month, lines] of Object.entries(files)) {
    writeFileSync(path.join(dir, usageFileName(month)), `${lines.join("\n")}\n`);
  }
  const usage = new UsageLog(dir);
  const guard = new BudgetGuard({ usage, limits, now, clock: () => 0 });
  const records = (month = "2026-12"): UsageRecord[] =>
    readFileSync(usage.fileFor(month), "utf8")
      .split("\n")
      .filter((text) => text !== "")
      .map((text) => JSON.parse(text) as UsageRecord);
  return { dir, usage, guard, records };
}

describe("the daily limit", () => {
  it("is 30 by default, comes from the google_daily_cap setting, and must be a cap of 0 or more", () => {
    expect(DEFAULT_LIMITS.googleDailyCap).toBe(30);
    expect(DEFAULT_SETTINGS.google_daily_cap).toBe(30);
    expect(limitsFromSettings({ ...DEFAULT_SETTINGS, google_daily_cap: 12 })).toMatchObject({ googleDailyCap: 12 });
    expect(setup({ googleDailyCap: 7 }).guard.limits.googleDailyCap).toBe(7);
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => new BudgetGuard({ usage: new UsageLog("/x"), limits: { googleDailyCap: bad } })).toThrow(ClientError);
    }
  });
});

describe("the count of the Google day (item 2)", () => {
  it("counts each class from the usage log, only the sent lines of the Pacific day, and shows no cache hit", async () => {
    const { guard } = setup(
      {},
      {
        "2026-12": [
          // The Pacific day of NOW began at 2026-12-02T08:00:00Z.
          line({ ts: "2026-12-02T07:59:59.999Z" }),
          line({ ts: "2026-12-02T08:00:00.000Z" }),
          line({ ts: TODAY, google_calls: 2, attempts: 2 }),
          detailsLine(),
          detailsLine({ google_sku: "place_details_pro" }),
          line({ outcome: "BUDGET_EXCEEDED", sent: false, attempts: 0, google_calls: 0 }),
          line({ cache_hit: true, sent: false, attempts: 0, google_calls: 0 }),
        ],
      },
    );
    await expect(guard.googleToday()).resolves.toEqual({ day: "2026-12-02", counts: { search: 3, details: 2 } });
  });

  it("survives a restart: a new guard on the same folder gives the same count", async () => {
    const first = setup({ googleDailyCap: 5 });
    await first.guard.run(places(), ok(1));
    await first.guard.run(places("details_phone"), ok(1));
    const second = new BudgetGuard({ usage: first.usage, limits: { googleDailyCap: 5 }, now: () => NOW });
    await expect(second.googleToday()).resolves.toEqual({ day: "2026-12-02", counts: { search: 1, details: 1 } });
  });

  it("starts a new count at midnight in Los Angeles", async () => {
    let now = new Date("2026-12-18T07:59:59.999Z");
    const { guard } = setup({ googleDailyCap: 2 }, { "2026-12": many(2, () => line({ ts: "2026-12-17T10:00:00.000Z" })) }, () => now);
    await expect(guard.run(places(), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap", count: 2, cap: 2 });
    now = new Date("2026-12-18T08:00:00.000Z");
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ value: 1 });
  });

  it.each([
    ["March (PST to PDT, a day of 23 hours)", "2026-03", "2026-03-08T08:00:00.000Z", "2026-03-09T06:59:59.999Z", "2026-03-09T07:00:00.000Z"],
    ["November (PDT to PST, a day of 25 hours)", "2026-11", "2026-11-01T07:00:00.000Z", "2026-11-02T07:59:59.999Z", "2026-11-02T08:00:00.000Z"],
  ])("keeps the day of the %s change as one day", async (_label, month, first, last, next) => {
    let now = new Date(last);
    const { guard } = setup({ googleDailyCap: 2 }, { [month]: [line({ ts: first }), line({ ts: last })] }, () => now);
    // Both lines are in one Pacific day: the cap of 2 is reached.
    await expect(guard.run(places(), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap" });
    // The next Pacific day has none.
    now = new Date(next);
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 0, details: 0 } });
  });

  it("counts a Pacific day across a UTC month: the old file and the new one", async () => {
    // 2027-01-01T03:00Z is 2026-12-31 19:00 in Los Angeles. That Pacific day began at 2026-12-31T08:00Z.
    const now = new Date("2027-01-01T03:00:00.000Z");
    const { guard } = setup(
      { googleDailyCap: 4 },
      {
        "2026-12": [line({ ts: "2026-12-31T07:59:59.999Z" }), line({ ts: "2026-12-31T08:00:00.000Z" }), line({ ts: "2026-12-31T23:00:00.000Z", google_calls: 2, attempts: 2 })],
        "2027-01": [line({ ts: "2027-01-01T01:00:00.000Z" })],
      },
      () => now,
    );
    await expect(guard.googleToday()).resolves.toEqual({ day: "2026-12-31", counts: { search: 4, details: 0 } });
    await expect(guard.run(places(), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap", count: 4, cap: 4 });
    // The monthly counters of January do not take the December lines.
    await expect(guard.googleThisMonth("text_search_pro")).resolves.toBe(1);
  });

  it("counts a Pacific day across a UTC month when only the old month file exists", async () => {
    const { guard } = setup({}, { "2026-12": [line({ ts: "2026-12-31T20:00:00.000Z" })] }, () => new Date("2027-01-01T03:00:00.000Z"));
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 1 } });
  });

  it("fails with STORAGE_ERROR when the previous month file exists but cannot be read, and sends nothing", async () => {
    const fs: UsageFs = {
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.resolve(),
      readFile: (file) => (file.includes("2026-12") ? Promise.reject(new Error("EACCES")) : Promise.resolve("")),
    };
    const guard = new BudgetGuard({ usage: new UsageLog("/x", fs), now: () => new Date("2027-01-01T03:00:00.000Z") });
    let called = false;
    await expect(
      guard.run(places(), () => {
        called = true;
        return Promise.resolve({ value: 1 });
      }),
    ).rejects.toMatchObject({ code: "STORAGE_ERROR", sent: false });
    expect(called).toBe(false);
  });

  it("counts a send whose line could not be written, also after the UTC month changed in the same Pacific day", async () => {
    let now = new Date("2026-12-31T23:00:00.000Z");
    const fs: UsageFs = {
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.reject(new Error("disk full")),
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
    };
    const guard = new BudgetGuard({ usage: new UsageLog("/x", fs), limits: { googleDailyCap: 2 }, now: () => now });
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ warnings: ["USAGE_LOG_WRITE_FAILED"] });
    // The next UTC month, the same Pacific day (2026-12-31): the send still counts for the day, not for the month.
    now = new Date("2027-01-01T03:00:00.000Z");
    await expect(guard.googleToday()).resolves.toEqual({ day: "2026-12-31", counts: { search: 1, details: 0 } });
    await expect(guard.googleThisMonth("text_search_pro")).resolves.toBe(0);
    // From 08:00 UTC the Pacific day is new and the old send is dropped.
    now = new Date("2027-01-01T08:00:00.000Z");
    await expect(guard.googleToday()).resolves.toEqual({ day: "2027-01-01", counts: { search: 0, details: 0 } });
  });
});

describe("damaged lines (round 2, ruling 8)", () => {
  it("counts a Google line that is cut short, or has a byte order mark, as one request of each class", async () => {
    // 28 good lines, one line cut short, one with a byte order mark: 30 requests of the day.
    const whole = line();
    const { guard } = setup({}, { "2026-12": [...many(28, () => whole), whole.slice(0, 100), `\uFEFF${whole}`] });
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 30, details: 2 } });
    await expect(guard.run(places(), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap", count: 30 });
  });

  it("ignores a damaged line of another day and a damaged line that is no Google line", async () => {
    const old = line({ ts: "2026-11-20T09:00:00.000Z" });
    const { guard } = setup({}, { "2026-12": [old.slice(0, 100), line().replace("google_places", "firecrawl").slice(0, 90), "{broken"] });
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 0, details: 0 } });
  });
});

describe("the guard check per class (item 3)", () => {
  it("refuses the call that would pass the cap, names the class, the count and the cap, and sends nothing", async () => {
    const { guard, records } = setup({ googleDailyCap: 3 }, { "2026-12": many(3, () => line()) });
    let sent = false;
    const error = await guard
      .run(places(), () => {
        sent = true;
        return Promise.resolve({ value: 1 });
      })
      .catch((caught: unknown) => caught);
    expect(sent).toBe(false);
    expect(error).toBeInstanceOf(GoogleDailyCapError);
    expect(error).toBeInstanceOf(ClientError);
    expect(error).toMatchObject({ code: "BUDGET_EXCEEDED", reason: "google_daily_cap", quotaClass: "search", count: 3, cap: 3, sent: false, attempts: 0, retryable: false });
    const message = (error as Error).message;
    expect(message).toBe("google_places:places: BUDGET_EXCEEDED (google_daily_cap: search 3 of 3 today)");
    // No key, no path (SEC-2).
    expect(message).not.toMatch(/key|tipster-gdaily|[\\/]/i);
    // The refusal writes one line with sent false and no Google calls. It is not counted as sent.
    expect(records().at(-1)).toMatchObject({ outcome: "BUDGET_EXCEEDED", sent: false, attempts: 0, google_calls: 0, google_sku: "text_search_pro" });
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 3 } });
  });

  it("counts Text Search and Place Details apart", async () => {
    const { guard } = setup({ googleDailyCap: 2 }, { "2026-12": many(2, () => line()) });
    await expect(guard.run(places("text_search"), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap", quotaClass: "search" });
    // Place Details has used none.
    await guard.run(places("details_rating"), ok(1));
    await guard.run(places("details_rating"), ok(1));
    await expect(guard.run(places("details_rating"), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap", quotaClass: "details", count: 2, cap: 2 });
  });

  it("counts rating details and phone details in one class", async () => {
    const { guard } = setup({ googleDailyCap: 3 }, { "2026-12": [detailsLine()] });
    await guard.run(places("details_rating"), ok(1));
    await guard.run(places("details_phone"), ok(1));
    await expect(guard.run(places("details_phone"), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap", quotaClass: "details", count: 3 });
    await expect(guard.run(places("details_rating"), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap" });
  });

  it("counts every SKU of a method in its class: IDs-only and Pro Text Search are both `search`", async () => {
    const { guard } = setup({ googleDailyCap: 2 }, { "2026-12": [line({ google_sku: "text_search_essentials_ids" }), line({ google_sku: "text_search_enterprise" })] });
    await expect(guard.run(places(), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap" });
  });

  it("warns at 80% of the cap with GOOGLE_DAILY_WARN, once", async () => {
    const { guard } = setup({ googleDailyCap: 10 }, { "2026-12": many(6, () => line()) });
    // Call 7 gives a count of 7: no warning. Call 8 gives 8 = 80%: warning.
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ warnings: [] });
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ warnings: ["GOOGLE_DAILY_WARN"] });
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ warnings: ["GOOGLE_DAILY_WARN"] });
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ warnings: ["GOOGLE_DAILY_WARN"] });
    await expect(guard.run(places(), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap" });
    // The other class has its own count.
    await expect(guard.run(places("details_phone"), ok(1))).resolves.toMatchObject({ warnings: [] });
  });

  it("shows the warning in the run budget of the run", async () => {
    const { guard } = setup({ googleDailyCap: 5 }, { "2026-12": many(3, () => line()) });
    const run = guard.openRun();
    await guard.run(places("text_search", { run }), ok(1));
    expect(run.warnings).toEqual(["GOOGLE_DAILY_WARN"]);
  });

  it("refuses with the daily reason a call that passes the per-plan and monthly checks, and with the other reason a call that fails them", async () => {
    // Daily cap 2 is reached. The monthly cap of the SKU is 1000 with a refuse at 900: far away.
    const reached = setup({ googleDailyCap: 2 }, { "2026-12": many(2, () => line()) });
    await expect(reached.guard.run(places(), ok(1))).rejects.toBeInstanceOf(GoogleDailyCapError);
    // The monthly check fails first: the SKU has 2 calls this month and a free cap of 2 (refuse past floor(2 × 0.9) = 1).
    const monthly = setup({ googleDailyCap: 2, googleMonthly: { pro: 2 } }, { "2026-12": many(2, () => line()) });
    const monthlyError = await monthly.guard.run(places(), ok(1)).catch((caught: unknown) => caught);
    expect(monthlyError).toBeInstanceOf(ClientError);
    expect(monthlyError).not.toBeInstanceOf(GoogleDailyCapError);
    expect(monthlyError).toMatchObject({ code: "BUDGET_EXCEEDED", message: "google_places:places: BUDGET_EXCEEDED" });
    // The per-plan check fails first: 1 Text Search per plan, and the plan has used it.
    const plan = setup({ googleDailyCap: 2, googlePerPlan: { text_search: 1 } });
    await plan.guard.run(places("text_search", { planId: "pln_one" }), ok(1));
    const planError = await plan.guard.run(places("text_search", { planId: "pln_one" }), ok(1)).catch((caught: unknown) => caught);
    expect(planError).not.toBeInstanceOf(GoogleDailyCapError);
    expect(planError).toMatchObject({ code: "BUDGET_EXCEEDED" });
  });

  it("never retries: a refused call is not repeated, and a retry that would pass the cap is not granted", async () => {
    const { guard } = setup({ googleDailyCap: 2 });
    const reservation = await guard.reserve(places());
    await expect(guard.reserveRetry(reservation)).resolves.toBe(true);
    // The count is 2 = the cap: the next retry would pass it.
    await expect(guard.reserveRetry(reservation)).resolves.toBe(false);
    await guard.settle(reservation, { outcome: "UPSTREAM_ERROR", sent: true, attempts: 2, durationMs: 1 });
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 2 } });
    // A refused call is a BUDGET_EXCEEDED error that a caller never retries.
    const refused = await guard.run(places(), ok(1)).catch((caught: unknown) => caught as ClientError);
    expect(refused).toMatchObject({ code: "BUDGET_EXCEEDED", retryable: false });
  });
});

describe("a usage line for every sent request (CEO ruling 4)", () => {
  it("writes a sent line for a call that fails after it was sent, and counts it", async () => {
    const { guard, records } = setup({ googleDailyCap: 3 });
    await expect(guard.run(places(), () => Promise.reject(new ClientError("TIMEOUT", "google_places:text_search", { sent: true })))).rejects.toMatchObject({ code: "TIMEOUT" });
    await expect(guard.run(places(), () => Promise.reject(new Error("not a client error")))).rejects.toThrow();
    expect(records()).toMatchObject([
      { outcome: "TIMEOUT", sent: true, attempts: 1, google_calls: 1, google_sku: "text_search_pro" },
      { outcome: "UPSTREAM_ERROR", sent: true, attempts: 1, google_calls: 1 },
    ]);
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 2 } });
  });

  it("writes no sent line for a refused call, and a call that never left counts nothing", async () => {
    const { guard, records } = setup({ googleDailyCap: 1 });
    await expect(guard.run(places(), () => Promise.reject(new ClientError("AUTH_MISSING", "google_places:text_search", { sent: false })))).rejects.toThrow();
    await guard.run(places(), ok(1));
    await expect(guard.run(places(), ok(1))).rejects.toMatchObject({ reason: "google_daily_cap" });
    expect(records().map((entry) => [entry.outcome, entry.sent, entry.google_calls])).toEqual([
      ["AUTH_MISSING", false, 0],
      ["OK", true, 1],
      ["BUDGET_EXCEEDED", false, 0],
    ]);
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 1 } });
  });

  it("counts a cache hit as nothing", async () => {
    const { guard } = setup({ googleDailyCap: 1 });
    await guard.recordCacheHit(places());
    await guard.recordCacheHit(places());
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ value: 1 });
  });
});

describe("reserve and settle under parallel calls (item 4)", () => {
  it("sends one and refuses one when two parallel calls meet one request left", async () => {
    const { guard } = setup({}, { "2026-12": many(29, () => line()) });
    let sent = 0;
    const call = () =>
      guard.run(places(), () => {
        sent += 1;
        return Promise.resolve({ value: sent });
      });
    const results = await Promise.allSettled([call(), call()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    const refused = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0]?.reason).toBeInstanceOf(GoogleDailyCapError);
    expect(sent).toBe(1);
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 30 } });
  });

  it("holds the places of calls that have not settled, so five parallel calls with two left send two", async () => {
    const { guard } = setup({ googleDailyCap: 10 }, { "2026-12": many(8, () => line()) });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const results = Promise.allSettled(Array.from({ length: 5 }, () => guard.run(places(), async () => ({ value: await gate.then(() => 1) }))));
    // Let every reserve finish before the calls settle.
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    const settled = await results;
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(2);
    expect(settled.filter((result) => result.status === "rejected")).toHaveLength(3);
  });

  it("does not let a class take the places of the other class", async () => {
    const { guard } = setup({ googleDailyCap: 1 });
    const results = await Promise.allSettled([guard.run(places("text_search"), ok(1)), guard.run(places("details_rating"), ok(1))]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
  });
});

describe("the daily warning ratio", () => {
  it("is 80%, and must be more than 0 and at most 1", () => {
    expect(DEFAULT_LIMITS.googleDailyWarnRatio).toBe(0.8);
    for (const bad of [0, 1.5, Number.NaN]) {
      expect(() => new BudgetGuard({ usage: new UsageLog("/x"), limits: { googleDailyWarnRatio: bad } })).toThrow(ClientError);
    }
  });

  it("is separate from the monthly warning ratio", async () => {
    // A monthly ratio of 0.0001 warns for the month at once. The daily warning stays at 80% of 30.
    const { guard } = setup({ googleWarnRatio: 0.0001 });
    await expect(guard.run(places(), ok(1))).resolves.toMatchObject({ warnings: ["GOOGLE_MONTHLY_WARN"] });
  });
});
