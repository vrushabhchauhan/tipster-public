// TIP-309 record mode: the tool that a maintainer runs in TIP-311 with real keys.
//
// Usage (in core/):
//   npm run record-trends                       dry run: prints every planned call, sends nothing
//   npm run record-trends -- --city goa         dry run of one city (--city can repeat)
//   npm run record-trends -- --spend            records, after a typed confirmation
//   npm run record-trends -- --spend --transcripts   adds the reel transcript test (TIP-229, T-1)
//
// Rules (docs/notes/tip-309.md, as docs/notes/tip-209.md):
// - A dry run is the default. Nothing leaves the process and no file is written without --spend,
//   an interactive terminal and a typed confirmation of the worst-case credits.
// - Keys come only from FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY in the environment that the
//   launcher passes. No key is printed or written. No child process gets a key.
// - NODE_ENV "test" refuses every mode.
// - The session cap is 1,200 Firecrawl credits for all runs. The spend so far is the higher of the
//   committed total (core/fixtures/trend-spend.json) and the usage logs in core/recordings/trends.
//   A run that could pass the cap does not start. A run is written as "started" with 240 credits
//   before it sends, and as "settled" after.
// - Each run is the same run function as `trend_scout`, with every cache off, at most 240 credits
//   and 23 Google calls.
// - The daily cap comes from `TIPSTER_GOOGLE_DAILY_CAP` in the terminal, the same number as the plugin setting.
//   --spend is refused when it is unset or not valid (TIP-319 round 2). The count adds up every `tipster-*` data folder.
// - Google counts its daily quota per class: 13 Text Search and 10 Place Details requests are the most of
//   one run. The recorder reads today's count (Pacific day) from the plugin data folder, shows it as
//   "Google today", refuses a run that could pass the daily cap, writes its Google calls to that usage log
//   too, and does not start a spending run when it cannot read that folder (TIP-319).
// - Each Firecrawl response becomes a scrubbed `recorded` fixture and a line of
//   core/fixtures/trend-manifest.jsonl. The raw responses stay in the git-ignored recordings folder.
//   A raw Maps response keeps the same parts as its fixture, because it holds Google Maps data:
//   a Maps row keeps its ids, with the place id as its name and the city box centre as its location.
// - No Google response is kept, and no file holds Google content. The manifest gets the Google
//   place ids that the run resolved.
//
// - With --transcripts, the recorder asks AnyAPI `instagram/media-transcript` for at most 10 Instagram
//   posts that the Bengaluru and Mumbai runs showed as evidence, never Goa. Each call is held in the
//   spend file as "started" with 10 credits before it is sent, and as "settled" after. No retry.
//
// `scripts/record-trends.mjs` bundles this file with esbuild and runs cliMain().
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import type { Env } from "../src/env.js";
import { BudgetGuard } from "../src/net/budget/guard.js";
import { UsageLog, type UsageFs } from "../src/net/budget/usage-log.js";
import type { HttpDeps } from "../src/net/clients/http.js";
import { hashtagSeeds, LOCATION_CALLS_MAX } from "../src/providers/firecrawl/anyapi-instagram.js";
import { redditSeeds } from "../src/providers/firecrawl/anyapi-reddit.js";
import { cleanMapsName, MAPS_CAPABILITIES, mapsCredits } from "../src/providers/firecrawl/firecrawl-maps.js";
import { ANYAPI_PROVIDER, socialCredits, SOCIAL_CAPABILITIES } from "../src/providers/firecrawl/social.js";
import { googlePlacesLookup, type PlacesContext } from "../src/providers/google-places/index.js";
import { cityById, type CityConfig } from "../src/regions/index.js";
import { addDays, dateIn } from "../src/tools/trends/handler.js";
import { DEFAULT_CATEGORIES, openTrendBudget, runTrend, TOP_MAX, TREND_RUN_CREDITS_MAX, type TrendPlaces, type TrendRunReport } from "../src/tools/trends/run.js";
import { LOOKUPS_MAX } from "../src/trends/lexicon.js";
import { MAPS_NAME_SEARCHES_MAX, MAPS_TREND_CALLS_MAX } from "../src/trends/maps-trend.js";
import { plainPlaceName } from "../src/trends/resolve.js";
import { errorCodeOf } from "../src/net/clients/errors.js";
import { callAlexandria, type AlexandriaCall, type AlexandriaResult } from "../src/net/clients/firecrawl.js";
import { Capture, holdsKey, installCapture, keyRedactor, type Exchange } from "./record-prices/capture.js";
import { capRefusal, googleTodayLines, readGoogleToday, RoutedUsage, runsByGoogle, type GoogleToday } from "./record-prices/google-day.js";
import { fixtureFolder, KeyLeakError, spendSoFar, TokenPlaceholders, writeChecked, writeFixture, writeRawExchange } from "./record-prices/output.js";
import { isGitIgnored, sigintHandler, type Interrupt, type RecorderIo } from "./record-prices.js";
import { FIRECRAWL_ORIGIN, fixtureExchange, isNameSearch, rawExchange, requestOf } from "./record-trends/fixtures.js";
import {
  keptTranscript,
  TRANSCRIPT_CAPABILITY,
  TRANSCRIPT_CREDITS,
  transcriptCallsMax,
  transcriptCandidates,
  transcriptFixtureExchange,
  transcriptLocalCopy,
  transcriptPlanLines,
  type CityPlaces,
  type TranscriptCandidate,
} from "./record-trends/transcripts.js";

