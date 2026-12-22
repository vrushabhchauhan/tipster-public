// TIP-209 part A: the price recording tool, offline. Every request goes to the test MockAgent
// (test/support/net.ts). The keys are canaries, never real keys. No test spends anything.
//
// The ids phase of part B filled the Agoda city ids and the Booking.com Goa destination in
// cities.json. Most tests here need the cities as they were before it: a mock of the region
// registry sets those ids to null again, so the ids phase has its 4 lookups and the prices
// phase skips 4 stay calls. The "after the ids phase" tests turn the mock off and read the real
// cities.json.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, brotliCompressSync, deflateSync, deflateRawSync } from "node:zlib";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../../src/env.js";
import type * as Regions from "../../src/regions/index.js";
import { createFixtureReplay } from "../../src/providers/firecrawl/replay.js";
import { createSerpApiFixtureReplay } from "../../src/providers/serpapi/replay.js";
import { findSuspectTokens, scrubFixtureReport } from "../../scripts/scrub-fixture.js";
import { CATALOGUE_VERSION_READ, LOCK_NAME, isGitIgnored, runRecorder, sigintHandler, withoutKeys, type Interrupt, type RecorderIo } from "../../scripts/record-prices.js";
import { Capture, decodeBody, holdsKey, keyRedactor } from "../../scripts/record-prices/capture.js";
import { MANIFEST_NAME, SPEND_NAME, fixtureFolder, jsonOrText, writeNew } from "../../scripts/record-prices/output.js";
import { CREDIT_CAP, SEARCH_CAP, addDays, planSteps, plannedCost, regionToday, startDate, worstCase } from "../../scripts/record-prices/plan.js";
import { fixtureSchema, loadFixture } from "../support/fixtures.js";
import { installTestNetGuard, testNetGuard } from "../support/net.js";

/** True: the region registry gives the cities as they were before the ids phase (null ids). */
const beforeIds = vi.hoisted(() => ({ on: true }));

/** True: the cost table of the recording (10 credits per call). False: the real table. */
const recordingCosts = vi.hoisted(() => ({ on: true }));

// The recorder ran with the cost table of its time: a budget of 10 credits per call. TIP-221
// (M2-CEO-20 rule 1) set the measured rows to 5. Most tests keep the table of the recording, so
// their plans, caps and worst cases stay the ones that a maintainer ran. One test turns the mock
// off and plans with the real table (M2-CEO-21 rule 6).
vi.mock("../../src/providers/firecrawl/costs.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/providers/firecrawl/costs.js")>();
  const old = actual.FIRECRAWL_COSTS.map((row) => ({ ...row, credits: 10, basis: "budget_upper_bound" as const, unverified: true }));
  return {
    ...actual,
    firecrawlCost: (provider: string, capability: string) =>
      recordingCosts.on ? old.find((row) => row.provider === provider && row.capability === capability)?.credits : actual.firecrawlCost(provider, capability),
  };
});

vi.mock("../../src/regions/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Regions>();
  const withoutIds = (city: Regions.CityConfig): Regions.CityConfig =>
    beforeIds.on ? { ...city, agoda_city_id: null, booking_dest: city.id === "goa" ? null : city.booking_dest } : city;
  return {
    ...actual,
    cityById: (id: string, regionId?: string) => {
      const city = actual.cityById(id, regionId);
      return city === undefined ? undefined : withoutIds(city);
    },
    regionCities: (regionId?: string) => actual.regionCities(regionId)?.map(withoutIds),
  };
});

const CORE_DIR = fileURLToPath(new URL("../..", import.meta.url));

/** Canary keys. Each test checks that neither appears in any output or file. */
const KEYS = { FIRECRAWL_API_KEY: "canary-firecrawl-key-0001", SERPAPI_API_KEY: "canary-serpapi-key-0002" } as const;
const KEY_VALUES = Object.values(KEYS);

/** 2026-12-01 06:00 UTC: today in IST is 2026-12-01, so --start 2026-12-12 is J5. */
const NOW = new Date("2026-12-01T06:00:00Z");

const tmpRoot = mkdtempSync(join(tmpdir(), "tipster-record-"));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

let dirs: { raw: string; fixtures: string; core: string };
let counter = 0;

beforeEach(() => {
  counter += 1;
  const base = join(tmpRoot, String(counter));
  dirs = { raw: join(base, "recordings"), fixtures: join(base, "fixtures"), core: base };
});

afterEach(() => {
  // A fresh guard drops the interceptors of the test.
  installTestNetGuard();
});

interface Terminal {
  readonly io: RecorderIo;
  readonly out: string[];
  readonly err: string[];
  readonly asked: string[];
}

/** A fake terminal. By default it answers the confirmation with the worst-case credits that it asks for. */
function terminal(options: { interactive?: boolean; answer?: (question: string) => string } = {}): Terminal {
  const out: string[] = [];
  const err: string[] = [];
  const asked: string[] = [];
  const answer = options.answer ?? ((question: string) => /Type (\d+) to start/u.exec(question)?.[1] ?? "");
  return {
    out,
    err,
    asked,
    io: {
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      interactive: options.interactive ?? true,
      ask: (question) => {
        asked.push(question);
        return Promise.resolve(answer(question));
      },
    },
  };
}

function run(argv: string[], term: Terminal, env: Env = KEYS, extra: { interrupt?: Interrupt; checkIgnored?: (dir: string) => boolean } = {}): Promise<number> {
  return runRecorder({
    argv,
    env,
    io: term.io,
    coreDir: dirs.core,
    rawRoot: dirs.raw,
    fixturesRoot: dirs.fixtures,
    now: () => NOW,
    http: { sleep: () => Promise.resolve(), retryDelaysMs: [0, 0], timeoutMs: 2_000 },
    checkIgnored: extra.checkIgnored ?? (() => true),
    ...(extra.interrupt === undefined ? {} : { interrupt: extra.interrupt }),
  });
}

interface SpendJson {
  cap_credits: number;
  cap_searches: number;
  total: { credits: number; searches: number };
  steps: { step: string; state: string; status: string; credits: number; searches: number }[];
}

function spendFile(): SpendJson {
  return JSON.parse(readFileSync(join(dirs.fixtures, SPEND_NAME), "utf8")) as SpendJson;
}

