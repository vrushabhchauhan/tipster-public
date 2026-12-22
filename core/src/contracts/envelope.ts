import { z } from "zod";
import { type ErrorCode, errorCodeSchema } from "./errors.js";
import { timestampSchema, toTimestamp } from "./formats.js";

/** Schema for one error in an envelope (ADR-002 §8). */
export const envelopeErrorSchema = z.strictObject({
  code: errorCodeSchema,
  source: z.string().min(1),
  message: z.string().min(1),
  retryable: z.boolean(),
});

/**
 * One error in an envelope. `source` names the part that failed, for example `"ledger"`.
 * `message` holds no trip content, no path and no environment value (ADR-002 §8, SEC-2).
 */
export type EnvelopeError = z.infer<typeof envelopeErrorSchema>;

/** A warning code in `meta.warnings`: capital letters, digits and `_`, at most 64 characters. */
export const warningCodeSchema = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);

/** Schema for the envelope `meta` block (ADR-002 §8). */
export const metaSchema = z.strictObject({
  fetched_at: timestampSchema,
  credits_used: z.number().int().min(0),
  cache_hit: z.boolean(),
  sources_ok: z.array(z.string().min(1)),
  sources_failed: z.array(z.string().min(1)),
  /**
   * Price sources that the fallback chain skipped with no request, because they have no key,
   * while a later source answered (M2-CEO-17). Not errors. Present only when not empty.
   */
  sources_skipped: z.array(z.strictObject({ source: z.string().min(1), code: errorCodeSchema })).optional(),
  /**
   * SerpApi searches that the call sent (M2-CEO-18). Only `price_search` sets it, also on a
   * failure, so a failed search still reports what it spent.
   */
  serpapi_searches: z.number().int().min(0).optional(),
  /**
   * Warning codes of the call, for example `COST_MAY_BE_INCOMPLETE` or `SERPAPI_MONTHLY_WARN`
   * (M2-CEO-18). Codes only, never free text. Only `price_search` sets it, also on a failure.
   */
  warnings: z.array(warningCodeSchema).optional(),
});

/** The envelope `meta` block. `fetched_at` is the response time in UTC. */
export type Meta = z.infer<typeof metaSchema>;

/** A full success: `ok: true`, `partial: false`, no errors. */
export interface OkEnvelope<T> {
  ok: true;
  partial: false;
  data: T;
  errors: EnvelopeError[];
  meta: Meta;
}

/**
 * A success with a problem, for example a trip restored from a backup with `LEDGER_CORRUPT`
 * (ADR-002 §8). `ok: true`, `partial: true`, at least one error.
 */
export interface PartialEnvelope<T> {
  ok: true;
  partial: true;
  data: T;
  errors: EnvelopeError[];
  meta: Meta;
}

/** A failure: `ok: false`, `partial: false`, `data: null`, at least one error. Nothing was saved. */
export interface FailEnvelope {
  ok: false;
  partial: false;
  data: null;
  errors: EnvelopeError[];
  meta: Meta;
}

/**
 * The envelope that every tool returns (M1-CEO-1), narrowed by the ADR-002 §8 rules:
 * a full success has no errors, a partial success and a failure have at least one, and a
 * failure has `data: null`.
 */
export type Envelope<T> = OkEnvelope<T> | PartialEnvelope<T> | FailEnvelope;

/**
 * Builds the envelope schema for one data schema. The parsed value is an {@link Envelope}.
 *
 * @param data - The schema of `data` on success.
 */
export function envelopeSchema<T extends z.ZodType>(data: T) {
  return z.union([
    z.strictObject({
      ok: z.literal(true),
      partial: z.literal(false),
      data,
      errors: z.array(envelopeErrorSchema).max(0),
      meta: metaSchema,
    }),
    z.strictObject({
      ok: z.literal(true),
      partial: z.literal(true),
      data,
      errors: z.array(envelopeErrorSchema).min(1),
      meta: metaSchema,
    }),
    z.strictObject({
      ok: z.literal(false),
      partial: z.literal(false),
      data: z.null(),
      errors: z.array(envelopeErrorSchema).min(1),
      meta: metaSchema,
    }),
  ]);
}

