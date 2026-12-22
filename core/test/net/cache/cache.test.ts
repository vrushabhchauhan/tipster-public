// TIP-203: the price file cache (ADR-003 §4, §7, §10). Offline. Each test uses its own temp folder.
import * as nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  CACHE_FOLDER,
  CACHE_TTL_MS,
  type CacheFs,
  type CacheSpec,
  MAX_VALUE_BYTES,
  PriceCache,
  cacheKey,
  openPriceCache,
} from "../../../src/net/cache/index.js";

const T0 = new Date("2026-12-02T08:00:00.000Z");
const FETCHED_AT = "2026-12-02T07:58:30.000Z";
const TTL = CACHE_TTL_MS.serpapi;

const SPEC: CacheSpec = {
  kind: "serpapi",
  backend: "serpapi",
  provider: "google_flights",
  capability: "search",
  region_id: "in",
  options: { departure_id: "BOM", arrival_id: "GOI", outbound_date: "2026-12-12", adults: 2 },
};
const OTHER_SPEC: CacheSpec = { ...SPEC, options: { ...SPEC.options, adults: 3 } };

const responseSchema = z.object({ best_flights: z.array(z.object({ price: z.number() })) });
const RESPONSE = { best_flights: [{ price: 4321 }] };

const at = (ms: number) => new Date(T0.getTime() + ms);

let dataDir: string;
let cacheDir: string;

beforeEach(async () => {
  dataDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "tipster-cache-"));
  cacheDir = path.join(dataDir, CACHE_FOLDER);
});

afterEach(async () => {
  await nodeFs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
});

function fileOf(spec: CacheSpec): string {
  return path.join(cacheDir, `${cacheKey(spec)}.json`);
}

async function exists(file: string): Promise<boolean> {
  return nodeFs.lstat(file).then(
    () => true,
    () => false,
  );
}

async function writeRaw(spec: CacheSpec, content: string): Promise<string> {
  await nodeFs.mkdir(cacheDir, { recursive: true });
  const file = fileOf(spec);
  await nodeFs.writeFile(file, content);
  return file;
}

function record(spec: CacheSpec, overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    key: cacheKey(spec),
    stored_at: T0.toISOString(),
    expires_at: at(TTL).toISOString(),
    fetched_at: FETCHED_AT,
    value: RESPONSE,
    ...overrides,
  });
}

/** A file system wrapper that fails the named call with `code`. */
function failing(call: keyof CacheFs, code: string): CacheFs {
  const fail = () => Promise.reject(Object.assign(new Error(`${code}: /secret/path`), { code }));
  return { ...nodeFs, [call]: fail };
}

