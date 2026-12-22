import * as nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { tripIdSchema } from "../../../src/contracts/ids.js";
import type { Trip, TripBody } from "../../../src/contracts/trip.js";
import { type StoreFs, type TripOpResult, TripStore, type TripStoreOptions } from "../../../src/ledger/store/index.js";

/** A fixed test clock: 2026-12-01T08:00:00.000Z plus one second per call. */
export function fakeClock(): () => Date {
  let tick = 0;
  return () => new Date(Date.UTC(2026, 11, 1, 8, 0, tick++));
}

/** Makes a new temp folder in the OS temp folder. The caller removes it. */
export async function makeTempDir(): Promise<string> {
  return nodeFs.mkdtemp(path.join(os.tmpdir(), "tipster-store-"));
}

/** Removes a temp folder made by {@link makeTempDir}. */
export async function removeTempDir(dir: string): Promise<void> {
  await nodeFs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
}

export const TRIP_ID = tripIdSchema.parse("trp_abcdefghij12");
export const OTHER_ID = tripIdSchema.parse("trp_zyxwvutsrq98");

/** A valid version-1 trip with fictional members and no items. */
export function makeTrip(id = TRIP_ID, name = "Test trip"): Trip {
  return {
    schema_version: 1,
    id,
    version: 1,
    name,
    destination: "Testville",
    start: "2026-12-19",
    end: "2026-12-21",
    currency: "INR",
    created_at: "2026-12-01T07:00:00.000Z",
    updated_at: "2026-12-01T07:00:00.000Z",
    members: [
      { id: "mem_aaaaaaaa", display_name: "Alpha" },
      { id: "mem_bbbbbbbb", display_name: "Bravo" },
    ],
    items: [],
    history: [],
  };
}

/** The `at` time that {@link rename} puts in its history entry. */
export const OP_AT = "2026-12-01T09:00:00.000Z";

/**
 * A change that renames the trip, shaped like a TIP-104 operation result (M1-CEO-7): the
 * changed trip with its file fields untouched, plus the history entry.
 */
export function rename(name: string, summary = `Renamed the trip to ${name}.`): (trip: Trip) => TripOpResult {
  return (trip) => ({
    changed: true,
    trip: { ...trip, name },
    entry: { version: trip.version + 1, at: OP_AT, tool: "trip_upsert", summary, previous: bodyFields(trip) },
  });
}

/** A no-op result. */
export function noop(): (trip: Trip) => TripOpResult {
  return (trip) => ({ changed: false, trip, entry: null });
}

function bodyFields(trip: Trip): TripBody {
  const { name, destination, start, end, currency, members, items } = trip;
  return { name, destination, start, end, currency, members, items };
}

/** Records every file system call, so a test can check that none happened. */
export function spyFs(base: StoreFs = nodeFs): { fs: StoreFs; calls: string[] } {
  const calls: string[] = [];
  const fs = new Proxy(base, {
    get(target, key, receiver) {
      const value: unknown = Reflect.get(target, key, receiver);
      if (typeof value !== "function") {
        return value;
      }
      return (...args: unknown[]) => {
        calls.push(String(key));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  return { fs, calls };
}

/** An errno-style error, as Node's file system throws. */
export function errnoError(code: string, message = `${code}: failed`): NodeJS.ErrnoException {
  return Object.assign(new Error(message), { code });
}

/** Builds a store on `dir` with the fake clock and no real waits. */
export function makeStore(dir: string, options: Partial<TripStoreOptions> = {}): TripStore {
  return new TripStore({ dataDir: dir, now: fakeClock(), sleep: () => Promise.resolve(), ...options });
}

/** Path of a file in the trips folder. */
export function tripsPath(dir: string, name: string): string {
  return path.join(dir, "trips", name);
}

/** Reads and parses a JSON file. */
export async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await nodeFs.readFile(file, "utf8")) as unknown;
}
