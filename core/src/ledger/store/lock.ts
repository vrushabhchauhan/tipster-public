import { randomBytes } from "node:crypto";
import type * as nodeFs from "node:fs/promises";
import { type AtomicIo, RENAME_RETRIES, RENAME_RETRY_DELAY_MS, writeNewFile } from "./atomic.js";
import { RETRYABLE_ERRNO, errnoOf, tripBusyError } from "./errors.js";

/**
 * The cross-process trip lock (TIP-320, ADR-002 §6). Two Claude windows start two server processes
 * on one data folder. The save (load, version check, write, rename) runs while one process holds
 * the lock file `<trip_id>.json.lock`. Node has no portable OS file lock and the project has no
 * native module, so the lock is a file that is created with the exclusive flag (`wx`). That is
 * atomic on POSIX and on Windows. No network code, no logs.
 */

/** A writer that cannot get the lock waits this long, then answers "trip is busy". */
export const LOCK_WAIT_MS = 2_000;

/** A lock older than this whose process is gone is stale. */
export const LOCK_STALE_DEAD_MS = 10_000;

/** A lock older than this is stale, whatever its process does. */
export const LOCK_STALE_ANY_MS = 60_000;

/** The first wait between two tries. It doubles on each try. */
const BACKOFF_FIRST_MS = 20;

/** The longest wait between two tries, before the jitter. */
const BACKOFF_MAX_MS = 200;

/** The file system calls that the lock uses. */
export type LockFs = Pick<typeof nodeFs, "chmod" | "link" | "open" | "readFile" | "rename" | "stat" | "unlink">;

/** What the lock needs from the outside. Tests pass fakes, so no test waits for a real clock. */
export interface LockDeps {
  readonly fs: LockFs;
  /** Platform for the Windows retry. */
  readonly platform: NodeJS.Platform;
  /** Wait function for the backoff and the release retry. */
  readonly sleep: (ms: number) => Promise<void>;
  /** The clock in ms (not the `updated_at` clock of the store). */
  readonly nowMs: () => number;
  /** True when a process with this id is running. */
  readonly isProcessAlive: (pid: number) => boolean;
  /** A number in [0, 1) for the jitter. */
  readonly random: () => number;
  /** The id of this process. */
  readonly pid: number;
  /**
   * Called once when the trips folder is missing. It makes the folder, or throws (for a trip that
   * cannot exist when its folder does not).
   */
  readonly missingDir: () => Promise<void>;
}

/** The content of a lock file. It holds no trip data. */
export interface LockInfo {
  readonly token: string;
  readonly pid: number;
  /** When the holder took the lock, in ms. */
  readonly started: number;
}

const TOKEN_PATTERN = /^[0-9a-f]{32}$/;

/** Reads a lock file. Returns `null` for content that is not a lock: empty, partial or foreign. */
export function parseLock(text: string): LockInfo | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const { token, pid, started } = raw as Record<string, unknown>;
  if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) {
    return null;
  }
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    return null;
  }
  if (typeof started !== "number" || !Number.isSafeInteger(started) || started < 0) {
    return null;
  }
  return { token, pid, started };
}

/**
 * The stale rule. A lock is stale when it is older than {@link LOCK_STALE_ANY_MS}, or older than
 * {@link LOCK_STALE_DEAD_MS} and its process is gone, or its start time is more than
 * {@link LOCK_STALE_ANY_MS} in the future (the clock moved back after a crash; a lock that nobody
 * can age would block the trip for ever). "Older than" is strict. A small negative age is fresh.
 */
export function isStaleLock(ageMs: number, processAlive: boolean): boolean {
  return ageMs > LOCK_STALE_ANY_MS || (ageMs > LOCK_STALE_DEAD_MS && !processAlive) || ageMs < -LOCK_STALE_ANY_MS;
}

/** True when a process with this id is running. `EPERM` means that it runs under another user. */
export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errnoOf(error) !== "ESRCH";
  }
}

/**
 * The wait before try number `attempt` (from 0): 20 ms doubling to 200 ms, with a jitter of 50% to
 * 100% of that, so two waiting processes do not try at the same moment.
 */
export function backoffMs(attempt: number, random: number): number {
  const base = Math.min(BACKOFF_FIRST_MS * 2 ** attempt, BACKOFF_MAX_MS);
  return Math.round(base * (0.5 + random / 2));
}