function writeSpend(credits: number, searches: number): void {
  mkdirSync(dirs.fixtures, { recursive: true });
  const steps = [{ step: "earlier", started_at: "2026-11-30T05:00:00.000Z", state: "settled", status: "ok", credits, searches }];
  writeFileSync(join(dirs.fixtures, SPEND_NAME), JSON.stringify({ note: "x", cap_credits: 180, cap_searches: 12, total: { credits, searches }, steps }));
}

interface Seen {
  readonly origin: string;
  readonly path: string;
  readonly body: string;
}

type Responder = (request: Seen) => readonly [number, unknown] | readonly [number, unknown, Record<string, string>];

/** Answers every request to Firecrawl and SerpApi with `respond`, and records each request. */
function answerAll(respond: Responder): Seen[] {
  const seen: Seen[] = [];
  for (const origin of ["https://api.firecrawl.dev", "https://serpapi.com"]) {
    testNetGuard()
      .get(origin)
      .intercept({ path: () => true, method: () => true })
      .reply((options) => {
        const request = { origin, path: options.path, body: typeof options.body === "string" ? options.body : "" };
        seen.push(request);
        const [status, body, headers] = respond(request);
        const data = Buffer.isBuffer(body) ? body : typeof body === "string" ? body : JSON.stringify(body);
        return { statusCode: status, data, responseOptions: { headers: { "content-type": "application/json", ...headers } } };
      })
      .persist();
  }
  return seen;
}

function alexandria(provider: string, capability: string, data: unknown, creditsCost?: number): unknown {
  return { success: true, data: { alexandria: [{ success: true, provider, capability, data, ...(creditsCost === undefined ? {} : { creditsCost }) }] } };
}

/** Every file below `dir`. */
function filesIn(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).flatMap((entry) => {
    const file = join(dir, entry);
    return statSync(file).isDirectory() ? filesIn(file) : [file];
  });
}

/** Fails when a canary key, or its URL-encoded form, is in the output or in any file. */
function expectNoKeys(term: Terminal): void {
  const texts = [...term.out, ...term.err, ...term.asked, ...filesIn(dirs.raw).map((file) => readFileSync(file, "utf8")), ...filesIn(dirs.fixtures).map((file) => readFileSync(file, "utf8"))];
  for (const text of texts) {
    for (const key of KEY_VALUES) {
      expect(text).not.toContain(key);
      expect(text).not.toContain(encodeURIComponent(key));
    }
  }
}

/** A usage log line of an earlier run. */
function usageLine(backend: "firecrawl" | "serpapi", credits: number, searches: number, ts = "2026-12-01T05:00:00.000Z"): string {
  return JSON.stringify({
    v: 1,
    ts,
    backend,
    provider: backend === "firecrawl" ? "agoda-com" : "google_flights",
    capability: backend === "firecrawl" ? "hotels/suggest" : "search",
    outcome: "OK",
    sent: true,
    attempts: 1,
    cache_hit: false,
    credits,
    searches,
    google_sku: null,
    google_calls: 0,
    duration_ms: 5,
  });
}

function writeUsage(month: string, lines: readonly string[]): void {
  mkdirSync(dirs.raw, { recursive: true });
  writeFileSync(join(dirs.raw, `usage-${month}.jsonl`), `${lines.join("\n")}\n`);
}

function manifest(): Record<string, unknown>[] {
  return readFileSync(join(dirs.fixtures, MANIFEST_NAME), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** A high-entropy token that the fixture check refuses: it must be replaced. */
const TOKEN = "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

/** Lookup answers: one city per Agoda query, a region for Booking.com, with an echoed key and a token. */
function lookupResponder(extra: { creditsCost?: number } = {}): Responder {
  return (request) => {
    const body = JSON.parse(request.body) as { alexandria: { provider: string; capability: string; options: { query: string } } };
    const { provider, capability, options } = body.alexandria;
    if (provider === "agoda-com") {
      const data = {
        query: options.query,
        origin: "IN",
        results: [
          { category: "City", kind: "city", city_id: 4000 + options.query.length, object_id: 4000 + options.query.length, name: `${options.query} <b>city</b>`, country_code: "IN", property_count: 1200, image_url: `https://pix.agoda.net/${TOKEN}.jpg`, search_url: `https://www.agoda.com/search?city=1&echo=${KEYS.FIRECRAWL_API_KEY}` },
          { category: "Property", kind: "property", object_id: 99, name: "A hotel", country_code: "IN" },
        ],
      };
      return [200, alexandria(provider, capability, data, extra.creditsCost)];
    }
    const data = { query: options.query, results: [{ dest_id: -2108361, dest_type: "REGION", label: "Goa, India", country_code: "in" }, { dest_id: 5, dest_type: "CITY", label: "Elsewhere", country_code: "pt" }] };
    return [200, alexandria(provider, capability, data, extra.creditsCost)];
  };
}

describe("refusals", () => {
  it('refuses every mode when NODE_ENV is "test", and sends nothing', async () => {
    const seen = answerAll(() => [500, {}]);
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term, { ...KEYS, NODE_ENV: "test" })).toBe(2);
    expect(await run([], term, { NODE_ENV: "test" })).toBe(2);
    expect(term.err.join("\n")).toMatch(/NODE_ENV is "test"/u);
    expect(term.out).toEqual([]);
    expect(seen).toEqual([]);
    expect(filesIn(dirs.raw)).toEqual([]);
  });

  it("refuses --spend with no terminal, and sends nothing", async () => {
    const seen = answerAll(() => [500, {}]);
    const term = terminal({ interactive: false });
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(2);
    expect(term.err.join("\n")).toMatch(/needs an interactive terminal/u);
    expect(term.asked).toEqual([]);
    expect(seen).toEqual([]);
    expect(filesIn(dirs.raw)).toEqual([]);
    expectNoKeys(term);
  });

  it("refuses --spend without a phase or without the keys of the phase", async () => {
    const seen = answerAll(() => [500, {}]);
    const term = terminal();
    expect(await run(["--spend"], term)).toBe(2);
    expect(await run(["--phase", "prices", "--spend"], term, { FIRECRAWL_API_KEY: KEYS.FIRECRAWL_API_KEY })).toBe(2);
    expect(await run(["--phase", "ids", "--spend"], term, { SERPAPI_API_KEY: KEYS.SERPAPI_API_KEY })).toBe(2);
    expect(term.err.join("\n")).toMatch(/needs --phase ids or --phase prices/u);
    expect(term.err.join("\n")).toMatch(/needs FIRECRAWL_API_KEY and SERPAPI_API_KEY/u);
    expect(term.asked).toEqual([]);
    expect(seen).toEqual([]);
  });

  it("stops at the confirmation when the answer is not the worst-case credits", async () => {
    const seen = answerAll(() => [500, {}]);
    const term = terminal({ answer: () => "yes" });
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(1);
    expect(term.asked[0]).toMatch(/up to 120 Firecrawl credits and 0 SerpApi searches\. Type 120 to start/u);
    expect(term.out.join("\n")).toMatch(/Stopped at the confirmation\. Nothing was sent\./u);
    expect(seen).toEqual([]);
    expect(filesIn(dirs.raw)).toEqual([]);
  });

  it("refuses to spend when a usage line cannot be read", async () => {
    writeUsage("2026-12", [usageLine("firecrawl", 10, 0), "{not json"]);
    const seen = answerAll(() => [500, {}]);
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(2);
    expect(term.err.join("\n")).toMatch(/1 lines that cannot be read/u);
    expect(seen).toEqual([]);
  });

  it("refuses to spend when the caps are used up", async () => {
    writeUsage("2026-11", [usageLine("firecrawl", CREDIT_CAP, 0, "2026-11-20T05:00:00.000Z")]);
    const seen = answerAll(() => [500, {}]);
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(2);
    expect(term.err.join("\n")).toMatch(/caps are used up/u);
    expect(seen).toEqual([]);
  });

  it.each([
    [["--phase", "trains"], /--phase must be ids or prices/u],
    [["--phase"], /--phase needs a value/u],
    [["--fast"], /Unknown option/u],
    [["--spend=yes"], /Unknown option/u],
    [["--start", "2026-13-40"], /--start must be a date/u],
    [["--start=2026-12-01"], /from tomorrow/u],
  ])("rejects bad input %j", async (argv, message) => {
    const term = terminal();
    expect(await run(argv, term)).toBe(2);
    expect(term.err.join("\n")).toMatch(message);
  });

  it("prints the usage for --help", async () => {
    const term = terminal();
    expect(await run(["--help"], term)).toBe(0);
    expect(term.out.join("\n")).toMatch(/^Usage: npm run record-prices/u);
  });
});

