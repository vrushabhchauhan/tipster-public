// TIP-309 record mode (items 31 to 34). Offline: the trend recorder runs against the synthetic
// world of the trend_scout tests, with fictional keys and temporary folders.
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, promises as fsPromises, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CITIES,
  plannedCalls,
  readTrendSpend,
  RUN_GOOGLE_CALLS_MAX,
  runTrendRecorder,
  SESSION_CREDIT_CAP,
  TREND_MANIFEST_NAME,
  TREND_SPEND_NAME,
  type TrendRecorderOptions,
} from "../../scripts/record-trends.js";
import { fixtureExchange, rawExchange } from "../../scripts/record-trends/fixtures.js";
import type { Exchange } from "../../scripts/record-prices/capture.js";
import { findSuspectTokens, scrubFixtureReport } from "../../scripts/scrub-fixture.js";
import { BudgetGuard } from "../../src/net/budget/guard.js";
import { UsageLog } from "../../src/net/budget/usage-log.js";
import { searchArea } from "../../src/providers/firecrawl/firecrawl-maps.js";
import { createFixtureReplay } from "../../src/providers/firecrawl/replay.js";
import type { PlacesReplay } from "../../src/providers/google-places/index.js";
import { cityById, type CityConfig } from "../../src/regions/index.js";
import { openTrendBudget, runTrend } from "../../src/tools/trends/run.js";
import { filesUnder, GOOGLE_LOCATION, goaWorld, largeWorld, NOW, QUARTZ, secondsAgo, tagged, ZEPHYR, type World } from "../tools/trends/support.js";
import { fixtureSchema } from "../support/fixtures.js";
import { installTestNetGuard } from "../support/net.js";
import { TEST_KEYS } from "../net/support.js";

// Spies that call the real functions, so item 41 can see how the recorder writes its files.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, appendFileSync: vi.fn(actual.appendFileSync), renameSync: vi.fn(actual.renameSync), writeFileSync: vi.fn(actual.writeFileSync) };
});

const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

// TIP-319 round 2: a spending run needs the cap from the terminal. The tests give 30, a maintainer's number.
const KEYS = { FIRECRAWL_API_KEY: TEST_KEYS.FIRECRAWL_API_KEY, GOOGLE_PLACES_API_KEY: TEST_KEYS.GOOGLE_PLACES_API_KEY, TIPSTER_GOOGLE_DAILY_CAP: "30" };

function cityOf(id: string): CityConfig {
  const city = cityById(id);
  if (city === undefined) {
    throw new Error(`No city ${id}.`);
  }
  return city;
}

const goa = (): CityConfig => cityOf("goa");

interface Harness {
  readonly rawRoot: string;
  readonly fixturesRoot: string;
  readonly out: string[];
  readonly err: string[];
  readonly questions: string[];
  run(argv: readonly string[], extra?: Partial<TrendRecorderOptions> & { answer?: string; interactive?: boolean; ask?: (question: string) => Promise<string> }): Promise<number>;
}

function harness(): Harness {
  const root = mkdtempSync(path.join(tmpdir(), "tipster-record-trends-"));
  folders.push(root);
  // The default plugin data folder exists, as on a PC that has run the plugin (TIP-319 round 2: a missing folder is not counted as 0).
  mkdirSync(path.join(root, ".claude", "plugins", "data", "tipster-tipster"), { recursive: true });
  const rawRoot = path.join(root, "recordings");
  const fixturesRoot = path.join(root, "fixtures");
  mkdirSync(fixturesRoot);
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  return {
    rawRoot,
    fixturesRoot,
    out,
    err,
    questions,
    run: (argv, extra = {}) =>
      runTrendRecorder({
        argv,
        env: KEYS,
        // The default plugin data folder is under the temporary root: no test reads the real folder of the user (TIP-319).
        home: root,
        coreDir: root,
        rawRoot,
        fixturesRoot,
        now: () => NOW,
        http: { sleep: () => Promise.resolve(), timeoutMs: 2_000, retryDelaysMs: [] },
        checkIgnored: () => true,
        io: {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          interactive: extra.interactive ?? true,
          ask:
            extra.ask ??
            ((question) => {
              questions.push(question);
              return Promise.resolve(extra.answer ?? (/Type (\d+) to start/u.exec(question)?.[1] ?? ""));
            }),
        },
        ...extra,
      }),
  };
}

/** One recorded HTTP exchange of a Firecrawl call. */
function exchange(requestBody: unknown, status: number, body: unknown): Exchange {
  return {
    step: null,
    seq: 1,
    at: NOW.toISOString(),
    method: "POST",
    url: "https://api.firecrawl.dev/v2/scrape",
    requestHeaders: {},
    requestBody: JSON.stringify(requestBody),
    status,
    responseHeaders: {},
    bodyText: JSON.stringify(body),
    bodyBytes: 0,
    problem: null,
  };
}

/** A Goa world with raw social rows that hold personal data, and one place that needs a Maps name search. */
function rawWorld(): World {
  const world = goaWorld();
  world.places = [{ ...ZEPHYR, inCategory: false }, QUARTZ];
  world.onFirecrawl = (call) => {
    if (call.options.hashtag === "goa") {
      const rows = [...tagged(ZEPHYR, "111", 2, "zeph"), ...tagged(QUARTZ, "222", 2, "qrtz")].map((post) => ({
        shortcode: post.id,
        caption: "Great evening, call 98765 43210 or mail zz@private.example with @zz_person",
        taken_at: secondsAgo(post.hours ?? 2),
        location: { ...post.location, address: "Zzmapsaddress" },
        owner: { username: "zzowner" },
        like_count: 77,
        url: "https://www.instagram.com/p/zzzzz/?igsh=zzsession",
      }));
      return world.alexandria(call, { output: { data: [...rows, { caption: "no id row zzdropped" }], found: true }, hint: "zzhint" });
    }
    if (call.options.hashtag === "goaevents") {
      const rows = ["fest0aaaaa", "fest1aaaaa"].map((id) => ({ code: id, caption: { text: "Moonrise Fest 12/12/2026 - 15/12/2026, 5 stages" }, timestamp: secondsAgo(3) }));
      return world.alexandria(call, { output: { data: rows, found: true } });
    }
    if (call.options.query === "events") {
      const rows = [
        { id: "reddit01", subreddit: "goa", title: "Moonrise Fest 12/12/2026 - 15/12/2026, 5 stages", selftext: "ask u/zzredditor", created_utc: secondsAgo(4), over_18: false, author: "zzauthor" },
        { id: "reddit02", subreddit: "goa", title: "zzadult", created_utc: secondsAgo(4), over_18: true },
      ];
      return world.alexandria(call, { output: { data: rows, found: true } });
    }
    return undefined;
  };
  return world;
}