/** The most Firecrawl credits of all trend recording runs (plan §6, TIP-311). */
export const SESSION_CREDIT_CAP = 1_200;

/** The most Google calls of one run: 2 seed searches, 11 lookups and 10 Place Details. */
export const RUN_GOOGLE_CALLS_MAX = DEFAULT_CATEGORIES.length + LOOKUPS_MAX + TOP_MAX;

/** The most Google requests of each quota class in one run: 2 seed and 11 lookup searches, and 10 Place Details. */
export const RUN_GOOGLE_CLASSES = { search: DEFAULT_CATEGORIES.length + LOOKUPS_MAX, details: TOP_MAX } as const;

/** The cities of a run with no --city. */
export const DEFAULT_CITIES: readonly string[] = ["bengaluru", "mumbai", "goa"];

/** The trip window of a recording run, in days: the largest that `trend_scout` takes. */
export const WINDOW_DAYS = 30;

/** The committed spend total, in core/fixtures. Its name does not start with `recorded-`. */
export const TREND_SPEND_NAME = "trend-spend.json";

/** The manifest of the recorded trend fixtures, in core/fixtures. */
export const TREND_MANIFEST_NAME = "trend-manifest.jsonl";

const LOCK_NAME = "record.lock";

/** Error codes after which no further run starts. */
const STOP_CODES: ReadonlySet<string> = new Set(["BUDGET_EXCEEDED", "LIVE_CALL_BLOCKED", "AUTH_MISSING", "AUTH_FAILED", "STORAGE_ERROR"]);

/** Budget warnings after which the transcript step stops, as the trend loop does (M2-CEO-21 rule 5). */
const STOP_WARNINGS: ReadonlySet<string> = new Set(["COST_ABOVE_ESTIMATE", "USAGE_LOG_WRITE_FAILED"]);

export const USAGE = [
  "Usage: npm run record-trends -- [--city <id>]... [--spend] [--transcripts]",
  "  With no --spend, the tool prints the plan and sends nothing.",
  "  --spend needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY, a terminal, and a typed confirmation.",
  "  --transcripts adds up to 10 reel transcript calls (100 credits) for Bengaluru and Mumbai after the runs. Goa never adds one.",
].join("\n");

/** Inputs of one recorder run. */
export interface TrendRecorderOptions {
  readonly argv: readonly string[];
  readonly env: Env;
  readonly io: RecorderIo;
  /** The core folder. The defaults of the two folders below are inside it. */
  readonly coreDir: string;
  /** The git-ignored folder for raw responses, usage logs and the lock. Defaults to `<coreDir>/recordings`. */
  readonly rawRoot?: string;
  /** The fixtures folder. Defaults to `<coreDir>/fixtures`. */
  readonly fixturesRoot?: string;
  readonly now?: () => Date;
  /** HTTP timing values. Tests remove the waits. */
  readonly http?: Pick<HttpDeps, "sleep" | "timeoutMs" | "retryDelaysMs">;
  readonly interrupt?: Interrupt;
  /** True when git ignores `dir`. */
  readonly checkIgnored?: (dir: string) => boolean;
  /** The home folder, for the default plugin data folder. Defaults to the home folder of the user. Tests give a temporary folder. */
  readonly home?: string;
  /** File system calls of the plugin usage log. Tests inject faults. */
  readonly usageFs?: UsageFs;
}

/** One run in the spend file. Numbers and ids only: no key, no query value. */
export interface TrendSpendRun {
  readonly city: string;
  readonly started_at: string;
  /** `started`: the worst case of a run that has not settled. */
  readonly state: "started" | "settled";
  readonly credits: number;
}

interface Args {
  readonly cities: readonly CityConfig[];
  readonly spend: boolean;
  readonly transcripts: boolean;
  readonly help: boolean;
}

function parseArgs(argv: readonly string[]): Args | string {
  const ids: string[] = [];
  let spend = false;
  let transcripts = false;
  let help = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    if (arg === "--spend") {
      spend = true;
    } else if (arg === "--transcripts") {
      transcripts = true;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--city") {
      ids.push(argv[++index] ?? "");
    } else {
      return "Unknown option. Only --city, --spend, --transcripts and --help exist.";
    }
  }
  const cities: CityConfig[] = [];
  for (const id of ids.length === 0 ? DEFAULT_CITIES : ids) {
    const city = cityById(id);
    if (city === undefined) {
      return "--city must be a city id of the region.";
    }
    cities.push(city);
  }
  return { cities, spend, transcripts, help };
}

/**
 * The committed spend runs, `missing` when there is no file, `unreadable` when it does not parse or a
 * run has no city, credits that are not a whole number of 0 or more, or an unknown state (item 40).
 */
export function readTrendSpend(fixturesRoot: string): TrendSpendRun[] | "missing" | "unreadable" {
  const file = path.join(fixturesRoot, TREND_SPEND_NAME);
  if (!existsSync(file)) {
    return "missing";
  }
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as { runs?: unknown };
    const runs = value.runs as readonly Partial<TrendSpendRun>[];
    const valid = runs.every(
      (run) => typeof run.city === "string" && Number.isSafeInteger(run.credits) && (run.credits ?? -1) >= 0 && (run.state === "started" || run.state === "settled"),
    );
    return valid ? (runs as TrendSpendRun[]) : "unreadable";
  } catch {
    return "unreadable";
  }
}