describe("dry run", () => {
  it("prints every planned call and the worst case, and sends nothing", async () => {
    const seen = answerAll(() => [500, {}]);
    const term = terminal();
    const code = await runRecorder({ argv: ["--start", "2026-12-12"], env: KEYS, io: term.io, coreDir: dirs.core, now: () => NOW });
    expect(code).toBe(0);
    const text = term.out.join("\n");
    expect(text).toMatch(/Phase: ids and prices\. Start date: 2026-12-12\./u);
    expect(text).toMatch(/FIRECRAWL_API_KEY set, SERPAPI_API_KEY set/u);
    for (const step of planSteps(undefined, "2026-12-12")) {
      expect(text).toContain(`${step.id}: ${step.what}.`);
    }
    expect(text).toMatch(/flights-google-com +flights\/search_flights +r1 +2026-12-12 and 2026-12-15 2 adults +20 credits/u);
    expect(text).toMatch(/0 \(skipped: no Agoda city id for goa in cities\.json\)/u);
    expect(text).toMatch(/Planned cost \(one attempt per call\): 110 Firecrawl credits, 8 SerpApi searches\./u);
    expect(text).toMatch(/Worst case of this run: 180 credits, 12 searches\./u);
    expect(text).toMatch(/Caps for all runs: 180 credits \(30 more stay for the TIP-210 spot check\), 12 searches\./u);
    expect(text).toMatch(/Dry run: nothing was sent\./u);
    expect(term.asked).toEqual([]);
    expect(seen).toEqual([]);
    expect(existsSync(join(dirs.core, "recordings"))).toBe(false);
    expectNoKeys(term);
  });

  it("names a missing key without a value, and counts the spend of earlier runs", async () => {
    writeUsage("2026-11", [usageLine("firecrawl", 40, 0, "2026-11-30T05:00:00.000Z"), usageLine("serpapi", 0, 3, "2026-11-30T05:00:00.000Z")]);
    const term = terminal();
    expect(await run(["--phase", "prices"], term, { SERPAPI_API_KEY: KEYS.SERPAPI_API_KEY })).toBe(0);
    const text = term.out.join("\n");
    expect(text).toMatch(/FIRECRAWL_API_KEY not set, SERPAPI_API_KEY set/u);
    expect(text).toMatch(/Spent by earlier runs: 40 credits, 3 searches \(the higher of core\/fixtures\/recorded-spend\.json: missing, and the usage logs: 40 credits, 3 searches\)\./u);
    expect(text).toMatch(/Worst case of this run: 140 credits, 9 searches\./u);
    expectNoKeys(term);
  });
});

