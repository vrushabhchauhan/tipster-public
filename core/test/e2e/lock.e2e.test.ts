// TIP-320: the cross-process write lock, on the BUILT bundle (plugin/dist/tipster-core.mjs).
//
// Two real server processes save one trip at the same moment. Every save that answers success must
// be in the final file. A lost write shows up as two acknowledgements for one version, or as an
// acknowledged item that the final file does not hold. The lock is a file next to the trip file
// (`<trip_id>.json.lock`). These tests plant lock files by hand to make a busy lock and a stale lock.
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { existsSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { JsonRpcClient } from "../support/json-rpc.js";
import { BUNDLE, type Bundle, bundleEnv, getTrip, guardedNodeArgs, startBundle, tempRoot, tripFiles } from "./support.js";

const ROUNDS = 20;
const SAVES_PER_PROCESS = 6;

/** Makes the rename onto one trip file never settle, so the process keeps the lock (TIP-512). */
const HOLD_RENAME = pathToFileURL(fileURLToPath(new URL("../support/hold-trip-rename.mjs", import.meta.url))).href;

const freshDataDir = () => path.join(tempRoot(), "data");

interface Ack {
  item: string;
  version: number;
}

/** One `item_upsert` of a bundle. An acknowledged save gives its item id and version, a busy one gives the message. */
async function save(bundle: Bundle, tripId: string, title: string): Promise<{ ack: Ack } | { failed: { code: string; message: string } }> {
  const result = await bundle.call("item_upsert", { trip_id: tripId, item: { type: "activity", title } });
  if (result.ok) {
    const data = result.data as { subject_id: string; change: { version: number } };
    return { ack: { item: data.subject_id, version: data.change.version } };
  }
  expect(result.errors).toHaveLength(1);
  const [error] = result.errors;
  return { failed: { code: error?.code ?? "", message: error?.message ?? "" } };
}

/** The lock name for a trip. */
const lockPath = (dataDir: string, tripId: string) => path.join(dataDir, "trips", `${tripId}.json.lock`);

/** A process id that is gone: a child that was started and killed. */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const closed = new Promise<void>((resolve) => {
    child.on("close", () => {
      resolve();
    });
  });
  const { pid } = child;
  expect(pid).toBeDefined();
  child.kill();
  await closed;
  return pid ?? 0;
}

/**
 * Starts a real server on `dataDir` that stops at the rename onto the trip file, which it does while it
 * holds the lock. Sends it one save, waits until the save is at that rename (the preload writes a marker
 * file) and the lock file names that process, and kills it with SIGKILL. Returns the lock text, or `null`
 * when the two were not true together in time.
 */
async function killWhileHoldingLock(dataDir: string, tripId: string): Promise<{ text: string; pid: number } | null> {
  const lock = lockPath(dataDir, tripId);
  const marker = path.join(tempRoot(), "rename-held");
  const child = spawn(process.execPath, ["--import", HOLD_RENAME, ...guardedNodeArgs(BUNDLE)], {
    env: { ...bundleEnv(dataDir, path.join(tempRoot(), "net-audit.json")), HOLD_RENAME_OF: `${tripId}.json`, HOLD_RENAME_MARKER: marker },
    stdio: "pipe",
  });
  child.stdin.on("error", () => undefined);
  const closed = new Promise<void>((resolve) => {
    child.on("close", () => {
      resolve();
    });
  });
  try {
    const client = new JsonRpcClient(child.stdin, child.stdout);
    expect((await client.initialize()).error).toBeUndefined();
    client
      .request("tools/call", { name: "item_upsert", arguments: { trip_id: tripId, item: { type: "activity", title: "Never saved" } } }, 30_000)
      .catch(() => undefined);
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      try {
        // The marker is read first, so the lock is read while the save is at the rename.
        readFileSync(marker);
        const text = readFileSync(lock, "utf8");
        const { pid } = JSON.parse(text) as { pid: number };
        if (pid === child.pid) {
          return { text, pid };
        }
      } catch {
        // The save is not at the rename yet, or no complete lock file is there.
      }
      await delay(5);
    }
    return null;
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}

