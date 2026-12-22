import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ContractError } from "../../contracts/errors.js";
import { type Timestamp, isUtcTimestamp, timestampSchema } from "../../contracts/formats.js";
import type { Env } from "../../env.js";
import { type AtomicFs, type AtomicIo, DIR_MODE, defaultSleep, replaceFileAtomic } from "../../ledger/store/atomic.js";
import { RETRYABLE_ERRNO, errnoOf, safeErrno } from "../../ledger/store/errors.js";
import { resolveDataDir } from "../../ledger/store/paths.js";
import { type CacheKeyInput, cacheKey } from "./key.js";

/**
 * The price file cache (ADR-003 §7, plan §4.7, TIP-203). One JSON file per key in
 * `${TIPSTER_DATA_DIR}/cache/`. The clock is a parameter of every call. No network code.
 *
 * The cache holds no trip content: only validated provider responses for a search query, and
 * the offers that `price_search` showed (TIP-207), keyed by a hash. Trip names, members, items
 * and the plan id never go in a cache file.
 */

/** The folder under the data folder that holds the cache files. */
export const CACHE_FOLDER = "cache";

/** The version of the cache file format. A file with another version is a miss. */
export const CACHE_VERSION = 1;

/**
 * Time to live per kind of cached data (ADR-003 §7). Only these kinds can be cached. Route
 * links (built locally) and Google Places content (Google's policy, plan §4.7) have no kind,
 * so the type cannot name them, and {@link PriceCache} refuses any other kind at run time.
 * The two `google_places_resolve` kinds hold a place id or a no-match marker only, never a
 * Google name, address, location or type (TIP-307, M3-CEO-6 ruling 4).
 */
export const CACHE_TTL_MS = {
  /** Firecrawl flight responses. */
  firecrawl_flight: 15 * 60_000,
  /** Firecrawl stay responses (Booking.com, Agoda). */
  firecrawl_stay: 15 * 60_000,
  /**
   * Firecrawl social responses (AnyAPI Instagram and Reddit, TIP-303, TIP-304). Trend signals
   * keep 24 hours (plan §4.7). The cache holds the cleaned page only: no author field, and text
   * that is sanitized and masked.
   */
  firecrawl_social: 24 * 60 * 60_000,
  /**
   * A negative entry: a social call whose response failed its schema (M3-CEO-3 rule 6). For 5
   * minutes the same call answers `SCHEMA_DRIFT` again with no request, so a retry does not pay.
   */
  firecrawl_social_drift: 5 * 60_000,
  /**
   * A Firecrawl Maps business search (TIP-317, plan §4.7: rating trend 24 h). The value holds,
   * per place, only the feature id, the place id, the cleaned Maps name, the coordinates, the
   * review count and the business status, plus the counts of dropped rows. Never a Google name
   * or location: a name search sends the Google name, but the key holds only its hash.
   */
  firecrawl_maps_search: 24 * 60 * 60_000,
  /** A Firecrawl Maps rating trend (TIP-317): the monthly rating counts and `complete_from` only. */
  firecrawl_maps_trend: 24 * 60 * 60_000,
  /** SerpApi responses (Google Flights, Google Hotels). */
  serpapi: 15 * 60_000,
  /**
   * One offer that `price_search` showed, for its `keep` step (ADR-003 §9 rule 2, TIP-207). Only
   * the keep step reads it. A search never answers from it: searches use the provider responses.
   */
  price_offer: 15 * 60_000,
  /**
   * A candidate name that resolved to one Google place id (TIP-307). Google lets Tipster keep a
   * place id with no time limit (plan §4.7). The value is the place id only.
   */
  google_places_resolve: 30 * 24 * 60 * 60_000,
  /** A candidate name that resolved to no Google place inside the city box (TIP-307). */
  google_places_resolve_none: 24 * 60 * 60_000,
  /**
   * A finished `trend_scout` run (TIP-309, M3-CEO-13 ruling 2). The value holds candidate ids,
   * Google place ids, the cleaned names from the posts, evidence links and times, event dates,
   * new-opening flags, Maps month counts and the source list. No Google content (plan §4.7).
   */
  trend_run: 24 * 60 * 60_000,
  /** Train and bus timings. Reserved: nothing uses it in v0.2 (M2-CEO-5). */
  route_timing: 24 * 60 * 60_000,
} as const;

/** One kind of cacheable data: a key of {@link CACHE_TTL_MS}. */
export type CacheKind = keyof typeof CACHE_TTL_MS;

