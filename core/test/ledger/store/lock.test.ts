// TIP-320: the lock file module (core/src/ledger/store/lock.ts). Every test uses a fake clock, a
// fake wait and a fake process check, so no test waits for real time. The files are real, in a
// temp folder.
import { spawnSync } from "node:child_process";
import fc from "fast-check";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContractError } from "../../../src/contracts/errors.js";
import {
  LOCK_STALE_ANY_MS,
  LOCK_STALE_DEAD_MS,
  LOCK_WAIT_MS,
  type LockDeps,
  type LockFs,
  TRIP_BUSY,
  backoffMs,
  isStaleLock,
  parseLock,
  processIsAlive,
  tripBusyError,
  withLockFile,
} from "../../../src/ledger/store/index.js";
import { errnoError, makeTempDir, removeTempDir } from "./helpers.js";

const TOKEN = "0123456789abcdef0123456789abcdef";
const OTHER_TOKEN = "fedcba9876543210fedcba9876543210";
const START = 1_000_000_000;

let dir: string;
let file: string;
let breakPath: string;

beforeEach(async () => {
  dir = await makeTempDir();
  file = path.join(dir, "trip.json.lock");
  breakPath = `${file}.break`;
});

afterEach(async () => {
  await removeTempDir(dir);
});

interface Fake {
  deps: LockDeps;
  /** The fake clock in ms. */
  clock: { now: number };
  /** Every wait that was asked for. */
  sleeps: number[];
}

/** Deps with a fake clock that the fake wait moves, a live process check and the real file system. */
function fake(overrides: Partial<LockDeps> = {}, fs: LockFs = nodeFs): Fake {
  const clock = { now: START };
  const sleeps: number[] = [];
  const deps: LockDeps = {
    fs,
    platform: process.platform,
    sleep: (ms) => {
      sleeps.push(ms);
      clock.now += ms;
      return Promise.resolve();
    },
    nowMs: () => clock.now,
    isProcessAlive: () => true,
    random: () => 0.5,
    pid: 4242,
    missingDir: () => nodeFs.mkdir(dir, { recursive: true }).then(() => undefined),
    ...overrides,
  };
  return { deps, clock, sleeps };
}

/** Puts a lock file as another process would write it. `ageMs` is its age at the fake clock START. */
async function plant(ageMs: number, pid = 99_999, token = OTHER_TOKEN): Promise<string> {
  const text = JSON.stringify({ token, pid, started: START - ageMs });
  await nodeFs.writeFile(file, text);
  return text;
}

/** Puts a break file of another writer, `ageMs` old at the fake clock START. */
async function plantBreak(ageMs: number): Promise<string> {
  const text = JSON.stringify({ token: OTHER_TOKEN, pid: 99_998, started: START - ageMs });
  await nodeFs.writeFile(breakPath, text);
  return text;
}

async function exists(target = file): Promise<boolean> {
  return nodeFs
    .access(target)
    .then(() => true)
    .catch(() => false);
}

const ok = () => Promise.resolve("done");

/** A real file system where some calls are replaced. */
function faulty(overrides: { [K in keyof LockFs]?: (...args: never[]) => unknown }): LockFs {
  return { ...nodeFs, ...overrides } as unknown as LockFs;
}

async function busyError(promise: Promise<unknown>): Promise<ContractError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    return error as ContractError;
  }
  throw new Error("Expected a rejection.");
}

