import { constants as fsConstants } from "node:fs";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { ContractError } from "../../contracts/errors.js";
import { toTimestamp } from "../../contracts/formats.js";
import { type TripId, assertTripId, isTripId } from "../../contracts/ids.js";
import {
  HISTORY_MAX,
  type HistoryEntry,
  SCHEMA_VERSION,
  SUMMARY_MAX,
  type Trip,
  type TripBody,
  tripSchema,
} from "../../contracts/trip.js";
import type { Env } from "../../env.js";
import { type Migrations, MIGRATIONS, type ParsedTrip, bodyOf, parseTripText, serializeTrip } from "./codec.js";
import {
  type AtomicIo,
  DIR_MODE,
  FILE_MODE,
  defaultSleep,
  renameWithRetry,
  replaceFileAtomic,
  syncDir,
  unlinkIfExists,
  writeNewFile,
  writeTempFile,
} from "./atomic.js";
import { concurrentChangeError, errnoOf, toStoreError } from "./errors.js";
import { type LockDeps, type LockFs, processIsAlive, withLockFile } from "./lock.js";
import {
  ACTIVE_FILE,
  BACKUP_COUNT,
  TRIPS_FOLDER,
  type TripPaths,
  isAbsolutePath,
  isDrivePath,
  isInside,
  isUnsafeWindowsName,
  ownedFilePattern,
  resolveDataDir,
  tripPaths,
} from "./paths.js";

/** Load refuses a trip file larger than this as corrupt (ADR-002 §6). */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

/** A temp file older than this is left from a crash, and load deletes it. */
export const STALE_TEMP_MS = 60_000;

/** The active-trip pointer holds an id and a line feed. A larger file is not a pointer. */
export const ACTIVE_MAX_BYTES = 256;

/** Temp files of the active-trip pointer. */
const ACTIVE_TEMP_PATTERN = /^active\.[0-9a-f]{12}\.tmp$/;

/** Escapes `text` for use inside a regular expression. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Text of a `NOT_FOUND` when the history is empty (ADR-002 §6). */
export const NOTHING_TO_UNDO = "Nothing to undo.";

/** Text of the `INVALID_INPUT` for a file from a newer schema (ADR-002 §6). */
export const NEWER_SCHEMA = "This trip was saved by a newer Tipster. Update the plugin.";

/** The file system calls that the store uses. Tests pass a wrapper to inject faults. */
export type StoreFs = Pick<
  typeof nodeFs,
  | "chmod"
  | "copyFile"
  | "lstat"
  | "mkdir"
  | "open"
  | "readFile"
  | "readdir"
  | "realpath"
  | "rename"
  | "stat"
  | "unlink"
>;

/** Options of a {@link TripStore}. Every option except `dataDir` has a default. */
export interface TripStoreOptions {
  /** Absolute data folder. Trips go in its `trips` folder. */
  dataDir: string;
  /** Clock for `updated_at` and history times. Defaults to the system clock. */
  now?: () => Date;
  /** File system calls. Defaults to `node:fs/promises`. */
  fs?: StoreFs;
  /** Platform for the Windows rename retry, the folder sync and the Windows export name rules. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Wait function for the rename retry. Defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Schema migration steps. Defaults to the steps of this code. */
  migrations?: Migrations;
  /** The trip lock (TIP-320). Tests pass fakes for the clock and the process check. */
  lock?: {
    /**
     * File system calls for the lock file only. Defaults to `node:fs/promises`, not to `fs`, so a fault
     * that a test injects into the trip files does not hit the lock.
     */
    fs?: LockFs;
    /** Clock in ms for the wait and the stale rule. Defaults to `Date.now`. It is not the `now` clock. */
    nowMs?: () => number;
    /** True when a process id runs. Defaults to a signal 0 check. */
    isProcessAlive?: (pid: number) => boolean;
    /** A number in [0, 1) for the backoff jitter. Defaults to `Math.random`. */
    random?: () => number;
    /** The id of this process. Defaults to `process.pid`. */
    pid?: number;
  };
}