describe("E2E: the cross-process trip lock (TIP-320)", { timeout: 60_000 }, () => {
  it(`two processes save one trip at the same moment, ${String(ROUNDS)} times: no acknowledged save is lost`, { timeout: 100_000 }, async () => {
    const dataDir = freshDataDir();
    const first = await startBundle(dataDir);
    const second = await startBundle(dataDir);
    let acknowledgedTotal = 0;
    for (let round = 1; round <= ROUNDS; round += 1) {
      const tripId = (await first.ok("trip_upsert", { name: `Round ${String(round)}`, destination: "Goa" })).subject_id as string;
      // Both processes start their saves together. Each process runs its 6 saves in turn on its own queue.
      const titles = (name: string) => Array.from({ length: SAVES_PER_PROCESS }, (_, index) => `${name}${String(index + 1)}`);
      const results = await Promise.all([
        ...titles("A").map((title) => save(first, tripId, title)),
        ...titles("B").map((title) => save(second, tripId, title)),
      ]);
      const acks = results.flatMap((result) => ("ack" in result ? [result.ack] : []));
      const failures = results.flatMap((result) => ("failed" in result ? [result.failed] : []));
      // A save that could not get the lock says so, and is not acknowledged. No path or process id in the text.
      for (const failure of failures) {
        expect(failure.code).toBe("STORAGE_ERROR");
        expect(failure.message).toContain("trip is busy");
      }
      expect(acks.length + failures.length).toBe(2 * SAVES_PER_PROCESS);
      expect(acks.length).toBeGreaterThan(0);
      acknowledgedTotal += acks.length;

      // Every acknowledged version is its own: 2, 3, ... with no two saves on the same version.
      const versions = acks.map((ack) => ack.version).sort((a, b) => a - b);
      expect(versions).toEqual(Array.from({ length: acks.length }, (_, index) => index + 2));

      // The final file holds every acknowledged item and nothing else, and it is valid.
      const trip = await getTrip(first, tripId);
      expect(trip.version).toBe(1 + acks.length);
      expect(trip.items.map((item) => item.id).sort()).toEqual(acks.map((ack) => ack.item).sort());
      const history = trip.history.map((entry) => entry.version);
      expect(history).toEqual([...history].sort((a, b) => a - b));
      expect(new Set(history).size).toBe(history.length);
      expect(await getTrip(second, tripId)).toEqual(trip);
      const onDisk = JSON.parse(readFileSync(path.join(dataDir, "trips", `${tripId}.json`), "utf8")) as { version: number };
      expect(onDisk.version).toBe(trip.version);
    }
    // No part file and no lock file stays after the saves.
    expect(tripFiles(dataDir).filter((name) => name.endsWith(".tmp") || name.includes(".lock") || name.includes(".stale"))).toEqual([]);
    expect(acknowledgedTotal).toBeGreaterThanOrEqual(ROUNDS);
    await first.close();
    await second.close();
  });

  it("a save that cannot get the lock answers 'trip is busy' after the wait, writes nothing and is not acknowledged", async () => {
    const dataDir = freshDataDir();
    const bundle = await startBundle(dataDir);
    const tripId = (await bundle.ok("trip_upsert", { name: "Busy trip", destination: "Goa" })).subject_id as string;
    const file = path.join(dataDir, "trips", `${tripId}.json`);
    const before = readFileSync(file, "utf8");
    // A fresh lock of a live process (this test process): nobody may clear it.
    const lock = JSON.stringify({ token: "a".repeat(32), pid: process.pid, started: Date.now() });
    writeFileSync(lockPath(dataDir, tripId), lock);

    const startedAt = Date.now();
    const result = await bundle.call("item_upsert", { trip_id: tripId, item: { type: "activity", title: "Never saved" } });
    const waited = Date.now() - startedAt;
    expect(result.ok).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.code).toBe("STORAGE_ERROR");
    const message = result.errors[0]?.message ?? "";
    expect(message).toContain("trip is busy");
    expect(message).not.toContain(String(process.pid));
    expect(message).not.toContain(dataDir);
    expect(message).not.toContain("Busy trip");
    expect(waited).toBeGreaterThanOrEqual(1_900);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(readFileSync(lockPath(dataDir, tripId), "utf8")).toBe(lock);
    expect(tripFiles(dataDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);

    // A read takes no lock, so it works while the lock is held.
    expect((await getTrip(bundle, tripId)).version).toBe(1);

    // When the holder lets go, the next save works.
    unlinkSync(lockPath(dataDir, tripId));
    const next = await bundle.ok("item_upsert", { trip_id: tripId, item: { type: "activity", title: "Saved" } });
    expect((next.change as { version: number }).version).toBe(2);
    expect(tripFiles(dataDir).filter((name) => name.includes(".lock") || name.includes(".stale"))).toEqual([]);
    await bundle.close();
  });

  it("a lock that a killed process left (planted, with its dead process id and a start time 11 s back) is cleared at once by the next writer", async () => {
    const dataDir = freshDataDir();
    const bundle = await startBundle(dataDir);
    const tripId = (await bundle.ok("trip_upsert", { name: "Crash trip", destination: "Goa" })).subject_id as string;
    // The lock of a process that was killed 11 seconds ago while it held the lock.
    const dead = await deadPid();
    writeFileSync(lockPath(dataDir, tripId), JSON.stringify({ token: "b".repeat(32), pid: dead, started: Date.now() - 11_000 }));

    const startedAt = Date.now();
    const next = await bundle.ok("item_upsert", { trip_id: tripId, item: { type: "activity", title: "After the crash" } });
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    expect((next.change as { version: number }).version).toBe(2);
    expect(existsSync(lockPath(dataDir, tripId))).toBe(false);
    const trip = await getTrip(bundle, tripId);
    expect(trip.items.map((item) => item.id)).toEqual([next.subject_id]);
    await bundle.close();
  });

  it("a real server that is killed while it holds the lock leaves a lock and an intact trip: a save at once is busy, and a save after the stale age clears it", { timeout: 90_000 }, async () => {
    const dataDir = freshDataDir();
    const bundle = await startBundle(dataDir);
    const tripId = (await bundle.ok("trip_upsert", { name: "Killed holder", destination: "Goa" })).subject_id as string;
    const file = path.join(dataDir, "trips", `${tripId}.json`);

    const left = await killWhileHoldingLock(dataDir, tripId);
    expect(left).not.toBeNull();
    const started = (JSON.parse(left?.text ?? "{}") as { started: number }).started;

    // The trip file is whole and valid, and a read still works.
    const onDisk = JSON.parse(readFileSync(file, "utf8")) as { version: number; items: unknown[] };
    expect(onDisk.items.length).toBe(onDisk.version - 1);
    expect((await getTrip(bundle, tripId)).version).toBe(onDisk.version);

    // A save at once finds a young lock of a dead process: busy, nothing written.
    const early = await bundle.call("item_upsert", { trip_id: tripId, item: { type: "activity", title: "Too early" } });
    expect(early.errors[0]?.message).toContain("trip is busy");
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ version: onDisk.version });
    expect(readFileSync(lockPath(dataDir, tripId), "utf8")).toBe(left?.text);

    // After the stale age (10 s) the next writer clears the lock and saves.
    await delay(Math.max(0, started + 10_500 - Date.now()));
    const next = await bundle.ok("item_upsert", { trip_id: tripId, item: { type: "activity", title: "After the kill" } });
    expect((next.change as { version: number }).version).toBe(onDisk.version + 1);
    expect(existsSync(lockPath(dataDir, tripId))).toBe(false);
    expect((await getTrip(bundle, tripId)).version).toBe(onDisk.version + 1);
    await bundle.close();
  });

  it("a lock of a dead process that is younger than 10 seconds is not cleared yet", async () => {
    const dataDir = freshDataDir();
    const bundle = await startBundle(dataDir);
    const tripId = (await bundle.ok("trip_upsert", { name: "Young lock", destination: "Goa" })).subject_id as string;
    const dead = await deadPid();
    const lock = JSON.stringify({ token: "c".repeat(32), pid: dead, started: Date.now() - 1_000 });
    writeFileSync(lockPath(dataDir, tripId), lock);
    const result = await bundle.call("item_upsert", { trip_id: tripId, item: { type: "activity", title: "Too early" } });
    expect(result.errors[0]?.message).toContain("trip is busy");
    expect(readFileSync(lockPath(dataDir, tripId), "utf8")).toBe(lock);
    await bundle.close();
  });
});
