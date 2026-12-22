import { readFileSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ContractError } from "../../../src/contracts/errors.js";
import type { TripId } from "../../../src/contracts/ids.js";
import { HISTORY_MAX, type Trip } from "../../../src/contracts/trip.js";
import { NEWER_SCHEMA, NOTHING_TO_UNDO, type TripStore, serializeTrip } from "../../../src/ledger/store/index.js";
import {
  OTHER_ID,
  TRIP_ID,
  makeStore,
  makeTempDir,
  makeTrip,
  noop,
  OP_AT,
  readJson,
  removeTempDir,
  rename,
  spyFs,
  tripsPath,
} from "./helpers.js";

let dir: string;
let store: TripStore;

beforeEach(async () => {
  dir = await makeTempDir();
  store = makeStore(dir);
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

async function trips(): Promise<string[]> {
  try {
    return (await nodeFs.readdir(path.join(dir, "trips"))).sort();
  } catch {
    return [];
  }
}

async function saveMany(count: number, id: TripId = TRIP_ID): Promise<void> {
  for (let n = 1; n <= count; n += 1) {
    await store.update(id, rename(`Name ${String(n)}`));
  }
}

describe("create and load", () => {
  it("round trips a trip as version 1 with an empty history", async () => {
    const created = await store.create({ ...makeTrip(), version: 7 });
    expect(created).toMatchObject({ version: 1, history: [] });
    expect(await readJson(tripsPath(dir, `${TRIP_ID}.json`))).toEqual(created);
    const loaded = await store.load(TRIP_ID);
    expect(loaded).toEqual({ trip: created, restoredFrom: null });
    expect(await trips()).toEqual([`${TRIP_ID}.json`]);
  });

  it("adds no history entry on create, so undo has nothing to do (CEO ruling)", async () => {
    await store.create(makeTrip());
    const error = await rejection(store.undo(TRIP_ID));
    expect(error).toMatchObject({ code: "NOT_FOUND", message: NOTHING_TO_UNDO });
  });

  it("refuses a second create with the same id", async () => {
    await store.create(makeTrip());
    expect(await rejection(store.create(makeTrip()))).toMatchObject({ code: "INVALID_INPUT" });
  });

  it("refuses a trip that fails the schema, naming fields only", async () => {
    const error = await rejection(store.create({ ...makeTrip(), name: "", destination: "" }));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("name");
    expect(await trips()).toEqual([]);
  });

  it("returns NOT_FOUND for a missing trip, with or without the trips folder", async () => {
    expect(await rejection(store.load(TRIP_ID))).toMatchObject({ code: "NOT_FOUND" });
    await store.create(makeTrip(OTHER_ID));
    expect(await rejection(store.load(TRIP_ID))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("sets the mode of a data folder that it creates", async () => {
    const data = path.join(dir, "fresh");
    const chmods: string[] = [];
    const fresh = makeStore(data, {
      fs: {
        ...nodeFs,
        chmod: async (file: Parameters<typeof nodeFs.chmod>[0], mode: Parameters<typeof nodeFs.chmod>[1]) => {
          chmods.push(String(file));
          await nodeFs.chmod(file, mode);
        },
      },
    });
    await fresh.create(makeTrip());
    expect(chmods).toContain(data);
    chmods.length = 0;
    await fresh.update(TRIP_ID, rename("Two"));
    expect(chmods).not.toContain(data);
  });

  it("creates the data folder and the trips folder when missing", async () => {
    const nested = path.join(dir, "data", "deeper");
    const other = makeStore(nested);
    await other.create(makeTrip());
    expect((await nodeFs.stat(path.join(nested, "trips"))).isDirectory()).toBe(true);
  });
});

describe("path-traversal and bad ids (ADR-002 §6)", () => {
  const BAD = ["../x", "..\\x", "trp_ABC", "trp_abcdefghij12/../../x", "/etc/passwd", "C:\\x", "", 12, null, undefined];

  it.each(BAD)("rejects %j before any file access", async (bad) => {
    const spy = spyFs();
    const guarded = makeStore(dir, { fs: spy.fs });
    const calls: Promise<unknown>[] = [
      guarded.load(bad),
      guarded.update(bad, rename("x")),
      guarded.undo(bad),
      guarded.remove(bad, true),
      guarded.exportTo(bad, path.join(dir, "out.json")),
      guarded.setActive(bad),
      guarded.create({ ...makeTrip(), id: bad as TripId }),
    ];
    for (const call of calls) {
      const error = await rejection(call);
      expect(error.code).toBe("INVALID_INPUT");
      expect(error.message).toBe("The trip id is not valid.");
    }
    expect(spy.calls).toEqual([]);
  });
});

describe("update and history", () => {
  beforeEach(async () => {
    await store.create(makeTrip());
  });

  it("adds 1 to version, sets updated_at and adds one history entry with the previous body", async () => {
    const result = await store.update(TRIP_ID, rename("Goa"));
    expect(result.changed).toBe(true);
    expect(result.trip.version).toBe(2);
    expect(result.trip.name).toBe("Goa");
    expect(result.trip.updated_at).toMatch(/^2026-12-01T08:00:\d\d\.000Z$/);
    expect(result.trip.created_at).toBe("2026-12-01T07:00:00.000Z");
    expect(result.trip.history).toHaveLength(1);
    expect(result.trip.history[0]).toMatchObject({ version: 2, tool: "trip_upsert", previous: { name: "Test trip" } });
    expect(result.trip.history[0]?.previous).not.toHaveProperty("history");
    expect((await store.load(TRIP_ID)).trip).toEqual(result.trip);
  });

  it("writes nothing for a no-op", async () => {
    const before = await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8");
    const result = await store.update(TRIP_ID, noop());
    expect(result).toMatchObject({ changed: false, trip: { version: 1 } });
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8")).toBe(before);
    expect(await trips()).toEqual([`${TRIP_ID}.json`]);
  });

  it("writes nothing when changed is false, even with a different trip and an entry", async () => {
    const before = await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8");
    const result = await store.update(TRIP_ID, (trip) => ({ ...rename("Other")(trip), changed: false }));
    expect(result).toMatchObject({ changed: false, trip: { name: "Test trip", version: 1 } });
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8")).toBe(before);
  });

  it("refuses a change with no history entry and writes nothing", async () => {
    const error = await rejection(store.update(TRIP_ID, (trip) => ({ ...rename("x")(trip), entry: null })));
    expect(error).toMatchObject({ code: "INVALID_INPUT", message: "A saved change needs a history entry." });
    expect((await store.load(TRIP_ID)).trip.version).toBe(1);
  });

  it("owns version, updated_at and the history: the operation's values for them are ignored (M1-CEO-7)", async () => {
    await saveMany(2);
    const result = await store.update(TRIP_ID, (trip) => ({
      changed: true,
      trip: { ...trip, name: "Mine", version: 99, updated_at: "2000-01-01T00:00:00.000Z", history: [] },
      entry: {
        version: 42,
        at: OP_AT,
        tool: "trip_upsert",
        summary: "Renamed the trip.",
        previous: { ...trip, name: "Not the real previous" },
      },
    }));
    expect(result.trip.version).toBe(4);
    expect(result.trip.updated_at).not.toBe("2000-01-01T00:00:00.000Z");
    expect(result.trip.updated_at).toMatch(/^2026-12-01T08:00:\d\d\.000Z$/);
    expect(result.trip.history).toHaveLength(3);
    expect(result.trip.history.at(-1)).toMatchObject({ version: 4, at: OP_AT, tool: "trip_upsert", previous: { name: "Name 2" } });
    expect(result.trip.history.at(-1)?.previous).not.toHaveProperty("version");
  });

  it("returns the operation's error and writes nothing", async () => {
    const error = await rejection(
      store.update(TRIP_ID, () => {
        throw new ContractError("ILLEGAL_TRANSITION", "idea to paid");
      }),
    );
    expect(error.code).toBe("ILLEGAL_TRANSITION");
    expect((await store.load(TRIP_ID)).trip.version).toBe(1);
  });

  it("refuses a change that gives an invalid trip", async () => {
    const error = await rejection(store.update(TRIP_ID, (trip) => ({ ...rename("x")(trip), trip: { ...trip, end: "2026-01-01" } })));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toContain("end");
  });

  it("keeps at most 20 history entries, dropping the oldest", async () => {
    await saveMany(HISTORY_MAX + 5);
    const { trip } = await store.load(TRIP_ID);
    expect(trip.version).toBe(HISTORY_MAX + 6);
    expect(trip.history).toHaveLength(HISTORY_MAX);
    expect(trip.history[0]?.version).toBe(7);
    expect(trip.history.at(-1)?.version).toBe(HISTORY_MAX + 6);
  });

  it("cuts a summary longer than 200 characters", async () => {
    const { trip } = await store.update(TRIP_ID, rename("Long", "s".repeat(500)));
    expect(trip.history[0]?.summary).toHaveLength(200);
  });

  it("runs two updates from one process one after the other", async () => {
    const [first, second] = await Promise.all([
      store.update(TRIP_ID, rename("One")),
      store.update(TRIP_ID, rename("Two")),
    ]);
    expect(first.trip.version).toBe(2);
    expect(second.trip.version).toBe(3);
    expect((await store.load(TRIP_ID)).trip.name).toBe("Two");
  });
});

describe("backups (5)", () => {
  it("keeps the 5 versions before the newest after six saves", async () => {
    await store.create(makeTrip());
    await saveMany(6);
    const names = await trips();
    expect(names).toEqual([
      `${TRIP_ID}.1.bak`,
      `${TRIP_ID}.2.bak`,
      `${TRIP_ID}.3.bak`,
      `${TRIP_ID}.4.bak`,
      `${TRIP_ID}.5.bak`,
      `${TRIP_ID}.json`,
    ]);
    for (let n = 1; n <= 5; n += 1) {
      const backup = (await readJson(tripsPath(dir, `${TRIP_ID}.${String(n)}.bak`))) as Trip;
      expect(backup.version).toBe(7 - n);
    }
  });
});

describe("undo (depth 20)", () => {
  beforeEach(async () => {
    await store.create(makeTrip());
  });

  it("undo twice goes back two changes, adds 1 to version each time and adds no entry", async () => {
    await saveMany(3);
    const first = await store.undo(TRIP_ID);
    expect(first.trip).toMatchObject({ name: "Name 2", version: 5 });
    expect(first.trip.history).toHaveLength(2);
    const second = await store.undo(TRIP_ID);
    expect(second.trip).toMatchObject({ name: "Name 1", version: 6 });
    expect(second.trip.history).toHaveLength(1);
    expect(second.trip.history.at(-1)?.version).toBe(2);
  });

  it("undoes exactly 20 changes, then reports nothing to undo", async () => {
    await saveMany(HISTORY_MAX + 3);
    for (let n = 0; n < HISTORY_MAX; n += 1) {
      await store.undo(TRIP_ID);
    }
    const { trip } = await store.load(TRIP_ID);
    expect(trip.name).toBe("Name 3");
    expect(trip.history).toEqual([]);
    const before = await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8");
    expect(await rejection(store.undo(TRIP_ID))).toMatchObject({ code: "NOT_FOUND", message: NOTHING_TO_UNDO });
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.json`), "utf8")).toBe(before);
  });

  it("never changes the active trip (CEO ruling)", async () => {
    await store.create(makeTrip(OTHER_ID));
    await store.setActive(OTHER_ID);
    await saveMany(1);
    await store.undo(TRIP_ID);
    expect(await store.getActive()).toBe(OTHER_ID);
  });
});

describe("active-trip pointer", () => {
  it("is null when missing, and holds the id and a line feed when set", async () => {
    expect(await store.getActive()).toBeNull();
    await store.create(makeTrip());
    await store.setActive(TRIP_ID);
    expect(await nodeFs.readFile(tripsPath(dir, "active"), "utf8")).toBe(`${TRIP_ID}\n`);
    expect(await store.getActive()).toBe(TRIP_ID);
  });

  it("refuses to point at a missing trip", async () => {
    expect(await rejection(store.setActive(TRIP_ID))).toMatchObject({ code: "NOT_FOUND" });
  });

  it.each([["garbage\n"], ["../x\n"], [`${TRIP_ID}\n\n`], [""]])("treats %j as no active trip", async (text) => {
    await store.create(makeTrip());
    await nodeFs.writeFile(tripsPath(dir, "active"), text);
    expect(await store.getActive()).toBeNull();
  });

  it("treats a folder named active, or a pointer over 256 bytes, as no active trip", async () => {
    await store.create(makeTrip());
    await nodeFs.writeFile(tripsPath(dir, "active"), `${TRIP_ID}\n${" ".repeat(300)}`);
    expect(await store.getActive()).toBeNull();
    expect(await store.remove(TRIP_ID, true)).toMatchObject({ active_cleared: false });
    await store.create(makeTrip());
    await nodeFs.rm(tripsPath(dir, "active"));
    await nodeFs.mkdir(tripsPath(dir, "active"));
    expect(await store.getActive()).toBeNull();
    expect(await store.remove(TRIP_ID, true)).toMatchObject({ active_cleared: false });
    expect(await trips()).toEqual(["active"]);
  });

  it("deletes stale pointer temp files and keeps fresh ones", async () => {
    await store.create(makeTrip());
    const stale = tripsPath(dir, "active.0123456789ab.tmp");
    const fresh = tripsPath(dir, "active.ba9876543210.tmp");
    const foreign = tripsPath(dir, "active.notes.tmp");
    for (const file of [stale, fresh, foreign]) {
      await nodeFs.writeFile(file, "x");
    }
    const old = new Date("2000-01-01T00:00:00Z");
    await nodeFs.utimes(stale, old, old);
    await nodeFs.utimes(foreign, old, old);
    expect(await store.getActive()).toBeNull();
    expect(await trips()).toEqual(["active.ba9876543210.tmp", "active.notes.tmp", `${TRIP_ID}.json`]);
    await nodeFs.utimes(fresh, old, old);
    await store.setActive(TRIP_ID);
    expect(await trips()).toEqual(["active", "active.notes.tmp", `${TRIP_ID}.json`]);
  });

  it("treats a pointer to a missing file as no active trip, and accepts one with no line feed", async () => {
    await store.create(makeTrip());
    await nodeFs.writeFile(tripsPath(dir, "active"), OTHER_ID);
    expect(await store.getActive()).toBeNull();
    await nodeFs.writeFile(tripsPath(dir, "active"), TRIP_ID);
    expect(await store.getActive()).toBe(TRIP_ID);
  });
});

describe("delete (L1-4)", () => {
  it("leaves no file of the trip and clears the active pointer", async () => {
    await store.create(makeTrip());
    await store.create(makeTrip(OTHER_ID));
    await saveMany(7);
    await saveMany(2, OTHER_ID);
    await store.setActive(TRIP_ID);
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.corrupt.json`), "{");
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.v0.bak`), "{}");
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.json.abcdef012345.tmp`), "{");
    const otherBefore = (await trips()).filter((name) => name.startsWith(OTHER_ID));

    const result = await store.remove(TRIP_ID, true);
    expect(result).toEqual({ trip_id: TRIP_ID, files_deleted: 9, active_cleared: true });
    const left = await trips();
    expect(left.filter((name) => name.includes(TRIP_ID))).toEqual([]);
    expect(left).toEqual(otherBefore);
    expect(await store.getActive()).toBeNull();
    expect(await rejection(store.load(TRIP_ID))).toMatchObject({ code: "NOT_FOUND" });
    expect(await rejection(store.undo(TRIP_ID))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("deletes only the names that the store writes, and leaves other files and folders", async () => {
    await store.create(makeTrip());
    await saveMany(1);
    const foreign = [`${TRIP_ID}.x`, `${TRIP_ID}.json.bak`, `${TRIP_ID}.6.bak`, `${TRIP_ID}.json.zz.tmp`, `${TRIP_ID}.notes.json`];
    for (const name of foreign) {
      await nodeFs.writeFile(tripsPath(dir, name), "keep");
    }
    await nodeFs.mkdir(tripsPath(dir, `${TRIP_ID}.dir`));
    await nodeFs.mkdir(tripsPath(dir, `${TRIP_ID}.2.bak`));

    const result = await store.remove(TRIP_ID, true);
    expect(result).toMatchObject({ files_deleted: 2 });
    expect(await trips()).toEqual([...foreign, `${TRIP_ID}.2.bak`, `${TRIP_ID}.dir`].sort());
    expect(await rejection(store.load(TRIP_ID))).toMatchObject({ code: "NOT_FOUND" });
    expect(await rejection(store.remove(TRIP_ID, true))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("keeps an active pointer that names another trip", async () => {
    await store.create(makeTrip());
    await store.create(makeTrip(OTHER_ID));
    await store.setActive(OTHER_ID);
    expect(await store.remove(TRIP_ID, true)).toMatchObject({ active_cleared: false });
    expect(await store.getActive()).toBe(OTHER_ID);
  });

  it("works with no active pointer", async () => {
    await store.create(makeTrip());
    expect(await store.remove(TRIP_ID, true)).toMatchObject({ files_deleted: 1, active_cleared: false });
  });

  it.each([[false], ["true"], [1], [undefined]])("needs confirm to be the literal true, not %j", async (confirm) => {
    await store.create(makeTrip());
    expect(await rejection(store.remove(TRIP_ID, confirm))).toMatchObject({ code: "INVALID_INPUT" });
    expect(await trips()).toEqual([`${TRIP_ID}.json`]);
  });

  it("returns NOT_FOUND when no file of the trip exists", async () => {
    expect(await rejection(store.remove(TRIP_ID, true))).toMatchObject({ code: "NOT_FOUND" });
    await store.create(makeTrip(OTHER_ID));
    expect(await rejection(store.remove(TRIP_ID, true))).toMatchObject({ code: "NOT_FOUND" });
  });

  it("removes left-over backups when the main file is gone", async () => {
    await nodeFs.mkdir(path.join(dir, "trips"));
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.2.bak`), "{}");
    expect(await store.remove(TRIP_ID, true)).toMatchObject({ files_deleted: 1 });
    expect(await trips()).toEqual([]);
  });
});

describe("list", () => {
  it("lists readable trips by id and names unreadable ones", async () => {
    expect(await store.list()).toEqual({ trips: [], unreadable: [] });
    await store.create(makeTrip(OTHER_ID, "Other"));
    await store.create(makeTrip(TRIP_ID, "First"));
    await nodeFs.writeFile(tripsPath(dir, "trp_000000000000.json"), "{");
    await nodeFs.writeFile(tripsPath(dir, "not-a-trip.json"), "{}");
    await nodeFs.writeFile(tripsPath(dir, "TRP_ABCDEFGHIJKL.json"), "{}");
    const listing = await store.list();
    expect(listing.trips.map((trip) => trip.id)).toEqual([TRIP_ID, OTHER_ID]);
    expect(listing.trips[0]).toEqual({
      id: TRIP_ID,
      name: "First",
      destination: "Testville",
      start: "2026-12-19",
      end: "2026-12-21",
    });
    expect(listing.unreadable).toEqual(["trp_000000000000"]);
    expect(await nodeFs.readFile(tripsPath(dir, "trp_000000000000.json"), "utf8")).toBe("{");
  });
});

describe("stale version on save (ADR-002 §6, CEO ruling)", () => {
  beforeEach(async () => {
    await store.create(makeTrip());
  });

  function bumpOnDisk(): void {
    // Another session saves the trip while this one works on it.
    const file = tripsPath(dir, `${TRIP_ID}.json`);
    const trip = JSON.parse(readFileSync(file, "utf8")) as Trip;
    writeFileSync(file, serializeTrip({ ...trip, version: trip.version + 1, destination: "Elsewhere" }));
  }

  it("retries once on the newer trip and saves", async () => {
    let calls = 0;
    const result = await store.update(TRIP_ID, (trip) => {
      calls += 1;
      if (calls === 1) {
        bumpOnDisk();
      }
      return rename("Mine")(trip);
    });
    expect(calls).toBe(2);
    expect(result.trip).toMatchObject({ version: 3, name: "Mine", destination: "Elsewhere" });
  });

  it("returns STORAGE_ERROR concurrent change after a second stale version, and writes nothing", async () => {
    let calls = 0;
    const error = await rejection(
      store.update(TRIP_ID, (trip) => {
        calls += 1;
        bumpOnDisk();
        return rename("Mine")(trip);
      }),
    );
    expect(calls).toBe(2);
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
    expect(error.message).toContain("concurrent change");
    const { trip } = await store.load(TRIP_ID);
    expect(trip).toMatchObject({ version: 3, name: "Test trip" });
    expect((await trips()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(await trips()).not.toContain(`${TRIP_ID}.1.bak`);
  });

  it("returns the operation's error when it fails on the retry", async () => {
    let calls = 0;
    const error = await rejection(
      store.update(TRIP_ID, (trip) => {
        calls += 1;
        if (calls === 1) {
          bumpOnDisk();
          return rename("Mine")(trip);
        }
        throw new ContractError("NOT_FOUND", "The item does not exist.");
      }),
    );
    expect(error.code).toBe("NOT_FOUND");
  });

  it.each([["null"], ["{"]])("treats %j at the check as a changed version", async (text) => {
    let calls = 0;
    const file = tripsPath(dir, `${TRIP_ID}.json`);
    const error = await rejection(
      store.update(TRIP_ID, (trip) => {
        calls += 1;
        writeFileSync(file, text);
        return rename("Mine")(trip);
      }),
    );
    // The second attempt finds a corrupt file and no backup (only a create so far).
    expect(calls).toBe(1);
    expect(error).toMatchObject({ code: "LEDGER_CORRUPT" });
  });
});

describe("corruption (ADR-002 §6)", () => {
  beforeEach(async () => {
    await store.create(makeTrip());
    await saveMany(3);
  });

  it("copies the bad file, restores the newest valid backup and reports it", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    await nodeFs.writeFile(main, "{ not json");
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.1.bak`), JSON.stringify({ broken: true }));
    const expected = await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.2.bak`), "utf8");

    const result = await store.load(TRIP_ID);
    expect(result.restoredFrom).toBe(2);
    expect(result.trip).toMatchObject({ version: 2, name: "Name 1" });
    expect(await nodeFs.readFile(main, "utf8")).toBe(expected);
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.corrupt.json`), "utf8")).toBe("{ not json");
    expect((await store.load(TRIP_ID)).restoredFrom).toBeNull();
  });

  it("replaces an older corrupt copy", async () => {
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.corrupt.json`), "older");
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.json`), "newer bad");
    expect((await store.load(TRIP_ID)).restoredFrom).toBe(1);
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.corrupt.json`), "utf8")).toBe("newer bad");
  });

  it.skipIf(process.platform === "win32")("never writes through a link at the corrupt copy or the newest backup (POSIX)", async () => {
    const victim = path.join(dir, "victim.txt");
    await nodeFs.writeFile(victim, "victim");
    await nodeFs.symlink(victim, tripsPath(dir, `${TRIP_ID}.corrupt.json`));
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.json`), "bad");
    expect((await store.load(TRIP_ID)).restoredFrom).toBe(1);
    expect(await nodeFs.readFile(victim, "utf8")).toBe("victim");
    expect((await nodeFs.lstat(tripsPath(dir, `${TRIP_ID}.corrupt.json`))).isSymbolicLink()).toBe(false);
  });

  it("treats an id mismatch as corruption", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    const trip = (await readJson(main)) as Trip;
    await nodeFs.writeFile(main, serializeTrip({ ...trip, id: OTHER_ID }));
    expect((await store.load(TRIP_ID)).restoredFrom).toBe(1);
  });

  it("treats a file over 16 MiB as corrupt", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    await nodeFs.writeFile(main, Buffer.alloc(16 * 1024 * 1024 + 1, 0x20));
    expect((await store.load(TRIP_ID)).restoredFrom).toBe(1);
  });

  it("returns LEDGER_CORRUPT and changes nothing more when no backup is valid", async () => {
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    await nodeFs.writeFile(main, "{");
    for (let n = 1; n <= 3; n += 1) {
      await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.${String(n)}.bak`), "[]");
    }
    const error = await rejection(store.load(TRIP_ID));
    expect(error.code).toBe("LEDGER_CORRUPT");
    expect(error.message).toContain("Ask the user before deleting this trip.");
    expect(await nodeFs.readFile(main, "utf8")).toBe("{");
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.corrupt.json`), "utf8")).toBe("{");
  });

  it("lets update continue on a restored trip and reports the restore", async () => {
    await nodeFs.writeFile(tripsPath(dir, `${TRIP_ID}.json`), "{");
    const result = await store.update(TRIP_ID, rename("After restore"));
    expect(result).toMatchObject({ restoredFrom: 1, changed: true, trip: { name: "After restore", version: 4 } });
  });
});