/** Options for the `meta` block. Every field has a default. */
export interface MetaOptions {
  /** Response time. Defaults to now. */
  now?: Date;
  /** Credits spent. Defaults to 0. */
  credits_used?: number;
  /** True when the data came from a cache. Defaults to false. */
  cache_hit?: boolean;
  /** Sources that answered, for example `["ledger"]`. Defaults to `[]`. */
  sources_ok?: readonly string[];
  /** Sources that failed, for example `["ledger"]`. Defaults to `[]`. */
  sources_failed?: readonly string[];
  /** Sources skipped with no request (M2-CEO-17). Left out of the meta block when undefined. */
  sources_skipped?: readonly { readonly source: string; readonly code: ErrorCode }[];
  /** SerpApi searches sent (M2-CEO-18). Left out of the meta block when undefined. */
  serpapi_searches?: number;
  /** Warning codes (M2-CEO-18). Left out of the meta block when undefined. */
  warnings?: readonly string[];
}

function buildMeta(options: MetaOptions = {}): Meta {
  return {
    fetched_at: toTimestamp(options.now ?? new Date()),
    credits_used: options.credits_used ?? 0,
    cache_hit: options.cache_hit ?? false,
    sources_ok: [...(options.sources_ok ?? [])],
    sources_failed: [...(options.sources_failed ?? [])],
    ...(options.sources_skipped === undefined ? {} : { sources_skipped: options.sources_skipped.map((entry) => ({ ...entry })) }),
    ...(options.serpapi_searches === undefined ? {} : { serpapi_searches: options.serpapi_searches }),
    ...(options.warnings === undefined ? {} : { warnings: [...options.warnings] }),
  };
}

/** Options for {@link envelopeError}. */
export interface EnvelopeErrorOptions {
  /** The part that failed, for example `"ledger"`. */
  source: string;
  /** True when a retry can succeed. Defaults to false. */
  retryable?: boolean;
}

/**
 * Builds one envelope error.
 *
 * @param code - The error code.
 * @param message - Fixed text with no trip content, no path and no environment value.
 * @param options - The source and the retryable flag.
 */
export function envelopeError(code: ErrorCode, message: string, options: EnvelopeErrorOptions): EnvelopeError {
  return { code, source: options.source, message, retryable: options.retryable ?? false };
}

function isErrorList(
  value: EnvelopeError | readonly [EnvelopeError, ...EnvelopeError[]],
): value is readonly [EnvelopeError, ...EnvelopeError[]] {
  return Array.isArray(value);
}

/** Builds a full success envelope around `data`. */
export function ok<T>(data: T, meta?: MetaOptions): OkEnvelope<T> {
  return { ok: true, partial: false, data, errors: [], meta: buildMeta(meta) };
}

/**
 * Builds a partial success envelope: the data is usable, and `errors` says what went wrong.
 *
 * @param data - The usable data.
 * @param errors - At least one error.
 * @param meta - Meta options.
 */
export function partial<T>(
  data: T,
  errors: readonly [EnvelopeError, ...EnvelopeError[]],
  meta?: MetaOptions,
): PartialEnvelope<T> {
  return { ok: true, partial: true, data, errors: [...errors], meta: buildMeta(meta) };
}

/**
 * Builds a failure envelope with `data: null`.
 *
 * @param errors - One error, or a list of at least one error.
 * @param meta - Meta options.
 */
export function fail(
  errors: EnvelopeError | readonly [EnvelopeError, ...EnvelopeError[]],
  meta?: MetaOptions,
): FailEnvelope {
  const list = isErrorList(errors) ? [...errors] : [errors];
  return { ok: false, partial: false, data: null, errors: list, meta: buildMeta(meta) };
}
