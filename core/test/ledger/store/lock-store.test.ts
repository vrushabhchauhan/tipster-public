// TIP-320: the trip store takes the cross-process lock around every save (create, update, undo,
// remove, and a restore from a backup). Reads take no lock. The lock clock and the process check
// are fakes, so no test waits for real time (except the contention test, which uses a real wait).
import { existsSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContractError } from "../../../src/contracts/errors.js";
import { type LockFs, type TripStore, type TripStoreOptions, defaultSleep, isDrivePath, isInside, isUnsafeWindowsName, tripPaths } from "../../../src/ledger/store/index.js";
import { OTHER_ID, TRIP_ID, errnoError, makeStore, makeTempDir, makeTrip, noop, readJson, removeTempDir, rename, spyFs, tripsPath } from "./helpers.js";

const START = 1_700_000_000_000;
const TOKEN = "0123456789abcdef0123456789abcdef";

let dir: string;
let lockFile: string;

beforeEach(async () => {
  dir = await makeTempDir();
  lockFile = tripsPath(dir, `${TRIP_ID}.json.lock`);
});

afterEach(async () => {
  await removeTempDir(dir);
});

interface LockClock {
  now: number;
  sleeps: number[];
}

/** A store with a fake lock clock that the wait moves, and a process check that says `alive`. */
function lockedStore(options: Partial<TripStoreOptions> = {}, alive = true): { store: TripStore; clock: LockClock } {
  const clock: LockClock = { now: START, sleeps: [] };
  const store = makeStore(dir, {
    sleep: (ms) => {
      clock.sleeps.push(ms);
      clock.now += ms;
      return Promise.resolve();
    },
    lock: { nowMs: () => clock.now, isProcessAlive: () => alive, random: () => 0.5, pid: 4242 },
    ...options,
  });
  return { store, clock };
}

/** Puts the lock of another process, `ageMs` old at the fake clock START. */
async function plant(ageMs: number, pid = 99_999): Promise<string> {
  const text = JSON.stringify({ token: TOKEN, pid, started: START - ageMs });
  await nodeFs.mkdir(path.dirname(lockFile), { recursive: true });
  await nodeFs.writeFile(lockFile, text);
  return text;
}

async function rejection(promise: Promise<unknown>): Promise<ContractError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    return error as ContractError;
  }
  throw new Error("Expected a rejection.");
}

async function names(): Promise<string[]> {
  return (await nodeFs.readdir(path.join(dir, "trips"))).sort();
}

async function seed(): Promise<void> {
  await makeStore(dir).create(makeTrip());
}

