// Shared parts of the trvl price sources (TIP-211, ADR-003 §2, §6 and §8, G1-3).
//
// trvl (https://github.com/MikkoParkkola/trvl) is an optional local binary under the PolyForm
// Noncommercial license. Tipster never bundles it. The user installs it and turns on the
// `trvl_enabled` setting. Facts and sources: docs/notes/tip-211.md.
//
// Each search:
// 1. Stops with `AUTH_MISSING` (reason `DISABLED`) when the trvl setting is off. That is the
//    default.
// 2. Stops with `LIVE_CALL_BLOCKED` when the live gate is closed (no live switch, NODE_ENV
//    "test", or fixture mode). trvl calls Google and other sites, so it is a live call.
// 3. Runs `trvl` with a fixed argument list and no shell (process.ts). The child env has only
//    the home, temp and PATH values, plus the values that turn telemetry off and stop browser
//    access. It gets no Tipster key.
// 4. Parses stdout as JSON. The source checks the shape with zod.
// trvl costs no credits and no SerpApi searches, so the budget guard does not meter it. Its
// responses are not cached: the cache has no trvl kind. So the shared fetch flow of TIP-219
// (`fetchFlow` in prices/fetch-flow.ts) does not fit: it needs a guard charge and a cache kind.
// The trvl sources use only its `invalidInput` and `sourceError` helpers.
import { offerSchema, urlSchema, type ErrorCode, type Offer, type TextFlag } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { ClientError } from "../../net/clients/errors.js";
import { assertLiveAllowed } from "../../net/live-gate.js";
import type { Cost, PriceSourceId, SourceError, SourceResult, SourceWarning } from "../../prices/source.js";
import { isTrvlEnabled } from "../../settings.js";
import type { SanitizeFlags } from "../../text/sanitize.js";
import { spawnTrvl, type TrvlRunner } from "./process.js";

/** The label that the user sees on every trvl offer (ADR-003 §3 `source.label`). */
export const TRVL_LABEL = "trvl";

/** Milliseconds that one trvl run may take. trvl's own capability file uses 30 s. */
export const TRVL_TIMEOUT_MS = 30_000;

/** Most bytes of trvl stdout. More is `SCHEMA_DRIFT`, as for the HTTP clients (M2-CEO-7). */
export const TRVL_MAX_BYTES = 2 * 1024 * 1024;

/** Most rows of one trvl result list. A longer list is `SCHEMA_DRIFT`. */
export const TRVL_ROWS_MAX = 200;

/**
 * The env names that the child gets from the server env, when they are set: PATH to find the
 * binary, and the home and temp folders, where trvl keeps `~/.trvl`. No other value passes, so
 * no Tipster key (for example the SerpApi key) reaches trvl.
 */