/**
 * True when `error` from the exclusive create means "the lock is in use or is being deleted":
 * `EEXIST`, `EPERM` or `EBUSY` (on Windows a deleted lock stays "delete pending" until the last
 * handle closes). Any other errno is a real fault and ends the save at once (TIP-320 round 2).
 */
function isHeld(error: unknown): boolean {
  const code = errnoOf(error);
  return code === "EEXIST" || code === "EPERM" || code === "EBUSY";
}

function io(deps: LockDeps): AtomicIo {
  return { fs: deps.fs, platform: deps.platform, sleep: deps.sleep };
}

/**
 * Reads `file`. Returns `null` when it is gone, `undefined` when it cannot be read. A folder at
 * the path throws `EISDIR`: it is not a lock, and waiting does not help (TIP-320 round 3).
 */
async function readLockText(deps: LockDeps, file: string): Promise<string | null | undefined> {
  try {
    return await deps.fs.readFile(file, "utf8");
  } catch (error) {
    if (errnoOf(error) === "EISDIR") {
      throw error;
    }
    return errnoOf(error) === "ENOENT" ? null : undefined;
  }
}

/**
 * The tokens of locks that this process made and could not remove at the release. Such a lock is
 * stale at once for this process: nobody holds it (TIP-320 round 3).
 */
const leftovers = new Set<string>();

/**
 * Judges the lock file or break file `file` that holds `text`: "stale", "fresh", or "gone" when the
 * file vanished before its age was read. Content that is not a lock (empty, partial or foreign)
 * counts by the age of the file, as if its process runs.
 */
async function judge(deps: LockDeps, file: string, text: string): Promise<"stale" | "fresh" | "gone"> {
  const info = parseLock(text);
  if (info !== null && leftovers.has(info.token)) {
    return "stale";
  }
  let startedMs: number;
  if (info === null) {
    try {
      startedMs = (await deps.fs.stat(file)).mtimeMs;
    } catch (error) {
      return errnoOf(error) === "ENOENT" ? "gone" : "fresh";
    }
  } else {
    startedMs = info.started;
  }
  const alive = info === null || deps.isProcessAlive(info.pid);
  return isStaleLock(deps.nowMs() - startedMs, alive) ? "stale" : "fresh";
}

/**
 * Removes the lock at `file` when it is stale. Returns true when the lock is gone, so the caller
 * tries to take it at once. Only the writer that owns the break file removes it, and only when the
 * lock still holds the stale text (see {@link removeWithBreak}).
 */
async function clearIfStale(deps: LockDeps, file: string): Promise<boolean> {
  const text = await readLockText(deps, file);
  if (text === null || text === undefined) {
    return text === null;
  }
  const verdict = await judge(deps, file, text);
  if (verdict !== "stale") {
    return verdict === "gone";
  }
  const removed = await removeWithBreak(deps, file, text);
  const info = parseLock(text);
  if (removed && info !== null) {
    leftovers.delete(info.token);
  }
  return removed;
}

/** The break file of a lock: `<lock>.break`. */
const breakFileOf = (file: string): string => `${file}.break`;

/**
 * Removes the stale lock `file` (which held `text`) as the one writer that owns the break file
 * `<lock>.break` (TIP-320 round 2). The break file is made with the exclusive flag, so two writers
 * that find the same stale lock cannot both remove it: the one that cannot make the break file
 * waits and tries again the normal way. The winner reads the lock again, removes it only when it is
 * still the same stale text, and then removes its break file. Returns true when the lock is gone.
 */
async function removeWithBreak(deps: LockDeps, file: string, text: string): Promise<boolean> {
  const breakFile = breakFileOf(file);
  const mine = JSON.stringify({ token: randomBytes(16).toString("hex"), pid: deps.pid, started: deps.nowMs() });
  try {
    await writeNewFile(io(deps), breakFile, mine);
  } catch (error) {
    if (errnoOf(error) === "EEXIST") {
      await claimStaleBreak(deps, breakFile);
    }
    return false;
  }
  try {
    const again = await readLockText(deps, file);
    if (again !== text) {
      return again === null;
    }
    try {
      await deps.fs.unlink(file);
      return true;
    } catch (error) {
      return errnoOf(error) === "ENOENT";
    }
  } finally {
    await release(deps, breakFile, mine);
  }
}