describe("item 1: a lock around the whole save", () => {
  it("holds the lock file <trip_id>.json.lock while the save runs, with no trip data, and removes it after", async () => {
    await seed();
    // Read the lock text when the lock handle closes, that is, while the save still holds the lock.
    const seen: string[] = [];
    const spy: LockFs = {
      ...nodeFs,
      open: (async (file: string, flags: string, mode?: number) => {
        const handle = await nodeFs.open(file, flags, mode);
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          seen.push(await nodeFs.readFile(file, "utf8"));
        };
        return handle;
      }) as LockFs["open"],
    };
    await lockedStore({ lock: { fs: spy, nowMs: () => START, isProcessAlive: () => true, pid: 4242 } }).store.update(TRIP_ID, rename("Again"));
    expect(seen).toHaveLength(1);
    const text = seen[0] ?? "";
    expect(JSON.parse(text)).toEqual({ token: expect.stringMatching(/^[0-9a-f]{32}$/) as unknown, pid: 4242, started: START });
    expect(text).not.toContain("Again");
    expect(text).not.toContain("Test trip");
    expect(await names()).toEqual([`${TRIP_ID}.1.bak`, `${TRIP_ID}.json`]);
  });

  it("is held while the operation runs, and is gone after a no-op, a validation error, an undo and a nothing-to-undo", async () => {
    await seed();
    const { store } = lockedStore();
    const during: boolean[] = [];
    const probe = (operation: ReturnType<typeof noop>) => (trip: Parameters<typeof operation>[0]) => {
      during.push(existsSync(lockFile));
      return operation(trip);
    };
    await store.update(TRIP_ID, probe(noop()));
    expect(await names()).toEqual([`${TRIP_ID}.json`]);
    const failure = await rejection(
      store.update(TRIP_ID, () => {
        during.push(existsSync(lockFile));
        throw new ContractError("ILLEGAL_TRANSITION", "no");
      }),
    );
    expect(failure.code).toBe("ILLEGAL_TRANSITION");
    expect((await rejection(store.undo(TRIP_ID))).code).toBe("NOT_FOUND");
    await store.update(TRIP_ID, probe(rename("Two")));
    await store.undo(TRIP_ID);
    expect(await names()).not.toContain(`${TRIP_ID}.json.lock`);
    expect(during).toEqual([true, true, true]);
  });

  it("creates the lock file with the exclusive flag and mode 0600 and sets that mode, on every platform", async () => {
    await seed();
    const calls: unknown[][] = [];
    const fs: LockFs = {
      ...nodeFs,
      open: ((file: string, flags: string, mode?: number) => {
        calls.push(["open", file, flags, mode]);
        return nodeFs.open(file, flags, mode);
      }) as LockFs["open"],
      chmod: ((file: string, mode: number) => {
        calls.push(["chmod", file, mode]);
        return nodeFs.chmod(file, mode);
      }) as LockFs["chmod"],
    };
    await lockedStore({ lock: { fs, nowMs: () => START, isProcessAlive: () => true } }).store.update(TRIP_ID, rename("Mode"));
    expect(calls).toEqual([
      ["open", lockFile, "wx", 0o600],
      ["chmod", lockFile, 0o600],
    ]);
  });

  it.skipIf(process.platform === "win32")("the lock file on disk has mode 0600 (Windows keeps no mode bits)", async () => {
    await seed();
    const modes: number[] = [];
    const fs: LockFs = {
      ...nodeFs,
      unlink: (async (file: string) => {
        modes.push((await nodeFs.stat(file)).mode & 0o777);
        return nodeFs.unlink(file);
      }) as LockFs["unlink"],
    };
    await lockedStore({ lock: { fs, nowMs: () => START, isProcessAlive: () => true } }).store.update(TRIP_ID, rename("Mode"));
    expect(modes).toEqual([0o600]);
  });

  it("create, undo and remove take the lock too", async () => {
    const { store } = lockedStore();
    await store.create(makeTrip());
    await store.update(TRIP_ID, rename("One"));
    const text = await plant(0);
    for (const call of [
      () => store.create(makeTrip()),
      () => store.update(TRIP_ID, rename("Two")),
      () => store.undo(TRIP_ID),
      () => store.remove(TRIP_ID, true),
    ]) {
      const error = await rejection(call());
      expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
      expect(error.message).toContain("trip is busy");
    }
    expect(await nodeFs.readFile(lockFile, "utf8")).toBe(text);
    await nodeFs.unlink(lockFile);
    await store.undo(TRIP_ID);
    expect(await store.remove(TRIP_ID, true)).toMatchObject({ trip_id: TRIP_ID });
    expect(await nodeFs.readdir(path.join(dir, "trips"))).toEqual([]);
  });

  it("create makes the trips folder when it is missing, takes the lock and leaves none", async () => {
    await lockedStore().store.create(makeTrip());
    expect(await names()).toEqual([`${TRIP_ID}.json`]);
  });

  it("update, undo and remove of a trip in a missing trips folder give NOT_FOUND and make no folder", async () => {
    const { store } = lockedStore();
    for (const call of [() => store.update(TRIP_ID, rename("x")), () => store.undo(TRIP_ID), () => store.remove(TRIP_ID, true)]) {
      expect((await rejection(call())).code).toBe("NOT_FOUND");
    }
    expect(await nodeFs.readdir(dir)).toEqual([]);
  });

  it("works with the Windows rules for the rename retry and the lock release", async () => {
    await seed();
    const { store } = lockedStore({ platform: "win32" });
    await store.update(TRIP_ID, rename("Windows"));
    expect(await names()).not.toContain(`${TRIP_ID}.json.lock`);
  });
});