/**
 * The result of a pure ledger operation (TIP-104, M1-CEO-7). The store owns `version`,
 * `updated_at` and the history append: it reads only the body fields of `trip`.
 */
export interface TripOpResult {
  /** False for a no-op: the store writes nothing (L1-3). */
  readonly changed: boolean;
  /** The trip after the change. Only its body fields are used (name, dates, currency, members, items). */
  readonly trip: TripBody;
  /**
   * The history entry of the change. Required when `changed` is true. The store keeps its
   * `at`, `tool` and `summary` (a summary over 200 characters is cut), and sets `version` to the
   * new trip version and `previous` to the body that it read.
   */
  readonly entry: HistoryEntry | null;
}

/**
 * A pure operation over the current trip. It throws a `ContractError` when the change is not
 * allowed. The store can call it twice when the file changed (ADR-002 §6).
 */
export type TripOperation = (current: Trip) => TripOpResult;

/** Result of a load. */
export interface LoadResult {
  /** The trip. */
  trip: Trip;
  /**
   * The backup number (1 to 5) that the trip was restored from because the main file was
   * corrupt, or `null`. When it is a number, the tool returns `partial: true` with one
   * `LEDGER_CORRUPT` error (ADR-002 §6 and §8).
   */
  restoredFrom: number | null;
}

/** Result of a save (update or undo). */
export interface SaveResult extends LoadResult {
  /** False when the operation was a no-op and nothing was written. */
  changed: boolean;
}

/** One row of {@link TripList}. */
export interface TripSummary {
  id: TripId;
  name: string;
  /** Absent when the trip has none (M1-CEO-24). */
  destination?: string | undefined;
  /** `start` and `end` are both set or both absent (M1-CEO-24). */
  start?: string | undefined;
  end?: string | undefined;
}

/** Result of {@link TripStore.list}. */
export interface TripList {
  /** Trips that load, sorted by id. */
  trips: TripSummary[];
  /** Ids of trip files that do not load (corrupt, newer schema or failed migration). */
  unreadable: TripId[];
}

/** Result of {@link TripStore.remove}. */
export interface RemoveResult {
  trip_id: TripId;
  /** Number of files deleted: the trip file, backups, the corrupt copy and temp files. */
  files_deleted: number;
  /** True when the active-trip pointer named this trip and was deleted. */
  active_cleared: boolean;
}

/** Result of {@link TripStore.exportTo}. */
export interface ExportResult {
  trip_id: TripId;
  /** The trip version that was exported. */
  version: number;
  /** See {@link LoadResult.restoredFrom}. */
  restoredFrom: number | null;
}

/** Options of {@link TripStore.exportTo}. */
export interface ExportOptions {
  /** Replace an existing file at the path. Only the literal `true` turns it on. */
  overwrite?: boolean;
}

/** Throws "trip is busy" when this writer no longer holds the trip lock (TIP-320 round 3). */
type Fence = () => Promise<void>;

interface CurrentTrip extends LoadResult {
  migratedFrom: number | null;
}

type ReadResult = { kind: "missing" } | (ParsedTrip & { text: string });

/** Cuts a summary to {@link SUMMARY_MAX} UTF-16 units on a code point boundary, with an ellipsis. */
export function clipSummary(summary: string): string {
  if (summary.length <= SUMMARY_MAX) {
    return summary;
  }
  let clipped = "";
  for (const char of summary) {
    if (clipped.length + char.length > SUMMARY_MAX - 1) {
      break;
    }
    clipped += char;
  }
  return `${clipped}…`;
}

/**
 * The trip store (ADR-002 §6, TIP-103). One schema-versioned JSON file per trip in
 * `<dataDir>/trips/`, with atomic writes, 5 rotated backups, history and undo (depth 20),
 * corruption restore, schema migration, an active-trip pointer, delete and export.
 *
 * It works on trips that pass the TIP-102 contracts. It does not apply status or money
 * rules: the pure operations (TIP-104 and later) do. It writes nothing to stdout, stderr or
 * any log, and every error message is free of paths and trip content (ADR-002 §8, SEC-2).
 * Every method checks the trip id before it builds a path.
 */