/** Returns true when `kind` is a {@link CacheKind}. Inherited names such as `toString` are not. */
export function isCacheKind(kind: unknown): kind is CacheKind {
  return typeof kind === "string" && Object.hasOwn(CACHE_TTL_MS, kind);
}

/** One provider call: the key input plus the kind, which sets the TTL. */
export interface CacheSpec extends CacheKeyInput {
  readonly kind: CacheKind;
}

/** The cache refuses a value whose JSON is larger than this (2 MB, UTF-8 bytes). */
export const MAX_VALUE_BYTES = 2 * 1024 * 1024;

/** A cache file larger than this is corrupt: the largest value plus room for the other fields. */
export const MAX_FILE_BYTES = MAX_VALUE_BYTES + 4096;

/** Default maximum number of cache files that one {@link PriceCache.prune} call inspects. */
export const PRUNE_MAX_FILES = 50;

/** A temp file older than this is left from a crash, and prune deletes it. */
export const STALE_TEMP_MS = 60_000;

/** Prune reads only this many bytes of a cache file to find `expires_at`. */
const HEAD_BYTES = 512;

/** Cache file names: `<key>.json`. */
const RECORD_NAME = /^[0-9a-f]{64}\.json$/;

/** Temp file names of an atomic write: `<key>.json.<12 hex>.tmp`. */
const TEMP_NAME = /^[0-9a-f]{64}\.json\.[0-9a-f]{12}\.tmp$/;

/** `expires_at` near the start of a cache file. {@link PriceCache.set} writes it before the value. */
const EXPIRES_AT_FIELD = /"expires_at":"([^"]{1,40})"/;

/** The file system calls that the cache uses. Tests pass a wrapper to inject faults. */
export type CacheFs = AtomicFs & Pick<typeof nodeFs, "lstat" | "mkdir" | "readFile" | "readdir">;

/** Options of a {@link PriceCache}. Every option except `dataDir` has a default. */
export interface PriceCacheOptions {
  /** Absolute data folder. Cache files go in its `cache` folder. */
  dataDir: string;
  /** File system calls. Defaults to `node:fs/promises`. */
  fs?: CacheFs;
  /** Platform for the Windows rename retry and the folder sync. Defaults to `process.platform`. */
  platform?: NodeJS.Platform;
  /** Wait function for the rename retry. Defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
  /** Maximum number of files that one prune call inspects. Defaults to {@link PRUNE_MAX_FILES}. */
  pruneMaxFiles?: number;
}

/** Why a read is a miss. A miss never throws: the call goes to the provider (ADR-003 §6). */
export type CacheMissReason =
  | "refresh"
  | "not_cacheable"
  | "invalid_input"
  | "missing"
  | "unreadable"
  | "corrupt"
  | "wrong_version"
  | "wrong_key"
  | "expired"
  | "schema_mismatch";

/** The result of {@link PriceCache.get}. A hit keeps the original `fetched_at` (ADR-003 §4 rule 4). */
export type CacheGetResult<T> =
  | { readonly hit: true; readonly value: T; readonly fetched_at: Timestamp }
  | { readonly hit: false; readonly reason: CacheMissReason };

/** Why a write did not store a file. */
export type CacheSetRefusal = "not_cacheable" | "invalid_input" | "too_large" | "write_failed";

/**
 * The result of {@link PriceCache.set}. A failed write never fails the price call: the caller
 * can log `error`, a `STORAGE_ERROR` whose message holds an errno code only (SEC-2).
 */
export type CacheSetResult =
  | { readonly stored: true; readonly key: string; readonly expires_at: Timestamp }
  | { readonly stored: false; readonly reason: CacheSetRefusal; readonly error?: ContractError };

/** The result of {@link PriceCache.prune}. */
export interface PruneResult {
  /** Cache and temp files inspected in this call. */
  readonly inspected: number;
  readonly deleted: number;
}

/** Options of {@link PriceCache.get}. */
export interface CacheGetOptions {
  /** True skips the read. The next {@link PriceCache.set} overwrites the file (ADR-003 §7). */
  readonly refresh?: boolean;
}

/** The fields of a version-1 cache file. */
const recordSchema = z.strictObject({
  v: z.literal(CACHE_VERSION),
  key: z.string(),
  stored_at: timestampSchema,
  expires_at: timestampSchema,
  fetched_at: timestampSchema,
  value: z.unknown(),
});

type ReadOutcome = { kind: "text"; text: string } | { kind: "miss"; reason: "missing" | "unreadable" | "corrupt" };

function isValidDate(date: Date): boolean {
  return !Number.isNaN(date.getTime());
}