const totalOf = (runs: readonly TrendSpendRun[]): number => runs.reduce((sum, run) => sum + run.credits, 0);

function writeTrendSpend(fixturesRoot: string, runs: readonly TrendSpendRun[], holds: (text: string) => boolean): void {
  const value = {
    note: "TIP-309 trend recorder spend total for every run. Written by scripts/record-trends.ts. Do not edit.",
    cap_credits: SESSION_CREDIT_CAP,
    total_credits: totalOf(runs),
    runs,
  };
  // A temporary file and a rename (item 41): a crash mid-write leaves the old file whole.
  const file = path.join(fixturesRoot, TREND_SPEND_NAME);
  writeChecked(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`, holds);
  renameSync(`${file}.tmp`, file);
}

/** Appends one manifest line (item 41): the earlier lines are never rewritten. */
function appendManifest(fixturesRoot: string, entry: Record<string, unknown>, holds: (text: string) => boolean): void {
  const file = path.join(fixturesRoot, TREND_MANIFEST_NAME);
  const line = `${JSON.stringify(entry)}\n`;
  if (holds(line)) {
    throw new KeyLeakError(file);
  }
  appendFileSync(file, line, { mode: 0o600 });
}

/** The planned calls of one city: the fixed ones in full, the others with their largest number. */
export function plannedCalls(city: CityConfig): string[] {
  const credits = (value: number): string => `${String(value)} credits`;
  const social = socialCredits(SOCIAL_CAPABILITIES.hashtag);
  const maps = mapsCredits(MAPS_CAPABILITIES.search);
  const trend = mapsCredits(MAPS_CAPABILITIES.trend);
  return [
    ...hashtagSeeds(city).map((seed) => `firecrawl anyapi ${SOCIAL_CAPABILITIES.hashtag} #${seed.hashtag}: ${credits(social)}`),
    ...redditSeeds(city).map((seed) => `firecrawl anyapi ${SOCIAL_CAPABILITIES.subreddit} r/${seed.subreddit} "${seed.query}": ${credits(socialCredits(SOCIAL_CAPABILITIES.subreddit))}`),
    ...DEFAULT_CATEGORIES.map((category) => `google text_search "${category} in ${city.name}"`),
    `google text_search by name: at most ${String(LOOKUPS_MAX)}`,
    `firecrawl anyapi ${SOCIAL_CAPABILITIES.location}: at most ${String(LOCATION_CALLS_MAX)}, ${credits(LOCATION_CALLS_MAX * socialCredits(SOCIAL_CAPABILITIES.location))}`,
    `google place_details (rating): at most ${String(TOP_MAX)}`,
    ...DEFAULT_CATEGORIES.map((category) => `firecrawl firecrawl-maps ${MAPS_CAPABILITIES.search} "${category} in ${city.name}": ${credits(maps)}`),
    `firecrawl firecrawl-maps ${MAPS_CAPABILITIES.search} by name: at most ${String(MAPS_NAME_SEARCHES_MAX)}, ${credits(MAPS_NAME_SEARCHES_MAX * maps)}`,
    `firecrawl firecrawl-maps ${MAPS_CAPABILITIES.trend}: at most ${String(MAPS_TREND_CALLS_MAX)}, ${credits(MAPS_TREND_CALLS_MAX * trend)}`,
  ];
}

/** What the recorder knows about earlier runs. */
interface Spent {
  readonly runs: readonly TrendSpendRun[];
  /** The higher of the committed total and the usage logs. */
  readonly credits: number;
  /** The credits of the usage logs before the current UTC month. */
  readonly otherMonths: number;
  /** Why --spend must refuse, or undefined. */
  readonly unknown: string | undefined;
}

async function spentSoFar(logDir: string, fixturesRoot: string, now: Date): Promise<Spent> {
  const logs = await spendSoFar(logDir, now);
  const file = readTrendSpend(fixturesRoot);
  const runs = typeof file === "string" ? [] : file;
  const recorded = existsSync(path.join(fixturesRoot, TREND_MANIFEST_NAME));
  let unknown: string | undefined;
  if (logs.unknown || logs.unreadable > 0) {
    unknown = "the usage logs in core/recordings/trends cannot be read";
  } else if (file === "unreadable") {
    unknown = `core/fixtures/${TREND_SPEND_NAME} does not parse`;
  } else if (recorded && (file === "missing" || !logs.found)) {
    unknown = `the trend manifest exists, but core/fixtures/${TREND_SPEND_NAME} or the usage logs are missing`;
  }
  return { runs, credits: Math.max(logs.all.credits, totalOf(runs)), otherMonths: logs.all.credits - logs.thisMonth.credits, unknown };
}

/** The Google calls of a run, and the Maps name query of each named place with its stand-in. */
function trackedPlaces(city: CityConfig, standIns: Map<string, string>): TrendPlaces {
  const details = async (placeId: string, kind: "rating", ctx: PlacesContext, options?: { region?: string }) => {
    const place = await googlePlacesLookup.details(placeId, kind, ctx, options);
    if (place.name !== null) {
      standIns.set(`${cleanMapsName(plainPlaceName(place.name))}, ${city.name}`, `${place.place_id}, ${city.name}`);
    }
    return place;
  };
  return { seedSearch: googlePlacesLookup.seedSearch, search: googlePlacesLookup.search, details: details as TrendPlaces["details"] };
}