describe("ids phase", () => {
  it("records the lookups: raw files, scrubbed fixtures, manifest and report, with no key anywhere", async () => {
    const seen = answerAll(lookupResponder({ creditsCost: 5 }));
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(0);
    expect(term.asked).toHaveLength(1);
    expect(seen.map((request) => request.origin)).toEqual(Array<string>(4).fill("https://api.firecrawl.dev"));

    // Raw files: one per attempt, in the git-ignored folder, with the key replaced.
    const raw = filesIn(dirs.raw).filter((file) => file.includes(join("raw", "")));
    expect(raw).toHaveLength(4);
    expect(readFileSync(raw[0] ?? "", "utf8")).toContain("echo=[REDACTED]");

    // Fixtures: kind recorded, valid, unchanged by the scrubber, no suspect token.
    const rows = manifest();
    expect(rows.map((row) => row.step)).toEqual(["ids-agoda-com-bengaluru", "ids-agoda-com-mumbai", "ids-agoda-com-goa", "ids-booking-com-goa"]);
    for (const row of rows) {
      const fixture = fixtureSchema.parse(JSON.parse(readFileSync(join(dirs.fixtures, String(row.file)), "utf8")));
      expect(fixture.header.kind).toBe("recorded");
      expect(fixture.header.date).toBe("2026-12-01");
      expect(scrubFixtureReport(fixture).value).toEqual(fixture);
      expect(findSuspectTokens(fixture)).toEqual([]);
      expect(fixture.request.headers).toEqual({ "content-type": "application/json", accept: "application/json", authorization: "[REDACTED]" });
      expect(row).toMatchObject({ phase: "ids", route: "ids", http_status: 200, attempts: 1, settled_credits: 5, settled_searches: 0, credits_stated: 5, catalogue_version: CATALOGUE_VERSION_READ, catalogue_version_from: "catalog search on 2026-12-05" });
    }
    expect(rows[0]?.file).toBe("firecrawl/agoda-com-hotels-suggest/recorded-2026-12-01-ids-agoda-com-bengaluru.json");
    expect(rows[3]?.file).toBe("firecrawl/booking-com-hotels-locations/recorded-2026-12-01-ids-booking-com-goa.json");
    expect(rows[0]?.tokens_replaced).toBe(1);
    const goa = readFileSync(join(dirs.fixtures, String(rows[2]?.file)), "utf8");
    expect(goa).toContain("OPAQUE-REMOVED-");
    expect(goa).not.toContain(TOKEN);

    // The report: costs and city-id candidates, and no provider markup.
    const report = term.out.join("\n");
    expect(report).toMatch(/This run: 20 credits, 0 SerpApi searches\. All runs: 20 of 180 credits, 0 of 12 searches\./u);
    expect(report).toMatch(/agoda-com hotels\/suggest: 3 answered calls, creditsCost stated: 5, 5, 5, 15 credits settled/u);
    expect(report).toMatch(/Agoda goa: "Goa bcityb" city_id 4003 \(1200 properties\)/u);
    expect(report).toMatch(/Booking\.com goa: "Goa, India" dest_id -2108361 dest_type REGION\./u);
    expect(report).toMatch(/Stopped early: no\./u);
    const reportFile = filesIn(dirs.raw).find((file) => file.endsWith("report.txt"));
    expect(readFileSync(reportFile ?? "", "utf8")).toContain("TIP-209 recording report");
    expectNoKeys(term);
  });

  it("keeps the last attempt of a retried call, and writes the manifest again without duplicates", async () => {
    let calls = 0;
    const ok = lookupResponder();
    answerAll((request) => {
      calls += 1;
      return calls === 1 ? [503, { success: false }] : ok(request);
    });
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(0);
    const first = manifest();
    expect(first[0]).toMatchObject({ attempts: 2, http_status: 200, settled_credits: 20 });
    expect(term.out.join("\n")).toMatch(/ids-agoda-com-bengaluru: OK, 20 credits, 0 searches, 2 HTTP attempts\./u);

    // A second run skips the steps that are recorded: nothing is left to spend.
    const seen = answerAll(lookupResponder());
    const again = terminal();
    expect(await run(["--phase", "ids", "--spend"], again)).toBe(2);
    expect(again.out.join("\n")).toMatch(/0 \(skipped: already recorded\)/u);
    expect(again.err.join("\n")).toMatch(/nothing to spend/u);
    expect(seen).toEqual([]);
    expect(manifest()).toHaveLength(4);
  });

  it("stops before a call that could pass the credit cap", async () => {
    writeUsage("2026-12", [usageLine("firecrawl", 150, 0)]);
    const seen = answerAll(lookupResponder());
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(1);
    expect(term.asked[0]).toMatch(/up to 30 Firecrawl credits/u);
    expect(seen).toHaveLength(3);
    const report = term.out.join("\n");
    expect(report).toMatch(/Stopped early: CAP_REACHED before ids-booking-com-goa\./u);
    expect(report).toMatch(/All runs: 180 of 180 credits/u);
    // The committed total starts from the usage logs, then adds each step.
    expect(spendFile().total).toEqual({ credits: 180, searches: 0 });
    expect(report).toMatch(/ids-booking-com-goa: NOT_RUN \(CAP_REACHED\)\./u);
  });

  it("lets the budget guard refuse a retry at the cap", async () => {
    writeUsage("2026-11", [usageLine("firecrawl", 170, 0, "2026-11-20T05:00:00.000Z")]);
    const seen = answerAll(() => [503, { success: false }]);
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(1);
    // One attempt only: the retry would pass 180 credits, so the guard holds it.
    expect(seen).toHaveLength(1);
    const report = term.out.join("\n");
    expect(report).toMatch(/ids-agoda-com-bengaluru: ERROR, code UPSTREAM_ERROR, 10 credits, 0 searches, 1 HTTP attempts\./u);
    expect(report).toMatch(/Stopped early: CAP_REACHED before ids-agoda-com-mumbai\./u);
  });

  it("stops after a call that costs more than its estimate", async () => {
    const seen = answerAll(lookupResponder({ creditsCost: 25 }));
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(1);
    expect(seen).toHaveLength(1);
    expect(term.out.join("\n")).toMatch(/Stopped early: COST_ABOVE_ESTIMATE at ids-agoda-com-bengaluru: 25 credits for 1 attempts\./u);
  });

  it("stops on a provider refusal that ends the budget", async () => {
    const seen = answerAll(() => [402, { success: false }]);
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(1);
    expect(seen).toHaveLength(1);
    expect(term.out.join("\n")).toMatch(/Stopped early: BUDGET_EXCEEDED at ids-agoda-com-bengaluru\./u);
    // The error response is recorded too.
    expect(manifest()[0]).toMatchObject({ http_status: 402 });
  });
});