describe("item 2: a busy trip writes nothing", () => {
  it("answers 'trip is busy' after the wait, calls no operation and changes no file", async () => {
    await seed();
    const before = await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8");
    const text = await plant(0);
    const { store, clock } = lockedStore();
    const operation = vi.fn(noop());
    const error = await rejection(store.update(TRIP_ID, operation));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
    expect(error.message).toContain("trip is busy");
    expect(operation).not.toHaveBeenCalled();
    expect(clock.now - START).toBeGreaterThanOrEqual(2_000);
    expect(await names()).toEqual([`${TRIP_ID}.json`, `${TRIP_ID}.json.lock`]);
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8")).toBe(before);
    expect(await nodeFs.readFile(lockFile, "utf8")).toBe(text);
  });

  it("clears a stale lock (dead process, older than 10 s) and saves", async () => {
    await seed();
    await plant(11_000);
    const { store } = lockedStore({}, false);
    expect((await store.update(TRIP_ID, rename("After stale"))).trip).toMatchObject({ version: 2, name: "After stale" });
    expect(await names()).toEqual([`${TRIP_ID}.1.bak`, `${TRIP_ID}.json`]);
  });

  it("clears a stale lock of a live process older than 60 s once, and the next saves go on", async () => {
    await seed();
    await plant(70_000);
    const { store } = lockedStore();
    const results = [await store.update(TRIP_ID, rename("First")), await store.update(TRIP_ID, rename("Second"))];
    expect(results.map((result) => result.trip.version)).toEqual([2, 3]);
    expect(await names()).not.toContain(`${TRIP_ID}.json.lock`);
  });
});

describe("item 2: two writers find the same stale lock at the same moment (round 2)", () => {
  /** Lets `count` callers meet. It lets all go when the last one arrives, or after `timeoutMs`. */
  function barrier(count: number, timeoutMs: number): () => Promise<void> {
    let arrived = 0;
    let release: () => void = () => undefined;
    const open = new Promise<void>((resolve) => {
      release = resolve;
      setTimeout(resolve, timeoutMs);
    });
    return async () => {
      arrived += 1;
      if (arrived >= count) {
        release();
      }
      await open;
    };
  }

  it("clears the lock once: one lock survives, both saves land, and no raw error reaches the caller", async () => {
    await seed();
    // One fixed time for both writers, so a waiter never gives up because the holder's file work is slow (the
    // test timeout is the limit). It is the real time, not START: a writer can read the other one's new break
    // file while it is still empty, and the store then takes its age from the real file time. Against START
    // that file is years in the future, so it counts as stale and the other writer moves it away (TIP-512).
    const now = Date.now();
    // A lock of a live process that is 70 s old: stale because it is older than 60 s.
    const text = JSON.stringify({ token: TOKEN, pid: 99_999, started: now - 70_000 });
    await nodeFs.writeFile(lockFile, text);
    // Both writers must read the stale lock at the same moment. This barrier has a long limit, and the test checks that it met.
    let met = 0;
    const firstReadBarrier = barrier(2, 10_000);
    const firstRead = async () => {
      await firstReadBarrier();
      met += 1;
    };
    const secondRead = barrier(2, 400);
    let firstUnlinkTaken = false;
    /** The exact moment of the bug: both read the stale lock, both re-read it, and the second removal comes after the first writer made its new lock. */
    const gated = (): LockFs => {
      let reads = 0;
      let unlinks = 0;
      return {
        ...nodeFs,
        readFile: (async (target: string, encoding: BufferEncoding) => {
          if (target === lockFile) {
            reads += 1;
            if (reads === 1) {
              await firstRead();
            } else if (reads === 2) {
              await secondRead();
            }
          }
          return nodeFs.readFile(target, encoding);
        }) as LockFs["readFile"],
        unlink: (async (target: string) => {
          if (target === lockFile) {
            unlinks += 1;
            if (unlinks === 1) {
              const second = firstUnlinkTaken;
              firstUnlinkTaken = true;
              for (let wait = 0; second && wait < 400 && !existsSync(lockFile); wait += 5) {
                await new Promise((resolve) => setTimeout(resolve, 5));
              }
            }
          }
          return nodeFs.unlink(target);
        }) as LockFs["unlink"],
      };
    };
    const real = { sleep: () => defaultSleep(2) };
    const lock = { nowMs: () => now, isProcessAlive: () => true };
    const first = makeStore(dir, { ...real, lock: { ...lock, fs: gated() } });
    const second = makeStore(dir, { ...real, lock: { ...lock, fs: gated() } });
    const results = await Promise.all([first.update(TRIP_ID, rename("First")), second.update(TRIP_ID, rename("Second"))]);
    expect(met).toBe(2);
    expect(results.map((result) => result.trip.version).sort()).toEqual([2, 3]);
    const trip = (await first.load(TRIP_ID)).trip;
    expect(trip.version).toBe(3);
    expect(trip.history.map((entry) => entry.version)).toEqual([2, 3]);
    expect((await names()).filter((name) => name.includes(".lock"))).toEqual([]);
  });
});

