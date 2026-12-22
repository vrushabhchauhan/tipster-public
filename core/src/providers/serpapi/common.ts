// Shared parts of the SerpApi price sources (TIP-213, ADR-003 §2 to §8).
//
// Each search runs the shared fetch flow (`prices/fetch-flow.ts`, TIP-219): fixture replay in
// fixture mode, else a cache read (15 min, kind `serpapi`), else the budget guard reserves one
// SerpApi search and the TIP-202 client sends the request. The response must pass the engine's
// zod schema (else `SCHEMA_DRIFT`). The cache stores a stripped copy: the two metadata strings and the fields
// that the mapping reads. Region values come from the registry.
import { z } from "zod";
import { PROVIDER_TIME_TEXT, isUtcTimestamp, urlSchema, type Freshness, type OfferWarning, type TextFlag, type Url } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { ClientError } from "../../net/clients/errors.js";
import { callSerpApi, readSerpApiResponse, serpApiConfigured, type SerpApiEngine, type SerpApiResult } from "../../net/clients/serpapi.js";
import { isFixtureMode } from "../../net/live-gate.js";
import { fetchFlow, schemaDrift, type Fetched as FlowFetched, type Spend as FlowSpend } from "../../prices/fetch-flow.js";
import { freshnessOf } from "../../prices/freshness.js";
import type { PriceSourceId, SourceContext, SourceError, SourceResult, SourceWarning } from "../../prices/source.js";
import type { SanitizeFlags } from "../../text/sanitize.js";

/** The capability name of a SerpApi search in the usage log and the cache key. */
export const SERPAPI_CAPABILITY = "search";

/** The `provider_time.field` of a SerpApi offer (ADR-003 §4 rule 2). */
export const PROCESSED_AT_FIELD = "search_metadata.processed_at";

/** A `processed_at` later than the response time plus this is not used (ADR-003 §4 rules 1 and 2). */
export const PROCESSED_FUTURE_MS = 2 * 60_000;

/** The origin of every SerpApi offer link (ADR-003 §8 rule 5). */
export const GOOGLE_ORIGIN = "https://www.google.com";

/** The only host that a SerpApi offer link may have (ADR-003 §8 rule 5). */
export const GOOGLE_HOST = "www.google.com";

/** `2026-01-03 14:23:44 UTC`, the `processed_at` form of the Google Flights docs example. */
const SPACED_UTC = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/;

/** The metadata that the client keeps (`SerpApiMetadata`). */
export const metadataSchema = z.object({
  processed_at: z.string().max(64).nullable(),
  google_url: z.string().max(2_048).nullable(),
  link_withheld: z.boolean(),
  /** The `adults` and `children` echo (TIP-222). Optional, so a cache entry from before TIP-222 still reads, with no echo. */
  party: z.object({ adults: z.number().int().min(0), children: z.number().int().min(0) }).optional(),
});

/** The metadata strings of a response. */
export type Metadata = z.infer<typeof metadataSchema>;

/**
 * The time in `processed_at`, in milliseconds, or null when it is not one of the two forms of
 * the docs examples or does not name a real time. The forms: `2026-01-03 14:23:44 UTC` (Google
 * Flights page) and an ISO 8601 UTC timestamp such as `2026-01-23T12:41:49.588Z` (Google Hotels
 * page).
 */
export function processedAtMs(raw: string): number | null {
  const iso = raw.replace(SPACED_UTC, "$1T$2Z");
  // isUtcTimestamp refuses other forms, days that do not exist and hours past 23.
  return isUtcTimestamp(iso) ? Date.parse(iso) : null;
}

/**
 * The `fetched_at` of a response (ADR-003 §4 rule 2): `processed_at` when it is a real time from
 * 1970 to the response time plus {@link PROCESSED_FUTURE_MS}, else the response time.
 */
export function fetchedAtOf(processedAt: string | null, arrived: Date): string {
  const ms = processedAt === null ? null : processedAtMs(processedAt);
  if (ms !== null && ms >= 0 && ms <= arrived.getTime() + PROCESSED_FUTURE_MS) {
    return new Date(ms).toISOString();
  }
  return arrived.toISOString();
}

/** What the offers of one response share: the time fields and the freshness label. */
export interface TimeFields {
  readonly fetchedAt: string;
  readonly providerTime: { field: string; raw: string } | null;
  readonly freshness: Freshness;
  /** True when `processed_at` is present but `fetched_at` does not use it (M2-CEO-9 L6). */
  readonly timeInvalid: boolean;
}