describe("prices phase", () => {
  const flights = (name: string): unknown => loadFixture("firecrawl", "flights-google-com-flights-search-flights", name).response.body;
  const serpFlights = (name: string): unknown => loadFixture("serpapi", "google-flights", name).response.body;

  function pricesResponder(): Responder {
    return (request) => {
      if (request.origin === "https://serpapi.com") {
        const url = new URL(`https://serpapi.com${request.path}`);
        if (url.searchParams.get("engine") === "google_hotels") {
          return [200, { ...(loadFixture("serpapi", "google-hotels", "synthetic-j5-hostel").response.body as object), search_parameters: { currency: "INR", gl: "in", api_key: KEYS.SERPAPI_API_KEY } }];
        }
        if (url.searchParams.has("departure_token")) {
          return [200, serpFlights("synthetic-j5-return")];
        }
        return [200, serpFlights(url.searchParams.has("return_date") ? "synthetic-j5-outbound" : "synthetic-j5-one-way")];
      }
      const { alexandria: call } = JSON.parse(request.body) as { alexandria: { provider: string; options: Record<string, unknown> } };
      if (call.provider === "booking-com") {
        const body = gzipSync(JSON.stringify(loadFixture("firecrawl", "booking-com-hotels-search", "synthetic-j5-mumbai").response.body));
        return [200, body, { "content-encoding": "gzip" }];
      }
      if (call.options.selected_outbound !== undefined) {
        return [200, flights("synthetic-j5-return")];
      }
      return [200, flights(call.options.return_date === undefined ? "synthetic-j5-one-way" : "synthetic-j5-outbound")];
    };
  }

  it("runs the real sources once each, writes replayable fixtures and the evidence report", async () => {
    const seen = answerAll(pricesResponder());
    const term = terminal();
    expect(await run(["--phase", "prices", "--start", "2026-12-12", "--spend"], term)).toBe(0);
    expect(term.asked[0]).toMatch(/up to 180 Firecrawl credits and 12 SerpApi searches\. Type 180 to start/u);
    expect(seen.filter((request) => request.origin === "https://api.firecrawl.dev")).toHaveLength(7);
    expect(seen.filter((request) => request.origin === "https://serpapi.com")).toHaveLength(8);
    expect(process.env.TIPSTER_ALLOW_LIVE).toBeUndefined();
    // The capture is gone: the test guard is the global dispatcher again.
    expect(() => testNetGuard()).not.toThrow();

    const rows = manifest();
    expect(rows).toHaveLength(15);
    const names = rows.map((row) => String(row.file));
    expect(names).toContain("firecrawl/flights-google-com-flights-search-flights/recorded-2026-12-01-r1-flights-flights-google-com-outbound.json");
    expect(names).toContain("firecrawl/flights-google-com-flights-search-flights/recorded-2026-12-01-r1-flights-flights-google-com-return.json");
    expect(names).toContain("serpapi/google-flights/recorded-2026-12-01-r1-flights-serp-google-flights-return.json");
    expect(names).toContain("firecrawl/booking-com-hotels-search/recorded-2026-12-01-r2-stay-booking-com.json");
    expect(rows.find((row) => String(row.file).includes("serp-google-hotels"))).toMatchObject({ settled_credits: 0, settled_searches: 1, catalogue_version: null });
    const fixtures = rows.map((row) => JSON.parse(readFileSync(join(dirs.fixtures, String(row.file)), "utf8")) as unknown);
    for (const fixture of fixtures) {
      const parsed = fixtureSchema.parse(fixture);
      expect(scrubFixtureReport(parsed).value).toEqual(parsed);
      expect(findSuspectTokens(parsed)).toEqual([]);
    }
    // The gzip body is stored decoded.
    const booking = fixtures[names.indexOf("firecrawl/booking-com-hotels-search/recorded-2026-12-01-r2-stay-booking-com.json")] as { response: { body: unknown } };
    expect(JSON.stringify(booking.response.body)).toContain("results");
    // The recorded fixtures replay through the product's fixture readers.
    const firecrawl = fixtures.filter((fixture) => (fixture as { header: { provider: string } }).header.provider === "firecrawl");
    const replay = createFixtureReplay(firecrawl);
    const outbound = firecrawl[0] as { request: { body: { alexandria: { provider: string; capability: string; options: Record<string, unknown> } } } };
    expect(replay({ backend: "firecrawl", ...outbound.request.body.alexandria })?.status).toBe(200);
    expect(() => createSerpApiFixtureReplay(fixtures.filter((fixture) => (fixture as { header: { provider: string } }).header.provider === "serpapi"))).not.toThrow();

    const report = term.out.join("\n");
    expect(report).toMatch(/This run: 70 credits, 8 SerpApi searches\./u);
    expect(report).toMatch(/r1-flights-flights-google-com: OK, \d+ offers/u);
    expect(report).toMatch(/r1-stay-agoda-com: SKIPPED \(NO_CITY_ID\)\./u);
    expect(report).toMatch(/flights-google-com flights\/search_flights: 5 answered calls, the response states no creditsCost, 50 credits settled/u);
    expect(report).toMatch(/flights-google-com price: currencies INR x\d+\. \d+ amounts, all whole numbers: (?:yes|no)\./u);
    expect(report).toMatch(/flights-google-com party check \(r3\): \d+ flights in both searches, median price ratio 2 adults to 1 adult 1\.00: the price is per person\./u);
    expect(report).toMatch(/SerpApi: search_parameters\.currency [^.]*INR x\d+/u);
    expect(report).toMatch(/flights-google-com search_url: hl, gl, curr\./u);
    expect(report).toMatch(/google_flights: 5 requests, HTTP 200 x5/u);
    expect(report).toMatch(/largest response body on the wire: \d+ KB/u);
    expect(report).toMatch(/9\. City ids \(tip-216\)\n {3}- the ids phase did not run in this run\./u);
    const offers = filesIn(dirs.raw).find((file) => file.endsWith("offers.json"));
    expect(JSON.parse(readFileSync(offers ?? "", "utf8"))).toHaveLength(13);
    expectNoKeys(term);
  });

  it("stops before a search that could pass the search cap", async () => {
    writeUsage("2026-12", [usageLine("serpapi", 0, SEARCH_CAP - 1)]);
    const seen = answerAll(pricesResponder());
    const term = terminal();
    expect(await run(["--phase", "prices", "--start", "2026-12-12", "--spend"], term)).toBe(1);
    expect(seen.filter((request) => request.origin === "https://serpapi.com")).toHaveLength(0);
    expect(seen.filter((request) => request.origin === "https://api.firecrawl.dev")).toHaveLength(2);
    expect(term.out.join("\n")).toMatch(/Stopped early: CAP_REACHED before r1-flights-serp-google-flights\./u);
  });
});

