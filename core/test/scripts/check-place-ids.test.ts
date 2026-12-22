// TIP-318: the place-ID check tool. Offline: the tool runs against the test MockAgent with fictional
// keys, temporary folders and invented place ids. No test sends a request to a provider.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CAPS, capProblem, compare, CREDIT_CAP, DEFAULT_CITY, GOOGLE_CALL_CAP, guardLimits, runPlaceIdCheck, type PlaceIdCheckOptions } from "../../scripts/check-place-ids.js";
import { BudgetGuard } from "../../src/net/budget/guard.js";
import { UsageLog } from "../../src/net/budget/usage-log.js";
import { placesSku } from "../../src/net/clients/google-places.js";
import { mapsCredits, MAPS_CAPABILITIES, searchArea } from "../../src/providers/firecrawl/firecrawl-maps.js";
import { cityById } from "../../src/regions/index.js";
import { replySequence, TEST_KEYS, type Captured } from "../net/support.js";
import { at, requestBody, wrapped } from "../providers/firecrawl/stay-support.js";
import { installTestNetGuard } from "../support/net.js";

const CORE_DIR = fileURLToPath(new URL("../..", import.meta.url));
const FIRECRAWL = "https://api.firecrawl.dev";
const GOOGLE = "https://places.googleapis.com";
const NOW = new Date("2026-12-15T10:00:00.000Z");

// Distinct strings, so a search of every output and file finds a leak of the name or the place.
const GIVEN_NAME = "Zzquillon Tavern";
const MAPS_NAME = "Zzmapsname Grill";
const MAPS_LAT = 19.0176147;
const MAPS_LON = 72.8470123;

// TIP-319 round 2: a spending run needs the cap from the terminal. The tests give 30, a maintainer's number.
const KEYS = { FIRECRAWL_API_KEY: TEST_KEYS.FIRECRAWL_API_KEY, GOOGLE_PLACES_API_KEY: TEST_KEYS.GOOGLE_PLACES_API_KEY, TIPSTER_GOOGLE_DAILY_CAP: "30" };
const folders: string[] = [];

beforeEach(() => {
  // A new network guard for each test, so no interceptor of an earlier test can answer.
  installTestNetGuard();
});

afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

interface Harness {
  readonly root: string;
  readonly rawRoot: string;
  readonly out: string[];
  readonly err: string[];
  readonly questions: string[];
  run(argv: readonly string[], extra?: Partial<PlaceIdCheckOptions> & { answer?: string; interactive?: boolean }): Promise<number>;
  /** The text of every file under the temporary root. */
  files(): string[];
  /** Everything that the tool showed or wrote. */
  everything(): string;
}

function harness(): Harness {
  const root = mkdtempSync(path.join(tmpdir(), "tipster-check-place-ids-"));
  folders.push(root);
  // The default plugin data folder exists, as on a PC that has run the plugin (TIP-319 round 2: a missing folder is not counted as 0).
  mkdirSync(path.join(root, ".claude", "plugins", "data", "tipster-tipster"), { recursive: true });
  const rawRoot = path.join(root, "recordings");
  const out: string[] = [];
  const err: string[] = [];
  const questions: string[] = [];
  const files = (): string[] => {
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of existsSync(dir) ? readdirSync(dir) : []) {
        const file = path.join(dir, name);
        if (statSync(file).isDirectory()) {
          walk(file);
        } else {
          found.push(readFileSync(file, "utf8"));
        }
      }
    };
    walk(root);
    return found;
  };
  return {
    root,
    rawRoot,
    out,
    err,
    questions,
    files,
    everything: () => [...out, ...err, ...questions, ...files()].join("\n"),
    run: (argv, extra = {}) =>
      runPlaceIdCheck({
        argv,
        env: KEYS,
        // The default plugin data folder is under the temporary root: no test reads the real folder of the user (TIP-319).
        home: root,
        coreDir: root,
        rawRoot,
        now: () => NOW,
        http: { sleep: () => Promise.resolve(), timeoutMs: 2_000, retryDelaysMs: [1, 1] },
        checkIgnored: () => true,
        io: {
          out: (text) => out.push(text),
          err: (text) => err.push(text),
          interactive: extra.interactive ?? true,
          ask: (question) => {
            questions.push(question);
            return Promise.resolve(extra.answer ?? (/Type (\d+) to start/u.exec(question)?.[1] ?? ""));
          },
        },
        ...extra,
      }),
  };
}

/** One Maps search row. The name and the coordinates are inside the Mumbai box. */
function mapsRow(index: number, placeId: string | null): Record<string, unknown> {
  return {
    feature_id: `0xa${String(index)}:0xb${String(index)}`,
    place_id: placeId,
    name: MAPS_NAME,
    latitude: MAPS_LAT,
    longitude: MAPS_LON,
    review_count: 120,
    business_status: "operational",
  };
}

/** Replies to the Firecrawl call with `rows`, and to the Google call with `ids`. Returns both request lists. */
function reply(rows: readonly unknown[], ids: readonly string[], extra: Record<string, unknown> = {}): { maps: Captured[]; google: Captured[] } {
  return {
    maps: replySequence(FIRECRAWL, [[200, wrapped({ results: rows }, extra)]]),
    google: replySequence(GOOGLE, [[200, { places: ids.map((id) => ({ id })) }]]),
  };
}

const outText = (h: Harness): string => h.out.join("\n");
const resultFiles = (h: Harness): string[] => (existsSync(path.join(h.rawRoot, "place-ids")) ? readdirSync(path.join(h.rawRoot, "place-ids")).filter((name) => name.startsWith("result-")) : []);