interface CityFiles {
  readonly fixtures: number;
  readonly problems: number;
}

interface Recording {
  readonly city: CityConfig;
  readonly date: string;
  readonly fixturesRoot: string;
  readonly runDir: string;
  readonly status: string;
  readonly tokens: TokenPlaceholders;
  readonly holds: (text: string) => boolean;
  readonly say: (text: string) => void;
}

/** Writes the raw copies, the fixtures and the manifest lines of the Firecrawl exchanges of one run. */
function writeCityFiles(recording: Recording, exchanges: readonly Exchange[], standIns: ReadonlyMap<string, string>): CityFiles {
  const { city, date, fixturesRoot, status, tokens, holds, say } = recording;
  const firecrawl = exchanges.filter((exchange) => exchange.url.startsWith(FIRECRAWL_ORIGIN));
  let problems = 0;
  // The attempts of one request have the same body: the last one is the answer of the call.
  const calls = new Map<string, { final: Exchange; attempts: Exchange[] }>();
  for (const exchange of firecrawl) {
    const key = exchange.requestBody ?? "";
    calls.set(key, { final: exchange, attempts: [...(calls.get(key)?.attempts ?? []), exchange] });
  }
  let written = 0;
  for (const { final, attempts } of calls.values()) {
    const call = requestOf(final);
    if (call === undefined) {
      problems += 1;
      continue;
    }
    const standIn = isNameSearch(call) ? standIns.get(String(call.options.query)) : undefined;
    try {
      for (const attempt of attempts) {
        writeRawExchange(recording.runDir, rawExchange(attempt, call, city, standIn), holds);
      }
      const kept = fixtureExchange(final, call, city, standIn);
      const outcome =
        kept === undefined
          ? undefined
          : writeFixture(
              fixturesRoot,
              {
                backend: "firecrawl",
                provider: call.provider,
                capability: call.capability,
                date,
                name: `recorded-${date}-trend-${city.id}-${String(final.seq)}`,
                note: (replaced) =>
                  `Recorded by scripts/record-trends.ts (TIP-309) on ${date} for ${city.id}. Only the fields that the readers read are kept, and post texts are masked. ` +
                  (isNameSearch(call) ? "The query of this name search holds the Google place id in place of Google's name. " : "") +
                  `Scrubbed with scripts/scrub-fixture.ts. ${String(replaced)} high-entropy tokens replaced. The CEO reviews this file before it is committed.`,
              },
              kept,
              tokens,
              holds,
            );
      if (outcome?.ok !== true) {
        problems += 1;
        say(`Fixture not written for ${fixtureFolder("firecrawl", call.provider, call.capability)} call ${String(final.seq)}.`);
        continue;
      }
      written += 1;
      appendManifest(
        fixturesRoot,
        { file: outcome.relative, date, city: city.id, run_status: status, provider: call.provider, capability: call.capability, http_status: final.status, attempts: attempts.length },
        holds,
      );
    } catch {
      problems += 1;
      say(`A file of call ${String(final.seq)} was not written: the text failed the key check, or the disk refused the write.`);
    }
  }
  return { fixtures: written, problems };
}

function statusOf(report: TrendRunReport): "ok" | "partial" | "error" {
  if (report.data === null) {
    return "error";
  }
  return report.errors.length === 0 ? "ok" : "partial";
}

/** What the transcript step needs from the session. */
interface TranscriptStep {
  /** The credits that the maintainer typed: the session may settle no more than this. */
  readonly ceiling: number;
  /** The credits that were settled before this session started. */
  readonly baseline: number;
  readonly options: TrendRecorderOptions;
  readonly candidates: readonly TranscriptCandidate[];
  readonly liveEnv: Env;
  readonly guard: BudgetGuard;
  readonly capture: Capture;
  readonly runs: TrendSpendRun[];
  readonly date: string;
  readonly runDir: string;
  readonly fixturesRoot: string;
  readonly tokens: TokenPlaceholders;
  readonly holds: (text: string) => boolean;
  readonly say: (text: string) => void;
  readonly now: () => Date;
}

/**
 * The transcript step (TIP-229): one call for each candidate post, in order. A call is held in the
 * spend file as "started" with 10 credits before it is sent, and settled after with the credits that
 * the response stated, or 10 when it stated none. A call whose held credits would pass the typed
 * figure or the session cap is not sent. The step stops after a call that settled more than its hold,
 * and on a budget warning, as the trend loop does (M2-CEO-21 rule 5). No retry is sent and no other capability is tried: a miss is a manifest line. Returns why the step
 * stopped, or null.
 */
