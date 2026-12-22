// TIP-318 place-ID check: does the Firecrawl Maps `place_id` equal the Google Places `id`?
//
// A maintainer runs this tool once, with real keys. It asks for one place twice: first one Google Text
// Search with the IDs-only field mask (no Google charge), then, only when Google gave an id, one
// Firecrawl Maps name search (10 credits). With no Google id, the answer is inconclusive and no credit
// is spent. It then compares the two id lists. The answer decides whether path B of TIP-317 stays as a fallback.
//
// Usage (in core/):
//   npm run check-place-ids                         dry run: prints the two planned calls, sends nothing
//   npm run check-place-ids -- --name "<place>"     dry run for another place (--city <id>, default mumbai)
//   npm run check-place-ids -- --spend              runs the two calls, after a typed confirmation
//
// Rules (docs/notes/tip-309.md, as the other recorders):
// - A dry run is the default. Nothing leaves the process and no file is written without --spend, an
//   interactive terminal, both keys and a typed confirmation of the worst-case credits.
// - Keys come only from FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY in the environment that the
//   launcher passes. No key is printed or written. No child process gets a key.
// - NODE_ENV "test" refuses every mode.
// - One run is at most 10 Firecrawl credits and 2 Google calls. No call is retried.
// - The tool reads today's Google count (Pacific day, per quota class) from the plugin data folder, shows it
//   as "Google today", refuses a run that could pass the Google daily cap, writes its Google call to that
//   usage log too, and does not start a spending run when it cannot read that folder (TIP-319).
// - A Maps row keeps only its `place_id` and a Google row only its `id`. The tool never reads or
//   prints a name or coordinates, and never shows the --name value (M3-CEO-14 ruling 1, L1-5).
//
// `scripts/check-place-ids.mjs` bundles this file with esbuild and runs cliMain().
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { googlePlaceIdSchema } from "../src/contracts/formats.js";
import type { Env } from "../src/env.js";
import { BudgetGuard, type BudgetLimitsInput } from "../src/net/budget/guard.js";
import { UsageLog, usageFileName, type UsageFs } from "../src/net/budget/usage-log.js";
import { errorCodeOf, isRecord } from "../src/net/clients/errors.js";
import type { TextSearchCall } from "../src/net/clients/google-places.js";
import type { HttpDeps } from "../src/net/clients/http.js";
import { newSpend } from "../src/prices/fetch-flow.js";
import { MAPS_CAPABILITIES, MAPS_PROVIDER, mapsCredits, mapsSearchOptions, searchMapsPlaces } from "../src/providers/firecrawl/firecrawl-maps.js";
import { placesFlow } from "../src/providers/google-places/flow.js";
import { cityById, type CityConfig } from "../src/regions/index.js";
import { holdsKey, keyRedactor } from "./record-prices/capture.js";
import { capRefusal, googleTodayLines, readGoogleToday, RoutedUsage, type GoogleToday } from "./record-prices/google-day.js";
import { KeyLeakError, writeNew } from "./record-prices/output.js";
import { isGitIgnored, type RecorderIo } from "./record-prices.js";

/** The most Firecrawl credits of one run. */
export const CREDIT_CAP = 10;

/** The most Google calls of one run. The plan is 1: the second is the margin of the cap. */
export const GOOGLE_CALL_CAP = 2;

/** The caps of one run. */
export interface Caps {
  readonly credits: number;
  readonly googleCalls: number;
}

/** The caps of the tool. */
export const CAPS: Caps = { credits: CREDIT_CAP, googleCalls: GOOGLE_CALL_CAP };

/** The city of a run with no --city. */
export const DEFAULT_CITY = "mumbai";

/** The place of a run with no --name: a Mumbai restaurant that District's read-only check listed (TIP-318 spec). */
export const DEFAULT_NAME = "Cray Craft";

/** Google calls of one run. */
const GOOGLE_CALLS_PLANNED = 1;