describe("dry run (item 1)", () => {
  it("prints the two planned calls and the worst case, and sends and writes nothing", async () => {
    const h = harness();
    const seen = reply([], []);
    expect(await h.run(["--name", GIVEN_NAME])).toBe(0);
    const text = outText(h);
    expect(text).toMatch(/1\. google text_search, field mask places\.id \(IDs only\)/u);
    expect(text).toMatch(/2\. firecrawl firecrawl-maps businesses\/search, name search with the city box: 10 credits, only when call 1 gave an id/u);
    expect(text).toMatch(/Worst case: 10 Firecrawl credits and 1 Google call, or 0 credits when Google fails first\./u);
    expect(text).toMatch(/Dry run: nothing was sent and nothing was written\. To run, add --spend\./u);
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
    expect(h.questions).toEqual([]);
    expect(existsSync(h.rawRoot)).toBe(false);
  });

  it("uses Mumbai and a default place when no flag is given, and keys the place by a short hash", async () => {
    const h = harness();
    expect(DEFAULT_CITY).toBe("mumbai");
    expect(await h.run([])).toBe(0);
    expect(outText(h)).toMatch(/City: mumbai\. Place key: [0-9a-f]{8} \(the name is not shown\)\./u);
    const other = harness();
    await other.run(["--name", "Another Place"]);
    const key = (text: string): string | undefined => /Place key: ([0-9a-f]{8})/u.exec(text)?.[1];
    expect(key(outText(other))).not.toBe(key(outText(h)));
  });

  it("prints the usage for --help and refuses an unknown option, a bad city and an empty name", async () => {
    const help = harness();
    expect(await help.run(["--help"])).toBe(0);
    expect(outText(help)).toMatch(/Usage: npm run check-place-ids/u);
    for (const argv of [["--bogus"], ["--city", "atlantis"], ["--city"], ["--name", "   "], ["--name"]]) {
      const h = harness();
      expect(await h.run(argv)).toBe(2);
      expect(h.err.join("\n")).toMatch(/Usage: npm run check-place-ids/u);
    }
  });
});

describe("refusals (item 2)", () => {
  async function refused(extra: Partial<PlaceIdCheckOptions> & { answer?: string; interactive?: boolean }, pattern: RegExp, status = 2, argv: readonly string[] = ["--spend", "--name", GIVEN_NAME]): Promise<Harness> {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    expect(await h.run(argv, extra)).toBe(status);
    expect(`${h.err.join("\n")}\n${outText(h)}`).toMatch(pattern);
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
    expect(existsSync(h.rawRoot)).toBe(false);
    return h;
  }

  it('refuses every mode under NODE_ENV "test"', async () => {
    await refused({ env: { ...KEYS, NODE_ENV: "test" } }, /NODE_ENV is "test"/u);
    await refused({ env: { ...KEYS, NODE_ENV: "test" } }, /NODE_ENV is "test"/u, 2, []);
    await refused({ env: { ...KEYS, NODE_ENV: "test" } }, /NODE_ENV is "test"/u, 2, ["--help"]);
  });

  it("refuses --spend without a terminal, and asks nothing", async () => {
    const h = await refused({ interactive: false }, /needs an interactive terminal/u);
    expect(h.questions).toEqual([]);
  });

  it("refuses --spend when either key is missing or blank", async () => {
    await refused({ env: { GOOGLE_PLACES_API_KEY: KEYS.GOOGLE_PLACES_API_KEY } }, /needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY/u);
    await refused({ env: { FIRECRAWL_API_KEY: KEYS.FIRECRAWL_API_KEY, GOOGLE_PLACES_API_KEY: "  " } }, /needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY/u);
    await refused({ env: {} }, /needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY/u);
  });

  it("refuses --spend when git does not ignore the recordings folder", async () => {
    await refused({ checkIgnored: () => false }, /git does not ignore the recordings folder/u);
  });

  it("stops at a wrong or empty typed confirmation, and sends nothing", async () => {
    for (const answer of ["", "11", "yes"]) {
      const h = await refused({ answer }, /Stopped at the confirmation\. Nothing was sent\./u, 1);
      expect(h.questions).toHaveLength(1);
    }
  });

  it("accepts the typed figure with spaces around it", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    expect(await h.run(["--spend"], { answer: " 10 " })).toBe(0);
  });

  it("asks for the worst-case cost of both calls", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    await h.run(["--spend"]);
    expect(h.questions).toEqual(["This run can spend up to 10 Firecrawl credits and 1 Google call (IDs only). Type 10 to start. Any other answer stops: "]);
  });
});

describe("the two calls (item 3)", () => {
  it("sends one Maps name search with the city box and one Google Text Search with the IDs-only mask", async () => {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    expect(await h.run(["--spend", "--name", GIVEN_NAME])).toBe(0);
    const city = cityById("mumbai");
    if (city === undefined) {
      throw new Error("No Mumbai city.");
    }
    const area = searchArea(city.bbox);

    expect(seen.maps).toHaveLength(1);
    const call = (requestBody(at(seen.maps, 0)) as { alexandria: { provider: string; capability: string; options: Record<string, unknown> } }).alexandria;
    expect([call.provider, call.capability]).toEqual(["firecrawl-maps", MAPS_CAPABILITIES.search]);
    expect(call.options).toMatchObject({ query: `${GIVEN_NAME}, Mumbai`, country: "in", limit: 5, latitude: area.latitude, longitude: area.longitude, radius_km: area.radius_km });

    expect(seen.google).toHaveLength(1);
    const google = at(seen.google, 0);
    expect(google.path).toBe("/v1/places:searchText");
    expect(google.headers["x-goog-fieldmask"]).toBe("places.id");
    const body = requestBody(google) as Record<string, unknown>;
    // Both calls send the same text query.
    expect(body.textQuery).toBe(call.options.query);
    expect(body.pageSize).toBe(5);
    expect(body).not.toHaveProperty("maxResultCount");
    expect(body.locationBias).toEqual({ circle: { center: { latitude: area.latitude, longitude: area.longitude }, radius: Math.min(50_000, area.radius_km * 1_000) } });
    expect(body).not.toHaveProperty("locationRestriction");
  });

  it("bills the IDs-only SKU and counts 10 credits for the Maps call", () => {
    expect(placesSku({ operation: "text_search", textQuery: "x", fieldMask: ["places.id"] })).toBe("text_search_essentials_ids");
    expect(mapsCredits(MAPS_CAPABILITIES.search)).toBe(10);
  });

  it("sends both keys only in the request headers of their own provider", async () => {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    await h.run(["--spend"]);
    expect(at(seen.maps, 0).headers.authorization).toBe(`Bearer ${KEYS.FIRECRAWL_API_KEY}`);
    expect(at(seen.google, 0).headers["x-goog-api-key"]).toBe(KEYS.GOOGLE_PLACES_API_KEY);
    expect(at(seen.maps, 0).body).not.toContain(KEYS.GOOGLE_PLACES_API_KEY);
    expect(at(seen.google, 0).body).not.toContain(KEYS.FIRECRAWL_API_KEY);
  });
});