describe("PriceCache get and set", () => {
  it("hits after a set and returns the value", async () => {
    const cache = new PriceCache({ dataDir });
    expect(await cache.set(SPEC, RESPONSE, FETCHED_AT, T0)).toEqual({
      stored: true,
      key: cacheKey(SPEC),
      expires_at: at(TTL).toISOString(),
    });
    expect(await cache.get(SPEC, responseSchema, at(60_000))).toEqual({ hit: true, value: RESPONSE, fetched_at: FETCHED_AT });
  });

  it("keeps the original fetched_at on a hit, never the read time (ADR-003 §4 rule 4)", async () => {
    const cache = new PriceCache({ dataDir });
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    const result = await cache.get(SPEC, responseSchema, at(14 * 60_000));
    expect(result.hit && result.fetched_at).toBe(FETCHED_AT);
  });

  it("writes the file format { v, key, stored_at, expires_at, fetched_at, value }", async () => {
    await new PriceCache({ dataDir }).set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect(JSON.parse(await nodeFs.readFile(fileOf(SPEC), "utf8"))).toEqual({
      v: 1,
      key: cacheKey(SPEC),
      stored_at: T0.toISOString(),
      expires_at: at(TTL).toISOString(),
      fetched_at: FETCHED_AT,
      value: RESPONSE,
    });
  });

  it("misses when there is no file", async () => {
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "missing" });
  });

  it("misses for another key", async () => {
    const cache = new PriceCache({ dataDir });
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect(await cache.get(OTHER_SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "missing" });
  });

  it("keeps two kinds of the same call in two files, so a read under another kind deletes nothing", async () => {
    const cache = new PriceCache({ dataDir });
    const timing: CacheSpec = { ...SPEC, kind: "route_timing" };
    await cache.set(timing, RESPONSE, FETCHED_AT, T0);
    expect(cacheKey(timing)).not.toBe(cacheKey(SPEC));
    expect(await cache.get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "missing" });
    expect((await cache.get(timing, responseSchema, T0)).hit).toBe(true);
  });

  it("hits 1 ms before expires_at and misses at expires_at (now >= expires_at)", async () => {
    const cache = new PriceCache({ dataDir });
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect((await cache.get(SPEC, responseSchema, at(TTL - 1))).hit).toBe(true);
    expect(await cache.get(SPEC, responseSchema, at(TTL))).toEqual({ hit: false, reason: "expired" });
    expect(await cache.get(SPEC, responseSchema, at(TTL + 1))).toEqual({ hit: false, reason: "expired" });
  });

  it("skips the read on refresh, and the next set overwrites", async () => {
    const cache = new PriceCache({ dataDir });
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect(await cache.get(SPEC, responseSchema, T0, { refresh: true })).toEqual({ hit: false, reason: "refresh" });
    const newer = { best_flights: [{ price: 5000 }] };
    const fetchedLater = "2026-12-02T08:01:00.000Z";
    await cache.set(SPEC, newer, fetchedLater, at(60_000));
    expect(await cache.get(SPEC, responseSchema, at(120_000))).toEqual({ hit: true, value: newer, fetched_at: fetchedLater });
  });

  it("uses 15 min for price responses and shown offers, 24 h for social signals, 5 min for a social drift, 24 h for Maps searches and rating trends, 30 days for a resolved place id, 24 h for no match, and reserves 24 h for timings", () => {
    expect(CACHE_TTL_MS).toEqual({
      firecrawl_flight: 15 * 60_000,
      firecrawl_stay: 15 * 60_000,
      firecrawl_social: 24 * 60 * 60_000,
      firecrawl_social_drift: 5 * 60_000,
      firecrawl_maps_search: 24 * 60 * 60_000,
      firecrawl_maps_trend: 24 * 60 * 60_000,
      serpapi: 15 * 60_000,
      price_offer: 15 * 60_000,
      google_places_resolve: 30 * 24 * 60 * 60_000,
      google_places_resolve_none: 24 * 60 * 60_000,
      // TIP-309 item 23: a finished trend run.
      trend_run: 24 * 60 * 60_000,
      route_timing: 24 * 60 * 60_000,
    });
  });

  it("uses the TTL of the spec kind", async () => {
    const cache = new PriceCache({ dataDir });
    const spec: CacheSpec = { ...SPEC, kind: "route_timing", backend: "trvl" };
    const result = await cache.set(spec, RESPONSE, FETCHED_AT, T0);
    expect(result.stored && result.expires_at).toBe(at(CACHE_TTL_MS.route_timing).toISOString());
  });
});

