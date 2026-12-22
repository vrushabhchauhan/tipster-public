// TIP-501: the plan_begin and plan_lint tools. Every test is offline: no key, no live gate.
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Item, type Trip, STATUSES, tripSchema } from "../../../src/contracts/index.js";
import { createServer } from "../../../src/index.js";
import { UsageLog } from "../../../src/net/budget/usage-log.js";
import { AGING_MAX_MS, CLOCK_SKEW_MS } from "../../../src/prices/freshness.js";
import { type TripToolOptions } from "../../../src/tools/ledger/index.js";
import {
  PLAN_BEGIN_DESCRIPTION,
  PLAN_BEGIN_TOOL,
  PLAN_SOURCE,
  type PlanBeginDeps,
  runPlanBegin,
} from "../../../src/tools/plan/index.js";
import { LINT_RULES, type LintFinding, PLAN_LINT_DESCRIPTION, PLAN_LINT_TOOL, lintTrip } from "../../../src/tools/plan/lint.js";
import { PLAN_TEXT } from "../../../src/tools/prices/handler.js";
import { type PriceToolOptions } from "../../../src/tools/prices/index.js";
import { PLAN_TTL_MS, PlanRegistry } from "../../../src/tools/prices/plans.js";
import { PLAN_ID_PATTERN } from "../../../src/tools/prices/schemas.js";
import { makeTrip } from "../../ledger/store/helpers.js";
import { JsonRpcClient } from "../../support/json-rpc.js";
import { createGoa, expectFailure, expectOk, session, type Env as Envelope, type Session } from "../ledger/support.js";

const NOW = new Date("2026-12-11T10:00:00.000Z");
const HOUR = 60 * 60_000;
/** The fields that a paid item needs besides its price. */
const PAID: Partial<Item> = { payer_id: "mem_aaaaaaaa", split: { mode: "equal", members: ["mem_aaaaaaaa"] } };
const TRAIN = { kind: "train", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 1 };

const servers: McpServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A raw client on a new server, for calls whose errors do not come from the ledger. */
async function rawServer(env: Record<string, string | undefined> = {}, trip: TripToolOptions = {}, price: PriceToolOptions = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server = createServer(env, trip, price);
  servers.push(server);
  await server.connect(new StdioServerTransport(stdin, stdout));
  const client = new JsonRpcClient(stdin, stdout);
  await client.initialize();
  return {
    client,
    async call(name: string, args?: Record<string, unknown>): Promise<Envelope> {
      const response = await client.request("tools/call", args === undefined ? { name } : { name, arguments: args });
      const result = response.result as { content: { text: string }[]; structuredContent: unknown };
      expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual(result.structuredContent);
      return result.structuredContent as Envelope;
    },
  };
}

function beginDeps(change: Partial<PlanBeginDeps> = {}): PlanBeginDeps {
  return { plans: new PlanRegistry(() => "plan_fixed000001"), creditCap: 350, now: () => NOW, ...change };
}

/** The ISO time `ms` before {@link NOW}. A negative `ms` is in the future. */
function ago(ms: number): string {
  return new Date(NOW.getTime() - ms).toISOString();
}

/** A valid item with the id `itm_` + 12 characters made from `n`. */
function item(n: number, change: Partial<Item> = {}): Item {
  return {
    id: `itm_${String(n).padStart(12, "0")}`,
    type: "stay",
    title: "Hostel",
    status: "idea",
    created_at: "2026-12-01T07:00:00.000Z",
    updated_at: "2026-12-01T07:00:00.000Z",
    ...change,
  };
}

function fetched(fetchedAt: string): Item["price"] {
  return { source: "fetched", amount_minor: 390000, currency: "INR", fetched_at: fetchedAt };
}

function tripWith(items: Item[]): Trip {
  const trip = { ...makeTrip(), items };
  expect(tripSchema.safeParse(trip).success).toBe(true);
  return trip;
}