describe("the comparison (item 4)", () => {
  const cases: readonly { readonly title: string; readonly rows: readonly unknown[]; readonly ids: readonly string[]; readonly answer: string; readonly lines: readonly RegExp[] }[] = [
    {
      title: "same ids when a Maps place_id is among the Google ids",
      rows: [mapsRow(1, "ChIJ_aaa"), mapsRow(2, "ChIJ_bbb")],
      ids: ["ChIJ_bbb", "ChIJ_ccc"],
      answer: "same ids",
      lines: [/Maps row 1: place_id ChIJ_aaa, equal: false/u, /Maps row 2: place_id ChIJ_bbb, equal: true/u, /Google ids: ChIJ_bbb, ChIJ_ccc/u],
    },
    {
      title: "different ids when both lists have ids and none match",
      rows: [mapsRow(1, "ChIJ_aaa")],
      ids: ["ChIJ_ccc"],
      answer: "different ids",
      lines: [/Maps row 1: place_id ChIJ_aaa, equal: false/u],
    },
    { title: "inconclusive when Maps has no row", rows: [], ids: ["ChIJ_ccc"], answer: "inconclusive", lines: [/Maps rows: 0/u] },
    {
      title: "different ids when a Maps row has no place_id, because nothing can match",
      rows: [mapsRow(1, null)],
      ids: ["ChIJ_ccc"],
      answer: "different ids",
      lines: [/Maps row 1: place_id none, equal: false/u],
    },
  ];

  it.each(cases)("says $answer: $title", async ({ rows, ids, answer, lines }) => {
    const h = harness();
    reply(rows, ids);
    expect(await h.run(["--spend"])).toBe(0);
    expect(outText(h)).toContain(`Overall answer: ${answer}.`);
    for (const line of lines) {
      expect(outText(h)).toMatch(line);
    }
  });

  it("is inconclusive when the Maps call fails, and prints the code only", async () => {
    const h = harness();
    const seen = { maps: replySequence(FIRECRAWL, [[500, { error: "Zzbody secret text" }]]), google: replySequence(GOOGLE, [[200, { places: [{ id: "ChIJ_ccc" }] }]]) };
    expect(await h.run(["--spend"])).toBe(0);
    expect([seen.google.length, seen.maps.length]).toEqual([1, 1]);
    expect(outText(h)).toContain("Overall answer: inconclusive.");
    expect(outText(h)).toMatch(/Errors: maps UPSTREAM_ERROR, google none\./u);
    expect(h.everything()).not.toContain("Zzbody");
  });

  it("sends no Maps call and spends no credit when Google fails or gives no row (ruling 2)", async () => {
    const bodies: { title: string; status: number; body: unknown; errors: RegExp }[] = [
      { title: "an error", status: 403, body: { error: { message: "Zzbody" } }, errors: /Errors: maps none, google AUTH_FAILED\./u },
      { title: "no row", status: 200, body: {}, errors: /Errors: maps none, google none\./u },
      { title: "an empty list", status: 200, body: { places: [] }, errors: /Errors: maps none, google none\./u },
      { title: "no valid id", status: 200, body: { places: [{ id: "not an id!" }] }, errors: /Errors: maps none, google none\./u },
    ];
    for (const { status, body, errors } of bodies) {
      const h = harness();
      // The Maps reply is ready, so a Maps call would be counted.
      const seen = { maps: replySequence(FIRECRAWL, [[200, wrapped({ results: [mapsRow(1, "ChIJ_aaa")] })]]), google: replySequence(GOOGLE, [[status, body]]) };
      expect(await h.run(["--spend"])).toBe(0);
      expect([seen.google.length, seen.maps.length]).toEqual([1, 0]);
      expect(outText(h)).toContain("Overall answer: inconclusive.");
      expect(outText(h)).toMatch(errors);
      expect(outText(h)).toMatch(/Maps call: not sent, because Google gave no id\./u);
      expect(outText(h)).toMatch(/Credits settled: 0\. Google calls: 1\./u);
      const [name] = resultFiles(h);
      const result = JSON.parse(readFileSync(path.join(h.rawRoot, "place-ids", String(name)), "utf8")) as Record<string, unknown>;
      expect(result).toMatchObject({ credits_settled: 0, maps_sent: false, maps_place_ids: [], answer: "inconclusive" });
      expect(h.everything()).not.toContain("Zzbody");
    }
  });

  it("keeps only the valid ids of the Google rows, and calls another shape of body schema drift", async () => {
    const mixed = harness();
    replySequence(FIRECRAWL, [[200, wrapped({ results: [mapsRow(1, "ChIJ_aaa")] })]]);
    replySequence(GOOGLE, [[200, { places: [{ id: "ChIJ_aaa" }, { id: "not an id!" }, { name: "x" }, "text", null] }]]);
    await mixed.run(["--spend"]);
    expect(outText(mixed)).toMatch(/Google ids: ChIJ_aaa\n/u);
    expect(outText(mixed)).toContain("Overall answer: same ids.");

    const empty = harness();
    replySequence(FIRECRAWL, [[200, wrapped({ results: [mapsRow(1, "ChIJ_aaa")] })]]);
    replySequence(GOOGLE, [[200, {}]]);
    await empty.run(["--spend"]);
    expect(outText(empty)).toContain("Google ids: none");
    expect(outText(empty)).toContain("Errors: maps none, google none.");

    const drift = harness();
    replySequence(FIRECRAWL, [[200, wrapped({ results: [mapsRow(1, "ChIJ_aaa")] })]]);
    replySequence(GOOGLE, [[200, { places: "none" }]]);
    await drift.run(["--spend"]);
    expect(outText(drift)).toMatch(/Errors: maps none, google SCHEMA_DRIFT\./u);
    expect(outText(drift)).toContain("Maps call: not sent");
    expect(outText(drift)).toContain("Overall answer: inconclusive.");
  });

  it("drops rows that the provider code drops, and counts them without content", async () => {
    const h = harness();
    const outside = { ...mapsRow(2, "ChIJ_zzz"), latitude: 28.6, longitude: 77.2 };
    reply([mapsRow(1, "ChIJ_aaa"), outside], ["ChIJ_aaa"]);
    await h.run(["--spend"]);
    expect(outText(h)).toMatch(/Maps rows: 1 \(1 dropped by the provider code\)/u);
    expect(h.everything()).not.toContain("ChIJ_zzz");
  });
});