describe("PriceCache bad files are misses and are deleted best-effort", () => {
  it.each([
    ["not JSON", "{not json", "corrupt"],
    ["JSON null", "null", "corrupt"],
    ["a JSON array", "[]", "corrupt"],
    ["a record with no value", JSON.stringify({ v: 1, key: "k", stored_at: "x" }), "corrupt"],
  ])("misses on %s and deletes the file", async (_name, content, reason) => {
    const file = await writeRaw(SPEC, content);
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason });
    expect(await exists(file)).toBe(false);
  });

  it("misses on a record without a value field", async () => {
    const parsed = JSON.parse(record(SPEC)) as Record<string, unknown>;
    delete parsed.value;
    const file = await writeRaw(SPEC, JSON.stringify(parsed));
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "corrupt" });
    expect(await exists(file)).toBe(false);
  });

  it("misses on the wrong version and deletes the file", async () => {
    const file = await writeRaw(SPEC, record(SPEC, { v: 2 }));
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "wrong_version" });
    expect(await exists(file)).toBe(false);
  });

  it("misses when the file holds another key and deletes it", async () => {
    const file = await writeRaw(SPEC, record(OTHER_SPEC));
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "wrong_key" });
    expect(await exists(file)).toBe(false);
  });

  it("misses when the value fails the caller's schema and deletes the file", async () => {
    const file = await writeRaw(SPEC, record(SPEC, { value: { best_flights: [{ price: "cheap" }] } }));
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "schema_mismatch" });
    expect(await exists(file)).toBe(false);
  });

  it.each([
    ["a lifetime longer than the TTL", { expires_at: at(TTL + 1).toISOString() }],
    ["expires_at before stored_at", { expires_at: at(-1).toISOString() }],
    ["a bad fetched_at", { fetched_at: "yesterday" }],
    ["an extra field", { trip: "no" }],
  ])("misses on %s and deletes the file", async (_name, overrides) => {
    const file = await writeRaw(SPEC, record(SPEC, overrides));
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "corrupt" });
    expect(await exists(file)).toBe(false);
  });

  it("misses on a file larger than the cap and deletes it", async () => {
    const file = await writeRaw(SPEC, " ".repeat(MAX_VALUE_BYTES + 64 * 1024));
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "corrupt" });
    expect(await exists(file)).toBe(false);
  });

  it("misses on a folder in place of the file and does not throw when the delete fails", async () => {
    const file = fileOf(SPEC);
    await nodeFs.mkdir(file, { recursive: true });
    expect(await new PriceCache({ dataDir }).get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason: "corrupt" });
    expect(await exists(file)).toBe(true);
  });

  it.each([
    ["lstat", "EACCES", "unreadable"],
    ["readFile", "EACCES", "unreadable"],
    ["readFile", "ENOENT", "missing"],
  ] as const)("misses when %s fails with %s", async (call, code, reason) => {
    await new PriceCache({ dataDir }).set(SPEC, RESPONSE, FETCHED_AT, T0);
    const cache = new PriceCache({ dataDir, fs: failing(call, code) });
    expect(await cache.get(SPEC, responseSchema, T0)).toEqual({ hit: false, reason });
    expect(await exists(fileOf(SPEC))).toBe(true);
  });
});

describe("PriceCache write failures never throw", () => {
  it.each([
    ["mkdir", "EACCES"],
    ["open", "ENOSPC"],
    ["rename", "EPERM"],
  ] as const)("returns write_failed when %s fails with %s", async (call, code) => {
    const cache = new PriceCache({ dataDir, fs: failing(call, code), platform: "linux" });
    const result = await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect(result.stored).toBe(false);
    if (result.stored) {
      return;
    }
    expect(result.reason).toBe("write_failed");
    expect(result.error?.code).toBe("STORAGE_ERROR");
    expect(result.error?.message).toContain(code);
    expect(result.error?.message).not.toContain("secret");
    expect(result.error?.message).not.toContain(dataDir);
  });

  it("reports EUNKNOWN for an error with no errno code", async () => {
    const fs = { ...nodeFs, mkdir: () => Promise.reject(new Error("boom")) } as CacheFs;
    const result = await new PriceCache({ dataDir, fs }).set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect(!result.stored && result.error?.message).toContain("EUNKNOWN");
  });

  it.skipIf(process.platform === "win32")("writes the file with mode 0600 and the folder with 0700", async () => {
    await new PriceCache({ dataDir }).set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect((await nodeFs.stat(fileOf(SPEC))).mode & 0o777).toBe(0o600);
    expect((await nodeFs.stat(cacheDir)).mode & 0o777).toBe(0o700);
  });
});