/** Fixture replay of the Google calls with stand-in names: the place id is the name (TIP-311 decides the real rule). */
function standInPlaces(world: World): PlacesReplay {
  return (request) => {
    if (request.operation === "place_details") {
      const place = world.places.find((entry) => entry.id === request.request.placeId);
      return place === undefined ? undefined : { status: 200, body: { id: place.id, displayName: { text: place.id }, location: GOOGLE_LOCATION } };
    }
    const query = String(request.request.textQuery);
    const found = world.places.filter((entry) => query === `${entry.name}, Goa`);
    return { status: 200, body: { places: found.map((entry) => ({ id: entry.id, displayName: { text: entry.name }, location: world.centre })) } };
  };
}

describe("record mode: dry run and refusals", () => {
  it("item 31: a dry run prints every planned call and the worst case, sends nothing and writes nothing", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    // A cap of 100 (the user's own Google Cloud number) lets all 3 runs fit. TIP-319: at the default 30, only 2 fit.
    expect(await h.run([], { env: { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: "100" } })).toBe(0);
    const text = h.out.join("\n");
    for (const id of DEFAULT_CITIES) {
      for (const line of plannedCalls(cityOf(id))) {
        expect(text).toContain(line);
      }
    }
    expect(text).toContain("Worst case of this session: 720 Firecrawl credits and 69 Google calls, for 3 of 3 runs.");
    expect(h.questions).toEqual([]);
    expect(world.firecrawl).toEqual([]);
    expect(world.google).toEqual([]);
    expect(filesUnder(h.fixturesRoot)).toEqual({});
    expect(existsSync(h.rawRoot)).toBe(false);
    expect(await h.run(["--help"])).toBe(0);
  });

  it.each<[string, string[], Parameters<Harness["run"]>[1], number, string]>([
    ["NODE_ENV test", ["--spend"], { env: { ...KEYS, NODE_ENV: "test" } }, 2, 'NODE_ENV is "test"'],
    ["NODE_ENV test in a dry run", [], { env: { NODE_ENV: "test" } }, 2, 'NODE_ENV is "test"'],
    ["no terminal", ["--spend"], { interactive: false }, 2, "interactive terminal"],
    ["a missing Google key", ["--spend"], { env: { FIRECRAWL_API_KEY: KEYS.FIRECRAWL_API_KEY } }, 2, "needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY"],
    ["a missing Firecrawl key", ["--spend"], { env: { GOOGLE_PLACES_API_KEY: KEYS.GOOGLE_PLACES_API_KEY } }, 2, "needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY"],
    ["a recordings folder that git does not ignore", ["--spend"], { checkIgnored: () => false }, 2, "git does not ignore"],
    ["a wrong confirmation", ["--spend"], { answer: "yes" }, 1, "Stopped at the confirmation"],
    ["an unknown option", ["--phase", "ids"], {}, 2, "Unknown option"],
    ["an unknown city", ["--city", "atlantis"], {}, 2, "--city must be a city id"],
    ["a --city with no value", ["--city"], {}, 2, "--city must be a city id"],
  ])("item 31: --spend or the input with %s is refused and sends nothing", async (_case, argv, extra, code, message) => {
    const world = goaWorld();
    world.install();
    const h = harness();
    expect(await h.run(argv, extra)).toBe(code);
    expect([...h.out, ...h.err].join("\n")).toContain(message);
    expect(world.firecrawl).toEqual([]);
    expect(world.google).toEqual([]);
    expect(filesUnder(h.fixturesRoot)).toEqual({});
  });
});