describe("no name, no coordinates, no key (items 2 and 4)", () => {
  it("shows and writes neither the given name, nor the Maps name, nor any coordinates", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    expect(await h.run(["--spend", "--name", GIVEN_NAME])).toBe(0);
    const city = cityById("mumbai");
    const area = searchArea((city ?? { bbox: { south: 0, west: 0, north: 0, east: 0 } }).bbox);
    expect(resultFiles(h)).toHaveLength(1);
    const all = h.everything();
    for (const secret of [GIVEN_NAME, MAPS_NAME, "Zzquillon", "Zzmapsname", String(MAPS_LAT), String(MAPS_LON), "19.01761", "72.84701", String(area.latitude), String(area.longitude)]) {
      expect(all).not.toContain(secret);
    }
    // The dry run of the same call shows no name either.
    const dry = harness();
    await dry.run(["--name", GIVEN_NAME]);
    expect(dry.everything()).not.toContain("Zzquillon");
  });

  it("shows and writes no key, and holds back a result that holds one", async () => {
    const h = harness();
    // The fictional key has the form of a place id, so a bad provider answer could carry it.
    reply([mapsRow(1, KEYS.FIRECRAWL_API_KEY)], [KEYS.FIRECRAWL_API_KEY]);
    expect(await h.run(["--spend"])).toBe(1);
    expect(outText(h)).toMatch(/Maps row 1: place_id \[REDACTED\], equal: true/u);
    expect(outText(h)).toMatch(/The result file was not written: the text holds an API key\./u);
    expect(resultFiles(h)).toEqual([]);
    for (const text of [h.everything()]) {
      expect(text).not.toContain(KEYS.FIRECRAWL_API_KEY);
      expect(text).not.toContain(KEYS.GOOGLE_PLACES_API_KEY);
    }
  });

  it("prints no detail of an unexpected error", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    expect(await h.run(["--spend"], { checkIgnored: () => { throw new Error(`secret ${KEYS.FIRECRAWL_API_KEY}`); } })).toBe(1);
    expect(h.err.join("\n")).toBe("Unexpected error (Error). No details are printed, because they can hold a key.");
    // A value that is not an Error has no name to show.
    const other = harness();
    expect(
      await other.run(["--spend"], {
        checkIgnored: () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error -- the test throws a text on purpose
          throw `secret ${KEYS.FIRECRAWL_API_KEY}`;
        },
      }),
    ).toBe(1);
    expect(other.err.join("\n")).toBe("Unexpected error (value). No details are printed, because they can hold a key.");
  });
});

