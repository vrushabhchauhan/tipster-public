// TIP-209 price recording tool (part A). A maintainer runs it with real keys (part B).
//
// Usage (in core/):
//   npm run record-prices                              dry run of both phases: prints every call, sends nothing
//   npm run record-prices -- --phase ids               dry run of the city-id lookups
//   npm run record-prices -- --phase prices --spend    records, after a typed confirmation
//   options: --start YYYY-MM-DD (first date, default today + 14 days in IST), --help
//
// Rules (docs/notes/tip-209.md, M2-CEO-19):
// - A dry run is the default. Nothing leaves the process without --spend, an interactive
//   terminal and a typed confirmation of the worst-case cost.
// - Keys come only from FIRECRAWL_API_KEY and SERPAPI_API_KEY in the environment that the
//   launcher passes. No plugin settings file is read. No key is printed, logged or written:
//   every output and file text passes a key check. No child process gets a key.
// - NODE_ENV "test" refuses every mode.
// - Caps on top of the budget guard: 180 Firecrawl credits and 12 SerpApi searches for every run.
//   The spend so far is the higher of the committed total (core/fixtures/recorded-spend.json)
//   and the usage logs in the git-ignored recordings folder. A step is written as "started"
//   with its worst case before it sends, and as "settled" after.
// - One run at a time (a lock file). Ctrl-C lets the current step finish, then writes the files.
// - A second run skips the steps that the manifest marks as recorded, and never overwrites a fixture.
// - The live switch (TIPSTER_ALLOW_LIVE=1) is set only in an env object inside this process.
//   process.env does not change.
//
// `scripts/record-prices.mjs` bundles this file with esbuild and runs cliMain().
import { execFileSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { isContractError } from "../src/contracts/errors.js";
import type { Env } from "../src/env.js";
import { BudgetGuard, type RunBudget } from "../src/net/budget/guard.js";
import { callAlexandria } from "../src/net/clients/firecrawl.js";
import type { HttpDeps } from "../src/net/clients/http.js";
import { firecrawlCost } from "../src/providers/firecrawl/costs.js";
import type { FlightQuery, PriceSource, SourceContext, StayQuery } from "../src/prices/source.js";
import { Capture, holdsKey, installCapture, keyRedactor, type Exchange } from "./record-prices/capture.js";
import { reportText, type StepRecord, type StepStatus } from "./record-prices/evidence.js";
import {
  SPEND_NAME,
  TapUsageLog,
  TokenPlaceholders,
  hasRecordings,
  jsonOrText,
  readManifest,
  readSpendFile,
  recordedSteps,
  spendSoFar,
  writeChecked,
  writeFixture,
  writeManifest,
  writeRawExchange,
  writeSpendFile,
  type ManifestEntry,
  type SpendFile,
  type SpendSoFar,
  type SpendStep,
} from "./record-prices/output.js";
import {
  CREDIT_CAP,
  MAX_ATTEMPTS,
  PHASES,
  SEARCH_CAP,
  keyStatus,
  planSteps,
  plannedCost,
  startDate,
  stepWorstCase,
  worstCase,
  type Phase,
  type Step,
  type Used,
} from "./record-prices/plan.js";

/**
 * The catalogue version of the contracts that part A read with the free catalog search, on
 * 2026-12-05. The manifest uses it when a response states no version.
 */
export const CATALOGUE_VERSION_READ = "9f0c0c6762542f8e2f28bdd1f993a6bf5394eb8b76d756e5a6d2b45c8d902276";
const CATALOGUE_READ_ON = "catalog search on 2026-12-05";

/** The skip text of a step that the manifest marks as recorded. */
export const ALREADY_RECORDED = "already recorded";

/** The lock file in the recordings folder. Only one run can hold it. */
export const LOCK_NAME = "record.lock";

/** Error codes that stop the run: more calls would fail the same way or pass a limit. */
const STOP_CODES: ReadonlySet<string> = new Set(["BUDGET_EXCEEDED", "LIVE_CALL_BLOCKED", "AUTH_MISSING", "INVALID_INPUT", "STORAGE_ERROR", "UNEXPECTED"]);

/** The environment variables that hold a key. A child process never gets them. */
const KEY_VARS = ["FIRECRAWL_API_KEY", "SERPAPI_API_KEY", "GOOGLE_PLACES_API_KEY"];

/** The terminal of the recorder. Tests replace it. */
export interface RecorderIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** True when stdin and stdout are a terminal. --spend needs it. */
  readonly interactive: boolean;
  /** Asks one question and returns the answer. */
  readonly ask: (question: string) => Promise<string>;
}