describe("record mode: the session cap", () => {
  const spendFile = (h: Harness, credits: number): void => {
    writeFileSync(path.join(h.fixturesRoot, TREND_SPEND_NAME), JSON.stringify({ runs: [{ city: "goa", started_at: NOW.toISOString(), state: "settled", credits }] }));
  };

  it("item 32: the cap is 1,200 credits, each run keeps 23 Google calls, and the default cities are Bengaluru, Mumbai and Goa", () => {
    expect(SESSION_CREDIT_CAP).toBe(1_200);
    expect(RUN_GOOGLE_CALLS_MAX).toBe(23);
    expect(DEFAULT_CITIES).toEqual(["bengaluru", "mumbai", "goa"]);
  });

  it("item 32: the largest run keeps the limits of 240 credits and 23 Google calls", async () => {
    const world = largeWorld();
    world.install();
    const h = harness();
    expect(await h.run(["--city", "bengaluru", "--spend"])).toBe(0);
    expect(readTrendSpend(h.fixturesRoot)).toEqual([expect.objectContaining({ city: "bengaluru", state: "settled", credits: 240 })]);
    expect(world.google).toHaveLength(RUN_GOOGLE_CALLS_MAX);
  });

  it("item 32: a run that could pass the cap does not start", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    spendFile(h, 961);
    expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
    expect(h.err.join("\n")).toContain("could pass the cap");
    expect(world.firecrawl).toEqual([]);
  });

  it("item 32: with room for one run only, the second run does not start", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    spendFile(h, 900);
    expect(await h.run(["--city", "goa", "--city", "goa", "--spend"])).toBe(1);
    expect(h.questions[0]).toContain("Type 240");
    expect(h.out.join("\n")).toContain("CAP_REACHED before goa");
    expect(world.callsOf("instagram/hashtag-recent-posts")).toHaveLength(3);
    const runs = readTrendSpend(h.fixturesRoot) as { credits: number }[];
    expect(runs).toHaveLength(2);
    expect(runs.reduce((sum, run) => sum + run.credits, 0)).toBeGreaterThan(900);
  });

  it.each<[string, (h: Harness) => void]>([
    ["a spend file that does not parse", (h) => { writeFileSync(path.join(h.fixturesRoot, TREND_SPEND_NAME), "{"); }],
    ["a spend file with a bad run", (h) => { writeFileSync(path.join(h.fixturesRoot, TREND_SPEND_NAME), JSON.stringify({ runs: [{ city: "goa" }] })); }],
    ["a spend file with negative credits (item 40)", (h) => { spendFile(h, -100_000); }],
    ["a spend file with credits that are not whole (item 40)", (h) => { spendFile(h, 1.5); }],
    [
      "a spend file with an unknown state (item 40)",
      (h) => {
        writeFileSync(path.join(h.fixturesRoot, TREND_SPEND_NAME), JSON.stringify({ runs: [{ city: "goa", started_at: NOW.toISOString(), state: "paid", credits: 10 }] }));
      },
    ],
    ["a manifest with no spend file", (h) => { writeFileSync(path.join(h.fixturesRoot, TREND_MANIFEST_NAME), "{}\n"); }],
    [
      "a usage log line that cannot be read",
      (h) => {
        mkdirSync(path.join(h.rawRoot, "trends"), { recursive: true });
        writeFileSync(path.join(h.rawRoot, "trends", "usage-2026-12.jsonl"), "not json\n");
      },
    ],
  ])("item 32: %s refuses --spend", async (_case, break_) => {
    const world = goaWorld();
    world.install();
    const h = harness();
    break_(h);
    expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
    expect(h.err.join("\n")).toContain("is not known");
    expect(world.firecrawl).toEqual([]);
  });

  it("item 32: the spend so far is the higher of the committed total and the usage logs", async () => {
    goaWorld().install();
    const h = harness();
    await new BudgetGuard({ usage: new UsageLog(path.join(h.rawRoot, "trends")), now: () => NOW })
      .run({ provider: "anyapi", capability: "instagram/hashtag-recent-posts", charge: { backend: "firecrawl", credits: 500 } }, () => Promise.resolve({ value: 1 }))
      .catch(() => undefined);
    expect(await h.run(["--city", "goa"])).toBe(0);
    expect(h.out.join("\n")).toContain("Spent by earlier runs: 500 of 1200 credits.");
    expect(await h.run(["--city", "goa", "--spend"])).toBe(0);
    const runs = readTrendSpend(h.fixturesRoot) as { city: string; credits: number }[];
    expect(runs[0]).toMatchObject({ city: "earlier-runs-in-usage-logs", credits: 500 });
  });

  it.each<[string, Date, Date]>([
    ["in the same month", NOW, NOW],
    ["across a month change", new Date("2026-12-31T23:00:00Z"), new Date("2027-01-01T00:30:00Z")],
  ])("item 39: a session that waits at its prompt while another session runs reads the spend again and refuses, %s", async (_case, before, after) => {
    const world = goaWorld();
    world.install();
    const h = harness();
    spendFile(h, 960);
    const spendPath = path.join(h.fixturesRoot, TREND_SPEND_NAME);
    let clock = before;
    let reached = (): void => undefined;
    const atPrompt = new Promise<void>((resolve) => (reached = resolve));
    let confirm: (answer: string) => void = () => undefined;
    const confirmed = new Promise<string>((resolve) => (confirm = resolve));
    const waiting = h.run(["--city", "goa", "--spend"], {
      now: () => clock,
      ask: () => {
        reached();
        return confirmed;
      },
    });
    await atPrompt;
    // The other session runs to the end while the first one waits.
    expect(await h.run(["--city", "goa", "--spend"], { now: () => clock })).toBe(0);
    const sent = world.firecrawl.length;
    expect(sent).toBeGreaterThan(0);
    const spendAfter = readFileSync(spendPath, "utf8");
    clock = after;
    confirm("240");
    expect(await waiting).toBe(2);
    expect(h.err.join("\n")).toContain("the spend so far changed after the confirmation");
    expect(world.firecrawl).toHaveLength(sent);
    expect(readFileSync(spendPath, "utf8")).toBe(spendAfter);
  });

  it("item 41: writes the spend file to a temporary file and renames it, and appends manifest lines without rewriting the file", async () => {
    goaWorld().install();
    const h = harness();
    const spendPath = path.join(h.fixturesRoot, TREND_SPEND_NAME);
    const manifestPath = path.join(h.fixturesRoot, TREND_MANIFEST_NAME);
    vi.mocked(renameSync).mockClear();
    vi.mocked(appendFileSync).mockClear();
    vi.mocked(writeFileSync).mockClear();
    expect(await h.run(["--city", "goa", "--spend"])).toBe(0);
    // The started run and the settled run.
    expect(vi.mocked(renameSync).mock.calls).toEqual([
      [`${spendPath}.tmp`, spendPath],
      [`${spendPath}.tmp`, spendPath],
    ]);
    const written = vi.mocked(writeFileSync).mock.calls.map(([file]) => String(file));
    expect(written).not.toContain(spendPath);
    expect(written).not.toContain(manifestPath);
    const appended = vi.mocked(appendFileSync).mock.calls.filter(([file]) => file === manifestPath);
    expect(appended.length).toBeGreaterThan(1);
    expect(readFileSync(manifestPath, "utf8")).toBe(appended.map(([, line]) => String(line)).join(""));
    expect(existsSync(`${spendPath}.tmp`)).toBe(false);
  });

  it("a lock file of another run refuses --spend", async () => {
    goaWorld().install();
    const h = harness();
    mkdirSync(path.join(h.rawRoot, "trends"), { recursive: true });
    writeFileSync(path.join(h.rawRoot, "trends", "record.lock"), "");
    expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
    expect(h.err.join("\n")).toContain("another recording holds");
  });

  it("Ctrl-C before a run, and a refused key, stop the session", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    expect(await h.run(["--spend"], { interrupt: { requested: true, running: false } })).toBe(1);
    expect(h.out.join("\n")).toContain("INTERRUPTED");
    expect(world.firecrawl).toEqual([]);
    world.onFirecrawl = () => ({ statusCode: 401, data: "{}" });
    const again = harness();
    expect(await again.run(["--city", "goa", "--city", "goa", "--spend"])).toBe(1);
    expect(again.out.join("\n")).toContain("Stopped: AUTH_FAILED at goa.");
    expect(world.callsOf("instagram/hashtag-recent-posts")).toHaveLength(3);
  });

  it("an unexpected error prints no details", async () => {
    goaWorld().install();
    const h = harness();
    expect(
      await h.run(["--city", "goa", "--spend"], {
        checkIgnored: () => {
          throw new Error(KEYS.FIRECRAWL_API_KEY);
        },
      }),
    ).toBe(1);
    expect(h.err.join("\n")).toBe("Unexpected error (Error). No details are printed, because they can hold a key.");
  });
});