describe("PriceCache refusals", () => {
  it("refuses a value whose JSON is over 2 MB and keeps one of exactly 2 MB", async () => {
    const cache = new PriceCache({ dataDir });
    // JSON of a string is the text plus 2 quotes.
    const exact = "x".repeat(MAX_VALUE_BYTES - 2);
    expect((await cache.set(SPEC, exact, FETCHED_AT, T0)).stored).toBe(true);
    expect((await cache.get(SPEC, z.string(), T0)).hit).toBe(true);
    expect(await cache.set(OTHER_SPEC, `${exact}x`, FETCHED_AT, T0)).toEqual({ stored: false, reason: "too_large" });
    expect(await exists(fileOf(OTHER_SPEC))).toBe(false);
  });

  it("counts the cap in UTF-8 bytes", async () => {
    const multiByte = "₹".repeat(Math.ceil(MAX_VALUE_BYTES / 3));
    expect(await new PriceCache({ dataDir }).set(SPEC, multiByte, FETCHED_AT, T0)).toEqual({ stored: false, reason: "too_large" });
  });

  it("never caches route links or Google Places content: the type has no such kind, and a cast is refused", async () => {
    const cache = new PriceCache({ dataDir });
    for (const kind of ["route_link", "google_places", "toString"]) {
      const spec = { ...SPEC, kind } as unknown as CacheSpec;
      expect(await cache.set(spec, RESPONSE, FETCHED_AT, T0)).toEqual({ stored: false, reason: "not_cacheable" });
      expect(await cache.get(spec, responseSchema, T0)).toEqual({ hit: false, reason: "not_cacheable" });
    }
    // @ts-expect-error A route link is not a cache kind.
    const routeLink: CacheSpec = { ...SPEC, kind: "route_link" };
    expect(routeLink.kind).toBe("route_link");
    expect(await exists(cacheDir)).toBe(false);
  });

  it.each([
    ["a bad fetched_at", (c: PriceCache) => c.set(SPEC, RESPONSE, "2026-12-02 07:58", T0)],
    ["an invalid clock", (c: PriceCache) => c.set(SPEC, RESPONSE, FETCHED_AT, new Date(Number.NaN))],
    ["an undefined value", (c: PriceCache) => c.set(SPEC, undefined, FETCHED_AT, T0)],
    ["a value with a bigint", (c: PriceCache) => c.set(SPEC, { n: 1n }, FETCHED_AT, T0)],
    ["a spec with an API key", (c: PriceCache) => c.set({ ...SPEC, options: { api_key: "k" } }, RESPONSE, FETCHED_AT, T0)],
  ])("refuses to store %s", async (_name, call) => {
    expect(await call(new PriceCache({ dataDir }))).toEqual({ stored: false, reason: "invalid_input" });
    expect(await exists(cacheDir)).toBe(false);
  });

  it.each([
    ["a spec with a plan_id", { ...SPEC, options: { plan_id: "pln_1" } }, T0],
    ["an invalid clock", SPEC, new Date(Number.NaN)],
  ])("misses on %s", async (_name, spec, now) => {
    expect(await new PriceCache({ dataDir }).get(spec, responseSchema, now)).toEqual({ hit: false, reason: "invalid_input" });
  });
});

describe("PriceCache never stores an API key or a plan_id", () => {
  const API_KEY = "sk_test_TIP203_DO_NOT_STORE";
  const PLAN_ID = "pln_TIP203planid";

  it("refuses them in the key input and writes no file, and a normal set leaves no trace of them", async () => {
    const cache = new PriceCache({ dataDir });
    const withKey = await cache.set({ ...SPEC, options: { ...SPEC.options, api_key: API_KEY } }, RESPONSE, FETCHED_AT, T0);
    const withPlan = await cache.set({ ...SPEC, options: { ...SPEC.options, plan_id: PLAN_ID } }, RESPONSE, FETCHED_AT, T0);
    expect([withKey.stored, withPlan.stored]).toEqual([false, false]);
    expect(await exists(cacheDir)).toBe(false);

    // A caller holds the key and the plan id in its context, and passes only the query to the cache.
    const context = { apiKey: API_KEY, planId: PLAN_ID };
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    const names = await nodeFs.readdir(cacheDir);
    expect(names).toEqual([`${cacheKey(SPEC)}.json`]);
    const text = await nodeFs.readFile(path.join(cacheDir, names[0] ?? ""), "utf8");
    expect(text).not.toContain(context.apiKey);
    expect(text).not.toContain(context.planId);
    expect(names[0]).not.toContain(context.apiKey);
  });
});