describe("durable spend total, lock and resume (M2-CEO-19)", () => {
  it("writes the step as started with its worst case before it sends, and as settled after", async () => {
    const states: SpendJson[] = [];
    const ok = lookupResponder({ creditsCost: 5 });
    answerAll((request) => {
      states.push(spendFile());
      return ok(request);
    });
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(0);
    expect(states[0]?.steps.at(-1)).toMatchObject({ step: "ids-agoda-com-bengaluru", state: "started", status: "running", credits: 30, searches: 0 });
    expect(states[0]?.total).toEqual({ credits: 30, searches: 0 });
    const done = spendFile();
    expect(done.cap_credits).toBe(180);
    expect(done.total).toEqual({ credits: 20, searches: 0 });
    expect(done.steps.map((step) => [step.step, step.state, step.status, step.credits])).toEqual([
      ["ids-agoda-com-bengaluru", "settled", "ok", 5],
      ["ids-agoda-com-mumbai", "settled", "ok", 5],
      ["ids-agoda-com-goa", "settled", "ok", 5],
      ["ids-booking-com-goa", "settled", "ok", 5],
    ]);
    // The committed total passes the scrubber check as every committed fixture does.
    const raw: unknown = JSON.parse(readFileSync(join(dirs.fixtures, SPEND_NAME), "utf8"));
    expect(scrubFixtureReport(raw).value).toEqual(raw);
    expect(findSuspectTokens(raw)).toEqual([]);
    // The lock is gone after the run.
    expect(existsSync(join(dirs.raw, LOCK_NAME))).toBe(false);
  });

  it("uses the higher of the committed total and the usage logs", async () => {
    writeSpend(100, 2);
    writeUsage("2026-12", [usageLine("serpapi", 0, 5)]);
    const term = terminal();
    expect(await run(["--phase", "prices"], term)).toBe(0);
    expect(term.out.join("\n")).toMatch(/Spent by earlier runs: 100 credits, 5 searches/u);
  });

  it("refuses --spend when recordings exist but the usage logs are gone", async () => {
    answerAll(lookupResponder({ creditsCost: 5 }));
    expect(await run(["--phase", "ids", "--spend"], terminal())).toBe(0);
    rmSync(dirs.raw, { recursive: true, force: true });
    const seen = answerAll(lookupResponder());
    const term = terminal();
    expect(await run(["--phase", "prices", "--spend"], term)).toBe(2);
    expect(term.err.join("\n")).toMatch(/recorded-spend\.json or the usage logs in core\/recordings are missing/u);
    expect(seen).toEqual([]);
  });

  it("refuses --spend when recordings exist but the committed total is gone or does not parse", async () => {
    answerAll(lookupResponder({ creditsCost: 5 }));
    expect(await run(["--phase", "ids", "--spend"], terminal())).toBe(0);
    rmSync(join(dirs.fixtures, SPEND_NAME));
    const missing = terminal();
    expect(await run(["--phase", "prices", "--spend"], missing)).toBe(2);
    expect(missing.err.join("\n")).toMatch(/are missing/u);
    writeFileSync(join(dirs.fixtures, SPEND_NAME), "{bad");
    const bad = terminal();
    expect(await run(["--phase", "prices", "--spend"], bad)).toBe(2);
    expect(bad.err.join("\n")).toMatch(/recorded-spend\.json does not parse/u);
  });

  it("treats a recordings folder that cannot be read as unknown, not zero", async () => {
    mkdirSync(join(dirs.core), { recursive: true });
    writeFileSync(join(dirs.core, "not-a-folder"), "x");
    const term = terminal();
    const code = await runRecorder({ argv: ["--phase", "ids", "--spend"], env: KEYS, io: term.io, coreDir: dirs.core, rawRoot: join(dirs.core, "not-a-folder"), fixturesRoot: dirs.fixtures, now: () => NOW, checkIgnored: () => true });
    expect(code).toBe(2);
    expect(term.out.join("\n")).toMatch(/the usage logs: unknown/u);
    expect(term.err.join("\n")).toMatch(/cannot be read, so the spend so far is not known/u);
  });

  it("refuses while another run holds the lock", async () => {
    mkdirSync(dirs.raw, { recursive: true });
    writeFileSync(join(dirs.raw, LOCK_NAME), "");
    const seen = answerAll(lookupResponder());
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(2);
    expect(term.err.join("\n")).toMatch(/another recording holds core\/recordings\/record\.lock/u);
    expect(seen).toEqual([]);
    expect(existsSync(join(dirs.raw, LOCK_NAME))).toBe(true);
  });

  it("refuses when git does not ignore the recordings folder", async () => {
    const seen = answerAll(lookupResponder());
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term, KEYS, { checkIgnored: () => false })).toBe(2);
    expect(term.err.join("\n")).toMatch(/git does not ignore the recordings folder/u);
    expect(seen).toEqual([]);
  });

  it("finishes the current step at Ctrl-C, writes its files and stops", async () => {
    const interrupt: Interrupt = { requested: false, running: false };
    const ok = lookupResponder();
    answerAll((request) => {
      interrupt.requested = true;
      return ok(request);
    });
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term, KEYS, { interrupt })).toBe(1);
    expect(manifest()).toHaveLength(1);
    expect(spendFile().total).toEqual({ credits: 10, searches: 0 });
    const report = term.out.join("\n");
    expect(report).toMatch(/Stopped early: INTERRUPTED \(Ctrl-C\)\./u);
    expect(report).toMatch(/ids-agoda-com-mumbai: NOT_RUN \(STOPPED\)\./u);
    expect(interrupt.running).toBe(false);
    expect(existsSync(join(dirs.raw, LOCK_NAME))).toBe(false);
  });

  it("runs a failed step again and never overwrites its earlier fixture", async () => {
    answerAll(() => [402, { success: false }]);
    expect(await run(["--phase", "ids", "--spend"], terminal())).toBe(1);
    installTestNetGuard();
    answerAll(lookupResponder());
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(0);
    const files = manifest()
      .filter((row) => row.step === "ids-agoda-com-bengaluru")
      .map((row) => [row.file, row.step_status, row.http_status]);
    expect(files).toEqual([
      ["firecrawl/agoda-com-hotels-suggest/recorded-2026-12-01-ids-agoda-com-bengaluru.json", "error", 402],
      ["firecrawl/agoda-com-hotels-suggest/recorded-2026-12-01-ids-agoda-com-bengaluru-2.json", "ok", 200],
    ]);
  });

  it("reports a raw file that cannot be written with fixed text, and goes on", async () => {
    mkdirSync(join(dirs.raw, "2026-12-01T06-00-00-000Z-ids"), { recursive: true });
    writeFileSync(join(dirs.raw, "2026-12-01T06-00-00-000Z-ids", "raw"), "a file where the folder should be");
    answerAll(lookupResponder());
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(0);
    const text = term.out.join("\n");
    expect(text).toMatch(/Raw file not written for ids-agoda-com-bengaluru attempt 1: the text failed the key check, or the disk refused the write\./u);
    expect(text).toMatch(/Fixtures written: 4\. Fixtures not written: 4\./u);
  });

  it("keeps and warns about a manifest line that does not parse", async () => {
    writeSpend(0, 0);
    writeUsage("2026-12", [usageLine("firecrawl", 0, 0)]);
    writeFileSync(join(dirs.fixtures, MANIFEST_NAME), "{bad\n");
    answerAll(lookupResponder());
    const term = terminal();
    expect(await run(["--phase", "ids", "--spend"], term)).toBe(0);
    expect(term.out.join("\n")).toMatch(/Warning: the manifest has 1 earlier lines that do not parse/u);
    expect(readFileSync(join(dirs.fixtures, MANIFEST_NAME), "utf8")).toContain("{bad");
  });

  it("checks git ignore rules and strips keys from a child environment", () => {
    expect(isGitIgnored(join(CORE_DIR, "recordings"), CORE_DIR)).toBe(true);
    expect(isGitIgnored(join(CORE_DIR, "fixtures"), CORE_DIR)).toBe(false);
    expect(withoutKeys({ PATH: "x", FIRECRAWL_API_KEY: "a", serpapi_api_key: "b", GOOGLE_PLACES_API_KEY: "c" })).toEqual({ PATH: "x" });
  });

  it("handles Ctrl-C: exit before the run, finish the step during it, exit at the second press", () => {
    const writes: string[] = [];
    let exits = 0;
    let released = 0;
    const interrupt: Interrupt = { requested: false, running: false, release: () => (released += 1) };
    const handler = sigintHandler(interrupt, (text) => writes.push(text), () => (exits += 1));
    handler();
    expect([exits, released, interrupt.requested]).toEqual([1, 1, false]);
    interrupt.running = true;
    handler();
    expect([exits, interrupt.requested]).toEqual([1, true]);
    expect(writes.at(-1)).toMatch(/the current step finishes/u);
    handler();
    expect([exits, released]).toEqual([2, 2]);
  });

  it("never replaces a file and gives up after 20 names", () => {
    const file = join(dirs.core, "x", "a.json");
    for (let index = 0; index < 20; index++) {
      expect(writeNew(file, "{}", () => false)).toBeDefined();
    }
    expect(writeNew(file, "{}", () => false)).toBeUndefined();
    expect(() => writeNew(file, "secret", () => true)).toThrow(/holds an API key/u);
  });
});

