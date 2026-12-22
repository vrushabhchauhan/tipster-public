// SerpApi client (TIP-202, ADR-003 §6, S2-2).
//
// From SerpApi's public docs (docs/notes/tip-202.md): GET https://serpapi.com/search with
// the key in the `api_key` query parameter, the engine in `engine`, JSON output by default.
// Errors are a JSON object with an `error` string. 401 is a bad key, 403 an account
// without permission, 429 the hourly limit or no searches left, 500 and 503 a SerpApi fault.
// The request URL holds the key, so it never goes into an error or a log (SEC-2).
// The result drops the fields that echo the request, replaces any string that holds
// `api_key=`, `api_key%3D`, the key or the URI-encoded key with "[redacted]", and drops any
// property whose name holds one of them (Red Team 10, M2-CEO-8 N4). A body nested deeper
// than 64 levels is UPSTREAM_ERROR. TIP-213: the result also keeps two metadata strings that
// the adapters read, `processed_at` and the engine's Google URL, each checked for the key.
// TIP-222: it also keeps the `adults` and `children` numbers of `search_parameters`, for the
// price basis rule of M2-CEO-22. Every other metadata field is still dropped.
import { ClientError, codeForStatus, isRecord } from "./errors.js";
import { send, type HttpDeps, type HttpResponse } from "./http.js";
import { isConfigured, requireKey } from "./keys.js";
import type { Env } from "../../env.js";
import type { ErrorCode } from "../../contracts/errors.js";

/** The SerpApi search endpoint. */
export const SERPAPI_ENDPOINT = "https://serpapi.com/search";

/** The engines that Tipster uses (ADR-003 §2). Any other engine is `INVALID_INPUT`. */
export const SERPAPI_ENGINES = ["google_flights", "google_hotels"] as const;

/** One SerpApi engine. */
export type SerpApiEngine = (typeof SERPAPI_ENGINES)[number];

/** Parameters that only this client sets. A caller that passes one gets `INVALID_INPUT`. */
const RESERVED_PARAMS: ReadonlySet<string> = new Set(["api_key", "engine", "output", "async", "no_cache", "json_restrictor"]);

const PARAM_NAME = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * SerpApi's 429 text when the account has no searches left (unverified wording). Such a 429
 * is not retried and maps to `BUDGET_EXCEEDED` (ADR-003 §6: "no credits or searches left").
 * The match is narrow (M2-CEO-8 N2): the hourly 429 is temporary, so every other 429 stays
 * `RATE_LIMITED` and is retried.
 */
const OUT_OF_SEARCHES = /run out of searches|no searches left/i;

/** One SerpApi search. */
export interface SerpApiCall {
  readonly engine: SerpApiEngine;
  readonly params: Readonly<Record<string, string | number | boolean>>;
}

/** Top-level SerpApi fields that echo the request: the query, URLs and paging links. */
export const SERPAPI_ECHO_FIELDS: readonly string[] = ["search_metadata", "search_parameters", "serpapi_pagination", "pagination"];

/** The text that replaces a string that can hold the key. */
export const REDACTED = "[redacted]";

/**
 * `api_key=` plain, URL-encoded (`api_key%3D`, `api%5Fkey=`) or encoded twice (`api_key%253D`,
 * `api%255Fkey`), in any case (M2-CEO-8 N4, M2-CEO-11 item 4).
 */
const KEY_PARAM = /api(?:_|%5f|%255f)key(?:=|%3d|%253d)/i;

/**
 * SerpApi's `error` text for a search with no results (unverified wording). A 200 response with
 * this text is a valid empty search, not an error (M2-CEO-11 item 1).
 */