describe("record mode: what it writes", () => {
  it("item 33: runs the tool's run with every cache off and writes scrubbed recorded fixtures that replay, with manifest lines", async () => {
    const world = rawWorld();
    // Zephyr has a rising Maps trend and is found only by a name search (item 36).
    world.places = [{ ...ZEPHYR, inCategory: false, months: [10, 40] }, { ...QUARTZ, months: [10, 10] }];
    world.install();
    const h = harness();
    expect(await h.run(["--city", "goa", "--spend"])).toBe(0);
    const sent = world.firecrawl.length;
    // A second session sends every call again: no cache answers.
    world.reset();
    expect(await h.run(["--city", "goa", "--spend"])).toBe(0);
    expect(world.firecrawl).toHaveLength(sent);

    const files = filesUnder(h.fixturesRoot);
    const fixtures = Object.entries(files).filter(([file]) => file.startsWith("firecrawl/"));
    expect(fixtures).toHaveLength(2 * sent);
    const manifest = (files[TREND_MANIFEST_NAME] ?? "").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    for (const [file, text] of fixtures) {
      const fixture = fixtureSchema.parse(JSON.parse(text));
      expect(fixture.header.kind).toBe("recorded");
      expect(scrubFixtureReport(fixture).value).toEqual(fixture);
      expect(findSuspectTokens(fixture)).toEqual([]);
      expect(manifest).toContainEqual(expect.objectContaining({ file, city: "goa" }));
    }
    // Only the fields that the readers read, and masked texts.
    const social = fixtures.filter(([file]) => file.includes("anyapi")).map(([, text]) => text).join("\n");
    for (const value of ["zzowner", "like_count", "zzsession", "zzhint", "zzdropped", "zzadult", "zzauthor", "zzredditor", "zz_person", "zz@private", "43210", "Zzmapsaddress"]) {
      expect(social, value).not.toContain(value);
    }
    expect(social).toContain("[phone]");
    // The raw responses stay in the recordings folder.
    const raw = Object.entries(filesUnder(h.rawRoot)).filter(([file]) => file.includes("/raw/"));
    expect(raw.length).toBeGreaterThanOrEqual(sent);
    expect(raw.map(([, text]) => text).join("\n")).toContain("zzowner");

    // Replay in fixture mode: the same run, with the Google part replayed by stand-in names.
    installTestNetGuard();
    const env = { TIPSTER_FIXTURE_MODE: "1" };
    const guard = new BudgetGuard({ usage: new UsageLog(path.join(h.rawRoot, "replay")), now: () => NOW });
    const report = await runTrend(
      { city: goa(), window: { start: "2026-12-07", end: "2027-01-05" }, windowDays: 30, limit: 10, planId: "plan_replay" },
      {
        env,
        now: () => NOW,
        guard,
        budget: openTrendBudget(guard),
        cache: null,
        fixtures: createFixtureReplay(fixtures.map(([, text]) => JSON.parse(text) as unknown)),
        placeFixtures: standInPlaces(world),
      },
    );
    expect(report.errors).toEqual([]);
    // Equal posts rank Quartz first, so Zephyr is first only when its Maps rows paired by place id (item 36).
    expect(report.data?.places.map((place) => place.google_place_id)).toEqual([ZEPHYR.id, QUARTZ.id]);
    // The dates that the phone mask hides still come out of the recorded posts.
    expect(report.data?.events.map((event) => [event.dates, event.evidence_count])).toEqual([[["2026-12-12", "2026-12-15"], 3]]);
  });

  it("items 34 and 36: no written file holds the name, location, address, phone, website, rating, review count or hours of a Maps row, or the name that a name search sends", async () => {
    // As real Maps rows: Google's own name and location, with contact and rating fields.
    const world = rawWorld();
    const social = world.onFirecrawl;
    world.onFirecrawl = (call) => {
      if (call.capability !== "businesses/search") {
        return social(call);
      }
      const query = String(call.options.query);
      const rows = world.places.filter((place) => (call.options.limit === 20 ? place.inCategory !== false : query === `${place.google}, Goa`));
      return world.alexandria(call, {
        results: rows.map((place) => ({
          feature_id: world.featureId(place),
          place_id: place.id,
          name: place.google,
          ...GOOGLE_LOCATION,
          review_count: 424_242,
          rating: 4.77,
          address: "9 Zzmapsroad",
          phone: "Zzmapsphone",
          website: "https://zzmapssite.example/",
          opening_hours: ["Zzmapshours"],
          business_status: "operational",
        })),
      });
    };
    world.install();
    const h = harness();
    expect(await h.run(["--city", "goa", "--spend"])).toBe(0);
    const written = [...Object.values(filesUnder(h.fixturesRoot)), ...Object.values(filesUnder(h.rawRoot))];
    const all = written.join("\n");
    const location = [String(GOOGLE_LOCATION.latitude), String(GOOGLE_LOCATION.longitude)];
    for (const value of [ZEPHYR.google, QUARTZ.google, ...location, "424242", "4.77", "Zzmapsroad", "Zzmapsphone", "zzmapssite", "Zzmapshours"]) {
      expect(all, value).not.toContain(value);
    }
    // The name search ran with Google's name, and no file holds that query.
    expect(world.callsOf("businesses/search").map((call) => call.options.query)).toContain(`${ZEPHYR.google}, Goa`);
    expect(all).not.toContain(`${ZEPHYR.google}, Goa`);
    expect(all).toContain(`${ZEPHYR.id}, Goa`);
  });

  it("item 34: no written file holds a value of a Places response, the manifest has the place ids, and no key appears", async () => {
    const world = rawWorld();
    world.install();
    const h = harness();
    expect(await h.run(["--city", "goa", "--spend"])).toBe(0);
    expect(world.callsOf("businesses/search").some((call) => String(call.options.query).startsWith(ZEPHYR.google))).toBe(true);
    const written = [...Object.entries(filesUnder(h.fixturesRoot)), ...Object.entries(filesUnder(h.rawRoot))];
    const all = written.map(([file, text]) => `${file}\n${text}`).join("\n");
    const google = [ZEPHYR.google, QUARTZ.google, "987654", "Zzhours", String(GOOGLE_LOCATION.latitude), String(GOOGLE_LOCATION.longitude), "places.googleapis.com", "Example Data Provider"];
    for (const value of google) {
      expect(all, value).not.toContain(value);
    }
    for (const value of [KEYS.FIRECRAWL_API_KEY, KEYS.GOOGLE_PLACES_API_KEY]) {
      expect(all).not.toContain(value);
      expect([...h.out, ...h.err].join("\n")).not.toContain(value);
    }
    const manifest = (filesUnder(h.fixturesRoot)[TREND_MANIFEST_NAME] ?? "").trim().split("\n").map((line) => JSON.parse(line) as { place_ids?: string[] });
    expect(manifest.at(-1)?.place_ids).toEqual([QUARTZ.id, ZEPHYR.id]);
    const spend = filesUnder(h.fixturesRoot)[TREND_SPEND_NAME] ?? "";
    expect(scrubFixtureReport(JSON.parse(spend)).value).toEqual(JSON.parse(spend));
    expect(findSuspectTokens(JSON.parse(spend))).toEqual([]);
  });

  it("item 36: a Maps row keeps its place id as its name and the city box centre as its location, and a row with no Google place id is left out", () => {
    const category = { provider: "firecrawl-maps", capability: "businesses/search", options: { query: "cafes in Goa", limit: 20 } };
    const row = { feature_id: "0x1:0x1", place_id: ZEPHYR.id, name: ZEPHYR.google, ...GOOGLE_LOCATION, review_count: 5, business_status: "operational" };
    const rows = [row, { ...row, feature_id: "0x1:0x2", place_id: undefined, name: "Zznoid Rooms" }, { ...row, feature_id: "0x1:0x3", place_id: "not a place id!", name: "Zzbadid Rooms" }];
    const answer = exchange({ alexandria: category }, 200, { success: true, data: { alexandria: [{ success: true, data: { results: rows } }] } });
    const kept = fixtureExchange(answer, category, goa(), undefined)?.bodyText ?? "";
    const { latitude, longitude } = searchArea(goa().bbox);
    expect(JSON.parse(kept)).toEqual({
      success: true,
      data: { alexandria: [{ success: true, data: { results: [{ feature_id: "0x1:0x1", place_id: ZEPHYR.id, name: ZEPHYR.id, latitude, longitude, review_count: null, business_status: "operational" }] } }] },
    });
    expect(rawExchange(answer, category, goa(), undefined).bodyText).toBe(kept);
  });

  it("keeps an error answer as its status and code only, and drops what it cannot read", () => {
    const name = { provider: "firecrawl-maps", capability: "businesses/search", options: { query: "Zz Google Name, Goa", limit: 5 } };
    const failed = exchange({ alexandria: name }, 200, { success: true, data: { alexandria: [{ success: false, code: "not_found", error: "Zz Google Name" }] } });
    const kept = fixtureExchange(failed, name, goa(), "ChIJ_x, Goa");
    expect(kept?.bodyText).toBe('{"success":true,"data":{"alexandria":[{"success":false,"code":"not_found"}]}}');
    expect(`${kept?.requestBody ?? ""}${kept?.bodyText ?? ""}`).not.toContain("Zz Google");
    expect(fixtureExchange(exchange({ alexandria: name }, 500, { error: "Zz Google Name" }), name, goa(), "ChIJ_x, Goa")?.bodyText).toContain('"success":false');
    // A name search whose place is not known keeps no body at all.
    expect(fixtureExchange(failed, name, goa(), undefined)).toBeUndefined();
    expect(rawExchange(failed, name, goa(), undefined)).toMatchObject({ requestBody: null, bodyText: "" });
    expect(rawExchange(failed, name, goa(), "ChIJ_x, Goa").bodyText).not.toContain("Zz Google");
    // A Maps response that cannot be read keeps no raw body.
    const category = { provider: "firecrawl-maps", capability: "businesses/search", options: { query: "cafes in Goa", limit: 20 } };
    const drift = exchange({ alexandria: category }, 200, { success: true, data: { alexandria: [{ success: true, data: { places: "Zz address" } }] } });
    expect(rawExchange(drift, category, goa(), undefined)).toMatchObject({ requestBody: drift.requestBody, bodyText: "" });
    const social = { provider: "anyapi", capability: "instagram/location-posts", options: { locationId: "1" } };
    const answer = (data: unknown) => exchange({ alexandria: social }, 200, { success: true, data: { alexandria: [{ success: true, data, creditsCost: 5 }] } });
    expect(fixtureExchange(answer({ output: { data: "text" } }), social, goa(), undefined)).toBeUndefined();
    expect(fixtureExchange(answer({ output: { data: null, found: false } }), social, goa(), undefined)?.bodyText).toContain('"data":null');
    const rows = [{ pk: 12345, location: { id: "7" } }, "not a row"];
    expect(fixtureExchange(answer({ output: { data: rows } }), social, goa(), undefined)?.bodyText).toContain('"location":{"id":"7"}');
    const trend = { provider: "firecrawl-maps", capability: "businesses/rating_trend", options: { feature_id: "0x1:0x1" } };
    expect(fixtureExchange(answer("text"), trend, goa(), undefined)).toBeUndefined();
  });
});