describe("helpers", () => {
  it("decodes gzip, deflate, raw deflate and brotli bodies, and refuses an unknown coding", () => {
    const text = Buffer.from('{"ok":true}');
    expect(decodeBody(gzipSync(text), "gzip").toString()).toBe('{"ok":true}');
    expect(decodeBody(deflateSync(text), "deflate").toString()).toBe('{"ok":true}');
    expect(decodeBody(deflateRawSync(text), "deflate").toString()).toBe('{"ok":true}');
    expect(decodeBody(brotliCompressSync(gzipSync(text)), "gzip, br").toString()).toBe('{"ok":true}');
    expect(decodeBody(text, "identity").toString()).toBe('{"ok":true}');
    expect(decodeBody(text, undefined).toString()).toBe('{"ok":true}');
    expect(() => decodeBody(text, "compress")).toThrow();
  });

  it("replaces each key and its URL-encoded form, and ignores short or missing keys", () => {
    expect(keyRedactor(["ab(cd)~e!"])("q=ab%28cd%29%7Ee%21 and ab(cd)~e!")).toBe("q=[REDACTED] and [REDACTED]");
    const redact = keyRedactor(["a+b/c=key", undefined, " ", "abc"]);
    expect(redact("x a+b/c=key y a%2Bb%2Fc%3Dkey abc")).toBe("x [REDACTED] y [REDACTED] abc");
    expect(holdsKey("no secret here", ["a+b/c=key"])).toBe(false);
    expect(holdsKey("a%2Bb%2Fc%3Dkey", ["a+b/c=key"])).toBe(true);
  });

  // TIP-232 item 9 (TIP-229 RT-6): a key in fullwidth characters. The test keys are synthetic.
  const wide = (text: string): string => Array.from(text, (char) => (char >= "!" && char <= "~" ? String.fromCodePoint((char.codePointAt(0) ?? 0) + 0xfee0) : char)).join("");
  const KEY = "demo-key-alpha";

  it("redacts a key written in fullwidth characters (TIP-232 item 9)", () => {
    const redact = keyRedactor([KEY]);
    expect(redact(wide(KEY))).toBe("[REDACTED]");
    expect(holdsKey(wide(KEY), [KEY])).toBe(true);
  });

  it("redacts a fullwidth key inside a sentence and keeps every other character (TIP-232 item 9)", () => {
    expect(keyRedactor([KEY])(`Caf\u00e9 ${wide(KEY)} \u2603 end`)).toBe("Caf\u00e9 [REDACTED] \u2603 end");
  });

  it("redacts a key with mixed half and fullwidth characters (TIP-232 item 9)", () => {
    const mixed = `${KEY.slice(0, 5)}${wide(KEY.slice(5, 9))}${KEY.slice(9)}`;
    expect(keyRedactor([KEY])(`k=${mixed}!`)).toBe("k=[REDACTED]!");
  });

  it("redacts two keys, one of them fullwidth (TIP-232 item 9)", () => {
    const redact = keyRedactor([KEY, "other-demo-value"]);
    expect(redact(`${wide("other-demo-value")} and ${KEY} and ${wide(KEY)}`)).toBe("[REDACTED] and [REDACTED] and [REDACTED]");
  });

  it("does not redact the same character twice for a key that overlaps itself (TIP-232 R6)", () => {
    // The fullwidth "q" makes the text take the folded path.
    expect(keyRedactor(["xyxy"])("\uff51 xyxyxy")).toBe("\uff51 [REDACTED]xy");
  });

  it("leaves a text with no key unchanged, also with fullwidth characters (TIP-232 item 9)", () => {
    const text = `${wide("hello world")} \u00e9 plain`;
    expect(keyRedactor([KEY])(text)).toBe(text);
    expect(holdsKey(text, [KEY])).toBe(false);
  });

  it("records an exchange that gets no response", () => {
    const capture = new Capture((text) => text, () => NOW);
    const dispatch = capture.interceptor()((_options, handler) => {
      handler.onResponseError?.(null as never, new Error("boom"));
      return false;
    });
    dispatch({ origin: "https://serpapi.com", path: "/search?q=1", method: "GET", headers: ["Accept", "application/json", "Cookie", "c=1"] }, { onResponseError: () => undefined });
    expect(capture.exchanges[0]).toMatchObject({ status: null, problem: "NO_RESPONSE", url: "https://serpapi.com/search?q=1", requestHeaders: { accept: "application/json" } });
  });

  it("checks the start date", () => {
    expect(regionToday(new Date("2026-12-01T20:00:00Z"))).toBe("2026-12-02");
    expect(addDays("2026-12-30", 3)).toBe("2027-01-02");
    expect(startDate(undefined, NOW)).toEqual({ date: "2026-12-15" });
    expect(startDate("2026-12-02", NOW)).toEqual({ date: "2026-12-02" });
    expect(startDate("2027-12-02", NOW)).toEqual({ error: "--start must be from tomorrow to 300 days ahead." });
    expect(startDate("2026-02-30", NOW)).toEqual({ error: "--start must be a date in the form YYYY-MM-DD." });
  });

  it("plans 3 routes inside the caps, with every source and one round trip", () => {
    const steps = planSteps("prices", "2026-12-12");
    expect(new Set(steps.map((step) => step.sourceId))).toEqual(
      new Set(["firecrawl:flights-google-com", "serpapi:google_flights", "firecrawl:booking-com", "firecrawl:agoda-com", "serpapi:google_hotels"]),
    );
    expect(new Set(steps.map((step) => step.route))).toEqual(new Set(["r1", "r2", "r3"]));
    // With every city id filled, the plan is 110 credits and 8 searches. Today the null ids skip 4 stay calls.
    const all = steps.reduce((sum, step) => sum + (step.skip === undefined ? 0 : 10), plannedCost(steps).firecrawl_credits);
    expect(all).toBe(110);
    expect(plannedCost(steps).serpapi_searches).toBe(8);
    expect(plannedCost(planSteps("ids", "2026-12-12"))).toEqual({ firecrawl_credits: 40, serpapi_searches: 0 });
    expect(worstCase({ firecrawl_credits: 40, serpapi_searches: 0 }, { credits: 0, searches: 0 })).toEqual({ credits: 120, searches: 0 });
    expect(worstCase({ firecrawl_credits: 110, serpapi_searches: 8 }, { credits: 250, searches: 20 })).toEqual({ credits: 0, searches: 0 });
  });

  it("names fixture folders as the README asks, and reads JSON or text", () => {
    expect(fixtureFolder("firecrawl", "flights-google-com", "flights/search_flights")).toBe("flights-google-com-flights-search-flights");
    expect(fixtureFolder("serpapi", "google_hotels", "search")).toBe("google-hotels");
    expect(jsonOrText("{bad")).toBe("{bad");
    expect(jsonOrText(null)).toBeUndefined();
    expect(jsonOrText("")).toBe("");
  });
});