const NO_RESULTS = /hasn['’]t returned any results|no results/i;

/** Deepest nesting of arrays and objects that the result may have. The top object is level 0. */
export const MAX_REDACT_DEPTH = 64;

/** Thrown by {@link redact} for a body nested deeper than {@link MAX_REDACT_DEPTH}. */
class TooDeep extends Error {}

/** Most characters of `search_metadata.processed_at` that the result keeps. */
const PROCESSED_AT_MAX = 64;

/** Most characters of a Google URL that the result keeps (ADR-002 `Url` limit). */
const GOOGLE_URL_MAX = 2_048;

/** The `search_metadata` field that holds the Google page of each engine. */
const GOOGLE_URL_FIELD: Readonly<Record<SerpApiEngine, string>> = {
  google_flights: "google_flights_url",
  google_hotels: "google_hotels_url",
};

/**
 * The two `search_metadata` fields that the adapters read (TIP-213, ADR-003 §4 rule 2 and §11).
 * Each is the raw string, or null when it is absent, is not a string, is too long, or can hold
 * the key. The adapter checks both again: the time with its own rules, the URL against its
 * host and path allowlist, and it rebuilds the link.
 */
export interface SerpApiMetadata {
  /** `search_metadata.processed_at`, at most 64 characters. */
  readonly processed_at: string | null;
  /** `google_flights_url` or `google_hotels_url` (by engine), at most 2,048 characters. */
  readonly google_url: string | null;
  /** True when the Google URL was a string that could hold the key, so `google_url` is null (M2-CEO-11 item 5). */
  readonly link_withheld: boolean;
  /**
   * The party that `search_parameters` echoes (TIP-222, M2-CEO-22 rule 2). It is present only
   * when `adults` and `children` are both whole numbers of 0 or more. A string or a missing
   * value gives no echo.
   */
  readonly party?: SerpApiPartyEcho;
}

/** The `adults` and `children` numbers that a response echoes in `search_parameters`. */
export interface SerpApiPartyEcho {
  readonly adults: number;
  readonly children: number;
}

/** Most adults or children that an echo can have. A higher number gives no echo. */
const ECHO_COUNT_MAX = 100;

function echoCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= ECHO_COUNT_MAX ? value : undefined;
}

/** The party echo of a response body, or undefined when either number is not a valid count. */
function partyEcho(body: Record<string, unknown>): SerpApiPartyEcho | undefined {
  const params = isRecord(body.search_parameters) ? body.search_parameters : {};
  const adults = echoCount(params.adults);
  const children = echoCount(params.children);
  return adults === undefined || children === undefined ? undefined : { adults, children };
}

/**
 * The search result. `data` is the JSON object without {@link SERPAPI_ECHO_FIELDS}, without
 * any property whose name can hold the key, and with every string that can hold the key
 * replaced by {@link REDACTED}. Each adapter checks it with its own schema. `metadata` holds
 * only the fields of {@link SerpApiMetadata}: every other metadata field is dropped.
 */
export interface SerpApiResult {
  readonly data: Record<string, unknown>;
  readonly metadata: SerpApiMetadata;
  readonly attempts: number;
  /** True for a valid empty search: SerpApi said that it has no results. `data` is then `{}`. */
  readonly empty: boolean;
}

/** True when SerpApi has a key. */
export function serpApiConfigured(env: Env): boolean {
  return isConfigured(env, "serpapi");
}

function errorText(body: unknown): string {
  return isRecord(body) && typeof body.error === "string" ? body.error : "";
}

/**
 * True when `text` holds `api_key=`, `api_key%3D`, the key or the URI-encoded key. Without a
 * key (fixture replay), only `api_key=` and `api_key%3D` count.
 */
function holdsKey(text: string, key: string | undefined): boolean {
  return KEY_PARAM.test(text) || (key !== undefined && (text.includes(key) || text.includes(encodeURIComponent(key))));
}

/**
 * `value` with every string that {@link holdsKey} replaced by {@link REDACTED}, and every
 * property whose name {@link holdsKey} dropped.
 *
 * @throws TooDeep when arrays and objects nest deeper than {@link MAX_REDACT_DEPTH}.
 */
function redact(value: unknown, key: string | undefined, depth = 0): unknown {
  if (typeof value === "string") {
    return holdsKey(value, key) ? REDACTED : value;
  }
  if (!Array.isArray(value) && !isRecord(value)) {
    return value;
  }
  if (depth >= MAX_REDACT_DEPTH) {
    throw new TooDeep();
  }
  if (Array.isArray(value)) {
    return value.map((item: unknown) => redact(item, key, depth + 1));
  }
  // A property name that holds the key or `api_key=` is dropped with its value.
  return Object.fromEntries(
    Object.entries(value)
      .filter(([name]) => !holdsKey(name, key))
      .map(([name, item]) => [name, redact(item, key, depth + 1)]),
  );
}

