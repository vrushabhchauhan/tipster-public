import { randomBytes } from "node:crypto";
import type * as nodeFs from "node:fs/promises";
import path from "node:path";
import { RETRYABLE_ERRNO, errnoOf } from "./errors.js";

/**
 * Atomic file writes (ADR-002 §6 steps 2 to 5): a temp file with mode 0600 and fsync, a
 * rename over the target with the Windows retry, and a folder sync on POSIX. The trip store
 * and the price cache (TIP-203) use these functions. No network code.
 */

/** Mode of the trips folder and a data folder that the store creates (ADR-002 §6). */
export const DIR_MODE = 0o700;

/** Mode of every file that the store writes (ADR-002 §6). */
export const FILE_MODE = 0o600;

/** Windows rename retries on `EPERM`, `EBUSY` or `EACCES` (ADR-002 §6 step 4). */
export const RENAME_RETRIES = 5;

/** Wait between two rename retries. 5 × 100 ms is about 500 ms. */
export const RENAME_RETRY_DELAY_MS = 100;

/** The file system calls that an atomic write uses. Tests pass a wrapper to inject faults. */
export type AtomicFs = Pick<typeof nodeFs, "chmod" | "open" | "rename" | "unlink">;

/** What an atomic write needs: the file system calls, the platform and a wait function. */
export interface AtomicIo {
  readonly fs: AtomicFs;
  /** Platform for the Windows rename retry and the folder sync. */
  readonly platform: NodeJS.Platform;
  /** Wait function for the rename retry. */
  readonly sleep: (ms: number) => Promise<void>;
}

/** The default wait function: a timer. */
export const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Returns a new temp file name next to `file`: `<file>.<12 hex>.tmp`. */
export function tempPath(file: string): string {
  return `${file}.${randomBytes(6).toString("hex")}.tmp`;
}

/** Deletes `file`. A missing file is not an error. */
export async function unlinkIfExists(io: AtomicIo, file: string): Promise<void> {
  try {
    await io.fs.unlink(file);
  } catch (error) {
    if (errnoOf(error) !== "ENOENT") {
      throw error;
    }
  }
}

/** Creates `file` with the exclusive flag, writes, fsyncs and sets mode 0600. Deletes a part file on failure. */
export async function writeNewFile(io: AtomicIo, file: string, text: string): Promise<void> {
  const handle = await io.fs.open(file, "wx", FILE_MODE);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await io.fs.chmod(file, FILE_MODE);
  } catch (error) {
    await unlinkIfExists(io, file).catch(() => undefined);
    throw error;
  }
}

/** Writes `text` to a new temp file next to `file`, with mode 0600 and fsync. Returns the temp path. */
export async function writeTempFile(io: AtomicIo, file: string, text: string): Promise<string> {
  const temp = tempPath(file);
  await writeNewFile(io, temp, text);
  return temp;
}

/** Renames `from` to `to`. On Windows it retries {@link RENAME_RETRIES} times on a retryable errno. */
export async function renameWithRetry(io: AtomicIo, from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await io.fs.rename(from, to);
      return;
    } catch (error) {
      const code = errnoOf(error);
      const retry = io.platform === "win32" && attempt < RENAME_RETRIES && code !== undefined && RETRYABLE_ERRNO.has(code);
      if (!retry) {
        throw error;
      }
      await io.sleep(RENAME_RETRY_DELAY_MS);
    }
  }
}

/** On POSIX, fsync the folder so the rename is durable. Windows has no folder fsync. */
export async function syncDir(io: AtomicIo, dir: string): Promise<void> {
  if (io.platform === "win32") {
    return;
  }
  const handle = await io.fs.open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Atomic replace without backup rotation: temp file, rename over `file`, folder sync. */
export async function replaceFileAtomic(io: AtomicIo, file: string, text: string): Promise<void> {
  const temp = await writeTempFile(io, file, text);
  try {
    await renameWithRetry(io, temp, file);
  } catch (error) {
    await unlinkIfExists(io, temp).catch(() => undefined);
    throw error;
  }
  await syncDir(io, path.dirname(file));
}