describe("schema version (ADR-002 §6)", () => {
  it("refuses a newer schema, never changes it and never restores from a backup", async () => {
    await store.create(makeTrip());
    await saveMany(1);
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    const newer = JSON.stringify({ ...((await readJson(main)) as Trip), schema_version: 2 });
    await nodeFs.writeFile(main, newer);
    const before = await trips();
    for (const call of [store.load(TRIP_ID), store.update(TRIP_ID, rename("x")), store.undo(TRIP_ID)]) {
      expect(await rejection(call)).toMatchObject({ code: "INVALID_INPUT", message: NEWER_SCHEMA });
    }
    expect(await nodeFs.readFile(main, "utf8")).toBe(newer);
    expect(await trips()).toEqual(before);
    expect(before).not.toContain(`${TRIP_ID}.corrupt.json`);
  });

  it("migrates an older file in memory, keeps <id>.v<old>.bak and saves the migrated trip", async () => {
    const migrating = makeStore(dir, {
      migrations: {
        0: (file) => {
          const { title, ...rest } = file;
          return { ...rest, name: title, schema_version: 1 };
        },
      },
    });
    await nodeFs.mkdir(path.join(dir, "trips"));
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    const { name, ...rest } = makeTrip();
    const old = JSON.stringify({ ...rest, schema_version: 0, title: name });
    await nodeFs.writeFile(main, old);

    const loaded = await migrating.load(TRIP_ID);
    expect(loaded.trip).toMatchObject({ schema_version: 1, name: "Test trip" });
    expect(await nodeFs.readFile(main, "utf8")).toBe(old);

    await migrating.update(TRIP_ID, rename("Migrated"));
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.v0.bak`), "utf8")).toBe(old);
    expect(await readJson(main)).toMatchObject({ schema_version: 1, name: "Migrated", version: 2 });

    // A second migration of the same version keeps the first copy.
    await nodeFs.writeFile(main, old);
    await migrating.update(TRIP_ID, rename("Again"));
    expect(await nodeFs.readFile(tripsPath(dir, `${TRIP_ID}.v0.bak`), "utf8")).toBe(old);
  });

  it("returns LEDGER_CORRUPT for a failed migration and leaves the file unchanged", async () => {
    await store.create(makeTrip());
    await saveMany(1);
    const main = tripsPath(dir, `${TRIP_ID}.json`);
    const old = JSON.stringify({ ...((await readJson(main)) as Trip), schema_version: 0 });
    await nodeFs.writeFile(main, old);
    expect(await rejection(store.load(TRIP_ID))).toMatchObject({ code: "LEDGER_CORRUPT" });
    expect(await nodeFs.readFile(main, "utf8")).toBe(old);
    expect(await trips()).not.toContain(`${TRIP_ID}.corrupt.json`);
  });
});

describe("export (L1-4)", () => {
  let outDir: string;

  beforeEach(async () => {
    outDir = await makeTempDir();
    await store.create(makeTrip());
    await saveMany(2);
  });

  afterEach(async () => {
    await removeTempDir(outDir);
  });

  it("writes the full trip file, history included", async () => {
    const target = path.join(outDir, "goa.json");
    const result = await store.exportTo(TRIP_ID, target);
    expect(result).toEqual({ trip_id: TRIP_ID, version: 3, restoredFrom: null });
    const exported = (await readJson(target)) as Trip;
    expect(exported).toEqual((await store.load(TRIP_ID)).trip);
    expect(exported.history).toHaveLength(2);
  });

  it("refuses to overwrite an existing file unless told", async () => {
    const target = path.join(outDir, "goa.json");
    await nodeFs.writeFile(target, "keep me");
    const error = await rejection(store.exportTo(TRIP_ID, target));
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).not.toContain(outDir);
    expect(await nodeFs.readFile(target, "utf8")).toBe("keep me");
    await rejection(store.exportTo(TRIP_ID, target, { overwrite: "yes" as unknown as boolean }));
    expect(await nodeFs.readFile(target, "utf8")).toBe("keep me");

    await store.exportTo(TRIP_ID, target, { overwrite: true });
    expect(await readJson(target)).toMatchObject({ id: TRIP_ID, version: 3 });
    expect((await nodeFs.readdir(outDir)).sort()).toEqual(["goa.json"]);
  });

  it.each([
    ["a relative path", "out.json"],
    ["a non-string", 42],
    ["a path not ending in .json", "OUT/goa.txt"],
    ["a bare .json name", "OUT/.json"],
  ])("refuses %s", async (_label, target) => {
    const value = typeof target === "string" ? target.replace("OUT", outDir) : target;
    expect(await rejection(store.exportTo(TRIP_ID, value))).toMatchObject({ code: "INVALID_INPUT" });
  });

  it("refuses a missing parent folder or a parent that is a file", async () => {
    expect(await rejection(store.exportTo(TRIP_ID, path.join(outDir, "missing", "x.json")))).toMatchObject({
      code: "INVALID_INPUT",
      message: "The export folder does not exist.",
    });
    await nodeFs.writeFile(path.join(outDir, "file"), "");
    expect(await rejection(store.exportTo(TRIP_ID, path.join(outDir, "file", "x.json")))).toMatchObject({
      code: "INVALID_INPUT",
    });
  });

  it.each([
    ["the data folder", (d: string) => path.join(d, "x.json")],
    ["the trips folder (backup area)", (d: string) => path.join(d, "trips", "x.json")],
    ["the trip file itself", (d: string) => path.join(d, "trips", `${TRIP_ID}.json`)],
    ["a backup", (d: string) => path.join(d, "trips", `${TRIP_ID}.1.bak.json`)],
  ])("refuses a path inside %s", async (_label, make) => {
    const before = await trips();
    const error = await rejection(store.exportTo(TRIP_ID, make(dir), { overwrite: true }));
    expect(error).toMatchObject({ code: "INVALID_INPUT", message: "The export path must be outside the trip data folder." });
    expect(await trips()).toEqual(before);
  });

  it("deletes stale export temp files of the same name and leaves other files", async () => {
    const stale = path.join(outDir, "goa.json.0123456789ab.tmp");
    const other = path.join(outDir, "other.json.0123456789ab.tmp");
    const fresh = path.join(outDir, "goa.json.ba9876543210.tmp");
    for (const file of [stale, other, fresh]) {
      await nodeFs.writeFile(file, "x");
    }
    const old = new Date("2000-01-01T00:00:00Z");
    await nodeFs.utimes(stale, old, old);
    await nodeFs.utimes(other, old, old);
    await store.exportTo(TRIP_ID, path.join(outDir, "goa.json"));
    expect((await nodeFs.readdir(outDir)).sort()).toEqual(["goa.json", "goa.json.ba9876543210.tmp", "other.json.0123456789ab.tmp"]);
  });

  it("accepts an upper-case .JSON extension", async () => {
    await store.exportTo(TRIP_ID, path.join(outDir, "GOA.JSON"));
    expect(await readJson(path.join(outDir, "GOA.JSON"))).toMatchObject({ id: TRIP_ID });
  });

  it.each([
    ["an alternate data stream", "a:b.json"],
    ["the device name CON", "CON.json"],
    ["the device name NUL with two extensions", "nul.tmp.json"],
    ["the device name COM1", "COM1.json"],
    ["the device name LPT9", "LPT9.json"],
  ])("refuses %s on Windows", async (_label, name) => {
    const windows = makeStore(dir, { platform: "win32" });
    const error = await rejection(windows.exportTo(TRIP_ID, path.join(outDir, name), { overwrite: true }));
    expect(error).toMatchObject({ code: "INVALID_INPUT", message: "The export file name is a device name or holds a colon." });
    expect(await nodeFs.readdir(outDir)).toEqual([]);
  });

  it("refuses an export folder that resolves to a network path on Windows", async () => {
    const windows = makeStore(dir, {
      platform: "win32",
      fs: {
        ...nodeFs,
        realpath: (async (p: string) =>
          p === outDir ? "\\\\localhost\\C$\\export" : nodeFs.realpath(p)) as typeof nodeFs.realpath,
        stat: (async (p: string) =>
          nodeFs.stat(p === "\\\\localhost\\C$\\export" ? outDir : p)) as typeof nodeFs.stat,
      },
    });
    const error = await rejection(windows.exportTo(TRIP_ID, path.join(outDir, "x.json")));
    expect(error).toMatchObject({ code: "INVALID_INPUT" });
    expect(error.message).toContain("network path");
    expect(await nodeFs.readdir(outDir)).toEqual([]);
  });

  it.runIf(process.platform === "win32")("refuses a UNC path to the local drive on Windows", async () => {
    const unc = `\\\\localhost\\${outDir.slice(0, 1)}$${outDir.slice(2)}\\x.json`;
    const error = await rejection(store.exportTo(TRIP_ID, unc));
    expect(error.code).toBe("INVALID_INPUT");
    const toData = `\\\\localhost\\${dir.slice(0, 1)}$${dir.slice(2)}\\trips\\x.json`;
    expect(await rejection(store.exportTo(TRIP_ID, toData, { overwrite: true }))).toMatchObject({ code: "INVALID_INPUT" });
    expect(await nodeFs.readdir(outDir)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("refuses a link whose folder points into the data folder (POSIX)", async () => {
    const link = path.join(outDir, "sneaky");
    await nodeFs.symlink(path.join(dir, "trips"), link);
    expect(await rejection(store.exportTo(TRIP_ID, path.join(link, "x.json")))).toMatchObject({ code: "INVALID_INPUT" });
  });

  it.skipIf(process.platform === "win32")("never writes through an existing link (POSIX)", async () => {
    const victim = path.join(outDir, "victim.txt");
    await nodeFs.writeFile(victim, "victim");
    const target = path.join(outDir, "link.json");
    await nodeFs.symlink(victim, target);
    expect(await rejection(store.exportTo(TRIP_ID, target))).toMatchObject({ code: "INVALID_INPUT" });
    await store.exportTo(TRIP_ID, target, { overwrite: true });
    expect(await nodeFs.readFile(victim, "utf8")).toBe("victim");
    expect((await nodeFs.lstat(target)).isSymbolicLink()).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("modes on POSIX (ADR-002 §6)", () => {
  it("uses 0700 for folders that it creates and 0600 for every file", async () => {
    const data = path.join(dir, "fresh");
    const fresh = makeStore(data);
    const outDir = await makeTempDir();
    try {
      await fresh.create(makeTrip());
      await fresh.update(TRIP_ID, rename("Two"));
      await fresh.setActive(TRIP_ID);
      await fresh.exportTo(TRIP_ID, path.join(outDir, "a.json"));
      await fresh.exportTo(TRIP_ID, path.join(outDir, "b.json"), { overwrite: true });
      const mode = async (file: string) => (await nodeFs.stat(file)).mode & 0o777;
      expect(await mode(data)).toBe(0o700);
      expect(await mode(path.join(data, "trips"))).toBe(0o700);
      for (const name of [`${TRIP_ID}.json`, `${TRIP_ID}.1.bak`, "active"]) {
        expect(await mode(path.join(data, "trips", name))).toBe(0o600);
      }
      expect(await mode(path.join(outDir, "a.json"))).toBe(0o600);
      expect(await mode(path.join(outDir, "b.json"))).toBe(0o600);
    } finally {
      await removeTempDir(outDir);
    }
  });
});