/** Results of the Google Text Search (`pageSize`, as the Google adapter of the server: TIP-318 ruling 1). */
const GOOGLE_RESULTS = 5;

/** The IDs-only field mask: the SKU "Text Search Essentials (IDs Only)". */
const GOOGLE_MASK = ["places.id"] as const;

/** The largest radius of a Google location bias circle, in metres (Google's docs, unverified). */
const GOOGLE_CIRCLE_RADIUS_MAX_M = 50_000;

/** The folder of the results and the usage log, inside the git-ignored recordings folder. */
const FOLDER = "place-ids";

export const USAGE = [
  'Usage: npm run check-place-ids -- [--name "<place>"] [--city <id>] [--spend]',
  "  With no --spend, the tool prints the plan and sends nothing.",
  "  --spend needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY, a terminal, and a typed confirmation.",
].join("\n");

/** Inputs of one run. */
export interface PlaceIdCheckOptions {
  readonly argv: readonly string[];
  readonly env: Env;
  readonly io: RecorderIo;
  /** The core folder. The default of the folder below is inside it. */
  readonly coreDir: string;
  /** The git-ignored folder. Defaults to `<coreDir>/recordings`. */
  readonly rawRoot?: string;
  readonly now?: () => Date;
  /** HTTP timing values. Tests remove the waits. The tool always sets the retries to none. */
  readonly http?: Pick<HttpDeps, "sleep" | "timeoutMs" | "retryDelaysMs">;
  /** True when git ignores `dir`. */
  readonly checkIgnored?: (dir: string) => boolean;
  /** The caps. Defaults to {@link CAPS}. Tests lower them. */
  readonly caps?: Caps;
  /** The home folder, for the default plugin data folder. Defaults to the home folder of the user. Tests give a temporary folder. */
  readonly home?: string;
  /** File system calls of the plugin usage log. Tests inject faults. */
  readonly usageFs?: UsageFs;
}

/** The overall answer of the check. */
export type Answer = "same ids" | "different ids" | "inconclusive";

interface Args {
  readonly name: string;
  readonly city: CityConfig;
  readonly spend: boolean;
  readonly help: boolean;
}

function parseArgs(argv: readonly string[]): Args | string {
  let name = DEFAULT_NAME;
  let cityId = DEFAULT_CITY;
  let spend = false;
  let help = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "--spend") {
      spend = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--name") {
      name = argv[++index] ?? "";
    } else if (arg === "--city") {
      cityId = argv[++index] ?? "";
    } else {
      return "Unknown option. Only --name, --city, --spend and --help exist.";
    }
  }
  const city = cityById(cityId);
  return city === undefined ? "--city must be a city id of the region." : { name, city, spend, help };
}

/** "1 Google call", "2 Google calls". */
const googleCalls = (count: number): string => `${String(count)} Google call${count === 1 ? "" : "s"}`;

/** "1 search request", "2 search requests". */
const searchRequests = (count: number): string => `${String(count)} search request${count === 1 ? "" : "s"}`;

/** Why a run of `credits` and `calls` would pass `caps`, or undefined when it fits. */
export function capProblem(credits: number, calls: number, caps: Caps = CAPS): string | undefined {
  return credits > caps.credits || calls > caps.googleCalls
    ? `it needs ${String(credits)} Firecrawl credits and ${googleCalls(calls)}, and the cap is ${String(caps.credits)} credits and ${googleCalls(caps.googleCalls)}`
    : undefined;
}

/** The limits of the budget guard: the second layer of the caps, under the check of {@link capProblem}. */
export function guardLimits(caps: Caps): BudgetLimitsInput {
  return { planCredits: caps.credits, trendRunCredits: caps.credits, googlePerPlan: { text_search: caps.googleCalls } };
}

/** The longest token of letters and digits that a place name may be when it has no space. A longer one looks like a key. */
const NAME_TOKEN_MAX = 23;

