// What the recorders share about the Google day (TIP-319 item 5).
//
// A recorder is a separate process from the plugin server, but both send Google Places requests with
// the same key, and Google counts them in one daily quota. So a recorder reads the same daily count
// from the plugin data folder (`TIPSTER_DATA_DIR`, or the default plugin data folder of the user when
// it is unset), refuses a run that could pass the daily cap, and writes its Google calls to that usage
// log too. If the data folder does not exist or cannot be read, the recorder does not start a spending run.
//
// The count adds up the Google lines of every `tipster-*` data folder next to the data folder (the installed
// plugin and a `--plugin-dir` session have two), with the reader of the server guard (SharedUsageLog).
//
// A recorder runs in a terminal, where the plugin settings do not exist. The cap comes from
// `TIPSTER_GOOGLE_DAILY_CAP`, and a spending run is refused when it is unset or not valid (TIP-319 round 2).
//
// No message of this file holds a path, a key or an error text (SEC-2).
import path from "node:path";
import type { Env } from "../../src/env.js";
import { resolveDataDir, isAbsolutePath } from "../../src/ledger/store/paths.js";
import {
  GOOGLE_CLASSES,
  googleDayReset,
  localTimeText,
  readGoogleDay,
  type GoogleClassCounts,
} from "../../src/net/budget/google-day.js";
import type { UsageStore } from "../../src/net/budget/guard.js";
import { DataFolderEntryError, SharedUsageLog, type DirLister } from "../../src/net/budget/shared-usage.js";
import { UsageLog, type UsageFs, type UsageReadResult, type UsageRecord } from "../../src/net/budget/usage-log.js";
import { readSettings } from "../../src/settings.js";

/** The name of the plugin data folder under the Claude config folder: `<plugin>-<marketplace>` (docs/notes/tip-002.md check 6). */
export const PLUGIN_DATA_NAME = "tipster-tipster";

/**
 * The plugin data folder that the recorders read: the server's resolver for `TIPSTER_DATA_DIR`, or the
 * default folder `<config folder>/plugins/data/tipster-tipster` when it is unset. The config folder is
 * `CLAUDE_CONFIG_DIR`, or `.claude` in `home`.
 *
 * @throws Error when `TIPSTER_DATA_DIR` or `CLAUDE_CONFIG_DIR` is set and is not an absolute path.
 */
export function pluginDataDir(env: Env, home: string): string {
  if ((env.TIPSTER_DATA_DIR ?? "").trim() !== "") {
    return resolveDataDir(env);
  }
  return path.join(defaultPluginDataRoot(env, home), "tipster-tipster");
}

/**
 * The default plugin data root of the user: `<Claude config folder>/plugins/data`. The config folder is `CLAUDE_CONFIG_DIR`, or
 * `.claude` in `home`. The recorders always read the `tipster-*` folders of this root, also when `TIPSTER_DATA_DIR` names a folder
 * elsewhere, so a custom folder does not hide the logs of the plugin (TIP-319 round 3).
 *
 * @throws Error when `CLAUDE_CONFIG_DIR` is set and is not an absolute path.
 */
export function defaultPluginDataRoot(env: Env, home: string): string {
  const config = (env.CLAUDE_CONFIG_DIR ?? "").trim();
  if (config !== "" && !isAbsolutePath(config, process.platform)) {
    throw new Error("CLAUDE_CONFIG_DIR is not an absolute path.");
  }
  return path.join(config === "" ? path.join(home, ".claude") : path.resolve(config), "plugins", "data");
}

/** Where the daily cap of a recorder comes from. */
export type CapState = "set" | "unset" | "invalid";

/** The Google day, as a recorder sees it. */
export interface GoogleToday {
  /** The usage log of the plugin data folder, with the other data folders. A recorder writes its Google lines to it too. */
  readonly usage: SharedUsageLog;
  /** The Google day, `YYYY-MM-DD` in America/Los_Angeles. */
  readonly day: string;
  readonly counts: GoogleClassCounts;
  /** The daily cap of each class: `TIPSTER_GOOGLE_DAILY_CAP` when it is set and valid, else 30 (for a dry run only). */
  readonly cap: number;
  /** Whether the cap comes from the terminal variable. A spending run needs `set`. */
  readonly capState: CapState;
  /** The names (not the paths) of the data folders that the count covers. */
  readonly folders: readonly string[];
  /** The reset time in the time zone of the region (India time for region `in`). */
  readonly resetsAtLocal: string;
}

/** What {@link readGoogleToday} gives: the Google day, or a fixed message that the data folder could not be read. */
export type GoogleTodayResult = { readonly ok: true; readonly today: GoogleToday } | { readonly ok: false; readonly message: string };

/** The message when the plugin data folder is missing or cannot be read. It holds no path and no error text. */
export const DATA_FOLDER_UNREADABLE =
  "The Tipster data folder was not found or could not be read (TIPSTER_DATA_DIR, or the default plugin data folder, or a data folder next to it), so today's Google count is not known.";

/** The name of the terminal variable that holds the daily cap. */
export const CAP_VARIABLE = "TIPSTER_GOOGLE_DAILY_CAP";