describe("item 4: a process that dies with the lock", () => {
  it("leaves a lock, an intact trip file and no part file, and the next writer clears the lock after the stale age", async () => {
    await seed();
    // The first process "dies": its release cannot remove the lock, so the lock stays.
    const dead: LockFs = { ...nodeFs, unlink: (() => Promise.reject(errnoError("EPERM"))) };
    const first = lockedStore({ lock: { fs: dead, nowMs: () => START, isProcessAlive: () => true, pid: 111 } }).store;
    await first.update(TRIP_ID, rename("Before the crash"));
    expect(await names()).toContain(`${TRIP_ID}.json.lock`);
    expect(await names()).not.toEqual(expect.arrayContaining([expect.stringMatching(/\.tmp$/)]));
    expect(await readJson(tripsPath(dir, `${TRIP_ID}.json`))).toMatchObject({ version: 2, name: "Before the crash" });
    // Another process made this lock for the test: this process did not (a lock of its own is cleared at once).
    await nodeFs.writeFile(lockFile, JSON.stringify({ token: TOKEN, pid: 111, started: START }));

    // A writer that starts at once waits and answers busy: the lock is young and the process lives.
    const young = lockedStore({}, true);
    expect((await rejection(young.store.update(TRIP_ID, rename("Too early")))).message).toContain("trip is busy");

    // 11 s later, with the process gone, the next writer clears the lock and saves.
    const later = lockedStore({}, false);
    later.clock.now = START + 11_000;
    expect((await later.store.update(TRIP_ID, rename("After the crash"))).trip).toMatchObject({ version: 3, name: "After the crash" });
    expect(await names()).not.toContain(`${TRIP_ID}.json.lock`);
  });

  it("keeps the old file whole and releases the lock when the rename fails", async () => {
    await seed();
    const before = await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8");
    const { store } = lockedStore({
      fs: {
        ...nodeFs,
        rename: (async (from: string, to: string) => {
          if (to.endsWith(`${TRIP_ID}.json`)) {
            throw errnoError("EIO");
          }
          return nodeFs.rename(from, to);
        }) as typeof nodeFs.rename,
      },
    });
    expect((await rejection(store.update(TRIP_ID, rename("Never")))).message).toBe("A trip file operation failed (EIO).");
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8")).toBe(before);
    expect((await names()).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("item 5: reads are not blocked", () => {
  it("load, list, getActive and export take no lock and read while another process holds it", async () => {
    await seed();
    await makeStore(dir).setActive(TRIP_ID);
    const text = await plant(0);
    const spy = spyFs();
    const { store } = lockedStore({ lock: { fs: spy.fs as unknown as LockFs, nowMs: () => START, isProcessAlive: () => true } });
    expect((await store.load(TRIP_ID)).trip.name).toBe("Test trip");
    expect((await store.list()).trips.map((trip) => trip.id)).toEqual([TRIP_ID]);
    expect(await store.getActive()).toBe(TRIP_ID);
    const outside = await makeTempDir();
    try {
      expect((await store.exportTo(TRIP_ID, path.join(outside, "out.json"))).version).toBe(1);
    } finally {
      await removeTempDir(outside);
    }
    expect(spy.calls).toEqual([]);
    expect(await nodeFs.readFile(lockFile, "utf8")).toBe(text);
  });

  it("a restore from a backup writes the main file, so it takes the lock (and leaves none)", async () => {
    await seed();
    await makeStore(dir).update(TRIP_ID, rename("Second"));
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.json`), "{ broken");
    const text = await plant(0);
    const { store } = lockedStore();
    expect((await rejection(store.load(TRIP_ID))).message).toContain("trip is busy");
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8")).toBe("{ broken");
    await nodeFs.unlink(lockFile);
    expect(text).toContain(TOKEN);
    const restored = await store.load(TRIP_ID);
    expect(restored).toMatchObject({ restoredFrom: 1, trip: { version: 1 } });
    expect(await names()).not.toContain(`${TRIP_ID}.json.lock`);
  });
});

describe("item 6: no path, no data, no id in the error; names as the other store tests", () => {
  it("the busy error holds no path, no trip content and no process id", async () => {
    await seed();
    await plant(0, 31_337);
    const error = await rejection(lockedStore().store.update(TRIP_ID, rename("Secret rename")));
    expect(error.message).not.toContain(dir);
    expect(error.message).not.toContain(path.basename(dir));
    expect(error.message).not.toContain("31337");
    expect(error.message).not.toContain("Test trip");
    expect(error.message).not.toContain(TRIP_ID);
    expect(error.message).not.toContain(".lock");
  });

  it("the lock name comes from the trip id only, is a safe Windows name and sits inside the trips folder", async () => {
    const trips = path.join(dir, "trips");
    for (const id of [TRIP_ID, OTHER_ID]) {
      const lock = tripPaths(trips, id).lock;
      expect(path.basename(lock)).toBe(`${id}.json.lock`);
      expect(path.dirname(lock)).toBe(trips);
      expect(isInside(lock, trips)).toBe(true);
      expect(isUnsafeWindowsName(path.basename(lock), "win32")).toBe(false);
    }
    // On this host the data folder is a drive path on Windows, so the lock is too.
    expect(isDrivePath(await nodeFs.realpath(dir), process.platform)).toBe(true);
    expect(isDrivePath("\\\\server\\share\\x", "win32")).toBe(false);
  });

  it("a lock file next to a trip is not a trip, is not listed and is kept by a read", async () => {
    await seed();
    const text = await plant(0);
    const store = lockedStore().store;
    expect((await store.list()).trips.map((trip) => trip.id)).toEqual([TRIP_ID]);
    expect((await store.list()).unreadable).toEqual([]);
    await store.load(TRIP_ID);
    expect(await nodeFs.readFile(lockFile, "utf8")).toBe(text);
  });
});

describe("item 3 at store level: two stores on one folder lose no acknowledged save", () => {
  it("12 saves from 2 stores at the same moment all land, with distinct versions and no part or lock file", async () => {
    await seed();
    const real = { sleep: defaultSleep, lock: {} };
    const first = makeStore(dir, real);
    const second = makeStore(dir, real);
    const saves = [1, 2, 3, 4, 5, 6].flatMap((n) => [first.update(TRIP_ID, rename(`A${String(n)}`)), second.update(TRIP_ID, rename(`B${String(n)}`))]);
    const results = await Promise.all(saves);
    expect(results.map((result) => result.trip.version).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    const trip = (await first.load(TRIP_ID)).trip;
    expect(trip.version).toBe(13);
    expect(trip.history.map((entry) => entry.version)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    expect(new Set(trip.history.map((entry) => entry.summary)).size).toBe(12);
    expect((await names()).filter((name) => name.endsWith(".lock") || name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("round 3: a holder that lost its lock writes nothing (ruling 8, RT-1 a)", () => {
  /** A store whose backup copy (the step just before the fence and the rename) stops until `resume` is called. */
  function pausedStore(clock: LockClock): { store: TripStore; reached: Promise<void>; resume: () => void } {
    let resume: () => void = () => undefined;
    let reached: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const hit = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const store = makeStore(dir, {
      fs: {
        ...nodeFs,
        copyFile: (async (from: string, to: string, mode?: number) => {
          await nodeFs.copyFile(from, to, mode);
          if (to.endsWith(".1.bak")) {
            reached();
            await wait;
          }
        }) as typeof nodeFs.copyFile,
      },
      lock: { nowMs: () => clock.now, isProcessAlive: () => true, pid: 111 },
    });
    return { store, reached: hit, resume };
  }

  it("a writer paused past the 60 s stale age is fenced: one save is acknowledged, the paused one answers 'trip is busy', and nothing is lost", async () => {
    await seed();
    const slow: LockClock = { now: START, sleeps: [] };
    const paused = pausedStore(slow);
    const first = paused.store.update(TRIP_ID, rename("Rohan 4200")).then(
      (result) => `ack v${String(result.trip.version)}`,
      (error: unknown) => (error as ContractError).message,
    );
    await paused.reached;
    // 61 s later, a second writer finds the lock stale (older than 60 s), clears it and saves.
    const later = lockedStore({ lock: { nowMs: () => START + 61_000, isProcessAlive: () => true, pid: 222 } });
    expect((await later.store.update(TRIP_ID, rename("Asha 900"))).trip).toMatchObject({ version: 2, name: "Asha 900" });
    paused.resume();
    expect(await first).toContain("trip is busy");
    expect(await readJson(tripsPath(dir, `${TRIP_ID}.json`))).toMatchObject({ version: 2, name: "Asha 900" });
    expect((await names()).filter((name) => name.endsWith(".tmp") || name.includes(".lock"))).toEqual([]);
  });

  it("a holder whose trip file changed version answers 'concurrent change', removes its temp file and writes nothing", async () => {
    await seed();
    const clock: LockClock = { now: START, sleeps: [] };
    const paused = pausedStore(clock);
    const first = paused.store.update(TRIP_ID, rename("Late")).then(
      () => "ack",
      (error: unknown) => (error as ContractError).message,
    );
    await paused.reached;
    // A process that does not know the lock writes the trip file (a version 2 file).
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    const changed = { ...(await readJson(main)) as object, version: 2, name: "Other writer" };
    await nodeFs.writeFile(main, JSON.stringify(changed));
    paused.resume();
    expect(await first).toContain("concurrent change");
    expect(await readJson(main)).toMatchObject({ version: 2, name: "Other writer" });
    expect((await names()).filter((name) => name.endsWith(".tmp") || name.includes(".lock"))).toEqual([]);
  });
});

describe("round 3: file kinds, leftovers and permission errors (rulings 10 to 13)", () => {
  it("a lock whose start time is more than 60 s in the future is stale, also for a live process", async () => {
    await seed();
    await nodeFs.writeFile(lockFile, JSON.stringify({ token: TOKEN, pid: 99_999, started: START + 3_600_000 }));
    expect((await lockedStore().store.update(TRIP_ID, rename("After the clock moved back"))).trip.version).toBe(2);
    expect(await names()).not.toContain(`${TRIP_ID}.json.lock`);
  });

  it("a garbage lock file dated 1 day in the future is stale", async () => {
    await seed();
    await nodeFs.writeFile(lockFile, "garbage");
    const future = new Date(START + 86_400_000);
    await nodeFs.utimes(lockFile, future, future);
    expect((await lockedStore({}, false).store.update(TRIP_ID, rename("Saved"))).trip.version).toBe(2);
  });

  it("a folder at the lock path gives STORAGE_ERROR with the errno, not 'trip is busy'", async () => {
    await seed();
    await nodeFs.mkdir(lockFile);
    const { store, clock } = lockedStore();
    const error = await rejection(store.update(TRIP_ID, rename("Never")));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", message: "A trip file operation failed (EISDIR)." });
    expect(clock.sleeps).toEqual([]);
  });

  it("a folder at the break path next to a stale lock gives STORAGE_ERROR with the errno", async () => {
    await seed();
    await plant(70_000);
    await nodeFs.mkdir(`${lockFile}.break`);
    const error = await rejection(lockedStore().store.update(TRIP_ID, rename("Never")));
    expect(error.message).toBe("A trip file operation failed (EISDIR).");
  });

  it("removes its own leftover lock (the release failed) at the next save, without waiting for the stale age", async () => {
    await seed();
    let failRelease = true;
    const lockFs: LockFs = {
      ...nodeFs,
      unlink: (async (file: string) => {
        if (failRelease && file === lockFile) {
          throw errnoError("EBUSY");
        }
        return nodeFs.unlink(file);
      }) as LockFs["unlink"],
    };
    const { store, clock } = lockedStore({ lock: { fs: lockFs, nowMs: () => clock.now, isProcessAlive: () => true, random: () => 0.5, pid: 4242 } });
    expect((await store.update(TRIP_ID, rename("One"))).trip.version).toBe(2);
    expect(await names()).toContain(`${TRIP_ID}.json.lock`);
    failRelease = false;
    clock.sleeps.length = 0;
    expect((await store.update(TRIP_ID, rename("Two"))).trip.version).toBe(3);
    expect(clock.sleeps).toEqual([]);
    expect(await names()).not.toContain(`${TRIP_ID}.json.lock`);
  });

  it("does not remove a live lock of another writer with the same pid but another token", async () => {
    await seed();
    const text = await plant(0, 4242);
    await rejection(lockedStore().store.update(TRIP_ID, rename("Never")));
    expect(await nodeFs.readFile(lockFile, "utf8")).toBe(text);
  });

  it("EPERM with no lock file after the wait gives STORAGE_ERROR (EPERM), not 'trip is busy'", async () => {
    await seed();
    const denied: LockFs = { ...nodeFs, open: (() => Promise.reject(errnoError("EPERM"))) };
    const { store, clock } = lockedStore({ lock: { fs: denied, nowMs: () => clock.now, isProcessAlive: () => true, random: () => 0.5 } });
    const error = await rejection(store.update(TRIP_ID, rename("Never")));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", message: "A trip file operation failed (EPERM)." });
    expect(clock.now - START).toBeGreaterThanOrEqual(2_000);
  });

  it("trip_delete also removes the break file and the claimed stale break files of that trip, and no other trip's", async () => {
    await seed();
    await makeStore(dir).create(makeTrip(OTHER_ID, "Other"));
    const extra = [`${TRIP_ID}.json.lock.break`, `${TRIP_ID}.json.lock.break.stale-0123456789ab`];
    const keep = [`${OTHER_ID}.json.lock.break`, `${TRIP_ID}.json.lock.break.stale-xyz`, `${TRIP_ID}.json.lock.break.stale-0123456789ab.txt`];
    for (const name of [...extra, ...keep]) {
      await nodeFs.writeFile(tripsPath(dir, name), "x");
    }
    await lockedStore().store.remove(TRIP_ID, true);
    const left = await names();
    for (const name of extra) {
      expect(left).not.toContain(name);
    }
    for (const name of keep) {
      expect(left).toContain(name);
    }
  });
});

describe("round 3: the wait is 2 seconds (review R1)", () => {
  it("answers 'trip is busy' after at least 2 s and less than 2.4 s of fake time", async () => {
    await seed();
    await plant(0);
    const { store, clock } = lockedStore();
    await rejection(store.update(TRIP_ID, rename("Never")));
    expect(clock.now - START).toBeGreaterThanOrEqual(2_000);
    expect(clock.now - START).toBeLessThan(2_400);
  });
});