/** True when a --name value holds a key, or is one long token with no space, which looks like a key (ruling 6). */
function nameLooksLikeKey(name: string, keys: readonly string[]): boolean {
  return holdsKey(name, keys) || (/^[A-Za-z0-9_-]+$/u.test(name.trim()) && name.trim().length > NAME_TOKEN_MAX);
}

/** The longest id that the screen shows. */
const SHOWN_ID_MAX = 64;

/**
 * The UTC day's Maps calls in the usage log that no result file accounts for: a run that spent
 * credits and wrote no file (ruling 8). The usage log names no place, so this counts runs of any place.
 */
function runsWithoutFile(dir: string, date: string): number {
  const log = path.join(dir, usageFileName(date.slice(0, 7)));
  const lines = existsSync(log) ? readFileSync(log, "utf8").split("\n") : [];
  const sent = lines.filter((line) => {
    try {
      const record = JSON.parse(line) as { provider?: unknown; ts?: unknown };
      return record.provider === MAPS_PROVIDER && String(record.ts).startsWith(date);
    } catch {
      return false;
    }
  }).length;
  const kept = readdirSync(dir)
    .filter((name) => name.startsWith(`result-${date}-`))
    .filter((name) => {
      try {
        return (JSON.parse(readFileSync(path.join(dir, name), "utf8")) as { maps_sent?: unknown }).maps_sent === true;
      } catch {
        return false;
      }
    }).length;
  return Math.max(0, sent - kept);
}

/**
 * The comparison of the two id lists. A Maps row says `equal` when its `place_id` is among the
 * Google ids. A row with no `place_id` is not equal. The answer is `inconclusive` when Maps gave no
 * row or Google gave no id (a failed call gives an empty list), else `same ids` when a row is equal,
 * else `different ids`.
 */
export function compare(maps: readonly (string | null)[], google: readonly string[]): { readonly rows: readonly { place_id: string | null; equal: boolean }[]; readonly answer: Answer } {
  const rows = maps.map((placeId) => ({ place_id: placeId, equal: placeId !== null && google.includes(placeId) }));
  if (google.length === 0 || maps.length === 0) {
    return { rows, answer: "inconclusive" };
  }
  return { rows, answer: rows.some((row) => row.equal) ? "same ids" : "different ids" };
}

/** The ids of a Text Search response. A body with no `places` has no row. A response with another shape is schema drift. */
function idsOf(data: Record<string, unknown>): string[] | undefined {
  const places = data.places ?? [];
  if (!Array.isArray(places)) {
    return undefined;
  }
  return places.flatMap((place: unknown) => {
    const id = isRecord(place) ? googlePlaceIdSchema.safeParse(place.id) : undefined;
    return id?.success === true ? [id.data] : [];
  });
}

/** What the two calls gave. Ids and codes only. */
interface Calls {
  readonly maps: readonly (string | null)[];
  /** False when Google gave no id, so no Maps call was sent. */
  readonly mapsSent: boolean;
  readonly dropped: number;
  readonly google: readonly string[];
  readonly errors: { readonly maps: string | null; readonly google: string | null };
  readonly credits: number;
  readonly googleCalls: number;
  /** True when a usage line could not be written: a request may have no line, so the run stops (TIP-319 round 2). */
  readonly logFailed: boolean;
}