describe("plan_begin input (item 1)", () => {
  it("takes a missing argument or {}", () => {
    expect(runPlanBegin(undefined, beginDeps()).ok).toBe(true);
    expect(runPlanBegin({}, beginDeps()).ok).toBe(true);
  });

  it.each([
    ["a field", { plan_id: "plan_named" }],
    ["a canary field", { "canary-secret": 1 }],
    ["null", null],
    ["a string", "canary-secret"],
    ["a list", []],
  ])("refuses %s with INVALID_INPUT and issues no plan", (_label, raw) => {
    const plans = new PlanRegistry(() => "plan_fixed000001");
    const issue = vi.spyOn(plans, "issue");
    const envelope = runPlanBegin(raw, beginDeps({ plans }));
    expect(envelope).toMatchObject({ ok: false, data: null, errors: [{ code: "INVALID_INPUT", source: PLAN_SOURCE }] });
    expect(envelope.errors[0]?.message.startsWith("Not valid at the input: ")).toBe(true);
    expect(JSON.stringify(envelope)).not.toContain("canary-secret");
    expect(issue).not.toHaveBeenCalled();
  });
});

describe("plan_begin data (items 2 and 3)", () => {
  it("issues the id with issue(now) on the given registry, once", () => {
    const plans = new PlanRegistry(() => "plan_fixed000001");
    const issue = vi.spyOn(plans, "issue");
    const envelope = runPlanBegin({}, beginDeps({ plans }));
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue).toHaveBeenCalledWith(NOW);
    expect(envelope.data?.plan_id).toBe("plan_fixed000001");
    expect(plans.isLive("plan_fixed000001", NOW)).toBe(true);
  });

  it("returns plan_id, expires_at (issue time plus 2 hours, ISO UTC) and credit_cap", () => {
    const envelope = runPlanBegin({}, beginDeps({ creditCap: 120 }));
    expect(envelope).toMatchObject({ ok: true, partial: false, errors: [] });
    expect(envelope.data).toEqual({ plan_id: "plan_fixed000001", expires_at: "2026-12-11T12:00:00.000Z", credit_cap: 120 });
    expect(PLAN_TTL_MS).toBe(2 * HOUR);
  });

  it("uses the one registry of the server, the injected clock and plan_credit_cap from the settings", async () => {
    const plans = new PlanRegistry(() => "plan_fixed000002");
    const s = await rawServer({ TIPSTER_PLAN_CREDIT_CAP: "120" }, {}, { plans, now: () => NOW });
    const envelope = await s.call(PLAN_BEGIN_TOOL, {});
    expect(envelope.data).toEqual({ plan_id: "plan_fixed000002", expires_at: "2026-12-11T12:00:00.000Z", credit_cap: 120 });
    expect(plans.isLive("plan_fixed000002", NOW)).toBe(true);
  });

  it("gives the default cap 350 and a plan id that matches the plan id pattern", async () => {
    const s = await rawServer();
    const data = (await s.call(PLAN_BEGIN_TOOL)).data as { plan_id: string; credit_cap: number };
    expect(data.credit_cap).toBe(350);
    expect(data.plan_id).toMatch(PLAN_ID_PATTERN);
  });
});

describe("plan_begin with the plan tools (item 4)", () => {
  it("issues a plan_id that price_search accepts in the same server, and that another server does not know", async () => {
    const a = await rawServer();
    const b = await rawServer();
    const planId = ((await a.call(PLAN_BEGIN_TOOL, {})).data as { plan_id: string }).plan_id;
    const same = await a.call("price_search", { ...TRAIN, plan_id: planId });
    expect(same.errors.map((error) => error.message)).not.toContain(PLAN_TEXT);
    expect(same.data?.plan_id).toBe(planId);
    // Positive control: the unknown-plan error does fire for an id from another server process.
    const other = await b.call("price_search", { ...TRAIN, plan_id: planId });
    expect(other).toMatchObject({ ok: false, errors: [{ code: "INVALID_INPUT", message: PLAN_TEXT }] });
  });
});