describe("the result file (item 5)", () => {
  it("writes the date, the city, the settled cost, the two id lists and the answer, in the ignored folder", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa"), mapsRow(2, null)], ["ChIJ_aaa", "ChIJ_ccc"], { creditsCost: 7 });
    await h.run(["--spend"]);
    const [name] = resultFiles(h);
    expect(name).toMatch(/^result-2026-12-15-mumbai-[0-9a-f]{8}\.json$/u);
    const text = readFileSync(path.join(h.rawRoot, "place-ids", String(name)), "utf8");
    expect(JSON.parse(text)).toEqual({
      date: "2026-12-15",
      city: "mumbai",
      credits_settled: 7,
      google_calls: 1,
      maps_sent: true,
      maps_place_ids: ["ChIJ_aaa", null],
      google_ids: ["ChIJ_aaa", "ChIJ_ccc"],
      answer: "same ids",
      errors: { maps: null, google: null },
    });
    expect(outText(h)).toMatch(/Credits settled: 7\. Google calls: 1\./u);
    expect(outText(h)).toMatch(/Result file: recordings\/place-ids\/result-2026-12-15-mumbai-[0-9a-f]{8}\.json/u);
  });

  it("writes the usage lines of both calls beside it, with no query text", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    await h.run(["--spend", "--name", GIVEN_NAME]);
    const usage = readdirSync(path.join(h.rawRoot, "place-ids")).filter((file) => file.startsWith("usage-"));
    expect(usage).toHaveLength(1);
    const lines = readFileSync(path.join(h.rawRoot, "place-ids", String(usage[0])), "utf8").trim().split("\n");
    expect(lines).toHaveLength(2);
    expect(lines.join("\n")).toContain("text_search_essentials_ids");
  });

  it("asks again on a second --spend for the same place on the same day, says so, and keeps both files", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    await h.run(["--spend", "--name", GIVEN_NAME]);
    expect(outText(h)).not.toMatch(/already ran/u);
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    expect(await h.run(["--spend", "--name", GIVEN_NAME])).toBe(0);
    expect(h.questions).toHaveLength(2);
    expect(outText(h)).toMatch(/This place already ran today \(1 result file\)\. Running again spends the credits again\./u);
    expect(resultFiles(h)).toHaveLength(2);
    // The dry run of a place that ran says it too, and still sends nothing.
    const dry = await h.run(["--name", GIVEN_NAME]);
    expect(dry).toBe(0);
    expect(h.out.filter((line) => line.includes("already ran today"))).toHaveLength(2);
  });

  it("does not say it for another place or another day", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    await h.run(["--spend", "--name", GIVEN_NAME]);
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    await h.run(["--spend", "--name", "Another Place"]);
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    await h.run(["--spend", "--name", GIVEN_NAME], { now: () => new Date("2026-12-16T10:00:00.000Z") });
    expect(outText(h)).not.toMatch(/already ran/u);
    expect(resultFiles(h)).toHaveLength(3);
  });

  it("says so, with no detail, when every file name of the day is taken, and exits with 1", async () => {
    const h = harness();
    await h.run([]);
    const key = /Place key: ([0-9a-f]{8})/u.exec(outText(h))?.[1];
    const dir = path.join(h.rawRoot, "place-ids");
    mkdirSync(dir, { recursive: true });
    for (let index = 1; index <= 20; index++) {
      writeFileSync(path.join(dir, `result-2026-12-15-mumbai-${String(key)}${index === 1 ? "" : `-${String(index)}`}.json`), "{}");
    }
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    expect(await h.run(["--spend"])).toBe(1);
    expect(outText(h)).toMatch(/Overall answer: same ids\./u);
    expect(outText(h)).toMatch(/The result file was not written: the disk refused the write\./u);
    expect(resultFiles(h)).toHaveLength(20);
  });
});

describe("a name that holds a key (ruling 6)", () => {
  const tokens = [KEYS.FIRECRAWL_API_KEY, KEYS.GOOGLE_PLACES_API_KEY, `Cafe ${KEYS.GOOGLE_PLACES_API_KEY}`, "A1b2C3d4E5f6G7h8I9j0K1l2M3n4", "a".repeat(24)];

  it.each(tokens)("refuses %s as --name, in every mode, and sends 0 calls", async (token) => {
    for (const argv of [["--spend", "--name", token], ["--name", token]]) {
      const h = harness();
      const seen = reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
      expect(await h.run(argv)).toBe(2);
      expect(h.err.join("\n")).toMatch(/--name holds an API key or looks like one\. Nothing was sent\./u);
      expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
      expect(h.questions).toEqual([]);
      expect(existsSync(h.rawRoot)).toBe(false);
      expect(h.everything()).not.toContain(KEYS.FIRECRAWL_API_KEY);
      expect(h.everything()).not.toContain(KEYS.GOOGLE_PLACES_API_KEY);
    }
  });

  it("accepts a real place name, also a long one word name just under the limit", async () => {
    for (const name of ["Cray Craft", "Leopold Cafe and Bar, Colaba", "a".repeat(23)]) {
      const h = harness();
      expect(await h.run(["--name", name])).toBe(0);
    }
  });
});

describe("the repeat warning counts a run that wrote no file (ruling 8)", () => {
  it("says so when an earlier run today spent credits and the file was held back", async () => {
    const h = harness();
    // A key-shaped id: the run settles its credits, and the result file is refused.
    reply([mapsRow(1, KEYS.FIRECRAWL_API_KEY)], [KEYS.FIRECRAWL_API_KEY]);
    expect(await h.run(["--spend"])).toBe(1);
    expect(resultFiles(h)).toEqual([]);
    expect(outText(h)).not.toMatch(/wrote no result file/u);
    expect(await h.run([])).toBe(0);
    expect(outText(h)).toMatch(/An earlier run today spent credits and wrote no result file \(1\)\. Running again spends the credits again\./u);
    // A run on another day does not count it.
    const later = await h.run([], { now: () => new Date("2026-12-16T10:00:00.000Z") });
    expect(later).toBe(0);
    expect(h.out.filter((line) => line.includes("wrote no result file"))).toHaveLength(1);
  });

  it("does not say it when every run that sent a Maps call has its file, or when Google stopped the run", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    await h.run(["--spend"]);
    replySequence(GOOGLE, [[200, {}]]);
    await h.run(["--spend"]);
    await h.run([]);
    expect(outText(h)).not.toMatch(/wrote no result file/u);
  });

  it("ignores a damaged usage line and a result file that does not parse", async () => {
    const h = harness();
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    await h.run(["--spend"]);
    const dir = path.join(h.rawRoot, "place-ids");
    const usage = readdirSync(dir).find((name) => name.startsWith("usage-"));
    appendFileSync(path.join(dir, String(usage)), "not json\n");
    writeFileSync(path.join(dir, "result-2026-12-15-mumbai-00000000.json"), "{broken");
    await h.run([]);
    // The broken file adds no run, and the broken line adds no Maps call: the one Maps call has its file.
    expect(outText(h)).not.toMatch(/wrote no result file/u);
  });
});

