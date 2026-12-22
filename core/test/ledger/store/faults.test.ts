import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContractError } from "../../../src/contracts/errors.js";
import type { Trip } from "../../../src/contracts/trip.js";
import { RENAME_RETRIES, type StoreFs, TripStore, serializeTrip } from "../../../src/ledger/store/index.js";
import {
  OTHER_ID,
  TRIP_ID,
  errnoError,
  makeStore,
  makeTempDir,
  makeTrip,
  readJson,
  removeTempDir,
  rename,
  tripsPath,
} from "./helpers.js";

let dir: string;

beforeEach(async () => {
  dir = await makeTempDir();
  await makeStore(dir).create(makeTrip());
});

afterEach(async () => {
  await removeTempDir(dir);
});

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

/** A real file system with some calls replaced. */
function faultyFs(overrides: Partial<StoreFs>): StoreFs {
  return { ...nodeFs, ...overrides };
}

const isMainTarget = (to: unknown) => typeof to === "string" && to.endsWith(`${TRIP_ID}.json`);

describe("atomic write survives a crash between temp write and rename", () => {
  it("keeps the old file whole when the final rename never happens", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    const before = await nodeFs.readFile(main, "utf8");
    const crashing = makeStore(dir, {
      fs: faultyFs({
        rename: (async (from: string, to: string) => {
          if (isMainTarget(to)) {
            throw errnoError("EIO", `EIO: crash at ${to}`);
          }
          return nodeFs.rename(from, to);
        }) as StoreFs["rename"],
      }),
    });
    const error = await rejection(crashing.update(TRIP_ID, rename("Lost")));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: false, message: "A trip file operation failed (EIO)." });
    expect(error.message).not.toContain(dir);
    expect(await nodeFs.readFile(main, "utf8")).toBe(before);
    expect((await names()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect((await makeStore(dir).load(TRIP_ID)).trip).toMatchObject({ version: 1, name: "Test trip" });
  });

  it("deletes a stale temp file left by a hard crash on the next load, and keeps a fresh one", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    const before = await nodeFs.readFile(main, "utf8");
    const stale = tripsPath(dir, `${TRIP_ID}.json.0123456789ab.tmp`);
    const fresh = tripsPath(dir, `${TRIP_ID}.json.ba9876543210.tmp`);
    const otherTrip = tripsPath(dir, `${OTHER_ID}.json.0123456789ab.tmp`);
    await nodeFs.writeFile(stale, before.slice(0, 20));
    await nodeFs.writeFile(fresh, before.slice(0, 20));
    await nodeFs.writeFile(otherTrip, "{");
    const old = new Date("2000-01-01T00:00:00Z");
    await nodeFs.utimes(stale, old, old);
    await nodeFs.utimes(otherTrip, old, old);

    const { trip } = await makeStore(dir).load(TRIP_ID);
    expect(trip.version).toBe(1);
    expect(await nodeFs.readFile(main, "utf8")).toBe(before);
    const left = await names();
    expect(left).not.toContain(path.basename(stale));
    expect(left).toContain(path.basename(fresh));
    expect(left).toContain(path.basename(otherTrip));
  });

  it("ignores a temp file that vanishes during the cleanup", async () => {
    const stale = tripsPath(dir, `${TRIP_ID}.json.0123456789ab.tmp`);
    await nodeFs.writeFile(stale, "{");
    const racing = makeStore(dir, {
      fs: faultyFs({
        stat: (async (file: string) => {
          if (file === stale) {
            throw errnoError("ENOENT");
          }
          return nodeFs.stat(file);
        }) as StoreFs["stat"],
      }),
    });
    expect((await racing.load(TRIP_ID)).trip.version).toBe(1);
  });

  it("deletes the part file when the temp write fails (disk full)", async () => {
    const full = makeStore(dir, {
      fs: faultyFs({
        open: (async (file: string, flags: string, mode?: number) => {
          const handle = await nodeFs.open(file, flags, mode);
          if (file.endsWith(".tmp")) {
            return new Proxy(handle, {
              get(target, key, receiver) {
                if (key === "writeFile") {
                  return async () => {
                    await target.write("{ part");
                    throw errnoError("ENOSPC");
                  };
                }
                const value: unknown = Reflect.get(target, key, receiver);
                return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
              },
            });
          }
          return handle;
        }) as StoreFs["open"],
      }),
    });
    const error = await rejection(full.update(TRIP_ID, rename("Full")));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: false });
    expect(error.message).toContain("ENOSPC");
    expect(await names()).toEqual([`${TRIP_ID}.json`]);
  });
});

