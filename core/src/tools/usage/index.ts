// The `usage_report` MCP tool (TIP-504, plan §4.3 and §10).
//
// It summarizes the local monthly usage logs (`usage-YYYY-MM.jsonl`, M2-CEO-8) through
// UsageLog.read. It makes no network call, spends nothing, writes nothing and reads no trip
// file. It returns the ADR-002 §8 envelope with `credits_used` 0 and `cache_hit` false.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { ContractError, envelopeError, fail, isContractError, ok, type Envelope } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { describeIssue } from "../../ledger/ops/result.js";
import { resolveDataDir } from "../../ledger/store/paths.js";
import { googleDay, googleDayMonths, suspectCount } from "../../net/budget/google-day.js";
import { DataFolderEntryError, SharedUsageLog } from "../../net/budget/shared-usage.js";
import { UsageLog, type UsageFs, type UsageReadResult } from "../../net/budget/usage-log.js";
import type { Settings } from "../../settings.js";
import { toolResult } from "../ledger/envelope.js";
import { advertised } from "../ledger/schemas.js";
import { capsOf, googleDailyOf, googleDayCounts, monthOf, monthsBack, summarizeMonth } from "./report.js";
import { REPORT_MONTH, usageReportInputSchema, type UsageReportData } from "./schemas.js";

/** The tool name. */
export const USAGE_REPORT_TOOL = "usage_report";

/** The `source` of every error, and the one entry of `sources_ok` or `sources_failed`. */
export const USAGE_SOURCE = "usage";

/** The fixed message of a usage log that exists but cannot be read. It holds no path. */
export const USAGE_READ_FAILED = "The usage log could not be read.";

/** The fixed message of an unexpected fault. It holds no part of the thrown error. */
export const USAGE_UNEXPECTED = "The usage report could not be made. Try again.";

/** The fixed message of a `month` and `months` pair that counts back before 2000-01 (spec item 13). */
export const USAGE_BEFORE_2000 = "Not valid at months: the report would start before 2000-01.";

/** The fixed message of a clock that gives no valid time, or a year outside 2000 to 9999 (spec item 15). */
export const USAGE_BAD_CLOCK = "The server clock gave a time that the report cannot use.";

/** The tool description. Fixed text. */
export const USAGE_REPORT_DESCRIPTION = [
  "Reports Tipster's own provider usage: calls, calls sent, cache hits, Firecrawl credits, SerpApi searches, Google Places calls per SKU, failures per error code and the median call time.",
  "It gives totals per month and per backend (firecrawl, serpapi, google_places), and a row per provider and capability that Tipster calls (at most 50, the rest summed in one other row). Names that Tipster does not call are summed in one unknown row with no name.",
  "It also shows this UTC month's caps and warnings: Firecrawl credits against the monthly cap setting (warning at 80%, stop when the credits left are fewer than the cheapest call), SerpApi searches against 200 (warning) and 250 (stop), and Google Places calls per SKU against Google's free caps (warning at 80%, stop at 90%).",
  "It also shows today's Google Places requests per quota class (search and details) against the Google daily cap setting, the Google day (Pacific time) and when it resets, also as a local time of the region. The Google count adds up every Tipster data folder on this PC.",
  "It reads only the local monthly usage logs in the Tipster data folder. It calls no provider, spends nothing and reads no trip.",
  "Input: month (YYYY-MM, default the current UTC month) and months (1 to 3, default 1, counting back from month).",
].join(" ");

/** Test hooks. Every option has a default. */
export interface UsageToolOptions {
  /** Clock. Defaults to the system clock. */
  now?: () => Date;
  /** File system calls of the usage log, for example a wrapper that injects faults. */
  fs?: UsageFs;
}

/** What {@link runUsageReport} needs. */
export interface UsageDeps {
  readonly env: Env;
  /** The monthly Firecrawl credit cap from the settings (TIP-220). */
  readonly firecrawlCap: number;
  /** The Google daily cap from the settings (TIP-319). */
  readonly googleDailyCap: number;
  readonly now: () => Date;
  readonly fs?: UsageFs;
}

function failure(code: "INVALID_INPUT" | "STORAGE_ERROR", message: string, now: Date): Envelope<never> {
  return fail(envelopeError(code, message, { source: USAGE_SOURCE }), { now, sources_failed: [USAGE_SOURCE] });
}

/** Thrown when a usage log read fails, so the caller can tell it from other faults. */
class ReadFailed extends Error {}

async function readMonth(usage: UsageLog, month: string): Promise<UsageReadResult> {
  try {
    return await usage.read(month);
  } catch {
    throw new ReadFailed();
  }
}

async function readOthers(shared: SharedUsageLog, month: string): ReturnType<SharedUsageLog["readOthers"]> {
  try {
    return await shared.readOthers(month);
  } catch (error: unknown) {
    // A stray entry is named (by its name only) so that the user can remove it (TIP-319 round 3).
    throw error instanceof DataFolderEntryError ? error : new ReadFailed();
  }
}