export class TripStore {
  private readonly dataDir: string;
  private readonly tripsDir: string;
  private readonly activeFile: string;
  private readonly now: () => Date;
  private readonly fs: StoreFs;
  private readonly platform: NodeJS.Platform;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly migrations: Migrations;
  private readonly lockOptions: NonNullable<TripStoreOptions["lock"]>;
  private readonly queues = new Map<string, Promise<void>>();

  /**
   * @param options - Store options. `dataDir` must be absolute.
   * @throws ContractError `INVALID_INPUT` "The trip data folder is not configured." when `dataDir` is not absolute.
   */
  constructor(options: TripStoreOptions) {
    this.platform = options.platform ?? process.platform;
    // Path parsing follows the host. `platform` changes the rename retry, the folder sync and the Windows name rules.
    this.dataDir = resolveDataDir({ TIPSTER_DATA_DIR: options.dataDir });
    this.tripsDir = path.join(this.dataDir, TRIPS_FOLDER);
    this.activeFile = path.join(this.tripsDir, ACTIVE_FILE);
    this.now = options.now ?? (() => new Date());
    this.fs = options.fs ?? nodeFs;
    this.sleep = options.sleep ?? defaultSleep;
    this.migrations = options.migrations ?? MIGRATIONS;
    this.lockOptions = options.lock ?? {};
  }

  /**
   * Saves a new trip as version 1 with an empty history. Trip create adds no history entry
   * (CEO ruling, ADR-002 §6). It does not change the active trip: call {@link setActive}.
   *
   * @throws ContractError `INVALID_INPUT` when the trip fails the schema or the id is in use.
   */
  create(trip: Trip): Promise<Trip> {
    return this.guard(async () => {
      const id = assertTripId((trip as { id?: unknown }).id);
      const next = this.validate({ ...trip, schema_version: SCHEMA_VERSION, version: 1, history: [] });
      return this.locked(id, () =>
        this.withLock(id, true, async (fence) => {
          if ((await this.readTripFile(id, this.paths(id).main)).kind !== "missing") {
            throw new ContractError("INVALID_INPUT", "A trip with this id already exists.");
          }
          await this.writeTrip(id, next, null, fence, null);
          return next;
        }),
      );
    });
  }

  /**
   * Loads a trip. A corrupt file is copied to `<id>.corrupt.json` and the newest valid
   * backup is restored (ADR-002 §6). An older schema is migrated in memory only.
   *
   * @throws ContractError `NOT_FOUND`, `INVALID_INPUT` (bad id, newer schema), `LEDGER_CORRUPT` or `STORAGE_ERROR`.
   */
  load(idInput: unknown): Promise<LoadResult> {
    return this.guard(async () => {
      const id = assertTripId(idInput);
      return this.locked(id, async () => {
        const current = await this.readCurrent(id, false);
        return { trip: current.trip, restoredFrom: current.restoredFrom };
      });
    });
  }

  /**
   * Applies a pure operation and saves the result with a history entry (depth 20).
   * When another session saved the trip in between, it reloads and applies the operation
   * once more. A second stale version gives `STORAGE_ERROR` "concurrent change" and writes
   * nothing (ADR-002 §6).
   */
  update(idInput: unknown, operation: TripOperation): Promise<SaveResult> {
    return this.guard(async () => {
      const id = assertTripId(idInput);
      return this.locked(id, () =>
        this.withLock(id, false, (fence) =>
          this.mutate(
            id,
            (current) => {
              const result = operation(current);
              return result.changed ? this.withHistory(current, result) : null;
            },
            fence,
          ),
        ),
      );
    });
  }

  /**
   * Reverts the newest history entry: restores its `previous` body, removes the entry and
   * adds 1 to `version`. Adds no history entry and never changes the active trip.
   *
   * @throws ContractError `NOT_FOUND` "Nothing to undo." when the history is empty.
   */
  undo(idInput: unknown): Promise<SaveResult> {
    return this.guard(async () => {
      const id = assertTripId(idInput);
      return this.locked(id, () =>
        this.withLock(id, false, (fence) =>
          this.mutate(
            id,
            (current) => {
              const entry = current.history.at(-1);
              if (entry === undefined) {
                throw new ContractError("NOT_FOUND", NOTHING_TO_UNDO);
              }
              return this.validate({
                ...current,
                ...bodyOf(entry.previous),
                version: current.version + 1,
                updated_at: toTimestamp(this.now()),
                history: current.history.slice(0, -1),
              });
            },
            fence,
          ),
        ),
      );
    });
  }