/**
 * Reads the Google day of `now` from the plugin data folder and the `tipster-*` folders next to it. A folder with no
 * usage file counts as 0, but a data folder that does not exist is not counted as 0: the call is not ok, because the
 * count is not known. The cap comes from `TIPSTER_GOOGLE_DAILY_CAP` in `env` as the plugin setting does (settings.ts).
 *
 * @param home - The home folder of the user, for the default data folder. Tests give a temporary folder.
 * @param fs - The file system calls of the usage log. Tests inject faults.
 * @param lister - The folder listing. Tests inject faults.
 */
export async function readGoogleToday(env: Env, now: Date, home: string, fs?: UsageFs, lister?: DirLister): Promise<GoogleTodayResult> {
  try {
    const usage = new SharedUsageLog(new UsageLog(pluginDataDir(env, home), fs), lister, fs, [defaultPluginDataRoot(env, home)]);
    const folders = await usage.folderNames();
    const { day, counts } = await readGoogleDay(usage, now);
    const settings = readSettings(env);
    const unset = (env[CAP_VARIABLE] ?? "").trim() === "";
    const invalid = settings.warnings.some((warning) => warning.setting === "google_daily_cap");
    const capState: CapState = unset ? "unset" : invalid ? "invalid" : "set";
    return { ok: true, today: { usage, day, counts, cap: settings.settings.google_daily_cap, capState, folders, resetsAtLocal: localTimeText(googleDayReset(now)) } };
  } catch (error: unknown) {
    // The one error with a name in it: a stray `tipster-*` entry, by its name only (TIP-319 round 3, ruling 13).
    return { ok: false, message: error instanceof DataFolderEntryError ? `${error.message} Today's Google count is not known.` : DATA_FOLDER_UNREADABLE };
  }
}

/** The screen lines of the Google day: the cap and its source, the folders read, and "Google today: search 3 of 30, ...". */
export function googleTodayLines(today: GoogleToday): string[] {
  const classes = GOOGLE_CLASSES.map((quotaClass) => `${quotaClass} ${String(today.counts[quotaClass])} of ${String(today.cap)}`).join(", ");
  const cap = {
    set: `Google daily cap: ${String(today.cap)} (from the terminal variable ${CAP_VARIABLE}).`,
    unset: `Google daily cap: not set: --spend needs ${CAP_VARIABLE}, the daily cap of your Google Cloud quotas (the same number as the plugin setting Google daily request cap). The plan below uses 30.`,
    invalid: `Google daily cap: ${CAP_VARIABLE} is not a whole number from 1 to 100000: --spend needs a valid one. The plan below uses 30.`,
  }[today.capState];
  return [cap, `Google data folders read: ${today.folders.join(", ")}.`, `Google today: ${classes} (Pacific day ${today.day}, resets ${today.resetsAtLocal}).`];
}

/** The refusal of a spending run when the cap is not set or not valid, or undefined when it is set. */
export function capRefusal(today: GoogleToday): string | undefined {
  return today.capState === "set"
    ? undefined
    : `Refused: --spend needs ${CAP_VARIABLE} in this terminal session: your Google daily cap, the same number as the plugin setting Google daily request cap (your Google Cloud quota). ${
        today.capState === "unset" ? "It is not set" : "It is not a whole number from 1 to 100000"
      }. Nothing was sent.`;
}

/** How many runs that need `perRun` requests of each class fit in what is left of the daily cap. */
export function runsByGoogle(today: GoogleToday, perRun: GoogleClassCounts): number {
  const fits = GOOGLE_CLASSES.filter((quotaClass) => perRun[quotaClass] > 0).map((quotaClass) =>
    Math.floor(Math.max(0, today.cap - today.counts[quotaClass]) / perRun[quotaClass]),
  );
  return Math.min(...fits);
}

/**
 * The usage store of a recorder guard. The recorder keeps its own log for its accounting, and its Google
 * lines also go to the plugin usage log, which the plugin server reads for the daily count.
 *
 * - `append`: a Google line goes to the plugin log and to the recorder log, and both writes are tried before an error
 *   is thrown, so a sent request leaves a line in the other log when one log cannot be written (TIP-319 round 2).
 *   Any other line goes to the recorder log.
 * - `read`: every line of the recorder log that is not a Google line, and the Google lines of the plugin log, with the
 *   Google lines and the damaged lines of the other data folders. A Google line of the recorder log is a copy of a line in the
 *   plugin log, so it is not read twice. A Firecrawl line of the plugin log is not the recorder's spend, so it is not read.
 *   Only the recorder log's unreadable lines count as skipped.
 */
export class RoutedUsage implements UsageStore {
  constructor(
    private readonly own: UsageLog,
    private readonly plugin: UsageStore,
  ) {}

  async append(record: UsageRecord): Promise<void> {
    const writes = record.backend === "google_places" ? [this.plugin.append(record), this.own.append(record)] : [this.own.append(record)];
    const failed = (await Promise.allSettled(writes)).find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failed !== undefined) {
      throw failed.reason;
    }
  }

  async read(month: string): Promise<UsageReadResult> {
    const [own, plugin] = await Promise.all([this.own.read(month), this.plugin.read(month)]);
    return {
      records: [...own.records.filter((record) => record.backend !== "google_places"), ...plugin.records.filter((record) => record.backend === "google_places")],
      skipped: own.skipped,
      ...(plugin.others === undefined ? {} : { others: plugin.others }),
      ...(plugin.damaged === undefined ? {} : { damaged: plugin.damaged }),
    };
  }
}