export const TRVL_PASSED_ENV = ["PATH", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR"] as const;

/**
 * The env values that Tipster always sets for trvl (G1-3, plan threat T11). From the trvl README
 * and docs/ARCHITECTURE.md, read on 2026-12-04:
 * - `TRVL_NO_TELEMETRY`, `NO_TELEMETRY` and `DO_NOT_TRACK`: each one stops the daily heartbeat.
 * - `TRVL_NO_BROWSER_COOKIES`: no read of the user's browser cookie stores, the cookie cache
 *   under `~/.trvl` or the user's browser windows.
 * - `TRVL_NO_TIER2_CDP`: trvl starts no headless browser.
 * - `TRVL_NO_GEO`: no geo-IP lookup for the origin.
 */
export const TRVL_FIXED_ENV: Readonly<Record<string, string>> = Object.freeze({
  TRVL_NO_TELEMETRY: "1",
  NO_TELEMETRY: "1",
  DO_NOT_TRACK: "1",
  TRVL_NO_BROWSER_COOKIES: "1",
  TRVL_NO_TIER2_CDP: "1",
  TRVL_NO_GEO: "1",
});

/**
 * The value of an env name, matched without case (`Path` on Windows, `SystemRoot`). The exact
 * name wins over another case.
 */
export function envValue(env: Env, name: string): string | undefined {
  const exact = env[name];
  if (exact !== undefined) {
    return exact;
  }
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * The env of the trvl child: the passed names that are set and not empty, under their upper-case
 * names, then the fixed values.
 */
export function trvlEnv(env: Env): Record<string, string> {
  const child: Record<string, string> = {};
  for (const name of TRVL_PASSED_ENV) {
    const value = envValue(env, name);
    if (value !== undefined && value !== "") {
      child[name] = value;
    }
  }
  return { ...child, ...TRVL_FIXED_ENV };
}

/**
 * Why a trvl search failed. TIP-218 reads the code, and this reason when it needs more:
 * - `DISABLED`: the `trvl_enabled` setting is off (`AUTH_MISSING`, ADR-003 §6 T4).
 * - `LIVE_BLOCKED`: the live gate is closed (`LIVE_CALL_BLOCKED`).
 * - `NOT_INSTALLED`: no safe PATH folder holds the trvl binary (`AUTH_MISSING`).
 * - `SPAWN_FAILED`: the process did not start for another reason (`UPSTREAM_ERROR`).
 * - `TIMEOUT`: no answer in {@link TRVL_TIMEOUT_MS} (`TIMEOUT`).
 * - `OUTPUT_TOO_LARGE`: stdout passed {@link TRVL_MAX_BYTES} (`SCHEMA_DRIFT`).
 * - `READ_FAILED`: reading stdout failed (`UPSTREAM_ERROR`).
 * - `EXIT_CODE`: trvl ended with a code other than 0, or a signal stopped it (`UPSTREAM_ERROR`).
 * - `BAD_OUTPUT`: stdout is not JSON, or its top-level shape fails the schema (`SCHEMA_DRIFT`).
 * - `PROVIDER_FAILED`: trvl answered `success: false` (`UPSTREAM_ERROR`).
 */
export type TrvlReason =
  | "DISABLED"
  | "LIVE_BLOCKED"
  | "NOT_INSTALLED"
  | "SPAWN_FAILED"
  | "TIMEOUT"
  | "OUTPUT_TOO_LARGE"
  | "READ_FAILED"
  | "EXIT_CODE"
  | "BAD_OUTPUT"
  | "PROVIDER_FAILED";

/** The Tipster error code of each reason (ADR-003 §6). */
export const TRVL_REASON_CODES: Readonly<Record<TrvlReason, ErrorCode>> = Object.freeze({
  DISABLED: "AUTH_MISSING",
  LIVE_BLOCKED: "LIVE_CALL_BLOCKED",
  NOT_INSTALLED: "AUTH_MISSING",
  SPAWN_FAILED: "UPSTREAM_ERROR",
  TIMEOUT: "TIMEOUT",
  OUTPUT_TOO_LARGE: "SCHEMA_DRIFT",
  READ_FAILED: "UPSTREAM_ERROR",
  EXIT_CODE: "UPSTREAM_ERROR",
  BAD_OUTPUT: "SCHEMA_DRIFT",
  PROVIDER_FAILED: "UPSTREAM_ERROR",
});

/** The reasons of a run that started, so trvl may have called its providers. */
const STARTED: ReadonlySet<TrvlReason> = new Set(["TIMEOUT", "OUTPUT_TOO_LARGE", "READ_FAILED", "EXIT_CODE", "BAD_OUTPUT", "PROVIDER_FAILED"]);

/**
 * An error of a trvl search. The message holds the source id, the code and the reason only: no
 * argument, no path, no env value and no trvl output (SEC-2).
 */
export class TrvlError extends ClientError {
  readonly reason: TrvlReason;

  constructor(reason: TrvlReason, source: PriceSourceId) {
    super(TRVL_REASON_CODES[reason], source, { sent: STARTED.has(reason) });
    this.name = "TrvlError";
    this.reason = reason;
    this.message = `${source}: ${this.code} (${reason})`;
  }
}

/** What a trvl source needs to run trvl. Tests give their own runner. */
export interface TrvlDeps {
  readonly run: TrvlRunner;
  readonly timeoutMs: number;
}

/** The default dependencies: start the real binary, 30 s limit. */
export const DEFAULT_TRVL_DEPS: TrvlDeps = Object.freeze({ run: spawnTrvl, timeoutMs: TRVL_TIMEOUT_MS });

/**
 * Runs trvl once and returns its stdout as parsed JSON.
 *
 * @throws TrvlError for each reason of {@link TrvlReason} except `PROVIDER_FAILED`, which the
 *   source checks after the schema.
 */
export async function runTrvl(source: PriceSourceId, args: readonly string[], env: Env, deps: TrvlDeps): Promise<unknown> {
  if (!isTrvlEnabled(env)) {
    throw new TrvlError("DISABLED", source);
  }
  try {
    assertLiveAllowed(env);
  } catch {
    throw new TrvlError("LIVE_BLOCKED", source);
  }
  const outcome = await deps.run({ args, env: trvlEnv(env), timeoutMs: deps.timeoutMs, maxBytes: TRVL_MAX_BYTES });
  if (outcome.kind === "not_installed") {
    throw new TrvlError("NOT_INSTALLED", source);
  }
  if (outcome.kind === "spawn_failed") {
    throw new TrvlError("SPAWN_FAILED", source);
  }
  if (outcome.kind === "timeout") {
    throw new TrvlError("TIMEOUT", source);
  }
  if (outcome.kind === "too_large") {
    throw new TrvlError("OUTPUT_TOO_LARGE", source);
  }
  if (outcome.kind === "read_failed") {
    throw new TrvlError("READ_FAILED", source);
  }
  if (outcome.code !== 0) {
    throw new TrvlError("EXIT_CODE", source);
  }
  try {
    return JSON.parse(outcome.stdout) as unknown;
  } catch {
    throw new TrvlError("BAD_OUTPUT", source);
  }
}

/** The only host of a trvl offer link (ADR-003 §8 rule 5). */
export const GOOGLE_HOST = "www.google.com";

/** The origin of every rebuilt trvl offer link. */
export const GOOGLE_ORIGIN = "https://www.google.com";

/**
 * True when `url` is a valid https `Url` on {@link GOOGLE_HOST}, with no port and no user info,
 * and its path matches `path`. Tipster never uses the URL itself: it rebuilds the link from its
 * own query values (M2-CEO-9 H1, M2-CEO-10).
 */
export function isGoogleLink(url: string | undefined, path: RegExp): boolean {
  if (url === undefined || !urlSchema.safeParse(url).success) {
    return false;
  }
  const { host, pathname } = new URL(url);
  return host === GOOGLE_HOST && path.test(pathname);
}

/** The text flags of `flags` (ADR-003 §8 rule 2). */
export function textFlagsOf(flags: SanitizeFlags): TextFlag[] {
  const pairs: readonly (readonly [boolean, TextFlag])[] = [
    [flags.looks_like_instruction, "INSTRUCTION_LIKE"],
    [flags.had_url, "URL"],
    [flags.had_markup, "MARKUP"],
    [flags.had_hidden_chars, "HIDDEN_CHARS"],
    [flags.truncated, "TRUNCATED"],
    [flags.empty_after_clean, "EMPTY"],
  ];
  return pairs.filter(([set]) => set).map(([, flag]) => flag);
}

/** trvl costs no Firecrawl credits and no SerpApi searches. */
export const NO_COST: Cost = Object.freeze({ firecrawl_credits: 0, serpapi_searches: 0 });

/** The offers and the dropped rows of one trvl result. */
export interface Mapped<O> {
  readonly offers: O[];
  readonly skipped: number;
  /** True when trvl said that the search has no results. */
  readonly empty: boolean;
}

/**
 * Maps the rows of one trvl result and checks each offer against the contract (ADR-003 §3). A row
 * that `mapRow` drops, an offer that fails the contract, and a repeated offer id each add 1 to
 * `skipped`.
 */
export function collect<O extends Offer>(rows: readonly unknown[], mapRow: (raw: unknown) => Offer | undefined): Mapped<O> {
  const offers: O[] = [];
  let skipped = 0;
  for (const raw of rows) {
    // A row that the mapping dropped is checked as null, so it fails too.
    const checked = offerSchema.safeParse(mapRow(raw) ?? null);
    if (!checked.success || offers.some((kept) => kept.offer_id === checked.data.offer_id)) {
      skipped += 1;
    } else {
      offers.push(checked.data as O);
    }
  }
  return { offers, skipped, empty: rows.length === 0 };
}

/** Builds the result of one or more trvl searches. `NO_RESULTS` when one search was empty. */
export function resultOf<O extends SourceResult["offers"][number]>(mapped: readonly Mapped<O>[], errors: SourceError[]): SourceResult {
  const warnings: SourceWarning[] = mapped.some((part) => part.empty) ? ["NO_RESULTS"] : [];
  return {
    offers: mapped.flatMap((part) => part.offers),
    skipped: mapped.reduce((sum, part) => sum + part.skipped, 0),
    warnings,
    cost: NO_COST,
    cache_hit: false,
    partial: errors.length > 0,
    errors,
    budget_warnings: [],
  };
}

/** The result of a query that trvl cannot serve: no run, 0 cost, a partial `NOT_FOUND` (M2-CEO-10). */
export function cannotServe(source: PriceSourceId): SourceResult {
  return resultOf([], [{ code: "NOT_FOUND", source, retryable: false }]);
}