/**
 * The time fields of a response. `provider_time` keeps the raw `processed_at` only when it has
 * the characters of a time, so no provider text reaches output through it.
 */
export function timeFieldsOf(processedAt: string | null, fetchedAt: string, now: Date): TimeFields {
  const timeInvalid = processedAt !== null && processedAtMs(processedAt) !== Date.parse(fetchedAt);
  const label = freshnessOf(fetchedAt, now);
  const providerTime = processedAt !== null && PROVIDER_TIME_TEXT.test(processedAt) ? { field: PROCESSED_AT_FIELD, raw: processedAt } : null;
  return { fetchedAt, providerTime, freshness: timeInvalid && label === "fresh" ? "aging" : label, timeInvalid };
}

/** The checked path and query rules of one engine's link (M2-CEO-9 H1). */
export interface LinkRule {
  /** The page paths that are kept as they are. */
  readonly paths: RegExp;
  /**
   * Request paths whose `source-path` query value names the page (Google's `batchexecute`
   * data endpoint, the form of the Google Hotels docs example). The page path must match
   * {@link paths}. Undefined when the engine has none.
   */
  readonly dataPath?: RegExp;
  /** The query keys that the rebuilt link keeps, and the raw value that each may have. */
  readonly params: Readonly<Record<string, RegExp>>;
}

/** The raw `name=value` pairs of a query, without the `?`. A pair with no `=` has the value "". */
function queryPairs(search: string): [string, string][] {
  return search
    .slice(1)
    .split("&")
    .map((pair) => {
      const equals = pair.indexOf("=");
      return equals < 0 ? [pair, ""] : [pair.slice(0, equals), pair.slice(equals + 1)];
    });
}

/**
 * Rebuilds a Google link from `url` (ADR-003 §8 rule 5, M2-CEO-9 H1): {@link GOOGLE_ORIGIN}, the
 * checked page path, and only the query keys of `rule.params` whose raw values match, each key
 * once, then `extra` (Tipster's own values, encoded here). The fragment, the port and every other
 * key are dropped. A provider URL never passes raw.
 *
 * @returns The rebuilt link, or null when `url` is not an https `Url` on {@link GOOGLE_HOST}
 *   (no port, no user info) with a page path of the rule.
 */
export function rebuildGoogleLink(url: string, rule: LinkRule, extra: Readonly<Record<string, string>> = {}): Url | null {
  const parsed = urlSchema.safeParse(url);
  if (!parsed.success) {
    return null;
  }
  const { host, pathname, search } = new URL(parsed.data);
  if (host !== GOOGLE_HOST) {
    return null;
  }
  const pairs = queryPairs(search);
  let page = pathname;
  if (rule.dataPath?.test(pathname) === true) {
    const named = pairs.find(([name]) => name === "source-path")?.[1] ?? "";
    page = named.replaceAll("%2F", "/").replaceAll("%2f", "/");
  }
  if (!rule.paths.test(page)) {
    return null;
  }
  const kept = new Map<string, string>();
  for (const [name, value] of pairs) {
    const pattern = Object.hasOwn(rule.params, name) ? rule.params[name] : undefined;
    if (pattern?.test(value) === true && !kept.has(name)) {
      kept.set(name, value);
    }
  }
  for (const [name, value] of Object.entries(extra)) {
    kept.set(name, encodeURIComponent(value));
  }
  const query = [...kept].map(([name, value]) => `${name}=${value}`).join("&");
  return `${GOOGLE_ORIGIN}${page}${query === "" ? "" : `?${query}`}`;
}

/** The text flags of `flags` (ADR-003 §8 rule 2). */
export function textFlagsOf(flags: SanitizeFlags): TextFlag[] {
  const found: TextFlag[] = [];
  const pairs: readonly (readonly [boolean, TextFlag])[] = [
    [flags.looks_like_instruction, "INSTRUCTION_LIKE"],
    [flags.had_url, "URL"],
    [flags.had_markup, "MARKUP"],
    [flags.had_hidden_chars, "HIDDEN_CHARS"],
    [flags.truncated, "TRUNCATED"],
    [flags.empty_after_clean, "EMPTY"],
  ];
  for (const [set, flag] of pairs) {
    if (set) {
      found.push(flag);
    }
  }
  return found;
}

/** Adds the time warning that every offer of a response shares. */
export function timeWarnings(time: TimeFields): OfferWarning[] {
  return time.timeInvalid ? ["PROVIDER_TIME_INVALID"] : [];
}

