// The usage logs of every Tipster data folder on this PC (TIP-319 round 2, ruling 5).
//
// Claude Code gives a plugin one data folder for each way it is loaded: `plugins/data/tipster-tipster`
// for the installed plugin, `plugins/data/tipster-inline` for a `--plugin-dir` session. Google counts its
// daily quota for the key, not for a folder. So the daily count adds up the Google lines of every
// `tipster-*` folder next to the data folder, and the data folder itself. The server guard and the
// recorders use this one reader, so no process can use a full cap beside another one.
//
// Only a data folder in a plugin data root has such neighbours (`.../plugins/data/tipster-*`). Any other
// folder (a test folder, a folder set with TIPSTER_DATA_DIR by hand) has none, unless the caller names more
// plugin data roots (the recorders always add the default one, so a custom TIPSTER_DATA_DIR does not hide the
// plugin logs). A real folder that two roots reach is counted once.
//
// A neighbour that is not a folder, or a folder that cannot be read, is an error: the count is not known, so
// the guard refuses (`STORAGE_ERROR`) and a recorder does not start a spending run. A missing neighbour log
// file counts as no lines, as in {@link UsageLog}.
import { promises as nodeFs } from "node:fs";
import path from "node:path";
import type { Env } from "../../env.js";
import type { UsageStore } from "./guard.js";
import { UsageLog, type UsageFs, type UsageReadResult, type UsageRecord } from "./usage-log.js";

/** The name that every Tipster plugin data folder starts with. */
export const DATA_FOLDER_PREFIX = "tipster-";

/** The folder listing that the shared log uses. Tests replace it to cause failures. */
export interface DirLister {
  readdir(dir: string): Promise<readonly { readonly name: string; isDirectory(): boolean }[]>;
}

const nodeLister: DirLister = { readdir: (dir) => nodeFs.readdir(dir, { withFileTypes: true }) };

function isMissing(error: unknown): boolean {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

/**
 * The plugin data root of `dir`, when `dir` is a plugin data folder (`<config>/plugins/data/tipster-*`),
 * else undefined. The check is on the names, so it is the same on every platform.
 */
export function pluginDataRoot(dir: string): string | undefined {
  const root = path.dirname(dir);
  const isRoot = path.basename(root).toLowerCase() === "data" && path.basename(path.dirname(root)).toLowerCase() === "plugins";
  return isRoot && path.basename(dir).toLowerCase().startsWith(DATA_FOLDER_PREFIX) ? root : undefined;
}

/**
 * A `tipster-*` entry of a plugin data root is not a folder (a file, or a junction, which Node lists as a link). The count
 * would not be known. The message names the entry, by its name only, and says what to do. A name with odd characters is not shown.
 */
export class DataFolderEntryError extends Error {
  readonly entry: string;

  constructor(name: string) {
    const entry = /^[A-Za-z0-9._ -]{1,64}$/.test(name) ? name : "(name not shown)";
    super(`The entry "${entry}" in the plugin data folder is not a folder. Remove or move it.`);
    this.name = "DataFolderEntryError";
    this.entry = entry;
  }
}

/** The Google records and damaged lines of the other data folders for one month. */
export interface OtherFoldersRead {
  readonly records: UsageRecord[];
  readonly damaged: string[];
}

/** The usage log of one data folder, read together with the Google lines of the other `tipster-*` folders. */
export class SharedUsageLog implements UsageStore {
  constructor(
    readonly own: UsageLog,
    private readonly lister: DirLister = nodeLister,
    private readonly fs?: UsageFs,
    /** More plugin data roots to read, besides the root of the own folder. */
    private readonly extraRoots: readonly string[] = [],
  ) {}

  /** The shared log of the data folder in `TIPSTER_DATA_DIR`. */
  static fromEnv(env: Env): SharedUsageLog {
    return new SharedUsageLog(UsageLog.fromEnv(env));
  }

  /** Writes only to the own folder. */
  append(record: UsageRecord): Promise<void> {
    return this.own.append(record);
  }

  /** The own log of the month, with the Google records of the other folders in `others` (only the daily count uses them). */
  async read(month: string): Promise<UsageReadResult> {
    const [own, others] = await Promise.all([this.own.read(month), this.readOthers(month)]);
    return {
      ...own,
      ...(others.records.length > 0 ? { others: others.records } : {}),
      ...(others.damaged.length > 0 ? { damaged: [...(own.damaged ?? []), ...others.damaged] } : {}),
    };
  }

  /** The Google records and the damaged Google lines of the other data folders, for one month. */
  async readOthers(month: string): Promise<OtherFoldersRead> {
    const reads = await Promise.all((await this.otherDirs()).map((dir) => new UsageLog(dir, this.fs).read(month)));
    return {
      records: reads.flatMap((read) => read.records.filter((record) => record.backend === "google_places")),
      damaged: reads.flatMap((read) => read.damaged ?? []),
    };
  }

  /**
   * The names (not the paths) of the data folders that a read covers: the own folder first, then the others by name.
   *
   * @throws Error when the own folder does not exist or cannot be listed, or another folder cannot be listed.
   */
  async folderNames(): Promise<string[]> {
    await this.lister.readdir(this.own.dir);
    return [path.basename(this.own.dir), ...(await this.otherDirs()).map((dir) => path.basename(dir))];
  }

  /**
   * The other `tipster-*` folders: those next to the own folder when it is in a plugin data root, and those of the extra roots.
   * A missing root has none. A real folder is listed once, and the own folder is never listed. Sorted by name.
   */
  private async otherDirs(): Promise<string[]> {
    const own = path.resolve(this.own.dir).toLowerCase();
    const roots = [pluginDataRoot(this.own.dir), ...this.extraRoots].filter((root): root is string => root !== undefined);
    const found = new Map<string, string>();
    for (const root of roots) {
      for (const dir of await this.listRoot(root, own)) {
        found.set(path.resolve(dir).toLowerCase(), dir);
      }
    }
    return [...found.values()].sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
  }

  /** The `tipster-*` folders of one plugin data root, but the own folder (`own`, lower case). A missing root has none. */
  private async listRoot(root: string, own: string): Promise<string[]> {
    let entries: Awaited<ReturnType<DirLister["readdir"]>>;
    try {
      entries = await this.lister.readdir(root);
    } catch (error: unknown) {
      if (isMissing(error)) {
        return [];
      }
      throw error;
    }
    const named = entries.filter((entry) => entry.name.toLowerCase().startsWith(DATA_FOLDER_PREFIX) && path.resolve(root, entry.name).toLowerCase() !== own);
    // A file or a junction in the place of a data folder is not read: the count would not be known.
    const stray = named.find((entry) => !entry.isDirectory());
    if (stray !== undefined) {
      throw new DataFolderEntryError(stray.name);
    }
    return named.map((entry) => path.join(root, entry.name));
  }
}