async function report(raw: unknown, deps: UsageDeps, now: Date): Promise<Envelope<UsageReportData>> {
  const parsed = usageReportInputSchema.safeParse(raw ?? {});
  if (!parsed.success) {
    return failure("INVALID_INPUT", describeIssue(parsed.error), now);
  }
  const current = monthOf(now);
  const months = monthsBack(parsed.data.month ?? current, parsed.data.months ?? 1);
  if (!months.every((month) => REPORT_MONTH.test(month))) {
    return failure("INVALID_INPUT", USAGE_BEFORE_2000, now);
  }
  // resolveDataDir throws a ContractError with a fixed message when the folder is not configured.
  const usage = new UsageLog(resolveDataDir(deps.env), deps.fs);
  const reads: { month: string; read: UsageReadResult }[] = [];
  for (const month of months) {
    reads.push({ month, read: await readMonth(usage, month) });
  }
  const currentRead = reads.find((entry) => entry.month === current)?.read ?? (await readMonth(usage, current));
  const { caps, warnings } = capsOf(current, currentRead, deps.firecrawlCap);
  // The Google day can start in the previous UTC month (TIP-319): read that file too, only then.
  const day = googleDay(now);
  const dayMonths = googleDayMonths(now);
  const earlier = await Promise.all(dayMonths.slice(1).map((month) => readMonth(usage, month)));
  // The count of the day adds up every tipster-* data folder of this PC, as the budget guard does (TIP-319 round 2).
  const shared = new SharedUsageLog(usage, undefined, deps.fs);
  const others = await Promise.all(dayMonths.map((month) => readOthers(shared, month)));
  const records = [...[currentRead, ...earlier].flatMap((read) => read.records), ...others.flatMap((read) => read.records)];
  const damaged = [...[currentRead, ...earlier].flatMap((read) => read.damaged ?? []), ...others.flatMap((read) => read.damaged)];
  const today = googleDailyOf({ day, counts: googleDayCounts(records, day, suspectCount(damaged, now)) }, deps.googleDailyCap, now);
  const data: UsageReportData = {
    current_month: current,
    months: reads.map((entry) => summarizeMonth(entry.month, entry.read)),
    caps,
    google_daily: today.google_daily,
    warnings: [...warnings, ...today.warnings],
  };
  return ok(data, { now, sources_ok: [USAGE_SOURCE] });
}

/**
 * Runs one `usage_report` call. It never throws:
 * - bad input gives `INVALID_INPUT` with a field path and a fixed message, also a `month` and
 *   `months` pair that counts back before 2000-01 ({@link USAGE_BEFORE_2000}),
 * - a clock that gives an invalid time or a year outside 2000 to 9999 gives `INVALID_INPUT`
 *   with {@link USAGE_BAD_CLOCK}, and the envelope takes the system time,
 * - a data folder that is not configured gives the `INVALID_INPUT` of the store,
 * - a usage log that exists but cannot be read gives `STORAGE_ERROR`,
 * - any other fault gives `INVALID_INPUT` with {@link USAGE_UNEXPECTED}.
 * No message holds a path, a key or a log line.
 */
export async function runUsageReport(raw: unknown, deps: UsageDeps): Promise<Envelope<UsageReportData>> {
  let now: Date | undefined;
  try {
    const clock = deps.now();
    if (Number.isNaN(clock.getTime()) || !REPORT_MONTH.test(monthOf(clock))) {
      return failure("INVALID_INPUT", USAGE_BAD_CLOCK, new Date());
    }
    now = clock;
    return await report(raw, deps, now);
  } catch (error: unknown) {
    const at = now ?? new Date();
    if (error instanceof ReadFailed) {
      return failure("STORAGE_ERROR", USAGE_READ_FAILED, at);
    }
    if (error instanceof DataFolderEntryError) {
      return failure("STORAGE_ERROR", error.message, at);
    }
    const known = isContractError(error) ? error : new ContractError("INVALID_INPUT", USAGE_UNEXPECTED);
    return fail(envelopeError(known.code, known.message, { source: USAGE_SOURCE }), { now: at, sources_failed: [USAGE_SOURCE] });
  }
}

/** Registers `usage_report`. It reads `env` at call time. */
export function registerUsageTools(server: McpServer, env: Env, settings: Settings, options: UsageToolOptions = {}): void {
  const deps: UsageDeps = {
    env,
    firecrawlCap: settings.firecrawl_monthly_credit_cap,
    googleDailyCap: settings.google_daily_cap,
    now: options.now ?? (() => new Date()),
    fs: options.fs,
  };
  server.registerTool(
    USAGE_REPORT_TOOL,
    {
      title: "Usage report",
      description: USAGE_REPORT_DESCRIPTION,
      inputSchema: advertised(usageReportInputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args): Promise<CallToolResult> => toolResult(await runUsageReport(args, deps)),
  );
}