describe("command line", () => {
  const script = fileURLToPath(new URL("../../scripts/record-prices.mjs", import.meta.url));

  function cli(args: string[], env: NodeJS.ProcessEnv): { status: number; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync(process.execPath, [script, ...args], { cwd: CORE_DIR, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { status: 0, stdout, stderr: "" };
    } catch (error: unknown) {
      const failed = error as { status: number; stdout: string; stderr: string };
      return { status: failed.status, stdout: failed.stdout, stderr: failed.stderr };
    }
  }

  // No key is passed to the child, so it cannot send a request even with a bug.
  const base: NodeJS.ProcessEnv = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT };

  it('refuses under NODE_ENV "test"', { timeout: 60_000 }, () => {
    const result = cli(["--phase", "ids", "--spend"], { ...base, NODE_ENV: "test" });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/NODE_ENV is "test"/u);
  });

  it("prints the dry run of the ids phase", { timeout: 60_000 }, () => {
    const result = cli(["--phase", "ids"], base);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Dry run: nothing was sent\./u);
    expect(result.stdout).toMatch(/FIRECRAWL_API_KEY not set/u);
  });
});

describe("after the ids phase (the real cities.json)", () => {
  beforeEach(() => {
    beforeIds.on = false;
  });

  afterEach(() => {
    beforeIds.on = true;
  });

  it("plans no lookup, and runs every stay source of the prices phase", () => {
    expect(planSteps("ids", "2026-12-12")).toEqual([]);
    const steps = planSteps("prices", "2026-12-12");
    expect(steps.filter((step) => step.skip !== undefined)).toEqual([]);
    expect(plannedCost(steps)).toEqual({ firecrawl_credits: 110, serpapi_searches: 8 });
    expect(worstCase(plannedCost(steps), { credits: 20, searches: 0 })).toEqual({ credits: 160, searches: 12 });
  });

  it("plans the prices phase with the real cost table: 11 Firecrawl calls at 5 credits (M2-CEO-21 rule 6)", () => {
    recordingCosts.on = false;
    try {
      const steps = planSteps("prices", "2026-12-12");
      expect(plannedCost(steps)).toEqual({ firecrawl_credits: 55, serpapi_searches: 8 });
      expect(worstCase(plannedCost(steps), { credits: 20, searches: 0 })).toEqual({ credits: 160, searches: 12 });
    } finally {
      recordingCosts.on = true;
    }
  });

  it("prints a prices dry run with no skipped line", async () => {
    const seen = answerAll(() => [500, {}]);
    const term = terminal();
    expect(await run(["--phase", "prices", "--start", "2026-12-12"], term)).toBe(0);
    const text = term.out.join("\n");
    expect(text).not.toMatch(/skipped/u);
    expect(text).toMatch(/Planned cost \(one attempt per call\): 110 Firecrawl credits, 8 SerpApi searches\./u);
    expect(text).toMatch(/Dry run: nothing was sent\./u);
    expect(seen).toEqual([]);
    expectNoKeys(term);
  });
});