/** Ctrl-C state, shared with the signal handler of cliMain(). */
export interface Interrupt {
  /** True after the first Ctrl-C of a run: the current step finishes, then the run stops. */
  requested: boolean;
  /** True while the run sends: the handler must not exit at once. */
  running: boolean;
  /** Removes the lock file. Set while the run holds it. */
  release?: (() => void) | undefined;
}

/** Inputs of one recorder run. */
export interface RecorderOptions {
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
  /** True when git ignores `dir`. Defaults to {@link isGitIgnored}. */
  readonly checkIgnored?: (dir: string) => boolean;
}

interface Args {
  readonly phase?: Phase;
  readonly start?: string;
  readonly spend: boolean;
  readonly help: boolean;
}

export const USAGE = [
  "Usage: npm run record-prices -- [--phase ids|prices] [--start YYYY-MM-DD] [--spend]",
  "  With no --spend, the tool prints the plan and sends nothing.",
  "  --spend needs --phase, the keys of the phase, a terminal, and a typed confirmation.",
].join("\n");

/** A copy of `env` without the key variables, for a child process. */
export function withoutKeys(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !KEY_VARS.includes(name.toUpperCase())));
}

/**
 * True when git ignores `dir` (`git check-ignore`). False when git says no, or cannot check. The
 * child process gets no key.
 */