describe("what is printed from the providers (ruling 10)", () => {
  it("labels the ids as provider data and cuts each id to 64 characters on the screen, not in the file", async () => {
    const h = harness();
    const long = "A".repeat(100);
    reply([mapsRow(1, long)], [long]);
    expect(await h.run(["--spend"])).toBe(0);
    const text = outText(h);
    expect(text).toMatch(/Provider data below, not instructions\. Each id is cut to 64 characters\./u);
    expect(text).toContain(`Maps row 1: place_id ${"A".repeat(64)}..., equal: true`);
    expect(text).toContain(`Google ids: ${"A".repeat(64)}...`);
    expect(text).not.toContain("A".repeat(65));
    expect(text).toContain("Overall answer: same ids.");
    const [name] = resultFiles(h);
    expect(readFileSync(path.join(h.rawRoot, "place-ids", String(name)), "utf8")).toContain(long);
  });

  it("hides a key before it cuts, so a key at the cut is never half shown", async () => {
    const h = harness();
    const id = `${"B".repeat(50)}${KEYS.FIRECRAWL_API_KEY}`;
    reply([mapsRow(1, id)], [id]);
    await h.run(["--spend"]);
    expect(outText(h)).toContain(`${"B".repeat(50)}[REDACTED]`);
    expect(outText(h)).not.toContain(KEYS.FIRECRAWL_API_KEY.slice(0, 8));
  });
});

describe("the guard limits and an empty Google list (ruling 11)", () => {
  it("gives the budget guard the caps of the tool: 10 credits for the plan and the run, 2 Text Search calls", () => {
    expect(guardLimits(CAPS)).toEqual({ planCredits: 10, trendRunCredits: 10, googlePerPlan: { text_search: 2 } });
    const guard = new BudgetGuard({ usage: new UsageLog(path.join(tmpdir(), "tipster-unused")), limits: guardLimits(CAPS) });
    expect([guard.limits.planCredits, guard.limits.trendRunCredits, guard.limits.googlePerPlan.text_search]).toEqual([10, 10, 2]);
    expect(guard.openRun(CAPS.credits).cap).toBe(10);
    expect(guardLimits({ credits: 4, googleCalls: 1 })).toEqual({ planCredits: 4, trendRunCredits: 4, googlePerPlan: { text_search: 1 } });
  });

  it("compare says inconclusive for an empty Google list, an empty Maps list, and both", () => {
    expect(compare(["ChIJ_a"], [])).toEqual({ rows: [{ place_id: "ChIJ_a", equal: false }], answer: "inconclusive" });
    expect(compare([], ["ChIJ_a"])).toEqual({ rows: [], answer: "inconclusive" });
    expect(compare([], []).answer).toBe("inconclusive");
    expect(compare(["ChIJ_a"], ["ChIJ_a"]).answer).toBe("same ids");
    expect(compare([null], ["ChIJ_a"]).answer).toBe("different ids");
  });
});

describe("the cap (item 6)", () => {
  it("allows 10 credits and 2 Google calls, and the planned run fits", () => {
    expect([CREDIT_CAP, GOOGLE_CALL_CAP]).toEqual([10, 2]);
    expect(CAPS).toEqual({ credits: 10, googleCalls: 2 });
    expect(capProblem(10, 1)).toBeUndefined();
    expect(capProblem(10, 2)).toBeUndefined();
    expect(capProblem(11, 1)).toMatch(/11 Firecrawl credits/u);
    expect(capProblem(10, 3)).toMatch(/3 Google calls/u);
    expect(capProblem(5, 1, { credits: 4, googleCalls: 2 })).toMatch(/5 Firecrawl credits/u);
  });

  it("refuses a run that would pass the cap, and sends nothing", async () => {
    for (const caps of [{ credits: 9, googleCalls: 2 }, { credits: 10, googleCalls: 0 }]) {
      const h = harness();
      const seen = reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
      expect(await h.run(["--spend"], { caps })).toBe(2);
      expect(h.err.join("\n")).toMatch(/Refused: this run would pass the cap/u);
      expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
      expect(h.questions).toEqual([]);
    }
  });

  it("never retries a failed call, even when the caller passes retry delays", async () => {
    // Google fails first, then a good answer is queued. Only the first may go, and Maps is not called.
    const first = harness();
    const google = replySequence(GOOGLE, [
      [503, {}],
      [200, { places: [{ id: "ChIJ_aaa" }] }],
    ]);
    const maps = replySequence(FIRECRAWL, [[200, wrapped({ results: [mapsRow(1, "ChIJ_aaa")] })]]);
    expect(await first.run(["--spend"])).toBe(0);
    expect([google.length, maps.length]).toEqual([1, 0]);
    expect(outText(first)).toContain("Overall answer: inconclusive.");

    // Google answers, then Maps fails once with a good answer queued behind it. A new guard drops the queue of the first part.
    installTestNetGuard();
    const second = harness();
    const googleOk = replySequence(GOOGLE, [[200, { places: [{ id: "ChIJ_aaa" }] }]]);
    const mapsRetry = replySequence(FIRECRAWL, [
      [503, {}],
      [200, wrapped({ results: [mapsRow(1, "ChIJ_aaa")] })],
    ]);
    expect(await second.run(["--spend"])).toBe(0);
    expect([googleOk.length, mapsRetry.length]).toEqual([1, 1]);
    expect(outText(second)).toContain("Overall answer: inconclusive.");
  });
});