describe("restore reads the main file again (TIP-103 review 3)", () => {
  function firstReadCorrupt(): StoreFs {
    let mainReads = 0;
    return faultyFs({
      readFile: (async (file: string, options: BufferEncoding) => {
        if (file.endsWith(`${TRIP_ID}.json`) && mainReads++ === 0) {
          return "{";
        }
        return nodeFs.readFile(file, options);
      }) as StoreFs["readFile"],
    });
  }

  it("skips the restore when the file now loads", async () => {
    await makeStore(dir).update(TRIP_ID, rename("Two"));
    const store = makeStore(dir, { fs: firstReadCorrupt() });
    const result = await store.load(TRIP_ID);
    expect(result).toEqual({ trip: expect.objectContaining({ version: 2, name: "Two" }) as unknown, restoredFrom: null });
    expect(await names()).not.toContain(`${TRIP_ID}.corrupt.json`);
  });

  it("reports a newer schema found on the second read", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    await nodeFs.writeFile(main, JSON.stringify({ ...makeTrip(), schema_version: 2 }));
    const store = makeStore(dir, { fs: firstReadCorrupt() });
    expect(await rejection(store.load(TRIP_ID))).toMatchObject({ code: "INVALID_INPUT" });
    expect(await names()).not.toContain(`${TRIP_ID}.corrupt.json`);
  });
});

describe("list", () => {
  it("skips a trip file that vanishes after the folder read", async () => {
    const store = makeStore(dir, {
      fs: faultyFs({
        stat: (async (file: string) => {
          if (file.endsWith(`${TRIP_ID}.json`)) {
            throw errnoError("ENOENT");
          }
          return nodeFs.stat(file);
        }) as StoreFs["stat"],
      }),
    });
    expect(await store.list()).toEqual({ trips: [], unreadable: [] });
  });
});