  /** Lists the trips in the trips folder. It reads only and restores nothing. */
  list(): Promise<TripList> {
    return this.guard(async () => {
      const ids = (await this.readdirOrEmpty())
        .map((name) => /^(trp_[a-z0-9]{12})\.json$/.exec(name)?.[1])
        .filter(isTripId)
        .sort();
      const result: TripList = { trips: [], unreadable: [] };
      for (const id of ids) {
        const read = await this.readTripFile(id, this.paths(id).main);
        if (read.kind === "ok") {
          const { trip } = read;
          result.trips.push({ id, name: trip.name, destination: trip.destination, start: trip.start, end: trip.end });
        } else if (read.kind !== "missing") {
          result.unreadable.push(id);
        }
      }
      return result;
    });
  }

  /**
   * Deletes the trip file, every backup, the corrupt copy and temp files, and clears the
   * active-trip pointer when it names this trip (L1-4). The history is inside the trip file,
   * so it goes too. It cannot be undone. Export files are not touched.
   *
   * @param confirm - Must be the literal `true`, else `INVALID_INPUT`.
   * @throws ContractError `NOT_FOUND` when no file of the trip exists.
   */
  remove(idInput: unknown, confirm: unknown): Promise<RemoveResult> {
    return this.guard(async () => {
      const id = assertTripId(idInput);
      if (confirm !== true) {
        throw new ContractError("INVALID_INPUT", "Set confirm to true to delete the trip.");
      }
      return this.locked(id, () =>
        this.withLock(id, false, async () => {
          const paths = this.paths(id);
          // Only the exact names that the store writes. Any other file or folder stays.
          const pattern = ownedFilePattern(id);
          const owned: string[] = [];
          for (const name of await this.readdirOrEmpty()) {
            if (pattern.test(name) && !(await this.fs.lstat(path.join(this.tripsDir, name))).isDirectory()) {
              owned.push(name);
            }
          }
          if (owned.length === 0) {
            throw new ContractError("NOT_FOUND", "The trip does not exist.");
          }
          // The main file goes last, so a failure part way leaves a trip that still loads.
          const mainName = path.basename(paths.main);
          const ordered = [...owned.filter((name) => name !== mainName), ...owned.filter((name) => name === mainName)];
          for (const name of ordered) {
            await this.unlinkIfExists(path.join(this.tripsDir, name));
          }
          const activeCleared = await this.locked(ACTIVE_FILE, () => this.clearActiveIf(id));
          return { trip_id: id, files_deleted: owned.length, active_cleared: activeCleared };
        }),
      );
    });
  }

  /**
   * Writes the full trip file (same schema, history included) to `target` (L1-4).
   * `target` must be absolute, end in `.json`, have an existing parent folder and be
   * outside the data folder. With no `overwrite: true`, an existing file or link fails.
   */
  exportTo(idInput: unknown, target: unknown, options: ExportOptions = {}): Promise<ExportResult> {
    return this.guard(async () => {
      const id = assertTripId(idInput);
      const file = await this.checkExportPath(target);
      return this.locked(id, async () => {
        const current = await this.readCurrent(id, false);
        const text = serializeTrip(current.trip);
        const tempPattern = new RegExp(`^${escapeRegExp(path.basename(file))}\\.[0-9a-f]{12}\\.tmp$`);
        await this.removeStaleTemps(path.dirname(file), tempPattern);
        if (options.overwrite === true) {
          await this.replaceFile(file, text);
        } else {
          await this.writeExclusive(file, text);
        }
        return { trip_id: id, version: current.trip.version, restoredFrom: current.restoredFrom };
      });
    });
  }

