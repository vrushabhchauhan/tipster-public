// Firecrawl Alexandria client (TIP-202, ADR-003 §6 and C8).
//
// Endpoint and auth from Firecrawl's public docs (docs/notes/tip-202.md):
//   POST https://api.firecrawl.dev/v2/scrape
//   Authorization: Bearer <FIRECRAWL_API_KEY>
//   body {"alexandria": {"provider", "capability", "options"}}
// The raw HTTP response wraps the SDK result in `data`, and the SDK result holds an
// `alexandria` array with one result per call. Each result holds `data` and, per the
// provider page, `creditsCost`. The error fields of one result are (unverified).
import { z } from "zod";
import { ClientError, codeForStatus, isRecord } from "./errors.js";
import { send, type HttpDeps, type HttpResponse } from "./http.js";
import { isConfigured, requireKey } from "./keys.js";
import type { Env } from "../../env.js";
import type { ErrorCode } from "../../contracts/errors.js";

/** The Alexandria HTTP endpoint (C8). */
export const FIRECRAWL_ENDPOINT = "https://api.firecrawl.dev/v2/scrape";

/** A catalog provider id, for example `booking-com`. */
export const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** A catalog capability, for example `hotels/search` or `flights/search_flights`. */
export const CAPABILITY_PATTERN = /^[a-z0-9_-]{1,64}(?:\/[a-z0-9_-]{1,64}){0,3}$/;

/** One Alexandria call in the catalog shape `{provider, capability, options}`. */
export interface AlexandriaCall {
  readonly provider: string;
  readonly capability: string;
  readonly options: Readonly<Record<string, unknown>>;
}

/** The result of one call. `data` is not checked here: each adapter checks it with its own schema. */
export interface AlexandriaResult {
  readonly data: unknown;
  /** Credits that the response states, or null when it states none. */
  readonly creditsCost: number | null;
  readonly attempts: number;
}

const resultSchema = z.looseObject({
  success: z.boolean().optional(),
  data: z.unknown().optional(),
  creditsCost: z.number().nonnegative().optional(),
  code: z.string().optional(),
  error: z.unknown().optional(),
});

const responseSchema = z.looseObject({
  success: z.boolean(),
  data: z.looseObject({ alexandria: z.array(resultSchema).min(1) }),
});

/** Firecrawl's code when an org admin must accept a provider's data terms (Alexandria docs). */
const TERMS_REQUIRED = "THIRD_PARTY_DATA_TERMS_REQUIRED";

/** The provider's error code in a body or a result: `code`, or `error.code`. Upper case. */
function bodyCode(value: unknown): string {
  if (!isRecord(value)) {
    return "";
  }
  if (typeof value.code === "string") {
    return value.code.toUpperCase();
  }
  return isRecord(value.error) && typeof value.error.code === "string" ? value.error.code.toUpperCase() : "";
}

/** Maps the error of one Alexandria result (ADR-003 §6). The shapes are (unverified). */
function resultErrorCode(result: unknown): ErrorCode {
  const code = bodyCode(result);
  if (code === TERMS_REQUIRED) {
    return "AUTH_FAILED";
  }
  if (code.includes("NOT_FOUND")) {
    return "NOT_FOUND";
  }
  if (code.includes("CREDIT")) {
    return "BUDGET_EXCEEDED";
  }
  return "UPSTREAM_ERROR";
}

/** The longest `retry_after_seconds` that a retry waits for (M2-CEO-20 rule 8). */
export const RETRY_AFTER_MAX_SECONDS = 10;

/**
 * The wait before a retry (M2-CEO-20 rule 8). A Firecrawl error body with `retry_after_seconds`
 * from 0 to {@link RETRY_AFTER_MAX_SECONDS} waits that long. A longer wait stops the retries
 * (null). A body without the field, or with a value that is not a number of 0 or more, keeps
 * the planned wait. The recording saw a 429 with `retry_after_seconds` 15.
 */
export function firecrawlRetryWait(_status: number, body: unknown, planned: number): number | null {
  const seconds = isRecord(body) ? body.retry_after_seconds : undefined;
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    return planned;
  }
  return seconds > RETRY_AFTER_MAX_SECONDS ? null : Math.ceil(seconds * 1_000);
}

/** True when Firecrawl has a key. */
export function firecrawlConfigured(env: Env): boolean {
  return isConfigured(env, "firecrawl");
}

/**
 * Runs one Alexandria capability.
 *
 * @throws ClientError with a code from ADR-003 §6. `INVALID_INPUT` for a bad provider,
 *   capability or options value. `SCHEMA_DRIFT` when the wrapper fails its schema.
 */
export async function callAlexandria(call: AlexandriaCall, deps: HttpDeps): Promise<AlexandriaResult> {
  if (!PROVIDER_PATTERN.test(call.provider) || !CAPABILITY_PATTERN.test(call.capability)) {
    throw new ClientError("INVALID_INPUT", "firecrawl", { sent: false });
  }
  const source = `firecrawl:${call.provider}`;
  const key = requireKey(deps.env, "firecrawl", source);
  let body: string;
  try {
    body = JSON.stringify({ alexandria: { provider: call.provider, capability: call.capability, options: call.options } });
  } catch {
    throw new ClientError("INVALID_INPUT", source, { sent: false });
  }
  const response = await send(
    {
      source,
      method: "POST",
      url: new URL(FIRECRAWL_ENDPOINT),
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
      body,
      retryWait: firecrawlRetryWait,
    },
    deps,
  );
  return readAlexandriaResponse(source, response);
}

/**
 * Reads one Alexandria HTTP response: the status, the wrapper and the error of the result.
 * {@link callAlexandria} uses it, and fixture replay (TIP-204) uses it on a saved response, so
 * both paths map errors the same way.
 *
 * @throws ClientError with a code from ADR-003 §6. `SCHEMA_DRIFT` when the wrapper fails its schema.
 */
export function readAlexandriaResponse(source: string, response: HttpResponse): AlexandriaResult {
  const sent = { sent: true, httpStatus: response.status, attempts: response.attempts };
  if (response.status < 200 || response.status > 299) {
    const code = bodyCode(response.body) === TERMS_REQUIRED ? "AUTH_FAILED" : codeForStatus(response.status);
    throw new ClientError(code, source, sent);
  }
  const parsed = responseSchema.safeParse(response.body);
  if (!parsed.success) {
    throw new ClientError("SCHEMA_DRIFT", source, sent);
  }
  const [result] = parsed.data.data.alexandria as [z.infer<typeof resultSchema>];
  if (!parsed.data.success || result.success === false || result.error !== undefined) {
    throw new ClientError(resultErrorCode(result), source, sent);
  }
  return { data: result.data, creditsCost: result.creditsCost ?? null, attempts: response.attempts };
}