// TIP-319 item 5: the recorder reads the Google day from the plugin data folder, shows it, refuses a run
// that could pass the cap, and writes its Google calls to that usage log too.
describe("record mode: the Google daily cap", () => {
  // NOW is 2026-12-07T10:00Z: 02:00 in Los Angeles, the Google day 2026-12-07, which began at 08:00 UTC.
  const TODAY = "2026-12-07T09:00:00.000Z";

  /** The default plugin data folder under the temporary root of the harness (home is the root). */
  const defaultDataDir = (h: Harness): string => path.join(path.dirname(h.rawRoot), ".claude", "plugins", "data", "tipster-tipster");

  /** Writes `search` Text Search lines and `details` Place Details lines of today into `dir`. */
  function usedToday(dir: string, search: number, details: number): void {
    mkdirSync(dir, { recursive: true });
    const line = (kind: "search" | "details"): string =>
      JSON.stringify({
        v: 1,
        ts: TODAY,
        backend: "google_places",
        provider: "places",
        capability: kind === "search" ? "text_search" : "place_details",
        outcome: "OK",
        sent: true,
        attempts: 1,
        cache_hit: false,
        credits: 0,
        searches: 0,
        google_sku: kind === "search" ? "text_search_pro" : "place_details_enterprise",
        google_calls: 1,
        duration_ms: 1,
      });
    const lines = [...Array.from({ length: search }, () => line("search")), ...Array.from({ length: details }, () => line("details"))];
    writeFileSync(path.join(dir, "usage-2026-12.jsonl"), `${lines.join("\n")}\n`);
  }

  it("shows Google today per class from the default plugin data folder, and the Google worst case per class, in a dry run", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    usedToday(defaultDataDir(h), 4, 3);
    expect(await h.run(["--city", "goa"])).toBe(0);
    const text = h.out.join("\n");
    expect(text).toContain("Google today: search 4 of 30, details 3 of 30 (Pacific day 2026-12-07, resets 2026-12-08 13:30 IST).");
    expect(text).toContain("Google worst case of this session: 13 search and 10 details requests, for 1 of 1 runs.");
    expect(world.google).toEqual([]);
    // A dry run writes nothing, not even the data folder.
    expect(existsSync(h.rawRoot)).toBe(false);
  });

  it("reads TIPSTER_DATA_DIR when it is set, and the default plugin folders too (round 3, ruling 12)", async () => {
    goaWorld().install();
    const h = harness();
    const dir = path.join(path.dirname(h.rawRoot), "named-data");
    usedToday(dir, 7, 1);
    usedToday(defaultDataDir(h), 20, 20);
    expect(await h.run(["--city", "goa"], { env: { ...KEYS, TIPSTER_DATA_DIR: dir } })).toBe(0);
    expect(h.out.join("\n")).toContain("Google today: search 27 of 30, details 21 of 30");
  });

  it("takes the cap from TIPSTER_GOOGLE_DAILY_CAP as the plugin setting does", async () => {
    goaWorld().install();
    const h = harness();
    expect(await h.run(["--city", "goa"], { env: { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: "15" } })).toBe(0);
    expect(h.out.join("\n")).toContain("Google today: search 0 of 15, details 0 of 15");
  });

  it("fits two cities in one Google day at a cap of 30 and not three: the default session gets 2 of 3 runs", async () => {
    goaWorld().install();
    const h = harness();
    expect(await h.run([])).toBe(0);
    expect(h.out.join("\n")).toContain("Worst case of this session: 480 Firecrawl credits and 46 Google calls, for 2 of 3 runs.");
  });

  it("refuses --spend when one more run could pass the cap of a class, names the day and the counts, and sends nothing", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    usedToday(defaultDataDir(h), 18, 0);
    expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
    const error = h.err.join("\n");
    expect(error).toContain("Refused");
    expect(error).toContain("Google daily cap");
    expect(error).toContain("search 18 of 30");
    expect(error).toContain("2026-12-07");
    expect(h.questions).toEqual([]);
    expect(world.firecrawl).toEqual([]);
    expect(world.google).toEqual([]);
    expect(existsSync(h.rawRoot)).toBe(false);
  });

  it("refuses --spend for a Place Details class that has no room, although Text Search has", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    usedToday(defaultDataDir(h), 0, 25);
    expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
    expect(h.err.join("\n")).toContain("details 25 of 30");
    expect(world.firecrawl).toEqual([]);
  });

  it("does not start a spending run when the data folder cannot be read, and says so in a dry run too", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    const broken = { readFile: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })), mkdir: () => Promise.resolve(undefined), chmod: () => Promise.resolve(), appendFile: () => Promise.resolve() };
    expect(await h.run(["--city", "goa"], { usageFs: broken })).toBe(0);
    expect(h.out.join("\n")).toContain("could not be read");
    expect(await h.run(["--city", "goa", "--spend"], { usageFs: broken })).toBe(2);
    expect(h.err.join("\n")).toContain("could not be read");
    expect(JSON.stringify([h.out, h.err])).not.toContain("EACCES");
    expect(world.firecrawl).toEqual([]);
    // The same for a TIPSTER_DATA_DIR that is not an absolute path.
    expect(await h.run(["--city", "goa", "--spend"], { env: { ...KEYS, TIPSTER_DATA_DIR: "relative-folder" } })).toBe(2);
    expect(world.firecrawl).toEqual([]);
  });

  it("writes every Google call of the run to the usage log of the plugin data folder, and a later dry run counts them", async () => {
    const world = largeWorld();
    world.install();
    const h = harness();
    expect(await h.run(["--city", "bengaluru", "--spend"])).toBe(0);
    expect(world.google).toHaveLength(RUN_GOOGLE_CALLS_MAX);
    const log = readFileSync(path.join(defaultDataDir(h), "usage-2026-12.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { backend: string; capability: string; sent: boolean; google_calls: number });
    expect(log.every((line) => line.backend === "google_places" && line.sent)).toBe(true);
    expect(log.filter((line) => line.capability === "text_search")).toHaveLength(13);
    expect(log.filter((line) => line.capability === "place_details")).toHaveLength(10);
    // The recorder log keeps its own copy and its Firecrawl lines.
    expect(readFileSync(path.join(h.rawRoot, "trends", "usage-2026-12.jsonl"), "utf8")).toContain('"backend":"firecrawl"');
    expect(await h.run(["--city", "bengaluru"])).toBe(0);
    const out = h.out.join("\n");
    expect(out).toContain("Google today: search 13 of 30, details 10 of 30");
    expect(out).toContain("for 1 of 1 runs");
  });

  it("stops before a run that could pass the cap, after an earlier run of the session", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    // A cap of 13 fits one run of 13 Text Search requests. The second run does not start.
    expect(await h.run(["--city", "goa", "--city", "goa", "--spend"], { env: { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: "13" } })).toBe(1);
    expect(h.questions[0]).toContain("Type 240");
    expect(h.out.join("\n")).toContain("Stopped: GOOGLE_DAILY_CAP before goa.");
    expect(world.callsOf("instagram/hashtag-recent-posts")).toHaveLength(3);
  });

  it("stops before a run when the data folder cannot be read any more, and sends nothing", async () => {
    const world = goaWorld();
    world.install();
    const h = harness();
    let reads = 0;
    const missing = Object.assign(new Error("missing"), { code: "ENOENT" });
    const flaky = {
      // The reads before the run find no file. The read before the first run fails.
      readFile: () => (++reads <= 2 ? Promise.reject(missing) : Promise.reject(new Error("EACCES"))),
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.resolve(),
    };
    expect(await h.run(["--city", "goa", "--spend"], { usageFs: flaky })).toBe(1);
    expect(h.out.join("\n")).toContain("Stopped: GOOGLE_COUNT_UNKNOWN before goa.");
    expect(world.firecrawl).toEqual([]);
  });
});