export function isGitIgnored(dir: string, cwd: string): boolean {
  try {
    // A final "/" makes git read the path as a folder, also before the folder exists.
    execFileSync("git", ["check-ignore", "-q", `${dir.replace(/[\\/]+$/u, "")}/`], { cwd, env: withoutKeys(process.env), stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function parseArgs(argv: readonly string[]): Args | string {
  let phase: Phase | undefined;
  let start: string | undefined;
  let spend = false;
  let help = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? "";
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (name === "--spend" && inline === undefined) {
      spend = true;
    } else if ((name === "--help" || name === "-h") && inline === undefined) {
      help = true;
    } else if (name === "--phase" || name === "--start") {
      const value = inline ?? argv[++index];
      if (value === undefined) {
        return `${name} needs a value.`;
      }
      if (name === "--start") {
        start = value;
      } else if ((PHASES as readonly string[]).includes(value)) {
        phase = value as Phase;
      } else {
        return "--phase must be ids or prices.";
      }
    } else {
      return "Unknown option. Only --phase, --start, --spend and --help exist.";
    }
  }
  return { ...(phase === undefined ? {} : { phase }), ...(start === undefined ? {} : { start }), spend, help };
}

function pad(text: string, width: number): string {
  return text.length >= width ? `${text} ` : text.padEnd(width);
}

function costText(step: Step): string {
  if (step.skip !== undefined) {
    return `0 (skipped: ${step.skip})`;
  }
  const parts: string[] = [];
  if (step.estimate.firecrawl_credits > 0) {
    parts.push(`${String(step.estimate.firecrawl_credits)} credits`);
  }
  if (step.estimate.serpapi_searches > 0) {
    parts.push(`${String(step.estimate.serpapi_searches)} ${step.estimate.serpapi_searches === 1 ? "search" : "searches"}`);
  }
  return parts.join(", ");
}

/** What the recorder knows about the spend of earlier runs. */
interface SpendState {
  readonly logs: SpendSoFar;
  readonly file: SpendFile | null;
  readonly fileProblem: "missing" | "unreadable" | null;
  /** The higher of the committed total and the usage logs, per kind. */
  readonly before: Used;
  /** True when recorded fixtures or the manifest exist. */
  readonly recordings: boolean | "unknown";
}

async function spendState(rawRoot: string, fixturesRoot: string, now: Date): Promise<SpendState> {
  const logs = await spendSoFar(rawRoot, now);
  const spend = readSpendFile(fixturesRoot);
  const fileTotal = spend.file?.total ?? { credits: 0, searches: 0 };
  let recordings: boolean | "unknown";
  try {
    recordings = hasRecordings(fixturesRoot);
  } catch {
    recordings = "unknown";
  }
  return {
    logs,
    file: spend.file,
    fileProblem: spend.problem,
    before: { credits: Math.max(logs.all.credits, fileTotal.credits), searches: Math.max(logs.all.searches, fileTotal.searches) },
    recordings,
  };
}

/** The plan table and its cost. It names no key value. */
function planText(steps: readonly Step[], args: Args, start: string, keys: { firecrawl: boolean; serpapi: boolean }, state: SpendState): string[] {
  const before = state.before;
  const planned = plannedCost(steps);
  const worst = worstCase(planned, before);
  const header = `${pad("#", 4)}${pad("Phase", 8)}${pad("Backend", 11)}${pad("Provider", 20)}${pad("Capability", 24)}${pad("Route", 7)}${pad("Dates", 26)}${pad("Party", 18)}Cost`;
  const rows = steps.map(
    (step, index) =>
      `${pad(String(index + 1), 4)}${pad(step.phase, 8)}${pad(step.backend, 11)}${pad(step.provider, 20)}${pad(step.capability, 24)}${pad(step.route, 7)}${pad(step.dates, 26)}${pad(step.party, 18)}${costText(step)}`,
  );
  const set = (value: boolean): string => (value ? "set" : "not set");
  const logs = state.logs.unknown ? "unknown (the folder cannot be read)" : `${String(state.logs.all.credits)} credits, ${String(state.logs.all.searches)} searches`;
  const file = state.file === null ? state.fileProblem ?? "missing" : `${String(state.file.total.credits)} credits, ${String(state.file.total.searches)} searches`;
  return [
    `TIP-209 price recording. Phase: ${args.phase ?? "ids and prices"}. Start date: ${start}.`,
    `Keys in this process: FIRECRAWL_API_KEY ${set(keys.firecrawl)}, SERPAPI_API_KEY ${set(keys.serpapi)}.`,
    "",
    header,
    ...rows,
    "",
    ...steps.map((step, index) => `${String(index + 1)}. ${step.id}: ${step.what}.`),
    "",
    `Planned cost (one attempt per call): ${String(planned.firecrawl_credits)} Firecrawl credits, ${String(planned.serpapi_searches)} SerpApi searches.`,
    `Spent by earlier runs: ${String(before.credits)} credits, ${String(before.searches)} searches (the higher of core/fixtures/${SPEND_NAME}: ${file}, and the usage logs: ${logs}).`,
    `Worst case of this run: ${String(worst.credits)} credits, ${String(worst.searches)} searches. Each call can take ${String(MAX_ATTEMPTS)} attempts. The caps hold every attempt.`,
    `Caps for all runs: ${String(CREDIT_CAP)} credits (30 more stay for the TIP-210 spot check), ${String(SEARCH_CAP)} searches. The run stops before a call that could pass a cap.`,
    "If a call costs more than its 10-credit estimate, the run stops after that call. That call can pass its estimate.",
  ];
}

/** The catalogue version that a Firecrawl body states, or undefined. */
function statedCatalogueVersion(body: unknown): string | undefined {
  const pick = (value: unknown): string | undefined => {
    if (value === null || typeof value !== "object") {
      return undefined;
    }
    const record = value as Record<string, unknown>;
    const found = [record.catalogueVersion, record.catalogue_version, record.catalogVersion].find((item) => typeof item === "string" && /^[A-Fa-f0-9]{6,128}$/u.test(item));
    return found as string | undefined;
  };
  const data = (body as { data?: { alexandria?: unknown[] } } | null)?.data;
  return pick(body) ?? pick(data) ?? pick(Array.isArray(data?.alexandria) ? data.alexandria[0] : undefined);
}

/** Exchanges of one step grouped by call: the attempts of one request in a row are one call. */
function callsOf(exchanges: readonly Exchange[]): Exchange[][] {
  const calls: Exchange[][] = [];
  for (const exchange of exchanges) {
    const last = calls.at(-1);
    const head = last?.[0];
    if (last && head?.method === exchange.method && head.url === exchange.url && head.requestBody === exchange.requestBody) {
      last.push(exchange);
    } else {
      calls.push([exchange]);
    }
  }
  return calls;
}

function callSuffix(step: Step, index: number, count: number): string {
  if (count === 1) {
    return "";
  }
  if (step.call.type === "price" && step.call.source.kind === "flight" && count === 2) {
    return index === 0 ? "-outbound" : "-return";
  }
  return `-${String(index + 1)}`;
}

interface StepRun {
  readonly status: StepStatus;
  readonly code?: string;
  readonly result?: StepRecord["result"];
}

async function runStep(step: Step, ctx: SourceContext, run: RunBudget, guard: BudgetGuard, http: RecorderOptions["http"]): Promise<StepRun> {
  try {
    if (step.call.type === "price") {
      const source = step.call.source as PriceSource<FlightQuery | StayQuery>;
      const result = await source.search(step.call.query, ctx);
      return { status: result.partial ? "partial" : "ok", result };
    }
    const { provider, capability, options } = step.call;
    await guard.run({ provider, capability, charge: { backend: "firecrawl", credits: firecrawlCost(provider, capability) ?? 10 }, run }, async (meter) => {
      const result = await callAlexandria({ provider, capability, options }, { ...http, env: ctx.env, beforeRetry: meter.reserveRetry });
      return { value: result, creditsUsed: result.creditsCost, attempts: result.attempts };
    });
    return { status: "ok" };
  } catch (error: unknown) {
    return { status: "error", code: isContractError(error) ? error.code : "UNEXPECTED" };
  }
}

/** What one run writes for each step: the fixtures and the manifest lines. */
interface StepFiles {
  readonly fixtures: number;
  readonly problems: number;
}

interface RunContext {
  readonly options: RecorderOptions;
  readonly phase: Phase;
  readonly date: string;
  readonly fixturesRoot: string;
  readonly runDir: string;
  readonly tokens: TokenPlaceholders;
  readonly holds: (text: string) => boolean;
  readonly say: (text: string) => void;
}

/** Writes the raw files, the fixtures and the manifest lines of one step, at once. */
function writeStepFiles(context: RunContext, item: StepRecord, usage: readonly { sent: boolean; credits: number; searches: number }[]): StepFiles {
  const { phase, date, fixturesRoot, tokens, holds, say } = context;
  let problems = 0;
  for (const exchange of item.exchanges) {
    try {
      writeRawExchange(context.runDir, exchange, holds);
    } catch {
      problems += 1;
      say(`Raw file not written for ${item.step.id} attempt ${String(exchange.seq)}: the text failed the key check, or the disk refused the write.`);
    }
  }
  const calls = callsOf(item.exchanges);
  const lines = usage.filter((line) => line.sent);
  const zip = lines.length === calls.length;
  const manifest: ManifestEntry[] = [];
  calls.forEach((attempts, index) => {
    const final = attempts.at(-1);
    if (final === undefined) {
      return; // callsOf() never makes an empty call.
    }
    const body = jsonOrText(final.bodyText);
    const firecrawl = item.step.backend === "firecrawl";
    const stated = firecrawl ? statedCatalogueVersion(body) : undefined;
    const version = firecrawl ? (stated ?? CATALOGUE_VERSION_READ) : null;
    const from = firecrawl ? (stated === undefined ? CATALOGUE_READ_ON : "response") : null;
    const line = zip ? lines[index] : undefined;
    const creditsStated = firecrawl ? ((body as { data?: { alexandria?: { creditsCost?: unknown }[] } } | null)?.data?.alexandria?.[0]?.creditsCost ?? null) : null;
    const name = `recorded-${date}-${item.step.id}${callSuffix(item.step, index, calls.length)}`;
    const outcome = writeFixture(
      fixturesRoot,
      {
        backend: item.step.backend,
        provider: item.step.provider,
        capability: item.step.capability,
        date,
        name,
        note: (replaced) =>
          `Recorded by scripts/record-prices.ts (TIP-209) on ${date}. Phase ${phase}, step ${item.step.id}: ${item.step.what}, ${item.step.dates}, ${item.step.party}. ` +
          `Call ${String(index + 1)} of ${String(calls.length)}, ${String(attempts.length)} HTTP attempts. ` +
          `Settled cost of the step: ${String(item.credits)} credits, ${String(item.searches)} searches. ` +
          (version === null ? "" : `Catalogue version ${version.slice(0, 8)}... (${from ?? ""}). `) +
          `Scrubbed with scripts/scrub-fixture.ts. ${String(replaced)} high-entropy tokens replaced by OPAQUE-REMOVED-n. The CEO reviews this file before it is committed.`,
      },
      final,
      tokens,
      holds,
    );
    if (!outcome.ok) {
      problems += 1;
      say(`Fixture not written for ${item.step.id} call ${String(index + 1)}: ${outcome.problem}.`);
      return;
    }
    manifest.push({
      file: outcome.relative,
      date,
      phase,
      route: item.step.route,
      step: item.step.id,
      step_status: item.status,
      source: item.step.sourceId,
      provider: item.step.provider,
      capability: item.step.capability,
      http_status: final.status,
      attempts: attempts.length,
      settled_credits: line === undefined ? null : line.credits,
      settled_searches: line === undefined ? null : line.searches,
      credits_stated: typeof creditsStated === "number" ? creditsStated : null,
      catalogue_version: version,
      catalogue_version_from: from,
      tokens_replaced: outcome.tokensReplaced,
    });
  });
  if (manifest.length > 0) {
    const unreadable = writeManifest(fixturesRoot, manifest, holds);
    if (unreadable > 0) {
      say(`Warning: the manifest has ${String(unreadable)} earlier lines that do not parse. They stay as they are. Check them by hand.`);
    }
  }
  return { fixtures: manifest.length, problems };
}

/** The run after the confirmation and the lock. Returns the exit code. */
async function record(options: RecorderOptions, phase: Phase, steps: readonly Step[], start: string, state: SpendState, rawRoot: string, fixturesRoot: string, say: (text: string) => void): Promise<number> {
  const now = options.now ?? (() => new Date());
  const keys = [options.env.FIRECRAWL_API_KEY, options.env.SERPAPI_API_KEY];
  const holds = (text: string): boolean => holdsKey(text, keys);
  const redact = keyRedactor(keys);
  // The live switch lives only in this object. process.env does not change.
  const liveEnv: Env = Object.freeze({ FIRECRAWL_API_KEY: options.env.FIRECRAWL_API_KEY, SERPAPI_API_KEY: options.env.SERPAPI_API_KEY, TIPSTER_ALLOW_LIVE: "1" });
  const startedAt = now().toISOString();
  const runDir = path.join(rawRoot, `${startedAt.replace(/[:.]/gu, "-")}-${phase}`);
  const before = state.before;
  const usage = new TapUsageLog(rawRoot);
  const otherMonths: Used = { credits: state.logs.all.credits - state.logs.thisMonth.credits, searches: state.logs.all.searches - state.logs.thisMonth.searches };
  const creditMax = Math.max(0, CREDIT_CAP - otherMonths.credits);
  const searchMax = Math.max(0, SEARCH_CAP - otherMonths.searches);
  const guard = new BudgetGuard({
    usage,
    limits: { firecrawlMonthlyMax: creditMax, firecrawlMonthlyWarn: creditMax, serpapiMonthlyMax: searchMax, serpapiMonthlyWarn: searchMax },
    now,
  });
  const run = guard.openRun(Math.max(0, CREDIT_CAP - before.credits));
  const ctx: SourceContext = { env: liveEnv, now, guard, run, cache: null, refresh: true, ...(options.http === undefined ? {} : { http: options.http }) };
  const capture = new Capture(redact, now);
  const context: RunContext = { options, phase, date: startedAt.slice(0, 10), fixturesRoot, runDir, tokens: new TokenPlaceholders(), holds, say };
  const caps: Used = { credits: CREDIT_CAP, searches: SEARCH_CAP };
  // The committed total keeps the steps of earlier runs. When only the logs know a spend, it starts from them.
  const spendSteps: SpendStep[] = [...(state.file?.steps ?? [])];
  const logsOnly: Used = { credits: before.credits - (state.file?.total.credits ?? 0), searches: before.searches - (state.file?.total.searches ?? 0) };
  if (logsOnly.credits > 0 || logsOnly.searches > 0) {
    spendSteps.push({ step: "earlier-runs-in-usage-logs", started_at: startedAt, state: "settled", status: "ok", credits: logsOnly.credits, searches: logsOnly.searches });
  }
  const records: StepRecord[] = [];
  let fixtures = 0;
  let problems = 0;
  let stopped: string | null = null;
  const restore = installCapture(capture);
  try {
    for (const step of steps) {
      if (stopped === null && options.interrupt?.requested === true) {
        stopped = "INTERRUPTED (Ctrl-C)";
      }
      if (stopped !== null || step.skip !== undefined) {
        const code = stopped !== null ? "STOPPED" : step.skip === ALREADY_RECORDED ? "ALREADY_RECORDED" : "NO_CITY_ID";
        records.push({ step, status: stopped === null ? "skipped" : "not_run", code, exchanges: [], credits: 0, searches: 0 });
        continue;
      }
      const used: Used = { credits: before.credits + run.spent, searches: before.searches + run.searches };
      if (used.credits + step.estimate.firecrawl_credits > CREDIT_CAP || used.searches + step.estimate.serpapi_searches > SEARCH_CAP) {
        stopped = `CAP_REACHED before ${step.id}`;
        records.push({ step, status: "not_run", code: "CAP_REACHED", exchanges: [], credits: 0, searches: 0 });
        continue;
      }
      // Before anything is sent, the committed total holds the worst case of the step.
      const worst = stepWorstCase(step, used);
      const startedEntry: SpendStep = { step: step.id, started_at: now().toISOString(), state: "started", status: "running", credits: worst.credits, searches: worst.searches };
      try {
        writeSpendFile(fixturesRoot, caps, [...spendSteps, startedEntry], holds);
      } catch {
        stopped = `SPEND_FILE_WRITE_FAILED before ${step.id}`;
        records.push({ step, status: "not_run", code: "SPEND_FILE_WRITE_FAILED", exchanges: [], credits: 0, searches: 0 });
        continue;
      }
      say(`Running ${step.id} ...`);
      const first = capture.exchanges.length;
      const firstUsage = usage.appended.length;
      const spent = run.spent;
      const searched = run.searches;
      capture.step = step.id;
      const outcome = await runStep(step, ctx, run, guard, options.http);
      capture.step = null;
      const item: StepRecord = {
        step,
        status: outcome.status,
        ...(outcome.code === undefined ? {} : { code: outcome.code }),
        ...(outcome.result === undefined ? {} : { result: outcome.result }),
        exchanges: capture.exchanges.slice(first),
        credits: run.spent - spent,
        searches: run.searches - searched,
      };
      records.push(item);
      const files = writeStepFiles(context, item, usage.appended.slice(firstUsage));
      fixtures += files.fixtures;
      problems += files.problems;
      spendSteps.push({ ...startedEntry, state: "settled", status: item.status, credits: item.credits, searches: item.searches });
      try {
        writeSpendFile(fixturesRoot, caps, spendSteps, holds);
      } catch {
        // The "started" entry stays, with the worst case: over-counting is the safe failure.
        stopped = `SPEND_FILE_WRITE_FAILED after ${step.id}`;
      }
      const codes = [outcome.code, ...(outcome.result?.errors.map((error) => error.code) ?? [])].filter((code): code is string => code !== undefined);
      const stopCode = codes.find((code) => STOP_CODES.has(code));
      const perCall = firecrawlCost(step.provider, step.capability) ?? 10;
      if (stopped !== null) {
        continue;
      }
      if (stopCode !== undefined) {
        stopped = `${stopCode} at ${step.id}`;
      } else if (step.backend === "firecrawl" && item.credits > perCall * Math.max(1, item.exchanges.length)) {
        stopped = `COST_ABOVE_ESTIMATE at ${step.id}: ${String(item.credits)} credits for ${String(item.exchanges.length)} attempts`;
      } else if (run.warnings.includes("USAGE_LOG_WRITE_FAILED")) {
        stopped = `USAGE_LOG_WRITE_FAILED at ${step.id}`;
      }
    }
  } finally {
    restore();
  }

  const offers = records
    .filter((item) => item.result !== undefined)
    .map((item) => ({ step: item.step.id, source: item.step.sourceId, status: item.status, result: item.result }));
  writeChecked(path.join(runDir, "offers.json"), `${JSON.stringify(offers, null, 2)}\n`, holds);
  const report = reportText({
    phase,
    startedAt,
    startDate: start,
    records,
    before,
    thisRun: { credits: run.spent, searches: run.searches },
    stopped,
    fixtures,
    fixtureProblems: problems,
    runDir: path.relative(options.coreDir, runDir).replaceAll("\\", "/"),
  });
  writeChecked(path.join(runDir, "report.txt"), `${report}\n`, holds);
  say("");
  say(report);
  return stopped === null ? 0 : 1;
}

/** Takes the lock file, or returns undefined when another run holds it. */
function takeLock(rawRoot: string): (() => void) | undefined {
  mkdirSync(rawRoot, { recursive: true, mode: 0o700 });
  const file = path.join(rawRoot, LOCK_NAME);
  let fd: number;
  try {
    fd = openSync(file, "wx", 0o600);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return undefined;
    }
    throw error;
  }
  closeSync(fd);
  let held = true;
  return () => {
    if (held) {
      held = false;
      try {
        unlinkSync(file);
      } catch {
        // The lock is already gone.
      }
    }
  };
}

/** The refusal text of the spend checks, or undefined when --spend can go on. */
function spendRefusal(state: SpendState, worst: Used): string | undefined {
  if (state.logs.unknown || state.recordings === "unknown") {
    return "Refused: the recordings folder or the fixtures folder cannot be read, so the spend so far is not known. Nothing was sent.";
  }
  if (state.logs.unreadable > 0) {
    return `Refused: the usage logs in the recordings folder have ${String(state.logs.unreadable)} lines that cannot be read, so the spend so far is not known. Nothing was sent.`;
  }
  if (state.fileProblem === "unreadable") {
    return `Refused: core/fixtures/${SPEND_NAME} does not parse, so the spend so far is not known. Nothing was sent.`;
  }
  if (state.recordings && (state.fileProblem === "missing" || !state.logs.found)) {
    return `Refused: recorded fixtures or the manifest exist, but core/fixtures/${SPEND_NAME} or the usage logs in core/recordings are missing, so the spend so far is not known. Nothing was sent.`;
  }
  if (worst.credits === 0 && worst.searches === 0) {
    return "Refused: nothing to spend. Either no call can run or the caps are used up. Nothing was sent.";
  }
  return undefined;
}

/**
 * Runs the recorder and returns the exit code: 0 done, 1 stopped or refused at the prompt,
 * 2 bad input or a refused mode.
 */
export async function runRecorder(options: RecorderOptions): Promise<number> {
  const redact = keyRedactor([options.env.FIRECRAWL_API_KEY, options.env.SERPAPI_API_KEY]);
  const say = (text: string): void => {
    options.io.out(redact(text));
  };
  const fail = (text: string): void => {
    options.io.err(redact(text));
  };
  if (options.env.NODE_ENV === "test") {
    fail('Refused: NODE_ENV is "test". The recorder never runs in tests or CI. Nothing was sent.');
    return 2;
  }
  const interrupt = options.interrupt ?? { requested: false, running: false };
  let release: (() => void) | undefined;
  try {
    const args = parseArgs(options.argv);
    if (typeof args === "string") {
      fail(args);
      fail(USAGE);
      return 2;
    }
    if (args.help) {
      say(USAGE);
      return 0;
    }
    const now = options.now ?? (() => new Date());
    const start = startDate(args.start, now());
    if ("error" in start) {
      fail(start.error);
      return 2;
    }
    const rawRoot = options.rawRoot ?? path.join(options.coreDir, "recordings");
    const fixturesRoot = options.fixturesRoot ?? path.join(options.coreDir, "fixtures");
    const done = recordedSteps(readManifest(fixturesRoot));
    const steps = planSteps(args.phase, start.date).map((step) => (done.has(step.id) ? { ...step, skip: ALREADY_RECORDED } : step));
    const keys = keyStatus(options.env);
    const state = await spendState(rawRoot, fixturesRoot, now());
    for (const line of planText(steps, args, start.date, keys, state)) {
      say(line);
    }
    say("");
    if (!args.spend) {
      say("Dry run: nothing was sent. To record, run one phase with --phase ids or --phase prices and --spend.");
      return 0;
    }
    if (args.phase === undefined) {
      fail("Refused: --spend needs --phase ids or --phase prices. Run one phase at a time. Nothing was sent.");
      return 2;
    }
    const needed = args.phase === "ids" ? keys.firecrawl : keys.firecrawl && keys.serpapi;
    if (!needed) {
      fail(`Refused: the ${args.phase} phase needs ${args.phase === "ids" ? "FIRECRAWL_API_KEY" : "FIRECRAWL_API_KEY and SERPAPI_API_KEY"} in this terminal session. Nothing was sent.`);
      return 2;
    }
    if (!options.io.interactive) {
      fail("Refused: --spend needs an interactive terminal to confirm the cost. Nothing was sent.");
      return 2;
    }
    const ignored = options.checkIgnored ?? ((dir: string) => isGitIgnored(dir, options.coreDir));
    if (!ignored(rawRoot)) {
      fail("Refused: git does not ignore the recordings folder (or git cannot check it), so raw responses could be committed. Nothing was sent.");
      return 2;
    }
    const worst = worstCase(plannedCost(steps), state.before);
    const refusal = spendRefusal(state, worst);
    if (refusal !== undefined) {
      fail(refusal);
      return 2;
    }
    const answer = await options.io.ask(
      `This run can spend up to ${String(worst.credits)} Firecrawl credits and ${String(worst.searches)} SerpApi searches. Type ${String(worst.credits)} to start. Any other answer stops: `,
    );
    if (answer.trim() !== String(worst.credits)) {
      say("Stopped at the confirmation. Nothing was sent.");
      return 1;
    }
    release = takeLock(rawRoot);
    if (release === undefined) {
      fail(`Refused: another recording holds core/recordings/${LOCK_NAME}. If no other run is going on, an earlier run stopped hard: delete that file and run again. Nothing was sent.`);
      return 2;
    }
    interrupt.release = release;
    interrupt.running = true;
    return await record(options, args.phase, steps, start.date, state, rawRoot, fixturesRoot, say);
  } catch (error: unknown) {
    const name = error instanceof Error ? error.name : "value";
    fail(`Unexpected error (${name}). No details are printed, because they can hold a key.`);
    return 1;
  } finally {
    interrupt.running = false;
    interrupt.release = undefined;
    release?.();
  }
}

/**
 * The Ctrl-C handler. Before the run sends, or at the second Ctrl-C, it removes the lock and
 * exits. During the run, the first Ctrl-C asks the run to stop after the current step.
 */
export function sigintHandler(interrupt: Interrupt, write: (text: string) => void, exit: () => void): () => void {
  return () => {
    if (!interrupt.running || interrupt.requested) {
      interrupt.release?.();
      write("Stopped by Ctrl-C.\n");
      exit();
      return;
    }
    interrupt.requested = true;
    write("Ctrl-C: the current step finishes, then the recorder writes its files and stops. Press Ctrl-C again to stop at once.\n");
  };
}

/**
 * The command line entry. `scripts/record-prices.mjs` calls it with the core folder and the
 * environment that it took the keys from before it started esbuild.
 */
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
  process.exitCode = await runRecorder({ argv: process.argv.slice(2), env, io, coreDir, interrupt });
}