describe("Windows rename retry (ADR-002 §6 step 4)", () => {
  function flakyRename(failures: number, code = "EPERM") {
    let left = failures;
    let attempts = 0;
    const rename = (async (from: string, to: string) => {
      if (isMainTarget(to)) {
        attempts += 1;
        if (left > 0) {
          left -= 1;
          throw errnoError(code);
        }
      }
      return nodeFs.rename(from, to);
    }) as StoreFs["rename"];
    return { rename, attempts: () => attempts };
  }

  it.each([["EPERM"], ["EBUSY"], ["EACCES"]])("retries %s and then saves", async (code) => {
    const flaky = flakyRename(3, code);
    const waits: number[] = [];
    const store = makeStore(dir, {
      platform: "win32",
      fs: faultyFs({ rename: flaky.rename }),
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    });
    const result = await store.update(TRIP_ID, rename("Saved"));
    expect(result.trip.version).toBe(2);
    expect(flaky.attempts()).toBe(4);
    expect(waits).toEqual([100, 100, 100]);
  });

  it("gives up after 5 retries with a retryable STORAGE_ERROR and keeps the old file", async () => {
    const flaky = flakyRename(100);
    const store = makeStore(dir, { platform: "win32", fs: faultyFs({ rename: flaky.rename }) });
    const error = await rejection(store.update(TRIP_ID, rename("Never")));
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: true, message: "A trip file operation failed (EPERM)." });
    expect(flaky.attempts()).toBe(RENAME_RETRIES + 1);
    expect(((await readJson(tripsPath(dir, `${TRIP_ID}.json`))) as Trip).version).toBe(1);
    expect((await names()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("does not retry other errors on Windows", async () => {
    const flaky = flakyRename(1, "EXDEV");
    const store = makeStore(dir, { platform: "win32", fs: faultyFs({ rename: flaky.rename }) });
    expect(await rejection(store.update(TRIP_ID, rename("x")))).toMatchObject({ retryable: false });
    expect(flaky.attempts()).toBe(1);
  });

  it("does not retry an error with no code", async () => {
    const store = makeStore(dir, {
      platform: "win32",
      fs: faultyFs({
        rename: (() => Promise.reject(new Error("odd"))),
      }),
    });
    expect(await rejection(store.update(TRIP_ID, rename("x")))).toMatchObject({ message: "A trip file operation failed (EUNKNOWN)." });
  });

  it("does not retry on POSIX", async () => {
    const flaky = flakyRename(1);
    const store = makeStore(dir, { platform: "linux", fs: faultyFs({ rename: flaky.rename }) });
    expect(await rejection(store.update(TRIP_ID, rename("x")))).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
    expect(flaky.attempts()).toBe(1);
  });

  it("waits with a real timer by default", async () => {
    const flaky = flakyRename(1);
    const store = new TripStore({ dataDir: dir, platform: "win32", fs: faultyFs({ rename: flaky.rename }) });
    const started = Date.now();
    await store.update(TRIP_ID, rename("Saved"));
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(flaky.attempts()).toBe(2);
  });

  it("fsyncs the folder on POSIX", async () => {
    const synced: string[] = [];
    const store = makeStore(dir, {
      platform: "linux",
      fs: faultyFs({
        open: (async (file: string, flags: string, mode?: number) => {
          if (flags === "r") {
            return {
              sync: () => {
                synced.push(file);
                return Promise.resolve();
              },
              close: () => Promise.resolve(),
            };
          }
          return nodeFs.open(file, flags, mode);
        }) as StoreFs["open"],
      }),
    });
    await store.update(TRIP_ID, rename("x"));
    expect(synced).toEqual([path.join(dir, "trips")]);
  });

  it("skips the folder fsync on Windows", async () => {
    const opened: string[] = [];
    const store = makeStore(dir, {
      platform: "win32",
      fs: faultyFs({
        open: (async (file: string, flags: string, mode?: number) => {
          opened.push(flags);
          return nodeFs.open(file, flags, mode);
        }) as StoreFs["open"],
      }),
    });
    await store.update(TRIP_ID, rename("x"));
    expect(opened).toEqual(["wx"]);
  });
});

describe("file errors become STORAGE_ERROR with no path", () => {
  const failing =
    (code: string) =>
    (file?: unknown): Promise<never> =>
      Promise.reject(errnoError(code, `${code}: ${String(file)}`));

  it.each<[string, (base: string) => Partial<StoreFs>]>([
    ["stat on load", () => ({ stat: failing("EACCES") })],
    ["readdir on load", () => ({ readdir: failing("EIO") })],
  ])("%s", async (_label, overrides) => {
    const store = makeStore(dir, { fs: faultyFs(overrides(dir)) });
    const error = await rejection(store.load(TRIP_ID));
    expect(error.code).toBe("STORAGE_ERROR");
    expect(error.message).not.toContain(dir);
  });

  it("a failed backup rotation keeps the old file and deletes the temp file", async () => {
    await makeStore(dir).update(TRIP_ID, rename("Two"));
    const store = makeStore(dir, {
      fs: faultyFs({
        rename: (async (from: string, to: string) => {
          if (to.endsWith(".2.bak")) {
            throw errnoError("EIO");
          }
          return nodeFs.rename(from, to);
        }) as StoreFs["rename"],
      }),
    });
    expect(await rejection(store.update(TRIP_ID, rename("Three")))).toMatchObject({ code: "STORAGE_ERROR" });
    expect(((await readJson(tripsPath(dir, `${TRIP_ID}.json`))) as Trip).name).toBe("Two");
    expect((await names()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("a failed backup copy is an error", async () => {
    const store = makeStore(dir, {
      fs: faultyFs({ copyFile: (() => Promise.reject(errnoError("EIO"))) }),
    });
    expect(await rejection(store.update(TRIP_ID, rename("x")))).toMatchObject({ code: "STORAGE_ERROR" });
  });

  it("a failed delete of the oldest backup is an error", async () => {
    const store = makeStore(dir, {
      fs: faultyFs({ unlink: (() => Promise.reject(errnoError("EBUSY"))) }),
    });
    expect(await rejection(store.update(TRIP_ID, rename("x")))).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
  });

  it("a failed version backup copy is an error", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    await nodeFs.writeFile(main, JSON.stringify({ ...makeTrip(), schema_version: 0 }));
    const store = makeStore(dir, {
      migrations: { 0: (file) => ({ ...file, schema_version: 1 }) },
      fs: faultyFs({ copyFile: (() => Promise.reject(errnoError("EIO"))) }),
    });
    expect(await rejection(store.update(TRIP_ID, rename("x")))).toMatchObject({ code: "STORAGE_ERROR" });
  });

  it("a failed stat of the active pointer is an error", async () => {
    const store = makeStore(dir, {
      fs: faultyFs({
        stat: (async (file: string) => {
          if (file.endsWith("active")) {
            throw errnoError("EACCES");
          }
          return nodeFs.stat(file);
        }) as StoreFs["stat"],
      }),
    });
    expect(await rejection(store.getActive())).toMatchObject({ code: "STORAGE_ERROR" });
  });

  it("a failed read of the active pointer is an error", async () => {
    await makeStore(dir).setActive(TRIP_ID);
    const store = makeStore(dir, {
      fs: faultyFs({
        readFile: (async (file: string, options: BufferEncoding) => {
          if (file.endsWith("active")) {
            throw errnoError("EACCES");
          }
          return nodeFs.readFile(file, options);
        }) as StoreFs["readFile"],
      }),
    });
    expect(await rejection(store.getActive())).toMatchObject({ code: "STORAGE_ERROR" });
    expect(await rejection(store.remove(TRIP_ID, true))).toMatchObject({ code: "STORAGE_ERROR" });
    // The trip file went before the pointer check, so delete can be repeated.
    expect(await rejection(store.load(TRIP_ID))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("a failed realpath of the export folder is an error", async () => {
    const store = makeStore(dir, {
      fs: faultyFs({ realpath: (() => Promise.reject(errnoError("EACCES"))) as StoreFs["realpath"] }),
    });
    const outDir = await makeTempDir();
    try {
      expect(await rejection(store.exportTo(TRIP_ID, path.join(outDir, "x.json")))).toMatchObject({ code: "STORAGE_ERROR" });
    } finally {
      await removeTempDir(outDir);
    }
  });

  it("a failed exclusive export write deletes the part file", async () => {
    const outDir = await makeTempDir();
    try {
      const store = makeStore(dir, {
        fs: faultyFs({
          chmod: (async (file: string, mode: number) => {
            if (file.startsWith(outDir)) {
              throw errnoError("EPERM");
            }
            return nodeFs.chmod(file, mode);
          }) as StoreFs["chmod"],
        }),
      });
      expect(await rejection(store.exportTo(TRIP_ID, path.join(outDir, "x.json")))).toMatchObject({ code: "STORAGE_ERROR" });
      expect(await nodeFs.readdir(outDir)).toEqual([]);
      expect(await rejection(store.exportTo(TRIP_ID, path.join(outDir, "x.json"), { overwrite: true }))).toMatchObject({
        code: "STORAGE_ERROR",
      });
      expect(await nodeFs.readdir(outDir)).toEqual([]);
    } finally {
      await removeTempDir(outDir);
    }
  });

  it("a failed rename on overwrite export deletes the temp file", async () => {
    const outDir = await makeTempDir();
    try {
      const store = makeStore(dir, {
        fs: faultyFs({ rename: (() => Promise.reject(errnoError("EIO"))) }),
      });
      expect(
        await rejection(store.exportTo(TRIP_ID, path.join(outDir, "x.json"), { overwrite: true })),
      ).toMatchObject({ code: "STORAGE_ERROR" });
      expect(await nodeFs.readdir(outDir)).toEqual([]);
    } finally {
      await removeTempDir(outDir);
    }
  });

  it("a main path that is a folder is corrupt and cannot be copied", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    await nodeFs.rm(main);
    await nodeFs.mkdir(main);
    expect(await rejection(makeStore(dir).load(TRIP_ID))).toMatchObject({ code: "STORAGE_ERROR" });
  });

  it("a backup that is a folder is skipped", async () => {
    const store = makeStore(dir);
    await store.update(TRIP_ID, rename("Two"));
    await store.update(TRIP_ID, rename("Three"));
    await nodeFs.rm(tripsPath(dir, `${TRIP_ID}.1.bak`));
    await nodeFs.mkdir(tripsPath(dir, `${TRIP_ID}.1.bak`));
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.json`), "{");
    expect(await store.load(TRIP_ID)).toMatchObject({ restoredFrom: 2, trip: { name: "Test trip" } });
  });

  it("a write after the main file is restored from an old-schema backup keeps a version backup", async () => {
    const migrations = { 0: (file: Readonly<Record<string, unknown>>) => ({ ...file, schema_version: 1 }) };
    const store = makeStore(dir, { migrations });
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.1.bak`), JSON.stringify({ ...makeTrip(), schema_version: 0 }));
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.json`), "{");
    const result = await store.update(TRIP_ID, rename("x"));
    expect(result).toMatchObject({ restoredFrom: 1, trip: { version: 2, name: "x" } });
    expect(await names()).toContain(`${TRIP_ID}.v0.bak`);
    expect(serializeTrip(result.trip)).toBe(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8"));
  });
});