/**
 * What every stored response has: the metadata, and `empty: true` for a valid empty search
 * (SerpApi said that it has no results, M2-CEO-11 item 1).
 */
export interface StoredBase {
  readonly meta: Metadata;
  readonly empty?: true | undefined;
}

/** One search's stripped response. */
export type Fetched<T extends StoredBase> = FlowFetched<T>;

/** What a source spent: the SerpApi searches that the budget guard settled (M2-CEO-9 L9). */
export type Spend = FlowSpend;

export { invalidInput, newSpend, sourceError } from "../../prices/fetch-flow.js";

/** One SerpApi search of a source. */
export interface SearchCall<T extends StoredBase> {
  readonly source: PriceSourceId;
  readonly engine: SerpApiEngine;
  readonly params: Readonly<Record<string, string | number>>;
  readonly regionId: string;
  /** The stored shape: the stripped response. It is also the cache schema. */
  readonly schema: z.ZodType<T>;
  /** Strips a checked client result to the stored shape, or returns undefined for a top-level drift. */
  readonly strip: (result: SerpApiResult) => T | undefined;
}

/** Strips a result. `SCHEMA_DRIFT` when the top-level shape fails (ADR-003 §6). */
function stripOrDrift<T extends StoredBase>(call: SearchCall<T>, result: SerpApiResult, sent: boolean): T {
  const data = call.strip(result);
  if (data === undefined) {
    throw schemaDrift(call.source, sent, result.attempts);
  }
  return data;
}

/**
 * Throws `AUTH_MISSING` before any cache read, guard or request when SerpApi has no key and
 * fixture mode is off (ADR-003 §6 T1: no network, cost 0, no usage line).
 */
export function requireConfigured(env: Env, source: PriceSourceId): void {
  if (!isFixtureMode(env) && !serpApiConfigured(env)) {
    throw new ClientError("AUTH_MISSING", source, { sent: false });
  }
}

/** Runs one search through the shared fetch flow (TIP-219). */
export async function fetchSearch<T extends StoredBase>(call: SearchCall<T>, ctx: SourceContext, spend: Spend): Promise<Fetched<T>> {
  return fetchFlow(
    {
      source: call.source,
      backend: "serpapi",
      provider: call.engine,
      capability: SERPAPI_CAPABILITY,
      options: call.params,
      regionId: call.regionId,
      kind: "serpapi",
      charge: () => ({ backend: "serpapi" }),
      schema: call.schema,
      replay: (saved) => stripOrDrift(call, readSerpApiResponse(call.engine, { ...saved, attempts: 0 }), false),
      send: async (deps) => {
        const result = await callSerpApi({ engine: call.engine, params: call.params }, deps);
        return { value: stripOrDrift(call, result, true), attempts: result.attempts };
      },
      fetchedAt: (data, arrived) => fetchedAtOf(data.meta.processed_at, arrived),
    },
    ctx,
    spend,
  );
}

function unique<T>(values: readonly T[]): T[] {
  return [...new Set(values)];
}

/** The offers and the dropped rows of one response. */
export interface MappedPart<O> {
  readonly offers: O[];
  readonly skipped: number;
}

/**
 * Builds the result of one or two searches. The search warnings: `NO_RESULTS` when a search was
 * a valid empty search, `LINK_WITHHELD` when a link was not used because it could hold the key
 * (M2-CEO-11 items 1 and 5), then `extra`.
 */
export function resultOf<O extends SourceResult["offers"][number]>(
  fetched: readonly Fetched<StoredBase>[],
  mapped: readonly MappedPart<O>[],
  errors: SourceError[],
  spend: Spend,
  extra: SourceWarning[] = [],
): SourceResult {
  const warnings: SourceWarning[] = [];
  if (fetched.some((part) => part.data.empty === true)) {
    warnings.push("NO_RESULTS");
  }
  if (fetched.some((part) => part.data.meta.link_withheld)) {
    warnings.push("LINK_WITHHELD");
  }
  return {
    offers: mapped.flatMap((part) => part.offers),
    skipped: mapped.reduce((sum, part) => sum + part.skipped, 0),
    warnings: [...warnings, ...extra],
    cost: { firecrawl_credits: 0, serpapi_searches: spend.searches },
    cache_hit: fetched.every((part) => part.cacheHit),
    partial: errors.length > 0,
    errors,
    budget_warnings: unique(fetched.flatMap((part) => part.warnings)),
  };
}