describe("the lock file (item 1)", () => {
  it("is created with the exclusive flag, holds only a token, the process id and the start time, and goes away", async () => {
    const { deps } = fake({ pid: 777 });
    let seen: unknown;
    let mode = 0;
    const result = await withLockFile(deps, file, async () => {
      seen = JSON.parse(await nodeFs.readFile(file, "utf8"));
      mode = (await nodeFs.stat(file)).mode & 0o777;
      return "value";
    });
    expect(result).toBe("value");
    expect(Object.keys(seen as object).sort()).toEqual(["pid", "started", "token"]);
    expect(seen).toMatchObject({ pid: 777, started: START });
    expect(parseLock(JSON.stringify(seen))).not.toBeNull();
    if (process.platform !== "win32") {
      expect(mode).toBe(0o600);
    }
    expect(await exists()).toBe(false);
  });

  it("creates the lock with the exclusive flag and mode 0600, and sets that mode, on every platform", async () => {
    const calls: unknown[][] = [];
    const fs = faulty({
      open: ((target: string, flags: string, mode?: number) => {
        calls.push(["open", path.basename(target), flags, mode]);
        return nodeFs.open(target, flags, mode);
      }),
      chmod: ((target: string, mode: number) => {
        calls.push(["chmod", path.basename(target), mode]);
        return nodeFs.chmod(target, mode);
      }),
    });
    await withLockFile(fake({}, fs).deps, file, ok);
    expect(calls).toEqual([
      ["open", "trip.json.lock", "wx", 0o600],
      ["chmod", "trip.json.lock", 0o600],
    ]);
  });

  it("uses a new random token for each lock", async () => {
    const { deps } = fake();
    const tokens: string[] = [];
    for (let run = 0; run < 3; run += 1) {
      await withLockFile(deps, file, async () => {
        tokens.push((JSON.parse(await nodeFs.readFile(file, "utf8")) as { token: string }).token);
      });
    }
    expect(new Set(tokens).size).toBe(3);
  });

  it("releases the lock when the task throws, and passes the error on", async () => {
    const { deps } = fake();
    const failure = new ContractError("INVALID_INPUT", "bad change");
    await expect(
      withLockFile(deps, file, () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(await exists()).toBe(false);
  });

  it("does not remove the lock of another holder when the own lock was cleared as stale", async () => {
    const { deps } = fake();
    const other = JSON.stringify({ token: OTHER_TOKEN, pid: 5, started: START });
    await withLockFile(deps, file, async () => {
      await nodeFs.writeFile(file, other);
    });
    expect(await nodeFs.readFile(file, "utf8")).toBe(other);
  });

  it("gives back an error of the exclusive create that is not 'held', and leaves nothing", async () => {
    const { deps } = fake({}, faulty({ open: (() => Promise.reject(errnoError("ENOSPC"))) }));
    const task = vi.fn(ok);
    await expect(withLockFile(deps, file, task)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(task).not.toHaveBeenCalled();
  });

  it("removes a lock file that it could not finish writing, and gives back the error", async () => {
    const { deps } = fake({}, faulty({ chmod: (() => Promise.reject(errnoError("EIO"))) }));
    await expect(withLockFile(deps, file, ok)).rejects.toMatchObject({ code: "EIO" });
    expect(await exists()).toBe(false);
  });
});

describe("waiting and 'trip is busy' (item 2)", () => {
  it("waits with a growing backoff, then answers 'trip is busy' and does not run the task", async () => {
    const text = await plant(0);
    const { deps, sleeps, clock } = fake();
    const task = vi.fn(ok);
    const error = await busyError(withLockFile(deps, file, task));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
    expect(error.message).toContain(TRIP_BUSY);
    expect(task).not.toHaveBeenCalled();
    expect(clock.now - START).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
    expect(clock.now - START).toBeLessThan(LOCK_WAIT_MS + 400);
    expect(sleeps[0]).toBe(15);
    expect(sleeps.every((ms) => ms >= 10 && ms <= 200)).toBe(true);
    expect(sleeps.slice(0, 5)).toEqual([...sleeps.slice(0, 5)].sort((a, b) => a - b));
    expect(await nodeFs.readFile(file, "utf8")).toBe(text);
  });

  it("takes the lock as soon as the holder lets go", async () => {
    await plant(0);
    const fakes = fake();
    let waits = 0;
    const deps: LockDeps = {
      ...fakes.deps,
      sleep: async (ms) => {
        waits += 1;
        if (waits === 3) {
          await nodeFs.unlink(file);
        }
        await fakes.deps.sleep(ms);
      },
    };
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(waits).toBe(3);
    expect(await exists()).toBe(false);
  });

  it("makes the folder when it is missing, once, and then takes the lock", async () => {
    const missing = path.join(dir, "later", "trip.json.lock");
    const missingDir = vi.fn(() => nodeFs.mkdir(path.dirname(missing), { recursive: true }).then(() => undefined));
    const { deps } = fake({ missingDir });
    expect(await withLockFile(deps, missing, ok)).toBe("done");
    expect(missingDir).toHaveBeenCalledTimes(1);
  });

  it("gives back the error of the folder hook, and does not run the task", async () => {
    const { deps } = fake({ missingDir: () => Promise.reject(new ContractError("NOT_FOUND", "gone")) });
    const task = vi.fn(ok);
    await expect(withLockFile(deps, path.join(dir, "later", "x.lock"), task)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(task).not.toHaveBeenCalled();
  });

  it("gives back ENOENT when the folder is still missing after the hook", async () => {
    const { deps } = fake({ missingDir: () => Promise.resolve() });
    await expect(withLockFile(deps, path.join(dir, "later", "x.lock"), ok)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps waiting when it cannot read the lock, and answers 'trip is busy'", async () => {
    await plant(0);
    const { deps } = fake({}, faulty({ readFile: (() => Promise.reject(errnoError("EIO"))) }));
    expect((await busyError(withLockFile(deps, file, ok))).message).toContain(TRIP_BUSY);
  });

  it("tries again at once when the lock is gone between the create and the read", async () => {
    let creates = 0;
    const fs = faulty({
      open: ((target: string, flags: string, mode?: number) => {
        creates += 1;
        return creates === 1 ? Promise.reject(errnoError("EEXIST")) : nodeFs.open(target, flags, mode);
      }),
    });
    const { deps, sleeps } = fake({}, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(creates).toBe(2);
    expect(sleeps).toEqual([]);
  });
});

describe("errors of the lock create, and Windows: a lock that is being deleted (item 2, round 2)", () => {
  const pending = (code: string) =>
    faulty({
      open: (() => Promise.reject(errnoError(code))),
    });

  it.each(["win32", "linux"] as const)("waits on EEXIST and EBUSY (%s), and answers 'trip is busy'", async (platform) => {
    for (const code of ["EEXIST", "EBUSY"]) {
      const { deps, sleeps } = fake({ platform }, pending(code));
      expect((await busyError(withLockFile(deps, file, ok))).message).toContain(TRIP_BUSY);
      expect(sleeps.length).toBeGreaterThan(0);
    }
  });

  it.each(["win32", "linux"] as const)("waits on EPERM while a lock file exists (%s), and answers 'trip is busy'", async (platform) => {
    await plant(0);
    const { deps, sleeps } = fake({ platform }, pending("EPERM"));
    expect((await busyError(withLockFile(deps, file, ok))).message).toContain(TRIP_BUSY);
    expect(sleeps.length).toBeGreaterThan(0);
  });

  it.each(["win32", "linux"] as const)("gives the errno EPERM after the wait when no lock file exists (%s)", async (platform) => {
    const { deps, clock } = fake({ platform }, pending("EPERM"));
    await expect(withLockFile(deps, file, ok)).rejects.toMatchObject({ code: "EPERM" });
    expect(clock.now - START).toBeGreaterThanOrEqual(LOCK_WAIT_MS);
  });

  it.each(["win32", "linux"] as const)("gives any other errno at once, with no wait and no task (%s)", async (platform) => {
    for (const code of ["EACCES", "ENOSPC", "EIO"]) {
      const { deps, sleeps } = fake({ platform }, pending(code));
      const task = vi.fn(ok);
      await expect(withLockFile(deps, file, task)).rejects.toMatchObject({ code });
      expect(sleeps).toEqual([]);
      expect(task).not.toHaveBeenCalled();
    }
  });

  it("does not count an error without a code as 'held'", async () => {
    const { deps } = fake({ platform: "win32" }, faulty({ open: (() => Promise.reject(new Error("odd"))) }));
    await expect(withLockFile(deps, file, ok)).rejects.toThrow("odd");
  });

  it("retries the release on win32 when the removal is blocked, and then removes the lock", async () => {
    let blocked = 2;
    const fs = faulty({
      unlink: ((target: string) => (blocked-- > 0 ? Promise.reject(errnoError("EPERM")) : nodeFs.unlink(target))),
    });
    const { deps, sleeps } = fake({ platform: "win32" }, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(sleeps).toEqual([100, 100]);
    expect(await exists()).toBe(false);
  });

  it("gives up the release quietly after the retries, and still returns the result of the task", async () => {
    const fs = faulty({ unlink: (() => Promise.reject(errnoError("EBUSY"))) });
    const { deps, sleeps } = fake({ platform: "win32" }, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(sleeps).toHaveLength(5);
    expect(await exists()).toBe(true);
  });

  it("does not retry the release on other platforms, and gives up quietly", async () => {
    const fs = faulty({ unlink: (() => Promise.reject(errnoError("EPERM"))) });
    const { deps, sleeps } = fake({ platform: "linux" }, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(sleeps).toEqual([]);
  });

  it("does not retry the release for an error without a code", async () => {
    const fs = faulty({ unlink: (() => Promise.reject(new Error("odd"))) });
    const { deps, sleeps } = fake({ platform: "win32" }, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(sleeps).toEqual([]);
  });

  it("stays quiet when the lock is already gone at the release", async () => {
    const { deps } = fake({ platform: "win32" });
    expect(await withLockFile(deps, file, async () => nodeFs.unlink(file).then(() => "done"))).toBe("done");
  });
});

describe("the stale rule (item 2 and item 4)", () => {
  it("is a pure rule: older than 10 s with a dead process, or older than 60 s in any case, and strict", () => {
    expect(LOCK_STALE_DEAD_MS).toBe(10_000);
    expect(LOCK_STALE_ANY_MS).toBe(60_000);
    expect(isStaleLock(10_000, false)).toBe(false);
    expect(isStaleLock(10_001, false)).toBe(true);
    expect(isStaleLock(10_001, true)).toBe(false);
    expect(isStaleLock(60_000, true)).toBe(false);
    expect(isStaleLock(60_001, true)).toBe(true);
    expect(isStaleLock(-5_000, false)).toBe(false);
    // A start time more than 60 s in the future is stale, whatever the process does (round 3).
    expect(isStaleLock(-60_000, true)).toBe(false);
    expect(isStaleLock(-60_001, true)).toBe(true);
    expect(isStaleLock(-3_600_000, false)).toBe(true);
  });

  it("property: the rule is the same as its words, for every age and every process state", () => {
    fc.assert(
      fc.property(fc.integer({ min: -200_000, max: 200_000 }), fc.boolean(), (age, alive) => {
        const expected = age > 60_000 || (age > 10_000 && !alive) || age < -60_000;
        expect(isStaleLock(age, alive)).toBe(expected);
        if (age <= 10_000 && age >= -60_000) {
          expect(isStaleLock(age, alive)).toBe(false);
        }
        if (age > 60_000) {
          expect(isStaleLock(age, alive)).toBe(true);
        }
        // Older never turns a stale lock fresh, and a dead process is never less stale than a live one.
        if (isStaleLock(age, alive) && age > 0) {
          expect(isStaleLock(age + 1, alive)).toBe(true);
        }
        if (isStaleLock(age, true)) {
          expect(isStaleLock(age, false)).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("property: a lock that is not stale is never removed, a stale lock is removed unless a fresh break file is held, and no break file stays", async () => {
    // The writer waits up to 2 s, so an age is not picked within 2.5 s below a limit of the rule.
    const age = fc.oneof(
      fc.record({ age: fc.integer({ min: -30_000, max: 7_000 }), alive: fc.boolean() }),
      fc.record({ age: fc.integer({ min: 10_000, max: 57_000 }), alive: fc.constant(true) }),
      fc.record({ age: fc.integer({ min: 10_001, max: 120_000 }), alive: fc.constant(false) }),
      fc.record({ age: fc.integer({ min: 60_001, max: 120_000 }), alive: fc.boolean() }),
      fc.record({ age: fc.integer({ min: -200_000, max: -63_000 }), alive: fc.boolean() }),
    );
    // No break file, or one of any age: the same rule as for the lock, with the same process check.
    const breakFile = fc.oneof(
      fc.constant<number | null>(null),
      fc.integer({ min: -30_000, max: 7_000 }),
      fc.integer({ min: 10_001, max: 57_000 }),
      fc.integer({ min: 60_001, max: 120_000 }),
      fc.integer({ min: -200_000, max: -63_000 }),
    );
    await fc.assert(
      fc.asyncProperty(age, breakFile, async ({ age: ageMs, alive }, breakAge) => {
        const text = await plant(ageMs, 4321);
        const breakText = breakAge === null ? null : await plantBreak(breakAge);
        const { deps } = fake({ isProcessAlive: () => alive });
        const task = vi.fn(ok);
        const breakFresh = breakAge !== null && !isStaleLock(breakAge, alive);
        if (isStaleLock(ageMs, alive) && !breakFresh) {
          expect(await withLockFile(deps, file, task)).toBe("done");
          expect(task).toHaveBeenCalledTimes(1);
          expect(await exists()).toBe(false);
          expect((await nodeFs.readdir(dir)).sort()).toEqual([]);
        } else {
          await busyError(withLockFile(deps, file, task));
          expect(task).not.toHaveBeenCalled();
          expect(await nodeFs.readFile(file, "utf8")).toBe(text);
          if (breakText !== null) {
            // A fresh break file of another writer is not touched.
            expect(await nodeFs.readFile(breakPath, "utf8")).toBe(breakText);
            await nodeFs.unlink(breakPath);
          } else {
            expect(await exists(breakPath)).toBe(false);
          }
          await nodeFs.unlink(file);
        }
      }),
      { numRuns: 40 },
    );
  }, 60_000);

  it("clears a stale lock at once, with no wait, and asks the process check for the id in the file", async () => {
    await plant(11_000, 31_337);
    const isProcessAlive = vi.fn(() => false);
    const { deps, sleeps } = fake({ isProcessAlive });
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(isProcessAlive).toHaveBeenCalledWith(31_337);
    expect(sleeps).toEqual([]);
  });

  it("does not clear a lock of a live process that is younger than 60 s", async () => {
    await plant(50_000);
    const { deps } = fake({ isProcessAlive: () => true });
    expect((await busyError(withLockFile(deps, file, ok))).message).toContain(TRIP_BUSY);
    expect(await exists()).toBe(true);
  });

  it("clears a lock of a live process that is older than 60 s", async () => {
    await plant(61_000);
    const { deps } = fake({ isProcessAlive: () => true });
    expect(await withLockFile(deps, file, ok)).toBe("done");
  });

  it("clears a lock that turns stale while the writer waits", async () => {
    await plant(LOCK_STALE_DEAD_MS - 500);
    const { deps, sleeps } = fake({ isProcessAlive: () => false });
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(sleeps.length).toBeGreaterThan(0);
    expect(sleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(LOCK_WAIT_MS);
  });

  describe("a lock file that holds no valid lock (empty, partial or foreign)", () => {
    it("is left alone while it is young, because another process can be writing it", async () => {
      await nodeFs.writeFile(file, "");
      const { deps, clock } = fake();
      clock.now = (await nodeFs.stat(file)).mtimeMs + 5_000;
      await busyError(withLockFile(deps, file, ok));
      expect(await exists()).toBe(true);
    });

    it("is cleared when its file is older than 60 s", async () => {
      await nodeFs.writeFile(file, '{"token":"x"');
      const { deps, clock } = fake();
      clock.now = (await nodeFs.stat(file)).mtimeMs + 61_000;
      expect(await withLockFile(deps, file, ok)).toBe("done");
    });

    it("tries again at once when the file is gone before its age is read", async () => {
      await nodeFs.writeFile(file, "");
      let created = 0;
      const fs = faulty({
        stat: (async (target: string) => {
          await nodeFs.unlink(target);
          return nodeFs.stat(target);
        }),
        open: ((target: string, flags: string, mode?: number) => {
          created += 1;
          return nodeFs.open(target, flags, mode);
        }),
      });
      const { deps, sleeps } = fake({}, fs);
      expect(await withLockFile(deps, file, ok)).toBe("done");
      expect(created).toBe(2);
      expect(sleeps).toEqual([]);
    });

    it("keeps waiting when its age cannot be read", async () => {
      await nodeFs.writeFile(file, "");
      const { deps } = fake({}, faulty({ stat: (() => Promise.reject(errnoError("EIO"))) }));
      await busyError(withLockFile(deps, file, ok));
    });
  });

  describe("the token re-check before the removal", () => {
    /** A file system where the second read of the lock file sees `replace`. */
    function replacedOnSecondRead(replace: () => Promise<void>): LockFs {
      let reads = 0;
      return faulty({
        readFile: (async (target: string, encoding: BufferEncoding) => {
          reads += 1;
          if (reads === 2) {
            await replace();
          }
          return nodeFs.readFile(target, encoding);
        }),
      });
    }

    it("never removes a fresh lock that took the place of the stale one", async () => {
      await plant(11_000, 31_337, TOKEN);
      const fresh = JSON.stringify({ token: OTHER_TOKEN, pid: 4242, started: START });
      const { deps } = fake({ isProcessAlive: () => false }, replacedOnSecondRead(() => nodeFs.writeFile(file, fresh)));
      await busyError(withLockFile(deps, file, ok));
      expect(await nodeFs.readFile(file, "utf8")).toBe(fresh);
    });

    it("tries again at once when the stale lock is gone at the re-check", async () => {
      await plant(11_000, 31_337, TOKEN);
      const { deps, sleeps } = fake({ isProcessAlive: () => false }, replacedOnSecondRead(() => nodeFs.unlink(file)));
      expect(await withLockFile(deps, file, ok)).toBe("done");
      expect(sleeps).toEqual([]);
    });

    it("keeps waiting when the re-check cannot read the lock", async () => {
      await plant(11_000, 31_337, TOKEN);
      let reads = 0;
      const fs = faulty({
        readFile: ((target: string, encoding: BufferEncoding) => {
          reads += 1;
          return reads % 2 === 0 ? Promise.reject(errnoError("EIO")) : nodeFs.readFile(target, encoding);
        }),
      });
      const { deps } = fake({ isProcessAlive: () => false }, fs);
      await busyError(withLockFile(deps, file, ok));
    });

    it("tries again at once when the removal finds the lock already removed", async () => {
      await plant(11_000, 31_337, TOKEN);
      const fs = faulty({
        unlink: (async (target: string) => {
          await nodeFs.unlink(target);
          return nodeFs.unlink(target);
        }),
      });
      const { deps, sleeps } = fake({ isProcessAlive: () => false }, fs);
      expect(await withLockFile(deps, file, ok)).toBe("done");
      expect(sleeps).toEqual([]);
    });

    it("keeps waiting when the removal fails", async () => {
      await plant(11_000, 31_337, TOKEN);
      const { deps } = fake({ isProcessAlive: () => false }, faulty({ unlink: (() => Promise.reject(errnoError("EPERM"))) }));
      await busyError(withLockFile(deps, file, ok));
      expect(await exists()).toBe(true);
    });
  });
});

describe("the break file: only one writer clears a stale lock (round 2)", () => {
  const STALE = 11_000;

  it("holds a token and the start time while the lock is removed, and is removed after", async () => {
    await plant(STALE, 31_337);
    let seen: unknown;
    const fs = faulty({
      unlink: (async (target: string) => {
        if (target === file) {
          seen = JSON.parse(await nodeFs.readFile(breakPath, "utf8"));
        }
        return nodeFs.unlink(target);
      }),
    });
    const { deps } = fake({ isProcessAlive: () => false }, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(seen).toMatchObject({ token: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown, started: START });
    expect(await exists(breakPath)).toBe(false);
  });

  it("waits while another writer holds a fresh break file, and removes nothing", async () => {
    const lock = await plant(STALE, 31_337);
    const brk = await plantBreak(1_000);
    const { deps } = fake({ isProcessAlive: () => false });
    await busyError(withLockFile(deps, file, ok));
    expect(await nodeFs.readFile(file, "utf8")).toBe(lock);
    expect(await nodeFs.readFile(breakPath, "utf8")).toBe(brk);
  });

  it("claims a stale break file (dead process, older than 10 s) by a rename to a unique name, reads it, removes it, then clears the lock", async () => {
    await plant(STALE, 31_337);
    await plantBreak(STALE);
    const renames: string[][] = [];
    const fs = faulty({
      rename: ((from: string, to: string) => {
        renames.push([from, to]);
        return nodeFs.rename(from, to);
      }),
    });
    const { deps } = fake({ isProcessAlive: () => false }, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(renames).toHaveLength(1);
    expect(renames[0]?.[0]).toBe(breakPath);
    expect(renames[0]?.[1]).toMatch(/\.break\.stale-[0-9a-f]{12}$/);
    expect(await nodeFs.readdir(dir)).toEqual([]);
  });

  it("judges a break file with no valid content by the age of the file", async () => {
    await plant(STALE, 31_337);
    await nodeFs.writeFile(breakPath, "");
    const young = fake({ isProcessAlive: () => false });
    young.clock.now = (await nodeFs.stat(breakPath)).mtimeMs + 5_000;
    await busyError(withLockFile(young.deps, file, ok));
    expect(await exists(breakPath)).toBe(true);
    const old = fake({ isProcessAlive: () => false });
    old.clock.now = (await nodeFs.stat(breakPath)).mtimeMs + 61_000;
    expect(await withLockFile(old.deps, file, ok)).toBe("done");
  });

  it("keeps waiting when the age of a break file cannot be read, or when it cannot be renamed, or has gone", async () => {
    await plant(STALE, 31_337);
    await nodeFs.writeFile(breakPath, "x");
    const noStat = fake({ isProcessAlive: () => false }, faulty({ stat: (() => Promise.reject(errnoError("EIO"))) }));
    await busyError(withLockFile(noStat.deps, file, ok));
    await plantBreak(STALE);
    const noRename = fake({ isProcessAlive: () => false }, faulty({ rename: (() => Promise.reject(errnoError("EPERM"))) }));
    await busyError(withLockFile(noRename.deps, file, ok));
    expect(await exists(breakPath)).toBe(true);
    // The break file is read when it was already removed: the next try makes its own.
    await nodeFs.unlink(breakPath);
    let creates = 0;
    const gone = faulty({
      open: ((target: string, flags: string, mode?: number) => {
        if (target === breakPath) {
          creates += 1;
          if (creates === 1) {
            return Promise.reject(errnoError("EEXIST"));
          }
        }
        return nodeFs.open(target, flags, mode);
      }),
    });
    expect(await withLockFile(fake({ isProcessAlive: () => false }, gone).deps, file, ok)).toBe("done");
  });

  it("keeps waiting when the break file cannot be made for another reason, and removes nothing", async () => {
    const lock = await plant(STALE, 31_337);
    const fs = faulty({
      open: ((target: string, flags: string, mode?: number) =>
        target === breakPath ? Promise.reject(errnoError("ENOSPC")) : nodeFs.open(target, flags, mode)),
    });
    await busyError(withLockFile(fake({ isProcessAlive: () => false }, fs).deps, file, ok));
    expect(await nodeFs.readFile(file, "utf8")).toBe(lock);
  });

  it("removes only its break file when a fresh lock took the place of the stale one", async () => {
    await plant(STALE, 31_337, TOKEN);
    const fresh = JSON.stringify({ token: OTHER_TOKEN, pid: 4242, started: START });
    let reads = 0;
    const fs = faulty({
      readFile: (async (target: string, encoding: BufferEncoding) => {
        reads += 1;
        if (reads === 2) {
          await nodeFs.writeFile(file, fresh);
        }
        return nodeFs.readFile(target, encoding);
      }),
    });
    await busyError(withLockFile(fake({ isProcessAlive: () => false }, fs).deps, file, ok));
    expect(await nodeFs.readFile(file, "utf8")).toBe(fresh);
    expect(await exists(breakPath)).toBe(false);
  });

  it("goes on when the moved stale break file cannot be removed", async () => {
    await plant(STALE, 31_337);
    await plantBreak(STALE);
    const fs = faulty({
      unlink: (target: string) => (target.includes(".stale-") ? Promise.reject(errnoError("EPERM")) : nodeFs.unlink(target)),
    });
    expect(await withLockFile(fake({ isProcessAlive: () => false }, fs).deps, file, ok)).toBe("done");
  });

  it("removes its break file also when the lock removal fails", async () => {
    await plant(STALE, 31_337);
    const fs = faulty({
      unlink: ((target: string) => (target === file ? Promise.reject(errnoError("EPERM")) : nodeFs.unlink(target))),
    });
    await busyError(withLockFile(fake({ isProcessAlive: () => false }, fs).deps, file, ok));
    expect(await exists(breakPath)).toBe(false);
    expect(await exists()).toBe(true);
  });
});

describe("round 3: the fence, claims and leftovers", () => {
  const STALE = 11_000;

  it("the fence passes while the lock holds the own text and answers 'trip is busy' when it does not", async () => {
    const { deps } = fake();
    const results: string[] = [];
    await withLockFile(deps, file, async (fence) => {
      await fence();
      results.push("same");
      const text = await nodeFs.readFile(file, "utf8");
      await nodeFs.writeFile(file, JSON.stringify({ token: OTHER_TOKEN, pid: 5, started: START }));
      await fence().catch((error: unknown) => results.push((error as ContractError).message));
      await nodeFs.unlink(file);
      await fence().catch((error: unknown) => results.push((error as ContractError).message));
      await nodeFs.writeFile(file, text);
    });
    expect(results[0]).toBe("same");
    expect(results.slice(1)).toEqual([tripBusyError().message, tripBusyError().message]);
  });

  it("the fence answers 'trip is busy' also when the lock cannot be read", async () => {
    const fs = faulty({ readFile: (() => Promise.reject(errnoError("EIO"))) });
    const { deps } = fake({ platform: "linux" }, fs);
    let message = "";
    await withLockFile(deps, file, async (fence) => {
      await fence().catch((error: unknown) => {
        message = (error as ContractError).message;
      });
    });
    expect(message).toBe(tripBusyError().message);
  });

  it("the fence answers 'trip is busy' when a folder took the place of the lock, and a claimed file that became a folder is left alone", async () => {
    let message = "";
    await withLockFile(fake().deps, file, async (fence) => {
      await nodeFs.unlink(file);
      await nodeFs.mkdir(file);
      await fence().catch((error: unknown) => {
        message = (error as ContractError).message;
      });
      await nodeFs.rmdir(file);
    });
    expect(message).toBe(tripBusyError().message);
    await plant(STALE, 31_337);
    await plantBreak(STALE);
    const fs = faulty({
      rename: async (from: string, to: string) => {
        await nodeFs.rename(from, to);
        await nodeFs.unlink(to);
        await nodeFs.mkdir(to);
      },
    });
    expect(await withLockFile(fake({ isProcessAlive: () => false }, fs).deps, file, ok)).toBe("done");
    for (const name of await nodeFs.readdir(dir)) {
      expect(name).toMatch(/\.stale-[0-9a-f]{12}$/);
    }
  });

  it("two writers that replace one stale break file at the same moment never hold the lock together (the RT-1 b interleave)", async () => {
    const old = START - 120_000;
    const DEAD = 999_999;
    await nodeFs.writeFile(file, JSON.stringify({ token: TOKEN, pid: DEAD, started: old }));
    await nodeFs.writeFile(breakPath, JSON.stringify({ token: OTHER_TOKEN, pid: DEAD, started: old }));
    interface Rule {
      when: (op: string, target: string) => boolean;
      done: boolean;
      reached: () => void;
      hit: Promise<void>;
      open: () => void;
      gate: Promise<void>;
    }
    const rule = (when: Rule["when"]): Rule => {
      const r = { when, done: false } as Rule;
      r.hit = new Promise<void>((resolve) => {
        r.reached = resolve;
      });
      r.gate = new Promise<void>((resolve) => {
        r.open = resolve;
      });
      return r;
    };
    const wrap = (rules: Rule[]): LockFs =>
      new Proxy(nodeFs, {
        get(target, key: string) {
          const value = (target as unknown as Record<string, unknown>)[key];
          if (typeof value !== "function") {
            return value;
          }
          return async (...args: unknown[]) => {
            for (const r of rules) {
              if (!r.done && r.when(key, String(args[0]))) {
                r.done = true;
                r.reached();
                await r.gate;
              }
            }
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
    const fakeTime = fake();
    const real = (who: string, rules: Rule[]): LockDeps => ({
      ...fakeTime.deps,
      fs: wrap(rules),
      isProcessAlive: (pid) => pid !== DEAD,
      pid: who === "X" ? 111 : 222,
      // Real short waits, and the fake clock moves with them (a waiter gives up after 2 s of fake time).
      sleep: async () => {
        await delay(1);
        fakeTime.clock.now += 3;
      },
    });
    let inside = 0;
    let most = 0;
    const holder = (hold?: Rule) => async () => {
      inside += 1;
      most = Math.max(most, inside);
      if (hold !== undefined) {
        hold.reached();
        await hold.gate;
      }
      inside -= 1;
    };
    const within = async (r: Rule): Promise<void> => {
      await Promise.race([r.hit, delay(1_500)]);
    };
    const y1 = rule((op, target) => op === "rename" && target.endsWith(".break"));
    const y2 = rule((op, target) => op === "unlink" && target.endsWith(".lock"));
    const x1 = rule((op, target) => op === "unlink" && target.endsWith(".lock"));
    const xIn = rule(() => false);
    // Handlers at creation: a writer can answer "busy" before the test waits for it (seen on Linux).
    const y = withLockFile(real("Y", [y1, y2]), file, holder()).catch(() => undefined);
    await within(y1);
    const x = withLockFile(real("X", [x1]), file, holder(xIn)).catch(() => undefined);
    await within(x1);
    y1.open();
    await within(y2);
    x1.open();
    await within(xIn);
    y2.open();
    await y;
    xIn.open();
    await x;
    expect(most).toBe(1);
    expect(await nodeFs.readdir(dir)).toEqual([]);
  });

  it("leaves a fresh break file in place when it is not the stale file that was judged, and removes nothing else", async () => {
    await plant(STALE, 31_337);
    await plantBreak(STALE);
    const fresh = JSON.stringify({ token: TOKEN, pid: 4242, started: START });
    const fs = faulty({
      rename: async (from: string, to: string) => {
        // Another writer replaced the stale break file by its own fresh one, just before the rename.
        await nodeFs.writeFile(from, fresh);
        return nodeFs.rename(from, to);
      },
    });
    const { deps } = fake({ isProcessAlive: () => false }, fs);
    const lock = await nodeFs.readFile(file, "utf8");
    // The fresh break file stays for 2 s of fake time at most, so the writer answers busy.
    const first = await withLockFile(deps, file, ok).catch((error: unknown) => error);
    expect(first).toBeInstanceOf(ContractError);
    expect(await nodeFs.readFile(breakPath, "utf8")).toBe(fresh);
    expect(await nodeFs.readFile(file, "utf8")).toBe(lock);
    expect((await nodeFs.readdir(dir)).sort()).toEqual(["trip.json.lock", "trip.json.lock.break"]);
  });

  it("a break file that cannot be put back is left out without an error", async () => {
    await plant(STALE, 31_337);
    await plantBreak(STALE);
    const fs = faulty({
      rename: async (from: string, to: string) => {
        await nodeFs.writeFile(from, "{}");
        return nodeFs.rename(from, to);
      },
      link: () => Promise.reject(errnoError("EPERM")),
    });
    // The break file of the other writer is lost (the known limit), and no moved file stays behind.
    expect(await withLockFile(fake({ isProcessAlive: () => false }, fs).deps, file, ok)).toBe("done");
    expect(await nodeFs.readdir(dir)).toEqual([]);
  });

  it("clears a break file and a lock that start more than 60 s in the future", async () => {
    await nodeFs.writeFile(file, JSON.stringify({ token: TOKEN, pid: 31_337, started: START + 3_600_000 }));
    await nodeFs.writeFile(breakPath, JSON.stringify({ token: OTHER_TOKEN, pid: 31_338, started: START + 3_600_000 }));
    const { deps } = fake({ isProcessAlive: () => true });
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(await nodeFs.readdir(dir)).toEqual([]);
  });

  it("a garbage lock file with a file date more than 60 s in the future is stale", async () => {
    await nodeFs.writeFile(file, "garbage");
    const { deps, clock } = fake();
    const mtime = (await nodeFs.stat(file)).mtimeMs;
    clock.now = mtime - 3_600_000;
    expect(await withLockFile(deps, file, ok)).toBe("done");
  });

  it("a folder at the lock path or at the break path gives the errno at once", async () => {
    await nodeFs.mkdir(file);
    const sleeps = fake().sleeps;
    await expect(withLockFile(fake().deps, file, ok)).rejects.toMatchObject({ code: "EISDIR" });
    expect(sleeps).toEqual([]);
    await nodeFs.rmdir(file);
    await plant(STALE, 31_337);
    await nodeFs.mkdir(breakPath);
    await expect(withLockFile(fake({ isProcessAlive: () => false }).deps, file, ok)).rejects.toMatchObject({ code: "EISDIR" });
  });

  it("an empty lock file 30 s old whose process check says 'dead' is not stale before 60 s (review R2)", async () => {
    await nodeFs.writeFile(file, "");
    const { deps, clock } = fake({ isProcessAlive: () => false });
    clock.now = (await nodeFs.stat(file)).mtimeMs + 30_000;
    await busyError(withLockFile(deps, file, ok));
    expect(await exists()).toBe(true);
  });

  it("removes a lock of its own that a failed release left, at once and with no wait; another token is not removed", async () => {
    let fail = true;
    const fs = faulty({
      unlink: (target: string) => (fail && target === file ? Promise.reject(errnoError("EBUSY")) : nodeFs.unlink(target)),
    });
    const { deps, sleeps } = fake({ platform: "linux" }, fs);
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(await exists()).toBe(true);
    fail = false;
    expect(await withLockFile(deps, file, ok)).toBe("done");
    expect(sleeps).toEqual([]);
    expect(await exists()).toBe(false);
    // The same pid but a token that this process did not make is waited for.
    await nodeFs.writeFile(file, JSON.stringify({ token: OTHER_TOKEN, pid: 4242, started: START }));
    await busyError(withLockFile(fake().deps, file, ok));
  });
});

describe("parseLock", () => {
  const valid = { token: TOKEN, pid: 12, started: 34 };
  it("reads a valid lock", () => {
    expect(parseLock(JSON.stringify(valid))).toEqual(valid);
  });
  it.each([
    ["empty text", ""],
    ["partial text", '{"token":'],
    ["a number", "5"],
    ["null", "null"],
    ["an array", "[]"],
    ["a token that is not 32 hex digits", JSON.stringify({ ...valid, token: "abc" })],
    ["a token that is not text", JSON.stringify({ ...valid, token: 5 })],
    ["a pid that is not a number", JSON.stringify({ ...valid, pid: "12" })],
    ["a pid that is not whole", JSON.stringify({ ...valid, pid: 1.5 })],
    ["a pid of 0", JSON.stringify({ ...valid, pid: 0 })],
    ["a negative pid", JSON.stringify({ ...valid, pid: -3 })],
    ["a start time that is not a number", JSON.stringify({ ...valid, started: "1" })],
    ["a start time that is not whole", JSON.stringify({ ...valid, started: 1.5 })],
    ["a negative start time", JSON.stringify({ ...valid, started: -1 })],
  ])("returns null for %s", (_name, text) => {
    expect(parseLock(text)).toBeNull();
  });
});

describe("the process check", () => {
  it("says that this process runs", () => {
    expect(processIsAlive(process.pid)).toBe(true);
  });

  it("says that a process that has ended is gone", () => {
    const { pid } = spawnSync(process.execPath, ["-e", ""]);
    expect(pid).toBeGreaterThan(0);
    expect(processIsAlive(pid)).toBe(false);
  });

  it("says that a process of another user runs (EPERM)", () => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw errnoError("EPERM");
    });
    try {
      expect(processIsAlive(1)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });
});

describe("backoff and the busy error", () => {
  it("doubles from 20 ms to 200 ms, with a jitter of 50% to 100%", () => {
    expect([0, 1, 2, 3, 4, 5, 9].map((attempt) => backoffMs(attempt, 0.999999))).toEqual([20, 40, 80, 160, 200, 200, 200]);
    expect([0, 3, 9].map((attempt) => backoffMs(attempt, 0))).toEqual([10, 80, 100]);
  });

  it("makes a retryable error with no path, no trip content and no process id", () => {
    const error = tripBusyError();
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
    expect(error.message).toContain(TRIP_BUSY);
    expect(error.message).toBe("The trip is in use by another session (trip is busy). Nothing was saved. Try again.");
    expect(error.message).not.toMatch(/[\\/]|\d/);
  });
});