  /**
   * Returns the active trip id, or `null` when the pointer is missing, fails the id
   * pattern or names a missing trip file (ADR-002 §6).
   */
  getActive(): Promise<TripId | null> {
    return this.guard(() => this.locked(ACTIVE_FILE, () => this.readActive()));
  }

  /**
   * Sets the active-trip pointer. Only `trip_upsert` calls it (ADR-002 §6).
   *
   * @throws ContractError `NOT_FOUND` when the trip file does not exist.
   */
  setActive(idInput: unknown): Promise<void> {
    return this.guard(async () => {
      const id = assertTripId(idInput);
      if ((await this.readTripFile(id, this.paths(id).main)).kind === "missing") {
        throw new ContractError("NOT_FOUND", "The trip does not exist.");
      }
      await this.locked(ACTIVE_FILE, async () => {
        await this.ensureDirs();
        await this.removeStaleTemps(this.tripsDir, ACTIVE_TEMP_PATTERN);
        await this.replaceFile(this.activeFile, `${id}\n`);
      });
    });
  }

  // ---- internals -------------------------------------------------------------------------

  private paths(id: TripId): TripPaths {
    return tripPaths(this.tripsDir, id);
  }

  private async guard<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (error) {
      throw toStoreError(error);
    }
  }

  /** Runs tasks with the same key one after another, so one process never races itself. */
  private locked<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) {
        this.queues.delete(key);
      }
    });
    return run;
  }

  private validate(candidate: unknown): Trip {
    const result = tripSchema.safeParse(candidate);
    if (!result.success) {
      const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))].slice(0, 5);
      throw new ContractError("INVALID_INPUT", `The change does not give a valid trip (${fields.join(", ")}).`);
    }
    return result.data;
  }

  /** M1-CEO-7: add 1 to `version`, set `updated_at`, append the entry and keep the last 20. */
  private withHistory(current: Trip, result: TripOpResult): Trip {
    if (result.entry === null) {
      throw new ContractError("INVALID_INPUT", "A saved change needs a history entry.");
    }
    const version = current.version + 1;
    const entry: HistoryEntry = {
      version,
      at: result.entry.at,
      tool: result.entry.tool,
      summary: clipSummary(result.entry.summary),
      previous: bodyOf(current),
    };
    return this.validate({
      schema_version: SCHEMA_VERSION,
      id: current.id,
      version,
      ...bodyOf(result.trip),
      created_at: current.created_at,
      updated_at: toTimestamp(this.now()),
      history: [...current.history, entry].slice(-HISTORY_MAX),
    });
  }

  /** The save loop of ADR-002 §6 step 1: one retry on a stale version, then "concurrent change". */
  private async mutate(id: TripId, transform: (current: Trip) => Trip | null, fence: Fence): Promise<SaveResult> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const current = await this.readCurrent(id, true);
      const next = transform(current.trip);
      if (next === null) {
        return { trip: current.trip, restoredFrom: current.restoredFrom, changed: false };
      }
      if (!(await this.versionIs(id, current.trip.version))) {
        continue;
      }
      await this.writeTrip(id, next, current.migratedFrom, fence, current.trip.version);
      return { trip: next, restoredFrom: current.restoredFrom, changed: true };
    }
    throw concurrentChangeError();
  }

  /**
   * Runs `task` while this process holds the lock file of the trip (TIP-320, ADR-002 §6). The
   * calls on one trip in this process already run one after the other, so only another process
   * can make this wait. A trips folder that does not exist yet is made when `createDirs` is true.
   * Else the trip cannot exist, and the task gets no lock and sees `NOT_FOUND`.
   */
  private withLock<T>(id: TripId, createDirs: boolean, task: (fence: Fence) => Promise<T>): Promise<T> {
    const deps: LockDeps = {
      fs: this.lockOptions.fs ?? nodeFs,
      platform: this.platform,
      sleep: this.sleep,
      nowMs: this.lockOptions.nowMs ?? Date.now,
      isProcessAlive: this.lockOptions.isProcessAlive ?? processIsAlive,
      random: this.lockOptions.random ?? Math.random,
      pid: this.lockOptions.pid ?? process.pid,
      missingDir: () => (createDirs ? this.ensureDirs() : Promise.reject(new ContractError("NOT_FOUND", "The trip does not exist."))),
    };
    return withLockFile(deps, this.paths(id).lock, task);
  }

  /** True when the main file still holds `version`. Any read or parse failure counts as changed. */
  private async versionIs(id: TripId, version: number): Promise<boolean> {
    try {
      const raw = JSON.parse(await this.fs.readFile(this.paths(id).main, "utf8")) as { version?: unknown } | null;
      return raw?.version === version;
    } catch {
      return false;
    }
  }

  private async readTripFile(id: TripId, file: string): Promise<ReadResult> {
    let size: number;
    try {
      const stats = await this.fs.stat(file);
      if (!stats.isFile()) {
        return { kind: "corrupt", text: "" };
      }
      size = stats.size;
    } catch (error) {
      if (errnoOf(error) === "ENOENT") {
        return { kind: "missing" };
      }
      throw error;
    }
    if (size > MAX_FILE_BYTES) {
      return { kind: "corrupt", text: "" };
    }
    const text = await this.fs.readFile(file, "utf8");
    return { ...parseTripText(text, id, this.migrations), text };
  }

  /** ADR-002 §6 load: clean stale temp files, read, and restore from a backup when corrupt. */
  private async readCurrent(id: TripId, held: boolean): Promise<CurrentTrip> {
    await this.removeStaleTemps(this.tripsDir, new RegExp(`^${id}\\.json\\.[0-9a-f]{12}\\.tmp$`));
    const paths = this.paths(id);
    return this.interpret(id, paths, await this.readTripFile(id, paths.main), held);
  }

  private interpret(id: TripId, paths: TripPaths, read: ReadResult, held: boolean): Promise<CurrentTrip> | CurrentTrip {
    switch (read.kind) {
      case "missing":
        throw new ContractError("NOT_FOUND", "The trip does not exist.");
      case "ok":
        return { trip: read.trip, restoredFrom: null, migratedFrom: read.migratedFrom };
      case "newer":
        throw new ContractError("INVALID_INPUT", NEWER_SCHEMA);
      case "migration-failed":
        throw new ContractError("LEDGER_CORRUPT", "The trip file could not be migrated to this version. It is unchanged.");
      case "corrupt":
        // A read takes no lock, but a restore writes the main file, so it takes the lock (TIP-320).
        return held ? this.restore(id, paths) : this.withLock(id, true, () => this.restore(id, paths));
    }
  }

  private async restore(id: TripId, paths: TripPaths): Promise<CurrentTrip> {
    // Read the main file again: another session can have saved a good file since the first read.
    const again = await this.readTripFile(id, paths.main);
    if (again.kind !== "corrupt") {
      return this.interpret(id, paths, again, true);
    }
    // Delete first, then copy with the exclusive flag, so a link at the target is never followed.
    await this.unlinkIfExists(paths.corrupt);
    await this.fs.copyFile(paths.main, paths.corrupt, fsConstants.COPYFILE_EXCL);
    await this.fs.chmod(paths.corrupt, FILE_MODE);
    for (let n = 1; n <= BACKUP_COUNT; n += 1) {
      const read = await this.readTripFile(id, paths.backup(n));
      if (read.kind === "ok") {
        await this.replaceFile(paths.main, read.text);
        return { trip: read.trip, restoredFrom: n, migratedFrom: read.migratedFrom };
      }
    }
    throw new ContractError(
      "LEDGER_CORRUPT",
      "The trip file is corrupt and no backup is valid. The corrupt copy is kept. Ask the user before deleting this trip.",
    );
  }

  /**
   * Deletes the files in `dir` whose names match `pattern` and that are older than
   * {@link STALE_TEMP_MS}. Only temp file names of this store match. Best effort: errors are ignored.
   */
  private async removeStaleTemps(dir: string, pattern: RegExp): Promise<void> {
    for (const name of await this.readdirOrEmpty(dir)) {
      if (!pattern.test(name)) {
        continue;
      }
      const file = path.join(dir, name);
      try {
        const stats = await this.fs.stat(file);
        if (Date.now() - stats.mtimeMs > STALE_TEMP_MS) {
          await this.fs.unlink(file);
        }
      } catch {
        // Another session can delete or rename the file at the same time. The next load tries again.
      }
    }
  }

  /** ADR-002 §6 steps 2 to 5: temp file, backup rotation, rename, folder sync. */
  private async writeTrip(id: TripId, next: Trip, migratedFrom: number | null, fence: Fence, fromVersion: number | null): Promise<void> {
    await this.ensureDirs();
    const paths = this.paths(id);
    if (migratedFrom !== null) {
      await this.keepVersionBackup(paths, migratedFrom);
    }
    const temp = await this.writeTemp(paths.main, serializeTrip(next));
    try {
      await this.rotateBackups(paths);
      // Just before the step that cannot be undone: this writer must still hold the lock, and the trip
      // file must still be at the version that this save started from (TIP-320 round 3).
      await fence();
      if (fromVersion !== null && !(await this.versionIs(id, fromVersion))) {
        throw concurrentChangeError();
      }
      await this.renameWithRetry(temp, paths.main);
    } catch (error) {
      await this.unlinkIfExists(temp).catch(() => undefined);
      throw error;
    }
    await this.syncDir(this.tripsDir);
  }

  private async ensureDirs(): Promise<void> {
    const created = await this.fs.mkdir(this.tripsDir, { recursive: true, mode: DIR_MODE });
    await this.fs.chmod(this.tripsDir, DIR_MODE);
    // Windows returns the created folder in its long-path form (\\?\C:\...), so compare both in that form.
    if (created !== undefined && path.toNamespacedPath(created) === path.toNamespacedPath(this.dataDir)) {
      await this.fs.chmod(this.dataDir, DIR_MODE);
    }
  }

  private async keepVersionBackup(paths: TripPaths, version: number): Promise<void> {
    const target = paths.versionBackup(version);
    try {
      await this.fs.copyFile(paths.main, target, fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if (errnoOf(error) !== "EEXIST") {
        throw error;
      }
      return;
    }
    await this.fs.chmod(target, FILE_MODE);
  }

  private async rotateBackups(paths: TripPaths): Promise<void> {
    await this.unlinkIfExists(paths.backup(BACKUP_COUNT));
    for (let n = BACKUP_COUNT - 1; n >= 1; n -= 1) {
      try {
        await this.renameWithRetry(paths.backup(n), paths.backup(n + 1));
      } catch (error) {
        if (errnoOf(error) !== "ENOENT") {
          throw error;
        }
      }
    }
    // The rename above moved .1 away. Delete again in case a file or link appeared, then copy exclusively.
    await this.unlinkIfExists(paths.backup(1));
    try {
      await this.fs.copyFile(paths.main, paths.backup(1), fsConstants.COPYFILE_EXCL);
    } catch (error) {
      if (errnoOf(error) !== "ENOENT") {
        throw error;
      }
      return;
    }
    await this.fs.chmod(paths.backup(1), FILE_MODE);
  }

  /** The file system calls, platform and wait function for the atomic writes. */
  private get io(): AtomicIo {
    return { fs: this.fs, platform: this.platform, sleep: this.sleep };
  }

  /** Writes `text` to a new temp file next to `file`, with mode 0600 and fsync. */
  private writeTemp(file: string, text: string): Promise<string> {
    return writeTempFile(this.io, file, text);
  }

  /** Creates `file` with the exclusive flag, writes, fsyncs and sets mode 0600. Deletes a part file on failure. */
  private writeNew(file: string, text: string): Promise<void> {
    return writeNewFile(this.io, file, text);
  }

  /** Atomic replace without backup rotation: temp file, rename over `file`, folder sync. */
  private replaceFile(file: string, text: string): Promise<void> {
    return replaceFileAtomic(this.io, file, text);
  }

  private async writeExclusive(file: string, text: string): Promise<void> {
    try {
      await this.writeNew(file, text);
    } catch (error) {
      if (errnoOf(error) === "EEXIST") {
        throw new ContractError("INVALID_INPUT", "The export file already exists. Set overwrite to true to replace it.");
      }
      throw error;
    }
  }

  private renameWithRetry(from: string, to: string): Promise<void> {
    return renameWithRetry(this.io, from, to);
  }

  /** On POSIX, fsync the folder so the rename is durable. Windows has no folder fsync. */
  private syncDir(dir: string): Promise<void> {
    return syncDir(this.io, dir);
  }

  private unlinkIfExists(file: string): Promise<void> {
    return unlinkIfExists(this.io, file);
  }

  private async readdirOrEmpty(dir: string = this.tripsDir): Promise<string[]> {
    try {
      return await this.fs.readdir(dir);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") {
        return [];
      }
      throw error;
    }
  }

  /**
   * Reads the active-trip pointer. A missing pointer, a folder named `active` or a file larger
   * than {@link ACTIVE_MAX_BYTES} reads as `null` (no active trip).
   */
  private async readActiveText(): Promise<string | null> {
    let stats: Awaited<ReturnType<StoreFs["stat"]>>;
    try {
      stats = await this.fs.stat(this.activeFile);
    } catch (error) {
      if (errnoOf(error) === "ENOENT") {
        return null;
      }
      throw error;
    }
    if (!stats.isFile() || stats.size > ACTIVE_MAX_BYTES) {
      return null;
    }
    return this.fs.readFile(this.activeFile, "utf8");
  }

  private async readActive(): Promise<TripId | null> {
    await this.removeStaleTemps(this.tripsDir, ACTIVE_TEMP_PATTERN);
    const text = await this.readActiveText();
    if (text === null) {
      return null;
    }
    const value = text.endsWith("\n") ? text.slice(0, -1) : text;
    if (!isTripId(value)) {
      return null;
    }
    return (await this.readTripFile(value, this.paths(value).main)).kind === "missing" ? null : value;
  }

  private async clearActiveIf(id: TripId): Promise<boolean> {
    const text = await this.readActiveText();
    if (text?.trim() !== id) {
      return false;
    }
    await this.unlinkIfExists(this.activeFile);
    return true;
  }

  /** ADR-002 §6 export path rules. Returns the absolute target path. */
  private async checkExportPath(target: unknown): Promise<string> {
    if (typeof target !== "string" || !isAbsolutePath(target, process.platform)) {
      throw new ContractError("INVALID_INPUT", "The export path must be an absolute path.");
    }
    const file = path.resolve(target);
    const name = path.basename(file);
    if (path.extname(name).toLowerCase() !== ".json" || name.length <= ".json".length) {
      throw new ContractError("INVALID_INPUT", "The export path must end in .json.");
    }
    if (isUnsafeWindowsName(name, this.platform)) {
      throw new ContractError("INVALID_INPUT", "The export file name is a device name or holds a colon.");
    }
    let realParent: string;
    try {
      realParent = await this.fs.realpath(path.dirname(file));
      if (!(await this.fs.stat(realParent)).isDirectory()) {
        throw Object.assign(new Error("not a folder"), { code: "ENOTDIR" });
      }
    } catch (error) {
      const code = errnoOf(error);
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new ContractError("INVALID_INPUT", "The export folder does not exist.");
      }
      throw error;
    }
    if (!isDrivePath(realParent, this.platform)) {
      throw new ContractError("INVALID_INPUT", "The export folder must be on a local or mapped drive, not a network path.");
    }
    const realData = await this.fs.realpath(this.dataDir).catch(() => this.dataDir);
    const realFile = path.join(realParent, name);
    if (isInside(file, this.dataDir) || isInside(realFile, this.dataDir) || isInside(realFile, realData)) {
      throw new ContractError("INVALID_INPUT", "The export path must be outside the trip data folder.");
    }
    return file;
  }
}

/**
 * Opens the store on the data folder from `TIPSTER_DATA_DIR` (ADR-002 §6).
 *
 * @throws ContractError `INVALID_INPUT` "The trip data folder is not configured." The message never holds the value.
 */
export function openTripStore(env: Env, options: Omit<TripStoreOptions, "dataDir"> = {}): TripStore {
  return new TripStore({ ...options, dataDir: resolveDataDir(env) });
}