function outOfSearches(status: number, body: unknown): boolean {
  return status === 429 && OUT_OF_SEARCHES.test(errorText(body));
}

function failureCode(status: number, body: unknown): ErrorCode {
  return outOfSearches(status, body) ? "BUDGET_EXCEEDED" : codeForStatus(status);
}

/**
 * Runs one SerpApi search. A "no results" answer is a valid empty search (`empty: true`).
 *
 * @throws ClientError with a code from ADR-003 §6, as {@link readSerpApiResponse} maps it.
 */
export async function callSerpApi(call: SerpApiCall, deps: HttpDeps): Promise<SerpApiResult> {
  if (!(SERPAPI_ENGINES as readonly string[]).includes(call.engine)) {
    throw new ClientError("INVALID_INPUT", "serpapi", { sent: false });
  }
  const source = `serpapi:${call.engine}`;
  const names = Object.keys(call.params);
  if (names.some((name) => !PARAM_NAME.test(name) || RESERVED_PARAMS.has(name))) {
    throw new ClientError("INVALID_INPUT", source, { sent: false });
  }
  const key = requireKey(deps.env, "serpapi", source);
  const url = new URL(SERPAPI_ENDPOINT);
  url.searchParams.set("engine", call.engine);
  for (const name of names) {
    url.searchParams.set(name, String(call.params[name]));
  }
  url.searchParams.set("output", "json");
  url.searchParams.set("api_key", key);
  const response = await send({ source, method: "GET", url, headers: { accept: "application/json" }, noRetry: outOfSearches }, deps);
  return readSerpApiResponse(call.engine, response, key);
}

/** `value` when it is a string of at most `max` characters that cannot hold the key, else null. */
function safeString(value: unknown, max: number, key: string | undefined): string | null {
  return typeof value === "string" && value.length <= max && !holdsKey(value, key) ? value : null;
}

/**
 * Maps one SerpApi HTTP response to a result or an error. {@link callSerpApi} uses it, and
 * fixture replay (TIP-213) uses it on a saved response with no `key`, so both paths map
 * errors and redact the same way.
 *
 * A 200 response whose `error` says that there are no results is a valid empty search
 * (`empty: true`, `data: {}`), with its metadata.
 *
 * @throws ClientError with a code from ADR-003 §6. A 200 response with another `error` or
 *   a `search_metadata.status` of "Error" is `UPSTREAM_ERROR` (unverified shape).
 */
export function readSerpApiResponse(engine: SerpApiEngine, response: HttpResponse, key?: string): SerpApiResult {
  const source = `serpapi:${engine}`;
  const sent = { sent: true, httpStatus: response.status, attempts: response.attempts };
  if (response.status < 200 || response.status > 299) {
    throw new ClientError(failureCode(response.status, response.body), source, sent);
  }
  if (!isRecord(response.body)) {
    throw new ClientError("SCHEMA_DRIFT", source, sent);
  }
  const metadata = isRecord(response.body.search_metadata) ? response.body.search_metadata : {};
  const googleUrl = metadata[GOOGLE_URL_FIELD[engine]];
  const party = partyEcho(response.body);
  const kept: SerpApiMetadata = {
    processed_at: safeString(metadata.processed_at, PROCESSED_AT_MAX, key),
    google_url: safeString(googleUrl, GOOGLE_URL_MAX, key),
    link_withheld: typeof googleUrl === "string" && holdsKey(googleUrl, key),
    ...(party === undefined ? {} : { party }),
  };
  const error = errorText(response.body);
  if (NO_RESULTS.test(error)) {
    return { data: {}, metadata: kept, attempts: response.attempts, empty: true };
  }
  if (error !== "" || metadata.status === "Error") {
    throw new ClientError("UPSTREAM_ERROR", source, sent);
  }
  const fields = Object.fromEntries(Object.entries(response.body).filter(([name]) => !SERPAPI_ECHO_FIELDS.includes(name)));
  let data: Record<string, unknown>;
  try {
    data = redact(fields, key) as Record<string, unknown>;
  } catch {
    // Only TooDeep can reach here: a body nested deeper than MAX_REDACT_DEPTH.
    throw new ClientError("UPSTREAM_ERROR", source, sent);
  }
  return { data, metadata: kept, attempts: response.attempts, empty: false };
}