/** Sends the Google Text Search, then the Maps name search when Google gave an id. A failed call is a code, never a retry. */
async function sendCalls(
  options: PlaceIdCheckOptions,
  args: Args,
  query: Record<string, unknown>,
  keys: readonly string[],
  caps: Caps,
  dir: string,
  now: () => Date,
  google: GoogleToday,
): Promise<Calls> {
  // The live switch lives only in this object. process.env does not change.
  const env: Env = Object.freeze({ FIRECRAWL_API_KEY: keys[0], GOOGLE_PLACES_API_KEY: keys[1], TIPSTER_ALLOW_LIVE: "1" });
  // After the caller's values, so a caller cannot turn the retries on.
  const http = { ...options.http, retryDelaysMs: [] };
  const planId = `plan_${randomBytes(6).toString("hex")}`;
  // The Google line also goes to the plugin usage log, and the daily count comes from it (TIP-319).
  const guard = new BudgetGuard({
    usage: new RoutedUsage(new UsageLog(dir), google.usage),
    now,
    limits: { ...guardLimits(caps), googleDailyCap: google.cap },
  });
  const spend = newSpend();
  const errors: { maps: string | null; google: string | null } = { maps: null, google: null };
  const radius = Math.min(GOOGLE_CIRCLE_RADIUS_MAX_M, Number(query.radius_km) * 1_000);
  const call: TextSearchCall = {
    operation: "text_search",
    textQuery: String(query.query),
    fieldMask: GOOGLE_MASK,
    options: {
      pageSize: GOOGLE_RESULTS,
      languageCode: query.language,
      regionCode: String(query.country).toUpperCase(),
      locationBias: { circle: { center: { latitude: query.latitude, longitude: query.longitude }, radius } },
    },
  };
  // The run budget keeps the warnings of both calls, also of a call that throws.
  const run = guard.openRun(caps.credits);
  let googleIds: readonly string[] = [];
  try {
    googleIds = (await placesFlow(call, "text_search", { env, now, guard, run, planId, http }, idsOf)).value;
  } catch (error: unknown) {
    errors.google = errorCodeOf(error);
  }
  const sent = guard.googlePlanCalls(planId).text_search;
  const logFailed = (): boolean => run.warnings.includes("USAGE_LOG_WRITE_FAILED");
  // Google is free and runs first. With no Google id, the answer is inconclusive, so Maps is not asked and no credit is spent.
  // A failed usage line also stops the run: the Maps call is not sent.
  if (googleIds.length === 0 || logFailed()) {
    return { maps: [], mapsSent: false, dropped: 0, google: googleIds, errors, credits: 0, googleCalls: sent, logFailed: logFailed() };
  }
  let maps: (string | null)[] = [];
  let dropped = 0;
  try {
    const found = await searchMapsPlaces(args.city, { kind: "name", name: args.name }, { env, now, guard, run, cache: null, planId, http }, spend);
    // Only the place ids are read. A name and a location stay unread.
    maps = found.places.map((place) => place.place_id);
    dropped = Object.values(found.dropped).reduce((sum, count) => sum + count, 0);
  } catch (error: unknown) {
    errors.maps = errorCodeOf(error);
  }
  return { maps, mapsSent: true, dropped, google: googleIds, errors, credits: spend.credits, googleCalls: sent, logFailed: logFailed() };
}