describe("plan_begin needs nothing (item 5)", () => {
  it("succeeds with no data folder, no key and a closed live gate, with credits_used 0 and cache_hit false", async () => {
    // With TIPSTER_DATA_DIR unset, building the budget guard fails: guardOf calls UsageLog.fromEnv.
    expect(() => UsageLog.fromEnv({})).toThrow();
    const s = await rawServer({});
    const envelope = await s.call(PLAN_BEGIN_TOOL, {});
    expect(envelope).toMatchObject({ ok: true, partial: false, errors: [] });
    expect(envelope.meta).toMatchObject({ credits_used: 0, cache_hit: false, sources_ok: [PLAN_SOURCE], sources_failed: [] });
  });
});

describe("registration (items 6 and 15)", () => {
  it("registers both tools with their annotations and fixed descriptions", async () => {
    const s = await rawServer();
    const response = await s.client.request("tools/list");
    const tools = (response.result?.tools ?? []) as { name: string; description: string; annotations: Record<string, boolean>; inputSchema: { properties?: object } }[];
    const begin = tools.find((tool) => tool.name === PLAN_BEGIN_TOOL);
    const lint = tools.find((tool) => tool.name === PLAN_LINT_TOOL);
    expect(begin?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(lint?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(begin?.description).toBe(PLAN_BEGIN_DESCRIPTION);
    expect(lint?.description).toBe(PLAN_LINT_DESCRIPTION);
    expect(Object.keys(begin?.inputSchema.properties ?? {})).toEqual([]);
    expect(Object.keys(lint?.inputSchema.properties ?? {})).toEqual(["trip_id"]);
  });

  it("says what plan_begin does: a plan, the three plan tools, a credit cap, 2 hours, no provider, no spend", () => {
    for (const part of ["Starts a plan", "price_search, place_lookup and trend_scout", "credit cap", "2 hours", "calls no provider and spends nothing"]) {
      expect(PLAN_BEGIN_DESCRIPTION).toContain(part);
    }
  });

  it("says what plan_lint does: the two rules, one saved trip, changes nothing, no provider", () => {
    for (const part of ["PRICE_NO_LINK", "PRICE_STALE", "one saved trip", "changes nothing", "calls no provider"]) {
      expect(PLAN_LINT_DESCRIPTION).toContain(part);
    }
  });
});

describe("plan_lint input and load (items 7 and 8)", () => {
  it.each([
    ["no trip_id", {}, "trip_id"],
    ["a bad trip id", { trip_id: "../../etc/passwd" }, "trip_id"],
    ["an extra field", { trip_id: "trp_zzzzzzzzzzzz", plan_id: "plan_named" }, "the input"],
  ])("refuses %s with INVALID_INPUT and a field path", async (_label, args, where) => {
    const s = await session();
    expect(expectFailure(await s.call(PLAN_LINT_TOOL, args), "INVALID_INPUT").startsWith(`Not valid at ${where}: `)).toBe(true);
  });

  it("gives NOT_FOUND for an unknown trip", async () => {
    const s = await session();
    expectFailure(await s.call(PLAN_LINT_TOOL, { trip_id: "trp_zzzzzzzzzzzz" }), "NOT_FOUND");
  });

  it("gives the store's INVALID_INPUT with no data folder, as trip_view does", async () => {
    const s = await session({});
    const lint = expectFailure(await s.call(PLAN_LINT_TOOL, { trip_id: "trp_zzzzzzzzzzzz" }), "INVALID_INPUT");
    const view = expectFailure(await s.call("trip_view", { trip_id: "trp_zzzzzzzzzzzz", view: "itinerary" }), "INVALID_INPUT");
    expect(lint).toBe(view);
  });

  it("gives a partial result with LEDGER_CORRUPT for a trip restored from a backup, as trip_view does", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    expectOk(await s.call("trip_upsert", { trip_id: tripId, end: "2026-12-22" }));
    const file = path.join(s.dataDir ?? "", "trips", `${tripId}.json`);
    writeFileSync(file, "{ not json");
    const lint = await s.call(PLAN_LINT_TOOL, { trip_id: tripId });
    expect(lint).toMatchObject({ ok: true, partial: true, data: { trip_id: tripId, pass: true, items_checked: 0 }, errors: [{ code: "LEDGER_CORRUPT" }] });
    writeFileSync(file, "{ not json");
    const view = await s.call("trip_view", { trip_id: tripId, view: "itinerary" });
    expect(view).toMatchObject({ ok: true, partial: true });
    expect(lint.errors).toEqual(view.errors);
  });

  it("turns a store read fault into a STORAGE_ERROR envelope and never throws", async () => {
    let broken = false;
    const readFile = ((...args: Parameters<typeof nodeFs.readFile>) =>
      broken ? Promise.reject(new Error("canary-secret")) : nodeFs.readFile(...args)) as typeof nodeFs.readFile;
    const s = await session(undefined, { store: { fs: { ...nodeFs, readFile } } });
    const { tripId } = await createGoa(s);
    broken = true;
    const envelope = await s.call(PLAN_LINT_TOOL, { trip_id: tripId });
    expectFailure(envelope, "STORAGE_ERROR");
    expect(JSON.stringify(envelope)).not.toContain("canary-secret");
  });
});

/** Every file of the data folder and its bytes. */
function snapshot(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const name of readdirSync(dir, { recursive: true }).map(String)) {
    const file = path.join(dir, name);
    if (statSync(file).isFile()) {
      out.set(name, readFileSync(file).toString("base64"));
    }
  }
  return out;
}

