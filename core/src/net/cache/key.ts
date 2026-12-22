import { createHash } from "node:crypto";
import { ContractError } from "../../contracts/errors.js";

/**
 * The price cache key (ADR-003 §7, TIP-203): SHA-256 (hex) of backend, provider, capability,
 * region id and the normalized query options. The key input never holds an API key, a token
 * or a `plan_id`: {@link cacheKey} refuses such a field. No network code.
 */

/**
 * The backends whose responses the cache can hold (ADR-003 §2). For `google_places` the cache
 * holds place ids only (TIP-307, plan §4.7).
 */
export const CACHE_BACKENDS = ["firecrawl", "serpapi", "trvl", "google_places"] as const;

/** One of the {@link CACHE_BACKENDS}. */
export type CacheBackend = (typeof CACHE_BACKENDS)[number];

/** What identifies one provider call. Only query values go in `options`: no key, no token, no plan id. */
export interface CacheKeyInput {
  /** The kind of cached data, which sets the TTL. It is part of the key, so two kinds never share a file. */
  readonly kind: string;
  readonly backend: CacheBackend;
  /** Provider id, for example `flights-google-com` or `google_flights`. */
  readonly provider: string;
  /** Capability, for example `flights/search_flights`. */
  readonly capability: string;
  /** Region id, for example `in`. */
  readonly region_id: string;
  /** The query options that the provider gets. */
  readonly options: Readonly<Record<string, unknown>>;
}

/** Maximum length of the provider, capability and region id. */
const PART_MAX = 200;

/** Maximum nesting depth of the options. A deeper value (or a cycle) is refused. */
const MAX_DEPTH = 16;

/**
 * Field names that can hold a secret or a plan id. Names are compared in lower case with `-`
 * read as `_`. A name that ends in `api_key` or `apikey` is refused too. Search tokens such as
 * SerpApi's `departure_token`, `booking_token` and `property_token` are query values, so they
 * stay in the key: a return search with another `departure_token` is another search.
 */
const FORBIDDEN_FIELDS: ReadonlySet<string> = new Set([
  "key",
  "token",
  "access_token",
  "auth_token",
  "refresh_token",
  "id_token",
  "bearer",
  "authorization",
  "secret",
  "client_secret",
  "password",
  "plan_id",
]);

/** Fields that hold airport or city codes. Any field whose name ends in `_id` counts too. */
const CODE_FIELDS: ReadonlySet<string> = new Set(["origin", "destination", "departure_id", "arrival_id"]);

/** One IATA-like code of 3 letters, or a comma list of them (SerpApi accepts a list such as `AAA,BBB`). */
const CODE_VALUE = /^[A-Za-z]{3}(?:,[A-Za-z]{3})*$/;

function foldName(name: string): string {
  return name.toLowerCase().replaceAll("-", "_");
}

function isForbiddenField(name: string): boolean {
  const folded = foldName(name);
  return FORBIDDEN_FIELDS.has(folded) || folded.endsWith("api_key") || folded.endsWith("apikey");
}

function isCodeField(name: string): boolean {
  const folded = foldName(name);
  return CODE_FIELDS.has(folded) || folded.endsWith("_id");
}

function refuse(message: string): never {
  throw new ContractError("INVALID_INPUT", message);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/** Returns the `YYYY-MM-DD` UTC calendar date of `date`. */
function calendarDate(date: Date): string {
  if (Number.isNaN(date.getTime())) {
    refuse("The cache key input has an invalid date.");
  }
  return date.toISOString().slice(0, 10);
}

function normalizeValue(value: unknown, field: string | null, depth: number): unknown {
  if (depth > MAX_DEPTH) {
    refuse("The cache key input is nested too deeply.");
  }
  if (value === null || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    return field !== null && isCodeField(field) && CODE_VALUE.test(value) ? value.toUpperCase() : value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      refuse("The cache key input has a number that is not finite.");
    }
    // JSON writes -0 as 0. Return 0 so the normalized value matches its JSON form.
    return value === 0 ? 0 : value;
  }
  if (value instanceof Date) {
    return calendarDate(value);
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => {
      if (item === undefined) {
        refuse("The cache key input has an undefined array item.");
      }
      // An array item keeps the field name, so a list of airport codes is upper-cased too.
      return normalizeValue(item, field, depth + 1);
    });
  }
  if (isPlainObject(value)) {
    return normalizeObject(value, depth + 1);
  }
  return refuse("The cache key input has a value with no JSON form.");
}

function normalizeObject(value: Record<string, unknown>, depth: number): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const name of Object.keys(value).sort()) {
    if (isForbiddenField(name)) {
      // The field name is safe to show. The value is never shown.
      refuse(`The cache key input must not hold a secret or a plan id (field "${name}").`);
    }
    const item = value[name];
    if (item !== undefined) {
      result[name] = normalizeValue(item, name, depth);
    }
  }
  return result;
}

/**
 * Normalizes query options for the cache key (ADR-003 §7). The rules are simple on purpose:
 *
 * 1. Object keys are sorted, at every depth. Array order is kept.
 * 2. A string of 3 letters (or a comma list of them) in a field named `origin`, `destination`,
 *    `departure_id`, `arrival_id` or `*_id` is upper-cased. This is an IATA-like code. Other
 *    strings do not change.
 * 3. A `Date` becomes its UTC calendar date, `YYYY-MM-DD`. Date strings do not change.
 * 4. A field with the value `undefined` is dropped, as JSON does. `-0` becomes `0`.
 *
 * @throws ContractError `INVALID_INPUT` for a field named like a secret or `plan_id`, at any
 * depth, and for a value with no single JSON form (a function, a bigint, a symbol, NaN,
 * Infinity, an invalid date, a class instance, an undefined array item, a cycle). The message
 * never holds a value.
 */
export function normalizeOptions(options: Readonly<Record<string, unknown>>): Record<string, unknown> {
  if (!isPlainObject(options)) {
    refuse("The cache key options must be an object.");
  }
  return normalizeObject(options, 0);
}

function checkPart(value: unknown, name: string): string {
  if (typeof value !== "string" || value === "" || value.length > PART_MAX) {
    refuse(`The cache key ${name} must be a string of 1 to ${String(PART_MAX)} characters.`);
  }
  return value;
}

/**
 * Returns the cache key of one provider call: SHA-256 (64 hex characters) of the version, kind,
 * backend, provider, capability, region id and the {@link normalizeOptions normalized options}.
 *
 * @throws ContractError `INVALID_INPUT` when a part is invalid. See {@link normalizeOptions}.
 */
export function cacheKey(input: CacheKeyInput): string {
  if (!(CACHE_BACKENDS as readonly unknown[]).includes(input.backend)) {
    refuse("The cache key backend is unknown.");
  }
  const parts = [
    1,
    checkPart(input.kind, "kind"),
    input.backend,
    checkPart(input.provider, "provider"),
    checkPart(input.capability, "capability"),
    checkPart(input.region_id, "region id"),
    normalizeOptions(input.options),
  ];
  return createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex");
}