async function transcriptStep(step: TranscriptStep): Promise<string | null> {
  const { options, candidates, guard, capture, runs, say, holds, fixturesRoot } = step;
  say("");
  if (candidates.length === 0) {
    say("Transcript step: 0 calls, because no listed place of the Bengaluru and Mumbai runs has an Instagram post link as evidence.");
    return null;
  }
  say(`Transcript step: ${String(candidates.length)} calls, at most ${String(TRANSCRIPT_CREDITS)} credits each.`);
  let index = 0;
  for (const candidate of candidates) {
    index += 1;
    if (options.interrupt?.requested === true) {
      return "INTERRUPTED (Ctrl-C)";
    }
    if (totalOf(runs) + TRANSCRIPT_CREDITS > SESSION_CREDIT_CAP) {
      say(`The session cap of ${String(SESSION_CREDIT_CAP)} credits would be passed, so no more transcript calls are sent. ${String(index - 1)} of ${String(candidates.length)} were sent.`);
      return "CAP_REACHED in the transcript step";
    }
    if (totalOf(runs) - step.baseline + TRANSCRIPT_CREDITS > step.ceiling) {
      say(`The typed figure of ${String(step.ceiling)} credits would be passed, so no more transcript calls are sent. ${String(index - 1)} of ${String(candidates.length)} were sent.`);
      return "TYPED_FIGURE_REACHED in the transcript step";
    }
    const started: TrendSpendRun = { city: `transcript:${candidate.city}`, started_at: step.now().toISOString(), state: "started", credits: TRANSCRIPT_CREDITS };
    // Before the call is sent, the committed total holds its worst case.
    writeTrendSpend(fixturesRoot, [...runs, started], holds);
    const first = capture.exchanges.length;
    const call: AlexandriaCall = { provider: ANYAPI_PROVIDER, capability: TRANSCRIPT_CAPABILITY, options: { url: candidate.link } };
    let settled = 0;
    let answer: AlexandriaResult | undefined;
    let code: string | undefined;
    let warning: string | undefined;
    try {
      // beforeRetry refuses every retry: a retry would cost more than the credits that the call holds.
      const http = { env: step.liveEnv, ...options.http, beforeRetry: () => Promise.resolve(false) };
      const metered = await guard.run(
        { provider: call.provider, capability: call.capability, charge: { backend: "firecrawl", credits: TRANSCRIPT_CREDITS } },
        async () => {
          const result = await callAlexandria(call, http);
          return { value: result, creditsUsed: result.creditsCost, attempts: result.attempts };
        },
        (credits) => {
          settled = credits;
        },
      );
      answer = metered.value;
      warning = metered.warnings.find((item) => STOP_WARNINGS.has(item));
    } catch (error: unknown) {
      code = errorCodeOf(error);
    }
    runs.push({ ...started, state: "settled", credits: settled });
    writeTrendSpend(fixturesRoot, runs, holds);
    const kept = answer === undefined ? { text: "", flags: [], found: false } : keptTranscript(answer.data);
    let file: string | null = null;
    try {
      const sent = capture.exchanges.slice(first).filter((exchange) => exchange.url.startsWith(FIRECRAWL_ORIGIN));
      for (const exchange of sent) {
        writeRawExchange(step.runDir, exchange, holds);
      }
      writeChecked(path.join(step.runDir, "transcripts", `${String(first)}-${candidate.city}.json`), transcriptLocalCopy(candidate, kept), holds);
      if (answer !== undefined) {
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- an answer always has its exchange
        const last = sent[sent.length - 1]!;
        const outcome = writeFixture(
          fixturesRoot,
          {
            backend: "firecrawl",
            provider: call.provider,
            capability: call.capability,
            date: step.date,
            name: `recorded-${step.date}-transcript-${candidate.city}-${String(last.seq)}`,
            note: (replaced) =>
              `Recorded by scripts/record-trends.ts (TIP-229) on ${step.date} for ${candidate.city}. Only the transcript text length is kept: the masked text stays in the recordings folder. ` +
              `Scrubbed with scripts/scrub-fixture.ts. ${String(replaced)} high-entropy tokens replaced. The CEO reviews this file before it is committed.`,
          },
          transcriptFixtureExchange(last, { provider: call.provider, capability: call.capability, options: call.options }, kept, answer.creditsCost),
          step.tokens,
          holds,
        );
        file = outcome.ok ? outcome.relative : null;
        if (!outcome.ok) {
          say(`Fixture not written for transcript ${String(index)}.`);
        }
      }
    } catch {
      say(`A file of transcript ${String(index)} was not written: the text failed the key check, or the disk refused the write.`);
    }
    // The manifest line is written also after a refused file: it records the credits that were spent.
    try {
      appendManifest(
        fixturesRoot,
        { kind: "transcript", file, date: step.date, city: candidate.city, rank: candidate.rank, url: candidate.link, found: kept.found, text_length: kept.text.length, credits: settled },
        holds,
      );
    } catch {
      say(`The manifest line of transcript ${String(index)} was not written: the disk refused the write.`);
    }
    say(`Transcript ${String(index)} of ${String(candidates.length)} (${candidate.city}, place ${String(candidate.rank)}): ${kept.found ? "found" : "miss"}, ${String(settled)} credits. Error: ${code ?? "none"}.`);
    if (code !== undefined && STOP_CODES.has(code)) {
      return `${code} at transcript ${String(index)}`;
    }
    // The guard raises COST_ABOVE_ESTIMATE for every settled cost above the 10 held credits.
    if (warning !== undefined) {
      return `${warning} at transcript ${String(index)}`;
    }
  }
  return null;
}