/** Creates the Goa trip with three items: fetched with a link, fetched with no link and old, logged. */
async function seedTrip(s: Session): Promise<{ tripId: string; ids: string[] }> {
  const { tripId } = await createGoa(s);
  const add = async (price: unknown, link?: string): Promise<string> => {
    const created = expectOk(await s.call("item_upsert", { trip_id: tripId, item: { type: "stay", title: "Hostel", price, ...(link === undefined ? {} : { link }) } }));
    return created.subject_id as string;
  };
  const ids = [
    await add({ source: "fetched", amount_minor: 390000, fetched_at: ago(HOUR) }, "https://example.com/stay"),
    await add({ source: "fetched", amount_minor: 390000, fetched_at: ago(7 * HOUR) }),
    await add({ source: "logged", amount_minor: 390000 }),
  ];
  return { tripId, ids };
}

describe("plan_lint through the server (items 9, 12 and 14)", () => {
  it("returns the findings as data: ok, not partial, no errors, 0 credits, no cache hit", async () => {
    const s = await session(undefined, { now: () => NOW });
    const { tripId, ids } = await seedTrip(s);
    const envelope = await s.call(PLAN_LINT_TOOL, { trip_id: tripId });
    expect(envelope).toMatchObject({ ok: true, partial: false, errors: [] });
    expect(envelope.meta).toMatchObject({ credits_used: 0, cache_hit: false });
    expect(envelope.data).toEqual({
      trip_id: tripId,
      pass: false,
      items_checked: 3,
      findings: [
        { item_id: ids[1], rule: "PRICE_NO_LINK" },
        { item_id: ids[1], rule: "PRICE_STALE" },
      ],
    });
  });

  it("changes no byte of the trip file, the backups or the active trip id", async () => {
    const s = await session(undefined, { now: () => NOW });
    const { tripId } = await seedTrip(s);
    const dataDir = s.dataDir ?? "";
    const before = snapshot(dataDir);
    expect([...before.keys()].some((name) => name.endsWith(".bak"))).toBe(true);
    expect([...before.keys()].some((name) => name.endsWith("active"))).toBe(true);
    await s.call(PLAN_LINT_TOOL, { trip_id: tripId });
    await s.call(PLAN_LINT_TOOL, { trip_id: tripId });
    expect(snapshot(dataDir)).toEqual(before);
  });

  it("passes a trip with no items, with items_checked 0", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    expect(expectOk(await s.call(PLAN_LINT_TOOL, { trip_id: tripId }))).toEqual({ trip_id: tripId, pass: true, items_checked: 0, findings: [] });
  });
});

