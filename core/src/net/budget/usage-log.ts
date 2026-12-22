// Usage log: one file per UTC month, `usage-YYYY-MM.jsonl` in TIPSTER_DATA_DIR
// (TIP-202, ADR-003 §5 rule 6, L-4, M2-CEO-8 N3). A line goes into the file of the month of
// its `ts`. The budget guard reads the current month's file, and in the first hours of a UTC month
// also the previous one (the Google day, TIP-319), so a read stays one or two months long and a
// corrupt line counts only in its own month.
//
// One line per provider call: time, backend, provider, capability, outcome code, attempts,
// cost, cache hit and duration. No key, no query value and no trip content (SEC-2, ADR-002 §9).
// The schema allows only fixed codes, ids and numbers, so free text cannot get in.
// The file gets mode 0600 and a new data folder gets mode 0700. Windows keeps only the
// read-only bit of a mode, so there the folder's access rules apply (docs/notes/tip-202.md).
import { promises as nodeFs } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { errorCodeSchema } from "../../contracts/errors.js";
import type { Env } from "../../env.js";
import { resolveDataDir } from "../../ledger/store/paths.js";

/** A UTC month: `YYYY-MM`. */
export const USAGE_MONTH = /^\d{4}-(?:0[1-9]|1[0-2])$/;

/** The file name of the usage log of `month` (`YYYY-MM`): `usage-YYYY-MM.jsonl`. */
export function usageFileName(month: string): string {
  if (!USAGE_MONTH.test(month)) {
    throw new Error("usage month must be YYYY-MM");
  }
  return `usage-${month}.jsonl`;
}

/** Mode of the usage log file. */
export const USAGE_FILE_MODE = 0o600;

/** Mode of a data folder that the usage log creates. */
export const USAGE_DIR_MODE = 0o700;

/** A provider or engine id: `booking-com`, `google_flights`, `places`. */
export const USAGE_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A capability: `hotels/search`, `text_search`. */
export const USAGE_CAPABILITY = /^[a-z0-9_-]{1,64}(?:\/[a-z0-9_-]{1,64}){0,3}$/;

const GOOGLE_SKU = /^(?:text_search|place_details)_(?:essentials_ids|essentials|pro|enterprise|enterprise_atmosphere)$/;

/** One line of a monthly usage log. */
export const usageRecordSchema = z.strictObject({
  v: z.literal(1),
  ts: z.iso.datetime(),
  backend: z.enum(["firecrawl", "serpapi", "google_places"]),
  provider: z.string().regex(USAGE_NAME),
  capability: z.string().regex(USAGE_CAPABILITY),
  outcome: z.union([z.literal("OK"), errorCodeSchema]),
  /** True when the request may have left the process. */
  sent: z.boolean(),
  /** HTTP attempts that may have left the process: 0 when none left, else 1 to 3 (Red Team 3). */
  attempts: z.number().int().nonnegative(),
  cache_hit: z.boolean(),
  credits: z.number().int().nonnegative(),
  searches: z.number().int().nonnegative(),
  google_sku: z.string().regex(GOOGLE_SKU).nullable(),
  google_calls: z.number().int().nonnegative(),
  duration_ms: z.number().int().nonnegative(),
});

/** One usage record. */
export type UsageRecord = z.infer<typeof usageRecordSchema>;

/** What {@link UsageLog.read} returns. */
export interface UsageReadResult {
  /** Every line that passed the schema, in file order. */
  readonly records: UsageRecord[];
  /** Lines that are not blank and failed to parse or failed the schema. */
  readonly skipped: number;
  /**
   * The day (`YYYY-MM-DD`, from the text of its `ts`) of each skipped line that holds `google_places`: a
   * damaged line of a Google call (TIP-319 round 2). Absent when there is none.
   */
  readonly damaged?: readonly string[];
  /**
   * The Google records of the other `tipster-*` data folders of this PC (SharedUsageLog, TIP-319 round 2). Only the
   * daily count uses them. Absent when there are none.
   */
  readonly others?: readonly UsageRecord[];
}