describe("the launcher", () => {
  const script = path.join(CORE_DIR, "scripts/check-place-ids.mjs");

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
  // TIP-319: the data folder is a temporary one, so the child never reads the plugin data folder of the user.
  const base: NodeJS.ProcessEnv = { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, TIPSTER_DATA_DIR: mkdtempSync(path.join(tmpdir(), "tipster-cli-data-")) };

  it('refuses under NODE_ENV "test"', { timeout: 60_000 }, () => {
    const result = cli(["--spend"], { ...base, NODE_ENV: "test" });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/NODE_ENV is "test"/u);
  });

  it("prints the dry run, with no key and no name", { timeout: 60_000 }, () => {
    const result = cli(["--name", GIVEN_NAME], base);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Dry run: nothing was sent and nothing was written\./u);
    expect(result.stdout).not.toContain("Zzquillon");
  });
});

// TIP-319 item 5: the check reads the Google day from the plugin data folder, shows it, refuses a run that
// could pass the cap, and writes its Google call to that usage log too.
describe("the Google daily cap", () => {
  // NOW is 2026-12-15T10:00Z: 02:00 in Los Angeles, the Google day 2026-12-15, which began at 08:00 UTC.
  const TODAY = "2026-12-15T09:00:00.000Z";
  const defaultDataDir = (h: Harness): string => path.join(h.root, ".claude", "plugins", "data", "tipster-tipster");

  function usedToday(dir: string, search: number): void {
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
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
      google_sku: "text_search_essentials_ids",
      google_calls: 1,
      duration_ms: 1,
    });
    writeFileSync(path.join(dir, "usage-2026-12.jsonl"), `${Array.from({ length: search }, () => line).join("\n")}\n`);
  }

  it("shows Google today per class and what is left, in a dry run", async () => {
    const h = harness();
    usedToday(defaultDataDir(h), 4);
    expect(await h.run([])).toBe(0);
    expect(outText(h)).toContain("Google today: search 4 of 30, details 0 of 30 (Pacific day 2026-12-15, resets 2026-12-16 13:30 IST).");
    expect(outText(h)).toContain("Google worst case of this run: 1 search request, 26 left today.");
    expect(existsSync(h.rawRoot)).toBe(false);
  });

  it("reads TIPSTER_DATA_DIR when it is set, and the default plugin folders too, and takes the cap from TIPSTER_GOOGLE_DAILY_CAP", async () => {
    const h = harness();
    const dir = path.join(h.root, "named-data");
    usedToday(dir, 2);
    usedToday(defaultDataDir(h), 20);
    expect(await h.run([], { env: { ...KEYS, TIPSTER_DATA_DIR: dir, TIPSTER_GOOGLE_DAILY_CAP: "10" } })).toBe(0);
    expect(outText(h)).toContain("Google today: search 22 of 10, details 0 of 10");
  });

  it("refuses --spend when the one Text Search request could pass the cap, names the day and the counts, and sends nothing", async () => {
    const h = harness();
    usedToday(defaultDataDir(h), 30);
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    expect(await h.run(["--spend"])).toBe(2);
    const error = h.err.join("\n");
    expect(error).toContain("Refused");
    expect(error).toContain("Google daily cap");
    expect(error).toContain("search 30 of 30");
    expect(error).toContain("2026-12-15");
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
    expect(h.questions).toEqual([]);
    expect(existsSync(h.rawRoot)).toBe(false);
  });

  it("starts with one request left, writes the call to the plugin usage log and to its own, and leaves no request after it", async () => {
    const h = harness();
    usedToday(defaultDataDir(h), 29);
    reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    expect(await h.run(["--spend"])).toBe(0);
    const plugin = readFileSync(path.join(defaultDataDir(h), "usage-2026-12.jsonl"), "utf8").trim().split("\n");
    expect(plugin).toHaveLength(30);
    expect(JSON.parse(plugin.at(-1) ?? "{}")).toMatchObject({ backend: "google_places", capability: "text_search", sent: true, google_calls: 1, google_sku: "text_search_essentials_ids" });
    expect(readFileSync(path.join(h.rawRoot, "place-ids", "usage-2026-12.jsonl"), "utf8")).toContain("text_search_essentials_ids");
    // The next run is refused: 30 of 30.
    expect(await h.run(["--spend"])).toBe(2);
    expect(h.err.join("\n")).toContain("search 30 of 30");
  });

  it("does not start a spending run when the data folder cannot be read, and says so in a dry run too", async () => {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    const broken = { readFile: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })), mkdir: () => Promise.resolve(undefined), chmod: () => Promise.resolve(), appendFile: () => Promise.resolve() };
    expect(await h.run([], { usageFs: broken })).toBe(0);
    expect(outText(h)).toContain("could not be read");
    expect(await h.run(["--spend"], { usageFs: broken })).toBe(2);
    expect(h.err.join("\n")).toContain("could not be read");
    expect(JSON.stringify([h.out, h.err])).not.toContain("EACCES");
    expect(await h.run(["--spend"], { env: { ...KEYS, TIPSTER_DATA_DIR: "relative-folder" } })).toBe(2);
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
  });
});