describe("rule PRICE_NO_LINK (item 10)", () => {
  it("flags a fetched price with no link, of any status, and nothing else", () => {
    const fresh = fetched(ago(HOUR));
    const trip = tripWith([
      item(1, { price: fresh }),
      item(2, { price: fresh, status: "paid", ...PAID }),
      item(3, { price: fresh, link: "https://example.com/a" }),
      item(4, { price: { source: "logged", amount_minor: 1, currency: "INR", logged_at: ago(HOUR) } }),
      item(5),
    ]);
    expect(lintTrip(trip, NOW).findings).toEqual([
      { item_id: item(1).id, rule: "PRICE_NO_LINK" },
      { item_id: item(2).id, rule: "PRICE_NO_LINK" },
    ]);
  });
});

describe("rule PRICE_STALE (item 11)", () => {
  const link = "https://example.com/a";
  it.each([
    ["exactly 6 hours old", AGING_MAX_MS, false],
    ["6 hours and 1 ms old", AGING_MAX_MS + 1, true],
    ["5 minutes in the future", -CLOCK_SKEW_MS, false],
    ["5 minutes and 1 ms in the future", -CLOCK_SKEW_MS - 1, true],
  ])("%s gives a finding: %s", (_label, age, stale) => {
    for (const status of ["idea", "shortlisted", "pending"] as const) {
      const trip = tripWith([item(1, { status, price: fetched(ago(age)), link })]);
      expect(lintTrip(trip, NOW).findings).toEqual(stale ? [{ item_id: item(1).id, rule: "PRICE_STALE" }] : []);
    }
  });

  it("never flags a booked, paid or cancelled item, at any age", () => {
    for (const age of [AGING_MAX_MS + 1, 1000 * HOUR, -CLOCK_SKEW_MS - 1]) {
      const trip = tripWith([
        item(1, { status: "booked", price: fetched(ago(age)), link }),
        item(2, { status: "paid", ...PAID, price: fetched(ago(age)), link }),
        item(3, { status: "cancelled", cancelled_from: "idea", price: fetched(ago(age)), link }),
      ]);
      expect(lintTrip(trip, NOW)).toMatchObject({ pass: true, findings: [] });
    }
  });

  it("never flags a logged price, however old", () => {
    const trip = tripWith([item(1, { price: { source: "logged", amount_minor: 1, currency: "INR", logged_at: ago(1000 * HOUR) } })]);
    expect(lintTrip(trip, NOW).findings).toEqual([]);
  });
});