/** The runs after the confirmation and the lock. Returns the exit code. */
async function record(
  options: TrendRecorderOptions,
  cities: readonly CityConfig[],
  spent: Spent,
  logDir: string,
  fixturesRoot: string,
  say: (text: string) => void,
  ceiling: number | undefined,
  google: GoogleToday,
): Promise<number> {
  const now = options.now ?? (() => new Date());
  const keys = [options.env.FIRECRAWL_API_KEY, options.env.GOOGLE_PLACES_API_KEY];
  const holds = (text: string): boolean => holdsKey(text, keys);
  // The live switch lives only in this object. process.env does not change.
  const liveEnv: Env = Object.freeze({ FIRECRAWL_API_KEY: keys[0], GOOGLE_PLACES_API_KEY: keys[1], TIPSTER_ALLOW_LIVE: "1" });
  const startedAt = now().toISOString();
  const runDir = path.join(logDir, startedAt.replace(/[:.]/gu, "-"));
  const monthly = Math.max(0, SESSION_CREDIT_CAP - spent.otherMonths);
  // The Google lines also go to the plugin usage log, and the daily count comes from it (TIP-319).
  const guard = new BudgetGuard({
    usage: new RoutedUsage(new UsageLog(logDir), google.usage),
    now,
    limits: { firecrawlMonthlyMax: monthly, firecrawlMonthlyWarn: monthly, googleDailyCap: google.cap },
  });
  const capture = new Capture(keyRedactor(keys), now);
  const tokens = new TokenPlaceholders();
  const runs = [...spent.runs];
  // Credits that only the usage logs know count in the committed total too.
  if (spent.credits > totalOf(runs)) {
    runs.push({ city: "earlier-runs-in-usage-logs", started_at: startedAt, state: "settled", credits: spent.credits - totalOf(runs) });
  }
  const baseline = totalOf(runs);
  let stopped: string | null = null;
  const placesOf: CityPlaces[] = [];
  const restore = installCapture(capture);
  try {
    for (const city of cities) {
      if (options.interrupt?.requested === true) {
        stopped = "INTERRUPTED (Ctrl-C)";
        break;
      }
      const before = totalOf(runs);
      if (before + TREND_RUN_CREDITS_MAX > SESSION_CREDIT_CAP) {
        stopped = `CAP_REACHED before ${city.id}`;
        break;
      }
      // The Google day is read again before each run: another session can have used it (TIP-319).
      const today = await readGoogleToday(options.env, now(), options.home ?? homedir(), options.usageFs);
      if (!today.ok) {
        stopped = `GOOGLE_COUNT_UNKNOWN before ${city.id}`;
        break;
      }
      if (runsByGoogle(today.today, RUN_GOOGLE_CLASSES) === 0) {
        stopped = `GOOGLE_DAILY_CAP before ${city.id}`;
        break;
      }
      const started: TrendSpendRun = { city: city.id, started_at: now().toISOString(), state: "started", credits: TREND_RUN_CREDITS_MAX };
      // Before anything is sent, the committed total holds the worst case of the run.
      writeTrendSpend(fixturesRoot, [...runs, started], holds);
      say(`Running ${city.id} ...`);
      const first = capture.exchanges.length;
      const standIns = new Map<string, string>();
      const budget = openTrendBudget(guard);
      const start = dateIn(now(), city.time_zone);
      const clock = performance.now();
      const report = await runTrend(
        { city, window: { start, end: addDays(start, WINDOW_DAYS - 1) }, windowDays: WINDOW_DAYS, limit: TOP_MAX, planId: `plan_${randomBytes(6).toString("hex")}` },
        { env: liveEnv, now, guard, budget, cache: null, refresh: true, http: options.http, places: trackedPlaces(city, standIns) },
      );
      const seconds = Math.round((performance.now() - clock) / 1_000);
      const status = statusOf(report);
      const date = startedAt.slice(0, 10);
      const files = writeCityFiles({ city, date, fixturesRoot, runDir, status, tokens, holds, say }, capture.exchanges.slice(first), standIns);
      appendManifest(fixturesRoot, { date, city: city.id, run_status: status, credits: budget.spent, place_ids: report.placeIds }, holds);
      runs.push({ ...started, state: "settled", credits: budget.spent });
      writeTrendSpend(fixturesRoot, runs, holds);
      placesOf.push({ city: city.id, places: report.data?.places ?? [] });
      const google = report.data?.google_calls;
      say(
        `${city.id}: ${status}. ${String(budget.spent)} credits, ${google === undefined ? "?" : String(google.text_search_pro)} Text Search, ` +
          `${google === undefined ? "?" : String(google.place_details_enterprise)} Place Details, ${String(seconds)} s, ` +
          `${String(report.data?.places.length ?? 0)} places, ${String(report.data?.events.length ?? 0)} events, ` +
          `${String(files.fixtures)} fixtures, ${String(files.problems)} problems. Errors: ${report.errors.map((error) => `${error.code} ${error.source}`).join(", ") || "none"}.`,
      );
      const stopCode = report.errors.find((error) => STOP_CODES.has(error.code))?.code ?? report.warnings.find((code) => code === "COST_ABOVE_ESTIMATE" || code === "USAGE_LOG_WRITE_FAILED");
      if (stopCode !== undefined) {
        stopped = `${stopCode} at ${city.id}`;
        break;
      }
    }
    if (ceiling !== undefined && stopped === null) {
      stopped = await transcriptStep({
        ceiling,
        baseline,
        options,
        candidates: transcriptCandidates(placesOf),
        liveEnv,
        guard,
        capture,
        runs,
        date: startedAt.slice(0, 10),
        runDir,
        fixturesRoot,
        tokens,
        holds,
        say,
        now,
      });
    }
  } finally {
    restore();
  }
  say(`All runs: ${String(totalOf(runs))} of ${String(SESSION_CREDIT_CAP)} credits. Raw responses: ${path.relative(options.coreDir, runDir).replaceAll("\\", "/")}.`);
  if (stopped !== null) {
    say(`Stopped: ${stopped}.`);
  }
  return stopped === null ? 0 : 1;
}