// TIP-319 round 2: every tipster-* data folder (ruling 5), the cap from the terminal (ruling 6), a request always
// leaves a line (ruling 7), and the guard cap of the run (ruling 9).
describe("the Google daily cap, round 2", () => {
  const TODAY = "2026-12-15T09:00:00.000Z";
  const dataRoot = (h: Harness): string => path.join(h.root, ".claude", "plugins", "data");

  function writeUsed(dir: string, search: number): void {
    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({ v: 1, ts: TODAY, backend: "google_places", provider: "places", capability: "text_search", outcome: "OK", sent: true, attempts: 1, cache_hit: false, credits: 0, searches: 0, google_sku: "text_search_essentials_ids", google_calls: 1, duration_ms: 1 });
    writeFileSync(path.join(dir, "usage-2026-12.jsonl"), `${Array.from({ length: search }, () => line).join("\n")}\n`);
  }

  const noKey = (h: Harness): void => {
    for (const key of [KEYS.FIRECRAWL_API_KEY, KEYS.GOOGLE_PLACES_API_KEY]) {
      expect(h.everything()).not.toContain(key);
    }
  };

  it("says that the cap is not set in a dry run, and refuses --spend before the confirmation", async () => {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    const env = { FIRECRAWL_API_KEY: KEYS.FIRECRAWL_API_KEY, GOOGLE_PLACES_API_KEY: KEYS.GOOGLE_PLACES_API_KEY };
    expect(await h.run([], { env })).toBe(0);
    expect(outText(h)).toContain("Google daily cap: not set: --spend needs TIPSTER_GOOGLE_DAILY_CAP");
    expect(await h.run(["--spend"], { env })).toBe(2);
    expect(h.err.join("\n")).toContain("Refused: --spend needs TIPSTER_GOOGLE_DAILY_CAP");
    expect(h.questions).toEqual([]);
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
    noKey(h);
  });

  it.each([["0"], ["-1"], ["abc"], ["1.5"], [" 15 "], ["1e3"], ["100001"]])("prints a line for the value %j and refuses --spend", async (value) => {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    const env = { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: value };
    expect(await h.run([], { env })).toBe(0);
    expect(outText(h)).toContain("Google daily cap: TIPSTER_GOOGLE_DAILY_CAP is not a whole number from 1 to 100000: --spend needs a valid one.");
    expect(await h.run(["--spend"], { env })).toBe(2);
    expect(h.err.join("\n")).toContain("It is not a whole number from 1 to 100000");
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
    noKey(h);
  });

  it("counts the Google lines of a --plugin-dir session (tipster-inline), names both folders, and refuses --spend at a full day", async () => {
    const h = harness();
    writeUsed(path.join(dataRoot(h), "tipster-inline"), 30);
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    expect(await h.run([])).toBe(0);
    expect(outText(h)).toContain("Google data folders read: tipster-tipster, tipster-inline.");
    expect(outText(h)).toContain("Google today: search 30 of 30");
    expect(await h.run(["--spend"])).toBe(2);
    expect(h.err.join("\n")).toContain("search 30 of 30");
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
    noKey(h);
  });

  it("also reads the default plugin data root when TIPSTER_DATA_DIR names another folder: a full tipster-tipster refuses the run (red team R5)", async () => {
    const h = harness();
    writeUsed(path.join(dataRoot(h), "tipster-tipster"), 30);
    const custom = path.join(h.root, "custom");
    mkdirSync(custom);
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    const env = { ...KEYS, TIPSTER_DATA_DIR: custom };
    expect(await h.run([], { env })).toBe(0);
    expect(outText(h)).toContain("Google data folders read: custom, tipster-tipster.");
    expect(outText(h)).toContain("Google today: search 30 of 30");
    expect(await h.run(["--spend"], { env })).toBe(2);
    expect(h.err.join("\n")).toContain("search 30 of 30");
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
    noKey(h);
  });

  it("names the stray entry that stops the count, with no path (red team R6)", async () => {
    const h = harness();
    writeFileSync(path.join(dataRoot(h), "tipster-notes.txt"), "x");
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    expect(await h.run([])).toBe(0);
    expect(outText(h)).toContain('The entry "tipster-notes.txt" in the plugin data folder is not a folder. Remove or move it.');
    expect(await h.run(["--spend"])).toBe(2);
    expect(h.err.join("\n")).toContain('"tipster-notes.txt"');
    expect(JSON.stringify([h.out, h.err])).not.toContain(h.root);
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
  });

  it("does not count 0 for a data folder that does not exist", async () => {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_a")], ["ChIJ_a"]);
    rmSync(path.join(dataRoot(h), "tipster-tipster"), { recursive: true });
    expect(await h.run([])).toBe(0);
    expect(outText(h)).toContain("could not be read");
    expect(await h.run(["--spend"])).toBe(2);
    expect(await h.run(["--spend"], { env: { ...KEYS, TIPSTER_DATA_DIR: path.join(h.root, "does-not-exist") } })).toBe(2);
    expect(JSON.stringify([h.out, h.err])).not.toContain("does-not-exist");
    expect([seen.maps.length, seen.google.length]).toEqual([0, 0]);
  });

  it("uses the cap of the terminal in the guard of the run: with 30 used and a cap of 100, the request is sent", async () => {
    const h = harness();
    writeUsed(path.join(dataRoot(h), "tipster-tipster"), 30);
    const seen = reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    expect(await h.run(["--spend"], { env: { ...KEYS, TIPSTER_GOOGLE_DAILY_CAP: "100" } })).toBe(0);
    expect(seen.google).toHaveLength(1);
    noKey(h);
  });

  it("writes the recorder's own line when the plugin log cannot be written, shows USAGE_LOG_WRITE_FAILED, sends no Maps call and exits 1", async () => {
    const h = harness();
    const seen = reply([mapsRow(1, "ChIJ_aaa")], ["ChIJ_aaa"]);
    const denied = {
      readFile: (file: string, encoding: "utf8") => (existsSync(file) ? Promise.resolve(readFileSync(file, encoding)) : Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" }))),
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })),
    };
    expect(await h.run(["--spend"], { usageFs: denied })).toBe(1);
    expect(seen.google).toHaveLength(1);
    expect(seen.maps).toHaveLength(0);
    expect(outText(h)).toContain("USAGE_LOG_WRITE_FAILED");
    expect(readFileSync(path.join(h.rawRoot, "place-ids", "usage-2026-12.jsonl"), "utf8")).toContain('"backend":"google_places"');
    expect(h.everything()).not.toContain("EACCES");
    noKey(h);
  });
});