describe("PriceCache prune", () => {
  async function expiredFile(adults: number): Promise<string> {
    const spec: CacheSpec = { ...SPEC, options: { ...SPEC.options, adults } };
    return writeRaw(spec, record(spec, { stored_at: at(-TTL).toISOString(), expires_at: T0.toISOString() }));
  }

  it("deletes expired, corrupt and stale temp files, and keeps fresh files, fresh temps and foreign files", async () => {
    const cache = new PriceCache({ dataDir });
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    const expired = await expiredFile(5);
    const corrupt = await writeRaw({ ...SPEC, options: { adults: 6 } }, "{bad");
    const noExpiry = await writeRaw({ ...SPEC, options: { adults: 7 } }, '{"v":1,"expires_at":"soon"}');
    const staleTemp = `${fileOf(SPEC)}.0123456789ab.tmp`;
    const freshTemp = `${fileOf(SPEC)}.ba9876543210.tmp`;
    await nodeFs.writeFile(staleTemp, "x");
    await nodeFs.writeFile(freshTemp, "x");
    // Prune compares the file time with the injected clock.
    const old = at(-10 * 60_000);
    await nodeFs.utimes(staleTemp, old, old);
    await nodeFs.utimes(freshTemp, at(-30_000), at(-30_000));
    const foreign = path.join(cacheDir, "notes.txt");
    await nodeFs.writeFile(foreign, "keep");

    expect(await cache.prune(T0)).toEqual({ inspected: 6, deleted: 4 });
    expect(await exists(fileOf(SPEC))).toBe(true);
    expect(await exists(freshTemp)).toBe(true);
    expect(await exists(foreign)).toBe(true);
    for (const file of [expired, corrupt, noExpiry, staleTemp]) {
      expect(await exists(file)).toBe(false);
    }
  });

  it("inspects at most pruneMaxFiles files per call and moves on to the rest on the next call", async () => {
    for (const adults of [1, 2, 3, 4, 5]) {
      await expiredFile(adults);
    }
    const cache = new PriceCache({ dataDir, pruneMaxFiles: 2 });
    expect(await cache.prune(T0)).toEqual({ inspected: 2, deleted: 2 });
    expect(await cache.prune(T0)).toEqual({ inspected: 2, deleted: 2 });
    expect(await cache.prune(T0)).toEqual({ inspected: 1, deleted: 1 });
    expect(await nodeFs.readdir(cacheDir)).toEqual([]);
    expect(await cache.prune(T0)).toEqual({ inspected: 0, deleted: 0 });
  });

  it("does not delete a file that is still fresh, also after the cursor wraps", async () => {
    const cache = new PriceCache({ dataDir, pruneMaxFiles: 2 });
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    for (let i = 0; i < 3; i += 1) {
      expect(await cache.prune(at(1000))).toEqual({ inspected: 1, deleted: 0 });
    }
  });

  it("runs on set and removes expired files of other keys", async () => {
    const expired = await expiredFile(9);
    await new PriceCache({ dataDir }).set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect(await exists(expired)).toBe(false);
  });

  it("returns zero when the cache folder does not exist", async () => {
    expect(await new PriceCache({ dataDir }).prune(T0)).toEqual({ inspected: 0, deleted: 0 });
  });

  it("does not throw when a file call fails", async () => {
    await expiredFile(1);
    const cache = new PriceCache({ dataDir, fs: failing("lstat", "EACCES") });
    expect(await cache.prune(T0)).toEqual({ inspected: 1, deleted: 0 });
  });

  it("deletes a folder named like a record only if it can, and does not throw", async () => {
    await nodeFs.mkdir(fileOf(SPEC), { recursive: true });
    expect(await new PriceCache({ dataDir }).prune(T0)).toEqual({ inspected: 1, deleted: 0 });
  });
});

describe("openPriceCache", () => {
  it("uses TIPSTER_DATA_DIR like the trip store", async () => {
    const cache = openPriceCache({ TIPSTER_DATA_DIR: dataDir });
    await cache.set(SPEC, RESPONSE, FETCHED_AT, T0);
    expect(await exists(fileOf(SPEC))).toBe(true);
  });

  it("throws INVALID_INPUT when TIPSTER_DATA_DIR is not set", () => {
    expect(() => openPriceCache({})).toThrow(expect.objectContaining({ code: "INVALID_INPUT" }) as Error);
  });
});
