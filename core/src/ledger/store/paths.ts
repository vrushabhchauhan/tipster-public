import path from "node:path";
import { ContractError } from "../../contracts/errors.js";
import type { TripId } from "../../contracts/ids.js";
import type { Env } from "../../env.js";

/** The fixed message when `TIPSTER_DATA_DIR` is unusable. It never holds the value (ADR-002 §6, SEC-2). */
export const DATA_DIR_NOT_CONFIGURED = "The trip data folder is not configured.";

/** The folder under the data folder that holds every trip file (ADR-002 §6). */
export const TRIPS_FOLDER = "trips";

/** The active-trip pointer file in the trips folder (ADR-002 §6). */
export const ACTIVE_FILE = "active";

/** Number of rotated backups per trip: `<id>.1.bak` (newest) to `<id>.5.bak` (oldest). */
export const BACKUP_COUNT = 5;

/**
 * Returns true when `value` is an absolute path on `platform`. On Windows it must start
 * with a drive letter and a separator, or be a UNC path. A drive-relative path such as
 * `\data` or `C:data` is refused, because its meaning depends on the current drive.
 */
export function isAbsolutePath(value: string, platform: NodeJS.Platform): boolean {
  if (value.includes("\0")) {
    return false;
  }
  if (platform === "win32") {
    return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/])/.test(value);
  }
  return path.posix.isAbsolute(value);
}

/**
 * Reads the data folder from `TIPSTER_DATA_DIR` (ADR-002 §6). The value must be set, not
 * blank and absolute.
 *
 * @throws ContractError `INVALID_INPUT` with {@link DATA_DIR_NOT_CONFIGURED}. The message never holds the value.
 */
export function resolveDataDir(env: Env, platform: NodeJS.Platform = process.platform): string {
  const value = env.TIPSTER_DATA_DIR;
  if (value === undefined || value.trim() === "" || !isAbsolutePath(value, platform)) {
    throw new ContractError("INVALID_INPUT", DATA_DIR_NOT_CONFIGURED);
  }
  return path.resolve(value);
}

/**
 * The file paths of one trip. Only a checked {@link TripId} can make them, so no
 * unchecked value becomes part of a store path (ADR-002 §6).
 */
export interface TripPaths {
  /** `<id>.json`, the trip file. */
  readonly main: string;
  /** `<id>.json.lock`, the cross-process lock of a save (TIP-320). */
  readonly lock: string;
  /** `<id>.corrupt.json`, the last corrupt main file. */
  readonly corrupt: string;
  /** `<id>.<n>.bak`, for `n` from 1 (newest) to {@link BACKUP_COUNT}. */
  backup(n: number): string;
  /** `<id>.v<n>.bak`, the file before a schema migration from version `n`. */
  versionBackup(n: number): string;
  /** The prefix that every file of this trip starts with: `<id>.` */
  readonly prefix: string;
}

/** Builds the {@link TripPaths} of `id` in `tripsDir`. */
export function tripPaths(tripsDir: string, id: TripId): TripPaths {
  return {
    main: path.join(tripsDir, `${id}.json`),
    lock: path.join(tripsDir, `${id}.json.lock`),
    corrupt: path.join(tripsDir, `${id}.corrupt.json`),
    backup: (n) => path.join(tripsDir, `${id}.${String(n)}.bak`),
    versionBackup: (n) => path.join(tripsDir, `${id}.v${String(n)}.bak`),
    prefix: `${id}.`,
  };
}

/**
 * Matches exactly the file names that the store writes for one trip: `<id>.json`,
 * `<id>.corrupt.json`, `<id>.1.bak` to `<id>.5.bak`, `<id>.v<n>.bak`, `<id>.json.<hex>.tmp`,
 * `<id>.json.lock.break` and `<id>.json.lock.break.stale-<hex>`. Delete removes only these names (ADR-002 §6, L1-4).
 */
export function ownedFilePattern(id: TripId): RegExp {
  return new RegExp(`^${id}\\.(?:json|corrupt\\.json|[1-${String(BACKUP_COUNT)}]\\.bak|v\\d{1,9}\\.bak|json\\.[0-9a-f]{12}\\.tmp|json\\.lock\\.break|json\\.lock\\.break\\.stale-[0-9a-f]{12})$`);
}

/** Windows device names. A file name whose first part is one of them opens the device. */
const WINDOWS_DEVICE = /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])$/i;

/**
 * Returns true when `name` (one path part) is unsafe as a file name on Windows: it holds a
 * colon (an alternate data stream, such as `a.json:x`), or its part before the first dot is a
 * device name (CON, PRN, AUX, NUL, COM1–9, LPT1–9) with any extension. Always false on other
 * platforms.
 */
export function isUnsafeWindowsName(name: string, platform: NodeJS.Platform): boolean {
  if (platform !== "win32") {
    return false;
  }
  if (name.includes(":")) {
    return true;
  }
  // Windows ignores trailing spaces and dots, so "CON .json" also opens CON.
  const stem = name.split(".", 1).join("").replace(/[ ]+$/, "");
  return WINDOWS_DEVICE.test(stem);
}

/**
 * Returns true when `realPath` is on a drive (`C:\...`). On Windows a UNC path such as
 * `\\localhost\C$\...` can reach the data folder without looking like it, so the export
 * folder must resolve to a drive path. Always true on other platforms.
 */
export function isDrivePath(realPath: string, platform: NodeJS.Platform): boolean {
  return platform !== "win32" || /^[A-Za-z]:[\\/]/.test(realPath);
}

/** Returns true when `child` is `parent` or a path inside it. */
export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  if (relative === "") {
    return true;
  }
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}