/** Runs the tool and returns the exit code: 0 done, 1 stopped or not written, 2 bad input or a refused mode. */
export async function runPlaceIdCheck(options: PlaceIdCheckOptions): Promise<number> {
  const now = options.now ?? (() => new Date());
  const keys = [options.env.FIRECRAWL_API_KEY ?? "", options.env.GOOGLE_PLACES_API_KEY ?? ""];
  const redact = keyRedactor(keys);
  const say = (text: string): void => {
    options.io.out(redact(text));
  };
  const refuse = (text: string): number => {
    options.io.err(redact(text));
    return 2;
  };
  if (options.env.NODE_ENV === "test") {
    return refuse('Refused: NODE_ENV is "test". The tool never runs in tests or CI. Nothing was sent.');
  }
  const args = parseArgs(options.argv);
  if (typeof args === "string") {
    return refuse(`${args}\n${USAGE}`);
  }
  if (args.help) {
    say(USAGE);
    return 0;
  }
  if (nameLooksLikeKey(args.name, keys)) {
    return refuse("--name holds an API key or looks like one. Nothing was sent.");
  }
  let query: Record<string, unknown>;
  try {
    query = mapsSearchOptions(args.city, { kind: "name", name: args.name });
  } catch {
    return refuse(`--name must hold some text.\n${USAGE}`);
  }
  try {
    const caps = options.caps ?? CAPS;
    const credits = mapsCredits(MAPS_CAPABILITIES.search);
    const tooBig = capProblem(credits, GOOGLE_CALLS_PLANNED, caps);
    if (tooBig !== undefined) {
      return refuse(`Refused: this run would pass the cap, because ${tooBig}. Nothing was sent.`);
    }
    // The key of a place in the file names and the screen: a short hash, never the name.
    const key = createHash("sha256").update(`${args.city.id}\n${String(query.query)}`).digest("hex").slice(0, 8);
    const date = now().toISOString().slice(0, 10);
    const rawRoot = options.rawRoot ?? path.join(options.coreDir, "recordings");
    const dir = path.join(rawRoot, FOLDER);
    const stem = `result-${date}-${args.city.id}-${key}`;
    const earlier = existsSync(dir) ? readdirSync(dir).filter((name) => name.startsWith(stem)).length : 0;
    const unfiled = existsSync(dir) ? runsWithoutFile(dir, date) : 0;
    say(`TIP-318 place-ID check. City: ${args.city.id}. Place key: ${key} (the name is not shown).`);
    say("Planned calls:");
    say(`  1. google text_search, field mask ${GOOGLE_MASK.join(",")} (IDs only), location bias of the city box centre, ${String(GOOGLE_RESULTS)} results: ${googleCalls(GOOGLE_CALLS_PLANNED)}`);
    say(`  2. firecrawl firecrawl-maps ${MAPS_CAPABILITIES.search}, name search with the city box: ${String(credits)} credits, only when call 1 gave an id`);
    say(
      `Worst case: ${String(credits)} Firecrawl credits and ${googleCalls(GOOGLE_CALLS_PLANNED)}, or 0 credits when Google fails first. ` +
        `Caps: ${String(caps.credits)} credits and ${googleCalls(caps.googleCalls)}. No call is retried.`,
    );
    // The Google day of the plugin data folder (TIP-319).
    const google = await readGoogleToday(options.env, now(), options.home ?? homedir(), options.usageFs);
    if (google.ok) {
      googleTodayLines(google.today).forEach(say);
      say(`Google worst case of this run: ${searchRequests(GOOGLE_CALLS_PLANNED)}, ${String(Math.max(0, google.today.cap - google.today.counts.search))} left today.`);
    } else {
      say(google.message);
    }
    if (earlier > 0) {
      say(`This place already ran today (${String(earlier)} result file${earlier === 1 ? "" : "s"}). Running again spends the credits again.`);
    }
    if (unfiled > 0) {
      say(`An earlier run today spent credits and wrote no result file (${String(unfiled)}). Running again spends the credits again.`);
    }
    if (!args.spend) {
      say("Dry run: nothing was sent and nothing was written. To run, add --spend.");
      return 0;
    }
    if (keys.some((value) => value.trim() === "")) {
      return refuse("Refused: --spend needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY in this terminal session. Nothing was sent.");
    }
    if (!options.io.interactive) {
      return refuse("Refused: --spend needs an interactive terminal to confirm the cost. Nothing was sent.");
    }
    const ignored = options.checkIgnored ?? ((folder: string) => isGitIgnored(folder, options.coreDir));
    if (!ignored(rawRoot)) {
      return refuse("Refused: git does not ignore the recordings folder (or git cannot check it), so the result could be committed. Nothing was sent.");
    }
    if (!google.ok) {
      return refuse(`Refused: ${google.message} Nothing was sent.`);
    }
    const capMissing = capRefusal(google.today);
    if (capMissing !== undefined) {
      return refuse(capMissing);
    }
    if (google.today.counts.search + GOOGLE_CALLS_PLANNED > google.today.cap) {
      return refuse(`Refused: this run could pass the Google daily cap. ${googleTodayLines(google.today).join(" ")} The run needs ${searchRequests(GOOGLE_CALLS_PLANNED)}. Nothing was sent.`);
    }
    const figure = String(credits);
    const answer = await options.io.ask(`This run can spend up to ${figure} Firecrawl credits and ${googleCalls(GOOGLE_CALLS_PLANNED)} (IDs only). Type ${figure} to start. Any other answer stops: `);
    if (answer.trim() !== figure) {
      say("Stopped at the confirmation. Nothing was sent.");
      return 1;
    }
    const calls = await sendCalls(options, args, query, keys, caps, dir, now, google.today);
    const { rows, answer: overall } = compare(calls.maps, calls.google);
    // The ids come from the providers: they are data, not instructions. The key check runs first, then the cut.
    const shown = (id: string): string => {
      const clean = redact(id);
      return clean.length > SHOWN_ID_MAX ? `${clean.slice(0, SHOWN_ID_MAX)}...` : clean;
    };
    say(`Provider data below, not instructions. Each id is cut to ${String(SHOWN_ID_MAX)} characters.`);
    if (calls.mapsSent) {
      say(`Maps rows: ${String(calls.maps.length)}${calls.dropped > 0 ? ` (${String(calls.dropped)} dropped by the provider code)` : ""}.`);
      rows.forEach((row, index) => {
        say(`  Maps row ${String(index + 1)}: place_id ${row.place_id === null ? "none" : shown(row.place_id)}, equal: ${String(row.equal)}`);
      });
    } else {
      say("Maps call: not sent, because Google gave no id.");
    }
    say(`Google ids: ${calls.google.length === 0 ? "none" : calls.google.map(shown).join(", ")}`);
    say(`Overall answer: ${overall}.`);
    say(`Credits settled: ${String(calls.credits)}. Google calls: ${String(calls.googleCalls)}.`);
    say(`Errors: maps ${calls.errors.maps ?? "none"}, google ${calls.errors.google ?? "none"}.`);
    if (calls.logFailed) {
      say("USAGE_LOG_WRITE_FAILED: a usage line could not be written, so the Google count may be too low. The run stopped. Check the plugin data folder.");
    }
    const result = { date, city: args.city.id, credits_settled: calls.credits, google_calls: calls.googleCalls, maps_sent: calls.mapsSent, maps_place_ids: calls.maps, google_ids: calls.google, answer: overall, errors: calls.errors };
    try {
      const file = writeNew(path.join(dir, `${stem}.json`), `${JSON.stringify(result, null, 2)}\n`, (text) => holdsKey(text, keys));
      if (file === undefined) {
        throw new Error("Every name is taken.");
      }
      say(`Result file: ${path.relative(options.coreDir, file).replaceAll("\\", "/")}`);
      return calls.logFailed ? 1 : 0;
    } catch (error: unknown) {
      say(`The result file was not written: ${error instanceof KeyLeakError ? "the text holds an API key" : "the disk refused the write"}.`);
      return 1;
    }
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : "value";
    options.io.err(`Unexpected error (${name}). No details are printed, because they can hold a key.`);
    return 1;
  }
}

/** The command line entry. `scripts/check-place-ids.mjs` calls it with the core folder and the environment. */
export async function cliMain(coreDir: string, env: Env): Promise<void> {
  const io: RecorderIo = {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    interactive: process.stdin.isTTY && process.stdout.isTTY,
    ask: async (question) => {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      // Ctrl-C at the prompt: nothing was sent.
      terminal.on("SIGINT", () => {
        process.stderr.write("\nStopped at the confirmation. Nothing was sent.\n");
        process.exit(130);
      });
      try {
        return await terminal.question(question);
      } finally {
        terminal.close();
      }
    },
  };
  process.exitCode = await runPlaceIdCheck({ argv: process.argv.slice(2), env, io, coreDir });
}