/** Returns the JSON text of `value`, or `undefined` when it has none (undefined, a bigint, a cycle). */
function toJson(value: unknown): string | undefined {
  try {
    const text: unknown = JSON.stringify(value);
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Returns the key of `spec`, or `undefined` when the key input is refused. */
function keyOrUndefined(spec: CacheSpec): string | undefined {
  try {
    return cacheKey(spec);
  } catch {
    return undefined;
  }
}

export class PriceCache {
  private readonly dir: string;
  private readonly fs: CacheFs;
  private readonly io: AtomicIo;
  private readonly pruneMaxFiles: number;
  private pruneCursor = 0;

  /**
   * @param options - Cache options. `dataDir` must be absolute.
   * @throws ContractError `INVALID_INPUT` "The trip data folder is not configured." when `dataDir` is not absolute.
   */
  constructor(options: PriceCacheOptions) {
    this.dir = path.join(resolveDataDir({ TIPSTER_DATA_DIR: options.dataDir }), CACHE_FOLDER);
    this.fs = options.fs ?? nodeFs;
    this.io = { fs: this.fs, platform: options.platform ?? process.platform, sleep: options.sleep ?? defaultSleep };
    this.pruneMaxFiles = options.pruneMaxFiles ?? PRUNE_MAX_FILES;
  }

  /**
   * Reads the cached value of `spec` and checks it with `schema`. Never throws. A missing,
   * unreadable, corrupt, wrong-version, wrong-key, expired or schema-failing file is a miss.
   * A corrupt or wrong file is deleted best-effort. Expiry: `now >= expires_at` is a miss.
   */
  async get<T>(spec: CacheSpec, schema: z.ZodType<T>, now: Date, options: CacheGetOptions = {}): Promise<CacheGetResult<T>> {
    if (!isCacheKind(spec.kind)) {
      return { hit: false, reason: "not_cacheable" };
    }
    const key = keyOrUndefined(spec);
    if (key === undefined || !isValidDate(now)) {
      return { hit: false, reason: "invalid_input" };
    }
    if (options.refresh === true) {
      return { hit: false, reason: "refresh" };
    }
    const file = this.fileOf(key);
    const read = await this.readText(file);
    if (read.kind === "miss") {
      if (read.reason === "corrupt") {
        await this.deleteQuietly(file);
      }
      return { hit: false, reason: read.reason };
    }
    const checked = this.check(read.text, key, spec.kind, now);
    if (typeof checked === "string") {
      if (checked !== "expired") {
        await this.deleteQuietly(file);
      }
      return { hit: false, reason: checked };
    }
    const parsed = schema.safeParse(checked.value);
    if (!parsed.success) {
      await this.deleteQuietly(file);
      return { hit: false, reason: "schema_mismatch" };
    }
    return { hit: true, value: parsed.data, fetched_at: checked.fetched_at };
  }

  /**
   * Stores `value` for `spec` with the TTL of `spec.kind`. `fetched_at` is the time the provider
   * saw the price (ADR-003 §4), not the write time. Never throws. Writes atomically (temp file
   * with mode 0600, rename), then prunes expired files.
   */
  async set(spec: CacheSpec, value: unknown, fetched_at: string, now: Date): Promise<CacheSetResult> {
    if (!isCacheKind(spec.kind)) {
      return { stored: false, reason: "not_cacheable" };
    }
    const key = keyOrUndefined(spec);
    if (key === undefined || !isUtcTimestamp(fetched_at) || !isValidDate(now)) {
      return { stored: false, reason: "invalid_input" };
    }
    const json = toJson(value);
    if (json === undefined) {
      return { stored: false, reason: "invalid_input" };
    }
    if (Buffer.byteLength(json, "utf8") > MAX_VALUE_BYTES) {
      return { stored: false, reason: "too_large" };
    }
    const expires_at = new Date(now.getTime() + CACHE_TTL_MS[spec.kind]).toISOString();
    // Field order matters: prune reads expires_at from the start of the file.
    const head = JSON.stringify({ v: CACHE_VERSION, key, stored_at: now.toISOString(), expires_at, fetched_at });
    const text = `${head.slice(0, -1)},"value":${json}}`;
    try {
      await this.fs.mkdir(this.dir, { recursive: true, mode: DIR_MODE });
      await replaceFileAtomic(this.io, this.fileOf(key), text);
    } catch (error) {
      const code = safeErrno(error);
      const retryable = RETRYABLE_ERRNO.has(code) || code === "ENOSPC";
      return {
        stored: false,
        reason: "write_failed",
        error: new ContractError("STORAGE_ERROR", `A price cache write failed (${code}).`, retryable),
      };
    }
    await this.prune(now);
    return { stored: true, key, expires_at };
  }

  /**
   * Deletes expired cache files, corrupt cache files and temp files older than
   * {@link STALE_TEMP_MS}. Inspects at most `pruneMaxFiles` files per call, and starts where
   * the last call stopped. Only names that the cache writes are touched. Never throws.
   */
  async prune(now: Date): Promise<PruneResult> {
    let names: string[];
    try {
      names = await this.fs.readdir(this.dir);
    } catch {
      return { inspected: 0, deleted: 0 };
    }
    const own = names.filter((name) => RECORD_NAME.test(name) || TEMP_NAME.test(name)).sort();
    const count = Math.min(this.pruneMaxFiles, own.length);
    const start = own.length === 0 ? 0 : this.pruneCursor % own.length;
    this.pruneCursor = start + count;
    const batch = [...own.slice(start), ...own.slice(0, start)].slice(0, count);
    let deleted = 0;
    for (const name of batch) {
      if (await this.pruneOne(path.join(this.dir, name), TEMP_NAME.test(name), now)) {
        deleted += 1;
      }
    }
    return { inspected: count, deleted };
  }

  private fileOf(key: string): string {
    return path.join(this.dir, `${key}.json`);
  }

  private async readText(file: string): Promise<ReadOutcome> {
    try {
      const stats = await this.fs.lstat(file);
      if (!stats.isFile() || stats.size > MAX_FILE_BYTES) {
        return { kind: "miss", reason: "corrupt" };
      }
      return { kind: "text", text: await this.fs.readFile(file, "utf8") };
    } catch (error) {
      return { kind: "miss", reason: errnoOf(error) === "ENOENT" ? "missing" : "unreadable" };
    }
  }

  /** Checks a file text against the expected key, the TTL of `kind` and the clock. */
  private check(
    text: string,
    key: string,
    kind: CacheKind,
    now: Date,
  ): "corrupt" | "wrong_version" | "wrong_key" | "expired" | { value: unknown; fetched_at: Timestamp } {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return "corrupt";
    }
    if (typeof json === "object" && json !== null && "v" in json && json.v !== CACHE_VERSION) {
      return "wrong_version";
    }
    const parsed = recordSchema.safeParse(json);
    if (!parsed.success || !Object.hasOwn(parsed.data, "value")) {
      return "corrupt";
    }
    const record = parsed.data;
    if (record.key !== key) {
      return "wrong_key";
    }
    const expires = Date.parse(record.expires_at);
    const lifetime = expires - Date.parse(record.stored_at);
    if (lifetime < 0 || lifetime > CACHE_TTL_MS[kind]) {
      return "corrupt";
    }
    if (now.getTime() >= expires) {
      return "expired";
    }
    return { value: record.value, fetched_at: record.fetched_at };
  }

  /** Returns true when the file was deleted. */
  private async pruneOne(file: string, isTemp: boolean, now: Date): Promise<boolean> {
    try {
      const stats = await this.fs.lstat(file);
      if (isTemp) {
        return now.getTime() - stats.mtimeMs > STALE_TEMP_MS && (await this.deleteQuietly(file));
      }
      if (!stats.isFile()) {
        return await this.deleteQuietly(file);
      }
      const match = EXPIRES_AT_FIELD.exec(await this.readHead(file));
      const expiresAt = match?.[1];
      if (expiresAt === undefined || !isUtcTimestamp(expiresAt) || now.getTime() >= Date.parse(expiresAt)) {
        return await this.deleteQuietly(file);
      }
      return false;
    } catch {
      return false;
    }
  }

  private async readHead(file: string): Promise<string> {
    const handle = await this.fs.open(file, "r");
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
      return buffer.toString("utf8", 0, bytesRead);
    } finally {
      await handle.close();
    }
  }

  /** Deletes `file`. Returns false on any error (best effort). */
  private async deleteQuietly(file: string): Promise<boolean> {
    try {
      await this.fs.unlink(file);
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * Opens the price cache on the data folder from `TIPSTER_DATA_DIR`, as the trip store does.
 *
 * @throws ContractError `INVALID_INPUT` "The trip data folder is not configured." The message never holds the value.
 */
export function openPriceCache(env: Env, options: Omit<PriceCacheOptions, "dataDir"> = {}): PriceCache {
  return new PriceCache({ ...options, dataDir: resolveDataDir(env) });
}