/**
 * Claims a stale break file (the lock's stale rule applies to it) the way a lock is cleared: the file
 * is moved to the unique name `<break>.stale-<random>`, and the writer reads it there. It removes it
 * only when it holds the stale text that was judged. Any other content is the fresh break file of
 * another writer that took the place just before the move: it is moved back with an exclusive link
 * and nothing is removed. Best effort: any error means "not now".
 */
async function claimStaleBreak(deps: LockDeps, breakFile: string): Promise<void> {
  const text = await readLockText(deps, breakFile);
  if (typeof text !== "string" || (await judge(deps, breakFile, text)) !== "stale") {
    return;
  }
  const moved = `${breakFile}.stale-${randomBytes(6).toString("hex")}`;
  try {
    await deps.fs.rename(breakFile, moved);
  } catch {
    return;
  }
  const claimed = await readLockText(deps, moved).catch(() => undefined);
  if (claimed !== text) {
    await deps.fs.link(moved, breakFile).catch(() => undefined);
  }
  await deps.fs.unlink(moved).catch(() => undefined);
}

/** Takes the lock. Returns the text that it wrote, which the release compares. */
async function acquire(deps: LockDeps, file: string): Promise<string> {
  const startedAt = deps.nowMs();
  const token = randomBytes(16).toString("hex");
  let folderChecked = false;
  let justCleared = false;
  let held: unknown;
  for (let attempt = 0; ; attempt += 1) {
    const text = JSON.stringify({ token, pid: deps.pid, started: deps.nowMs() });
    try {
      await writeNewFile(io(deps), file, text);
      return text;
    } catch (error) {
      if (errnoOf(error) === "ENOENT" && !folderChecked) {
        folderChecked = true;
        await deps.missingDir();
        continue;
      }
      if (!isHeld(error)) {
        throw error;
      }
      held = error;
    }
    if (deps.nowMs() - startedAt >= LOCK_WAIT_MS) {
      // EPERM with no lock file is a refused folder, not another session (TIP-320 round 3).
      if (errnoOf(held) === "EPERM" && (await readLockText(deps, file)) === null) {
        throw held;
      }
      throw tripBusyError();
    }
    // A lock that was just cleared gives one try at once. If that try is held again, wait: this keeps a
    // folder that always answers "held" from making a loop with no wait.
    const cleared: boolean = !justCleared && (await clearIfStale(deps, file));
    justCleared = cleared;
    if (!cleared) {
      await deps.sleep(backoffMs(attempt, deps.random()));
    }
  }
}

/**
 * Removes the lock when it still holds `text`. It never removes the lock of another process (ours
 * can have been cleared as stale). On Windows it retries a removal that a virus scanner blocks.
 * It gives up without an error: a lock that stays behind is cleared by the stale rule.
 */
async function release(deps: LockDeps, file: string, text: string): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      if ((await deps.fs.readFile(file, "utf8")) === text) {
        await deps.fs.unlink(file);
      }
      return;
    } catch (error) {
      const code = errnoOf(error);
      const retry = deps.platform === "win32" && attempt < RENAME_RETRIES && code !== undefined && RETRYABLE_ERRNO.has(code);
      if (!retry) {
        // The lock may still be there and holds our text: this process clears it at its next save.
        const info = parseLock(text);
        if (code !== "ENOENT" && info !== null) {
          leftovers.add(info.token);
        }
        return;
      }
      await deps.sleep(RENAME_RETRY_DELAY_MS);
    }
  }
}

/**
 * Runs `task` while this process holds the lock at `file`, and releases the lock in a `finally`,
 * also when `task` throws. `task` gets a `fence`: it throws "trip is busy" when the lock file no
 * longer holds this writer's own text (the lock was cleared as stale while the writer was paused,
 * or the clock jumped). The caller calls it just before the step that cannot be undone (TIP-320 round 3).
 *
 * @throws ContractError `STORAGE_ERROR` "trip is busy" when the lock stays held for {@link LOCK_WAIT_MS}. `task` does not run.
 */
export async function withLockFile<T>(deps: LockDeps, file: string, task: (fence: () => Promise<void>) => Promise<T>): Promise<T> {
  const text = await acquire(deps, file);
  const fence = async (): Promise<void> => {
    if ((await readLockText(deps, file).catch(() => undefined)) !== text) {
      throw tripBusyError();
    }
  };
  try {
    return await task(fence);
  } finally {
    await release(deps, file, text);
  }
}