/** The file system calls that the usage log uses. Tests replace them to cause failures. */
export interface UsageFs {
  mkdir(dir: string, options: { recursive: true; mode: number }): Promise<string | undefined>;
  chmod(file: string, mode: number): Promise<void>;
  appendFile(file: string, data: string, options: { mode: number; encoding: "utf8" }): Promise<void>;
  readFile(file: string, encoding: "utf8"): Promise<string>;
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * Adds the day of `line` to `damaged` when the line holds `google_places` (or is cut inside that word) and a readable
 * `ts` day (TIP-319 round 2).
 */
function noteDamaged(line: string, damaged: string[]): void {
  const day = /"ts"\s*:\s*"(\d{4}-\d{2}-\d{2})/.exec(line)?.[1];
  if (day !== undefined && (line.includes("google_places") || /"backend"\s*:\s*"g[a-z_]*$/.test(line))) {
    damaged.push(day);
  }
}

/** Appends and reads the monthly usage logs (`usage-YYYY-MM.jsonl`) in one data folder. */
export class UsageLog {
  /** The data folder. */
  readonly dir: string;
  private readonly fs: UsageFs;
  /** The months whose file tail this instance has checked. */
  private readonly tailChecked = new Set<string>();

  constructor(dataDir: string, fs: UsageFs = nodeFs) {
    this.dir = dataDir;
    this.fs = fs;
  }

  /**
   * The full path of the usage log of `month` (`YYYY-MM`).
   *
   * @throws Error when `month` is not `YYYY-MM`.
   */
  fileFor(month: string): string {
    return path.join(this.dir, usageFileName(month));
  }

  /**
   * The usage log of the data folder in `TIPSTER_DATA_DIR`.
   *
   * @throws ContractError `INVALID_INPUT` when the folder is not configured. The message never holds the value.
   */
  static fromEnv(env: Env): UsageLog {
    return new UsageLog(resolveDataDir(env));
  }

  /**
   * Checks `record` with the schema and appends it as one line to the file of the UTC month
   * of its `ts`.
   *
   * @throws ZodError when the record fails the schema. File system errors pass through.
   */
  async append(record: UsageRecord): Promise<void> {
    const valid = usageRecordSchema.parse(record);
    const line = `${JSON.stringify(valid)}\n`;
    const month = valid.ts.slice(0, 7);
    const file = this.fileFor(month);
    const created = await this.fs.mkdir(this.dir, { recursive: true, mode: USAGE_DIR_MODE });
    if (created !== undefined) {
      await this.fs.chmod(this.dir, USAGE_DIR_MODE);
    }
    // Once per instance and month: a file that another writer left without a final line feed
    // would join this line to its last one, and both would fail to parse.
    const prefix = this.tailChecked.has(month) ? "" : await this.missingLineFeed(file);
    await this.fs.appendFile(file, `${prefix}${line}`, { mode: USAGE_FILE_MODE, encoding: "utf8" });
    this.tailChecked.add(month);
    // appendFile sets the mode only when it creates the file, and the umask can clear bits.
    await this.fs.chmod(file, USAGE_FILE_MODE);
  }

  /** "\n" when the file is not empty and does not end with a line feed, else "". */
  private async missingLineFeed(file: string): Promise<string> {
    const text = await this.text(file);
    return text === "" || text.endsWith("\n") ? "" : "\n";
  }

  /** The file text, or "" when the file is missing. */
  private async text(file: string): Promise<string> {
    try {
      return await this.fs.readFile(file, "utf8");
    } catch (error: unknown) {
      if (isMissing(error)) {
        return "";
      }
      throw error;
    }
  }

  /**
   * Every valid record of the usage log of `month` (`YYYY-MM`), and the number of lines that
   * are not blank and fail to parse or fail the schema. A missing file gives no records. A
   * half-written last line counts as skipped. Other months' files are not read.
   *
   * @throws Error when `month` is not `YYYY-MM`, or for a file system error other than a missing file.
   */
  async read(month: string): Promise<UsageReadResult> {
    const text = await this.text(this.fileFor(month));
    const records: UsageRecord[] = [];
    const damaged: string[] = [];
    let skipped = 0;
    for (const line of text.split("\n")) {
      if (line.trim() === "") {
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(line) as unknown;
      } catch {
        skipped += 1;
        noteDamaged(line, damaged);
        continue;
      }
      const parsed = usageRecordSchema.safeParse(value);
      if (parsed.success) {
        records.push(parsed.data);
      } else {
        skipped += 1;
        noteDamaged(line, damaged);
      }
    }
    return damaged.length === 0 ? { records, skipped } : { records, skipped, damaged };
  }
}