// TIP-319 round 2: every tipster-* data folder (ruling 5), the cap from the terminal (ruling 6), a request always
// leaves a line (ruling 7), and the checks that the review asked for (ruling 9).
describe("record mode: the Google daily cap, round 2", () => {
  const TODAY = "2026-12-07T09:00:00.000Z";
  const dataRoot = (h: Harness): string => path.join(path.dirname(h.rawRoot), ".claude", "plugins", "data");

  function writeUsed(dir: string, search: number, details = 0): void {
    mkdirSync(dir, { recursive: true });
    const line = (capability: string, sku: string): string =>
      JSON.stringify({ v: 1, ts: TODAY, backend: "google_places", provider: "places", capability, outcome: "OK", sent: true, attempts: 1, cache_hit: false, credits: 0, searches: 0, google_sku: sku, google_calls: 1, duration_ms: 1 });
    const lines = [...Array.from({ length: search }, () => line("text_search", "text_search_pro")), ...Array.from({ length: details }, () => line("place_details", "place_details_enterprise"))];
    writeFileSync(path.join(dir, "usage-2026-12.jsonl"), `${lines.join("\n")}\n`);
  }

  /** Every key must be absent from everything that the recorder printed and every file under the harness root. */
  function expectNoKey(h: Harness): void {
    const files = Object.values(filesUnder(path.dirname(h.rawRoot)));
    const everything = JSON.stringify([h.out, h.err, h.questions, files]);
    for (const key of [KEYS.FIRECRAWL_API_KEY, KEYS.GOOGLE_PLACES_API_KEY]) {
      expect(everything).not.toContain(key);
    }
  }

  describe("the cap from the terminal (ruling 6)", () => {
    it("says that the cap is not set in a dry run, and refuses --spend before the confirmation", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      const env = { FIRECRAWL_API_KEY: KEYS.FIRECRAWL_API_KEY, GOOGLE_PLACES_API_KEY: KEYS.GOOGLE_PLACES_API_KEY };
      expect(await h.run(["--city", "goa"], { env })).toBe(0);
      expect(h.out.join("\n")).toContain("Google daily cap: not set: --spend needs TIPSTER_GOOGLE_DAILY_CAP");
      expect(await h.run(["--city", "goa", "--spend"], { env })).toBe(2);
      expect(h.err.join("\n")).toContain("Refused: --spend needs TIPSTER_GOOGLE_DAILY_CAP");
      expect(h.err.join("\n")).toContain("the same number as the plugin setting");
      expect(h.questions).toEqual([]);
      expect(world.firecrawl).toEqual([]);
      expect(world.google).toEqual([]);
      expectNoKey(h);
    });

    it.each([["0"], ["-1"], ["abc"], ["1.5"], [" 15 "], ["1e3"], ["100001"]])("prints a line for the value %j and refuses --spend", async (value) => {
      const world = goaWorld();
      world.install();
      const h = harness();
      const env = { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: value };
      expect(await h.run(["--city", "goa"], { env })).toBe(0);
      expect(h.out.join("\n")).toContain("Google daily cap: TIPSTER_GOOGLE_DAILY_CAP is not a whole number from 1 to 100000: --spend needs a valid one.");
      expect(await h.run(["--city", "goa", "--spend"], { env })).toBe(2);
      expect(h.err.join("\n")).toContain("It is not a whole number from 1 to 100000");
      expect(h.questions).toEqual([]);
      expect(world.firecrawl).toEqual([]);
      expectNoKey(h);
    });

    it("names the source of a valid cap in the dry run", async () => {
      goaWorld().install();
      const h = harness();
      expect(await h.run(["--city", "goa"], { env: { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: "15" } })).toBe(0);
      expect(h.out.join("\n")).toContain("Google daily cap: 15 (from the terminal variable TIPSTER_GOOGLE_DAILY_CAP).");
    });

    it("uses the cap of the terminal in the guard of the run: a run past 30 completes at a cap of 100", async () => {
      const world = largeWorld();
      world.install();
      const h = harness();
      // 20 Text Search requests are used. The run needs 13 more: 33 in all. A guard at the default 30 would refuse the 11th.
      writeUsed(path.join(dataRoot(h), "tipster-tipster"), 20);
      expect(await h.run(["--city", "bengaluru", "--spend"], { env: { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: "100" } })).toBe(0);
      expect(world.google).toHaveLength(RUN_GOOGLE_CALLS_MAX);
      expectNoKey(h);
    });
  });

  describe("every tipster-* data folder (ruling 5, red team R1)", () => {
    it("counts the Google lines of a --plugin-dir session (tipster-inline), names both folders, and refuses --spend at a full day", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      writeUsed(path.join(dataRoot(h), "tipster-inline"), 30);
      expect(await h.run(["--city", "goa"])).toBe(0);
      const text = h.out.join("\n");
      expect(text).toContain("Google data folders read: tipster-tipster, tipster-inline.");
      expect(text).toContain("Google today: search 30 of 30, details 0 of 30");
      expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
      expect(h.err.join("\n")).toContain("could pass the Google daily cap");
      expect(world.firecrawl).toEqual([]);
      expect(world.google).toEqual([]);
      expectNoKey(h);
    });

    it("adds the lines of both folders: 10 and 19 used leave room for no run", async () => {
      goaWorld().install();
      const h = harness();
      writeUsed(path.join(dataRoot(h), "tipster-tipster"), 10);
      writeUsed(path.join(dataRoot(h), "tipster-inline"), 10);
      expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
      expect(h.err.join("\n")).toContain("search 20 of 30");
    });

    it("does not count 0 for a data folder that does not exist: the dry run says so and --spend is refused", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      rmSync(path.join(dataRoot(h), "tipster-tipster"), { recursive: true });
      expect(await h.run(["--city", "goa"])).toBe(0);
      expect(h.out.join("\n")).toContain("could not be read");
      expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
      expect(h.err.join("\n")).toContain("could not be read");
      // A TIPSTER_DATA_DIR with a typing error: the same.
      const typo = path.join(path.dirname(h.rawRoot), "does-not-exist");
      expect(await h.run(["--city", "goa", "--spend"], { env: { ...KEYS, TIPSTER_DATA_DIR: typo } })).toBe(2);
      expect(JSON.stringify([h.out, h.err])).not.toContain("does-not-exist");
      expect(world.firecrawl).toEqual([]);
    });

    it("refuses --spend when another data folder is not a folder", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      writeFileSync(path.join(dataRoot(h), "tipster-inline"), "x");
      expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
      expect(world.firecrawl).toEqual([]);
    });
  });

  describe("a sent request always leaves a line (ruling 7, red team R3)", () => {
    it("writes the recorder's own line when the plugin log cannot be written, shows USAGE_LOG_WRITE_FAILED, stops the run and exits 1", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      const denied = {
        readFile: (file: string, encoding: "utf8") => fsPromises.readFile(file, encoding),
        mkdir: () => Promise.resolve(undefined),
        chmod: () => Promise.resolve(),
        appendFile: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })),
      };
      expect(await h.run(["--city", "goa", "--city", "goa", "--spend"], { usageFs: denied })).toBe(1);
      expect(h.out.join("\n")).toContain("Stopped: USAGE_LOG_WRITE_FAILED at goa.");
      // The second run did not start.
      expect(world.callsOf("instagram/hashtag-recent-posts")).toHaveLength(3);
      const own = readFileSync(path.join(h.rawRoot, "trends", "usage-2026-12.jsonl"), "utf8");
      expect(own).toContain('"backend":"google_places"');
      expect(JSON.stringify(h.out)).not.toContain("EACCES");
      expectNoKey(h);
    });
  });

  describe("a custom data folder and a stray entry (round 3, rulings 12 and 13)", () => {
    it("also reads the default plugin data root when TIPSTER_DATA_DIR names another folder: a full tipster-tipster refuses the run (red team R5)", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      writeUsed(path.join(dataRoot(h), "tipster-tipster"), 30);
      const custom = path.join(path.dirname(h.rawRoot), "custom");
      mkdirSync(custom);
      const env = { ...KEYS, TIPSTER_DATA_DIR: custom };
      expect(await h.run(["--city", "goa"], { env })).toBe(0);
      expect(h.out.join("\n")).toContain("Google data folders read: custom, tipster-tipster.");
      expect(h.out.join("\n")).toContain("Google today: search 30 of 30");
      expect(await h.run(["--city", "goa", "--spend"], { env })).toBe(2);
      expect(h.err.join("\n")).toContain("could pass the Google daily cap");
      expect(world.firecrawl).toEqual([]);
      expect(world.google).toEqual([]);
      expectNoKey(h);
    });

    it("counts a real folder once when TIPSTER_DATA_DIR names the default folder", async () => {
      goaWorld().install();
      const h = harness();
      writeUsed(path.join(dataRoot(h), "tipster-tipster"), 7);
      expect(await h.run(["--city", "goa"], { env: { ...KEYS, TIPSTER_DATA_DIR: path.join(dataRoot(h), "tipster-tipster") } })).toBe(0);
      expect(h.out.join("\n")).toContain("Google today: search 7 of 30");
      expect(h.out.join("\n")).toContain("Google data folders read: tipster-tipster.");
    });

    it("names the stray entry that stops the count, with no path (red team R6)", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      writeFileSync(path.join(dataRoot(h), "tipster-notes.txt"), "x");
      expect(await h.run(["--city", "goa"])).toBe(0);
      expect(h.out.join("\n")).toContain('The entry "tipster-notes.txt" in the plugin data folder is not a folder. Remove or move it.');
      expect(await h.run(["--city", "goa", "--spend"])).toBe(2);
      expect(h.err.join("\n")).toContain('"tipster-notes.txt"');
      expect(JSON.stringify([h.out, h.err])).not.toContain(path.dirname(h.rawRoot));
      expect(world.firecrawl).toEqual([]);
    });
  });

  describe("the checks that the review asked for (ruling 9)", () => {
    it("ends with a clean refusal, not an unexpected error, when the data folder disappears while the user types the confirmation (review N7)", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      const ask = (question: string): Promise<string> => {
        h.questions.push(question);
        rmSync(path.join(dataRoot(h), "tipster-tipster"), { recursive: true });
        return Promise.resolve(/Type (\d+) to start/u.exec(question)?.[1] ?? "");
      };
      expect(await h.run(["--city", "goa", "--spend"], { ask })).toBe(2);
      expect(h.err.join("\n")).toContain("changed after the confirmation");
      expect(h.err.join("\n")).not.toContain("Unexpected error");
      expect(world.firecrawl).toEqual([]);
    });

    it("refuses when the count rises while the user types the confirmation", async () => {
      const world = goaWorld();
      world.install();
      const h = harness();
      const ask = (question: string): Promise<string> => {
        h.questions.push(question);
        // Another session uses 25 Text Search requests of the day while the user types.
        writeUsed(path.join(dataRoot(h), "tipster-inline"), 25);
        return Promise.resolve(/Type (\d+) to start/u.exec(question)?.[1] ?? "");
      };
      expect(await h.run(["--city", "goa", "--spend"], { ask })).toBe(2);
      expect(h.err.join("\n")).toContain("changed after the confirmation");
      expect(world.firecrawl).toEqual([]);
      expect(world.google).toEqual([]);
      expectNoKey(h);
    });
  });
});