/**
 * The most credits of the transcript step: its planned calls, as many as fit under the cap after
 * `credits` spent and `runs` runs. 0 without --transcripts.
 */
function transcriptCredits(args: Args, credits: number, runs: number): number {
  const room = Math.max(0, Math.floor((SESSION_CREDIT_CAP - credits - runs * TREND_RUN_CREDITS_MAX) / TRANSCRIPT_CREDITS));
  return args.transcripts ? Math.min(transcriptCallsMax(args.cities.map((city) => city.id)), room) * TRANSCRIPT_CREDITS : 0;
}

/** How many of `cities` runs fit under the cap after `credits` spent. */
function runsAllowed(cities: number, credits: number): number {
  return Math.max(0, Math.min(cities, Math.floor((SESSION_CREDIT_CAP - credits) / TREND_RUN_CREDITS_MAX)));
}

/** Takes the lock file, or returns undefined when another run holds it. */
function takeLock(dir: string): (() => void) | undefined {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, LOCK_NAME);
  try {
    closeSync(openSync(file, "wx", 0o600));
  } catch {
    return undefined;
  }
  return () => {
    try {
      unlinkSync(file);
    } catch {
      // The lock is already gone.
    }
  };
}

/**
 * Runs the recorder and returns the exit code: 0 done, 1 stopped or refused at the prompt,
 * 2 bad input or a refused mode.
 */