describe("plan_lint result (item 12, property)", () => {
  const itemArb = fc.record({
    status: fc.constantFrom(...STATUSES),
    price: fc.constantFrom("none", "logged", "fetched"),
    link: fc.boolean(),
    age: fc.integer({ min: -10 * HOUR, max: 12 * HOUR }),
  });

  it("pass is findings.length === 0, findings name items of the trip in trip order then rule order", () => {
    fc.assert(
      fc.property(fc.array(itemArb, { maxLength: 12 }), (specs) => {
        const items = specs.map((spec, n) =>
          item(n, {
            status: spec.status,
            ...(spec.status === "cancelled" ? { cancelled_from: "idea" as const } : {}),
            ...(spec.link ? { link: "https://example.com/a" } : {}),
            ...(spec.price === "fetched" ? { price: fetched(ago(spec.age)) } : {}),
            ...(spec.price === "logged" ? { price: { source: "logged" as const, amount_minor: 1, currency: "INR", logged_at: ago(spec.age) } } : {}),
          }),
        );
        const data = lintTrip({ ...makeTrip(), items }, NOW);
        expect(data.items_checked).toBe(items.length);
        expect(data.pass).toBe(data.findings.length === 0);
        const order = items.map((one) => one.id);
        const key = (finding: LintFinding) => order.indexOf(finding.item_id) * LINT_RULES.length + LINT_RULES.indexOf(finding.rule);
        expect(data.findings.every((finding) => order.includes(finding.item_id))).toBe(true);
        expect(data.findings.map(key)).toEqual(data.findings.map(key).sort((x, y) => x - y));
        // A model of the two rules, from the spec text.
        const expected = specs.flatMap((spec, n): LintFinding[] => {
          if (spec.price !== "fetched") return [];
          const id = item(n).id;
          const stale = ["idea", "shortlisted", "pending"].includes(spec.status) && (spec.age > AGING_MAX_MS || spec.age < -CLOCK_SKEW_MS);
          return [...(spec.link ? [] : [{ item_id: id, rule: "PRICE_NO_LINK" as const }]), ...(stale ? [{ item_id: id, rule: "PRICE_STALE" as const }] : [])];
        });
        expect(data.findings).toEqual(expected);
      }),
    );
  });
});

// The canary values of test/security/ledger-privacy.test.ts (fictional), copied so that this
// test does not import a test file that starts the bundle.
const CANARY = {
  trip: "Operation Kestrelmoon",
  destination: "Vexmoor Bay",
  member1: "Zorblat Quenvik",
  member2: "Xyliana Thrupp",
  title1: "Glimmerhaven ferry",
  title2: "Brindlecove hostel",
  notes: "Pelicanfrost gate code 4417",
  link: "https://example.com/quorvane-tickets",
};
const AMOUNT_FORMS = ["713579", "7,13,579", "713,579", "71357900", "86421", "86,421", "8642100"];
const CANARY_WORDS = ["kestrelmoon", "vexmoor", "zorblat", "quenvik", "xyliana", "thrupp", "glimmerhaven", "brindlecove", "pelicanfrost", "quorvane", "4417"];

describe("plan_lint privacy (item 13)", () => {
  it("returns no trip content: no title, note, link, amount, member name or destination", async () => {
    const s = await session(undefined, { now: () => NOW });
    const created = expectOk(
      await s.call("trip_upsert", { name: CANARY.trip, destination: CANARY.destination, start: "2026-12-19", end: "2026-12-21", members: [CANARY.member1, CANARY.member2] }),
    );
    const tripId = created.subject_id as string;
    const items = [
      { type: "travel", title: CANARY.title1, notes: CANARY.notes, link: CANARY.link, price: { source: "fetched", amount_minor: 71357900, fetched_at: ago(7 * HOUR) } },
      { type: "stay", title: CANARY.title2, notes: CANARY.notes, price: { source: "fetched", amount_minor: 8642100, fetched_at: ago(7 * HOUR) } },
    ];
    for (const one of items) {
      expectOk(await s.call("item_upsert", { trip_id: tripId, item: one }));
    }
    const envelope = await s.call(PLAN_LINT_TOOL, { trip_id: tripId });
    expect(envelope.data).toMatchObject({ pass: false, items_checked: 2 });
    expect((envelope.data?.findings as unknown[]).length).toBe(3);
    const text = JSON.stringify(envelope).toLowerCase();
    expect(CANARY_WORDS.filter((word) => text.includes(word))).toEqual([]);
    expect(AMOUNT_FORMS.filter((form) => text.includes(form))).toEqual([]);
    expect(Object.keys(envelope.data ?? {}).sort()).toEqual(["findings", "items_checked", "pass", "trip_id"]);
  });
});