export async function runTrendRecorder(options: TrendRecorderOptions): Promise<number> {
  const redact = keyRedactor([options.env.FIRECRAWL_API_KEY, options.env.GOOGLE_PLACES_API_KEY]);
  const say = (text: string): void => {
    options.io.out(redact(text));
  };
  const refuse = (text: string): number => {
    options.io.err(redact(text));
    return 2;
  };
  if (options.env.NODE_ENV === "test") {
    return refuse('Refused: NODE_ENV is "test". The recorder never runs in tests or CI. Nothing was sent.');
  }
  const args = parseArgs(options.argv);
  if (typeof args === "string") {
    return refuse(`${args}\n${USAGE}`);
  }
  if (args.help) {
    say(USAGE);
    return 0;
  }
  const interrupt = options.interrupt ?? { requested: false, running: false };
  let release: (() => void) | undefined;
  try {
    const now = options.now ?? (() => new Date());
    const rawRoot = options.rawRoot ?? path.join(options.coreDir, "recordings");
    // A folder of its own, so the price recorder does not count trend credits against its caps.
    const logDir = path.join(rawRoot, "trends");
    const fixturesRoot = options.fixturesRoot ?? path.join(options.coreDir, "fixtures");
    const spent = await spentSoFar(logDir, fixturesRoot, now());
    const home = options.home ?? homedir();
    const google = await readGoogleToday(options.env, now(), home, options.usageFs);
    // Runs that fit in what is left of the daily cap of each class. Without a count, no run is planned for the dry run to refuse.
    const byGoogle = google.ok ? runsByGoogle(google.today, RUN_GOOGLE_CLASSES) : Number.POSITIVE_INFINITY;
    const runs = Math.min(runsAllowed(args.cities.length, spent.credits), byGoogle);
    const extra = transcriptCredits(args, spent.credits, runs);
    say(`TIP-309 trend recording. Cities: ${args.cities.map((city) => city.id).join(", ")}. Window: ${String(WINDOW_DAYS)} days from today.`);
    for (const city of args.cities) {
      say("");
      say(`${city.id}: at most ${String(TREND_RUN_CREDITS_MAX)} Firecrawl credits and ${String(RUN_GOOGLE_CALLS_MAX)} Google calls.`);
      plannedCalls(city).forEach((line, index) => {
        say(`  ${String(index + 1)}. ${line}`);
      });
    }
    if (args.transcripts) {
      say("");
      transcriptPlanLines(args.cities.map((city) => city.id), extra / TRANSCRIPT_CREDITS).forEach((line) => {
        say(line);
      });
    }
    say("");
    say(`Spent by earlier runs: ${String(spent.credits)} of ${String(SESSION_CREDIT_CAP)} credits.`);
    if (google.ok) {
      googleTodayLines(google.today).forEach(say);
      say(
        `Google worst case of this session: ${String(runs * RUN_GOOGLE_CLASSES.search)} search and ${String(runs * RUN_GOOGLE_CLASSES.details)} details requests, ` +
          `for ${String(runs)} of ${String(args.cities.length)} runs. A run needs up to ${String(RUN_GOOGLE_CLASSES.search)} search and ${String(RUN_GOOGLE_CLASSES.details)} details requests.`,
      );
    } else {
      say(google.message);
    }
    say(
      `Worst case of this session: ${String(runs * TREND_RUN_CREDITS_MAX)} Firecrawl credits and ${String(runs * RUN_GOOGLE_CALLS_MAX)} Google calls, for ${String(runs)} of ${String(args.cities.length)} runs. ` +
        "A run that could pass the cap does not start. Retries count inside the run limits.",
    );
    if (args.transcripts) {
      say(
        `Worst case of this session with the transcript step: ${String(runs * TREND_RUN_CREDITS_MAX + extra)} Firecrawl credits ` +
          `(${String(runs * TREND_RUN_CREDITS_MAX)} for the runs, ${String(extra)} for transcript calls, at ${String(TRANSCRIPT_CREDITS)} credits per call). A transcript call that could pass the cap is not sent.`,
      );
    }
    say("");
    if (!args.spend) {
      say("Dry run: nothing was sent and nothing was written. To record, add --spend.");
      return 0;
    }
    if ((options.env.FIRECRAWL_API_KEY ?? "").trim() === "" || (options.env.GOOGLE_PLACES_API_KEY ?? "").trim() === "") {
      return refuse("Refused: --spend needs FIRECRAWL_API_KEY and GOOGLE_PLACES_API_KEY in this terminal session. Nothing was sent.");
    }
    if (!options.io.interactive) {
      return refuse("Refused: --spend needs an interactive terminal to confirm the cost. Nothing was sent.");
    }
    const ignored = options.checkIgnored ?? ((dir: string) => isGitIgnored(dir, options.coreDir));
    if (!ignored(rawRoot)) {
      return refuse("Refused: git does not ignore the recordings folder (or git cannot check it), so raw responses could be committed. Nothing was sent.");
    }
    if (spent.unknown !== undefined) {
      return refuse(`Refused: ${spent.unknown}, so the spend so far is not known. Nothing was sent.`);
    }
    if (!google.ok) {
      return refuse(`Refused: ${google.message} Nothing was sent.`);
    }
    const capProblem = capRefusal(google.today);
    if (capProblem !== undefined) {
      return refuse(capProblem);
    }
    if (byGoogle === 0) {
      return refuse(`Refused: one more run could pass the Google daily cap. ${googleTodayLines(google.today).join(" ")} A run needs up to ${String(RUN_GOOGLE_CLASSES.search)} search and ${String(RUN_GOOGLE_CLASSES.details)} details requests. Nothing was sent.`);
    }
    if (runs === 0) {
      return refuse(`Refused: one more run could pass the cap of ${String(SESSION_CREDIT_CAP)} credits. Nothing was sent.`);
    }
    const figure = String(runs * TREND_RUN_CREDITS_MAX + extra);
    const answer = await options.io.ask(`This session can spend up to ${figure} Firecrawl credits. Type ${figure} to start. Any other answer stops: `);
    if (answer.trim() !== figure) {
      say("Stopped at the confirmation. Nothing was sent.");
      return 1;
    }
    release = takeLock(logDir);
    if (release === undefined) {
      return refuse(`Refused: another recording holds core/recordings/trends/${LOCK_NAME}. If no other run is going on, delete that file and run again. Nothing was sent.`);
    }
    // Another session can have spent while this one waited at the prompt (item 39).
    const fresh = await spentSoFar(logDir, fixturesRoot, now());
    if (fresh.unknown !== undefined || runsAllowed(args.cities.length, fresh.credits) < runs || transcriptCredits(args, fresh.credits, runs) < extra) {
      return refuse("Refused: the spend so far changed after the confirmation, so the confirmed runs could pass the cap. Nothing was sent. Run again to see the new plan.");
    }
    // Another session can have used the Google day while this one waited at the prompt.
    const freshGoogle = await readGoogleToday(options.env, now(), home, options.usageFs);
    if (!freshGoogle.ok || runsByGoogle(freshGoogle.today, RUN_GOOGLE_CLASSES) < runs) {
      return refuse("Refused: today's Google count changed after the confirmation, so the confirmed runs could pass the Google daily cap. Nothing was sent. Run again to see the new plan.");
    }
    interrupt.release = release;
    interrupt.running = true;
    return await record(options, args.cities, fresh, logDir, fixturesRoot, say, args.transcripts ? runs * TREND_RUN_CREDITS_MAX + extra : undefined, freshGoogle.today);
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : "value";
    options.io.err(`Unexpected error (${name}). No details are printed, because they can hold a key.`);
    return 1;
  } finally {
    interrupt.running = false;
    interrupt.release = undefined;
    release?.();
  }
}

/** The command line entry. `scripts/record-trends.mjs` calls it with the core folder and the environment. */
export async function cliMain(coreDir: string, env: Env): Promise<void> {
  const interrupt: Interrupt = { requested: false, running: false };
  process.on(
    "SIGINT",
    sigintHandler(
      interrupt,
      (text) => process.stderr.write(text),
      () => process.exit(130),
    ),
  );
  const io: RecorderIo = {
    out: (text) => process.stdout.write(`${text}\n`),
    err: (text) => process.stderr.write(`${text}\n`),
    interactive: process.stdin.isTTY && process.stdout.isTTY,
    ask: async (question) => {
      const terminal = createInterface({ input: process.stdin, output: process.stdout });
      // Ctrl-C at the prompt: nothing was sent and no lock is held.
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
  process.exitCode = await runTrendRecorder({ argv: process.argv.slice(2), env, io, coreDir, interrupt });
}
