// Errors of the HTTP clients (TIP-202, ADR-003 §6).
import { ContractError, isContractError, type ErrorCode } from "../../contracts/errors.js";

/** The three backends that have an HTTP client. */
export type Backend = "firecrawl" | "serpapi" | "google_places";

/** The codes that a caller can try again with the same input (ADR-003 §6 error table). */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(["RATE_LIMITED", "UPSTREAM_ERROR", "TIMEOUT"]);

/** Options of a {@link ClientError}. */
export interface ClientErrorOptions {
  /** The HTTP status of the last response, when there was one. */
  readonly httpStatus?: number;
  /** True when the request may have left the process. The budget guard charges only sent calls. */
  readonly sent: boolean;
  /** HTTP attempts that may have left the process. Defaults to 1 when `sent`, else 0. */
  readonly attempts?: number;
}

/**
 * An error from an HTTP client.
 *
 * The message holds only the source id, the code and an HTTP status (ADR-003 §6). It never
 * holds a key, a URL, a header, provider text or trip content (SEC-2).
 */
export class ClientError extends ContractError {
  /** The source id, for example `firecrawl:booking-com` or `serpapi:google_flights`. */
  readonly source: string;
  /** The HTTP status of the last response, or null when no response came. */
  readonly httpStatus: number | null;
  /** True when the request may have left the process. */
  readonly sent: boolean;
  /** HTTP attempts that may have left the process. The budget guard charges each one. */
  readonly attempts: number;

  constructor(code: ErrorCode, source: string, options: ClientErrorOptions) {
    const status = options.httpStatus === undefined ? "" : ` (HTTP ${String(options.httpStatus)})`;
    super(code, `${source}: ${code}${status}`, RETRYABLE.has(code));
    this.name = "ClientError";
    this.source = source;
    this.httpStatus = options.httpStatus ?? null;
    this.sent = options.sent;
    this.attempts = options.attempts ?? (options.sent ? 1 : 0);
  }
}

/** Returns true when `value` is a {@link ClientError}. */
export function isClientError(value: unknown): value is ClientError {
  return value instanceof ClientError;
}

/** The Tipster error code of any thrown value. A value without a code counts as `UPSTREAM_ERROR`. */
export function errorCodeOf(error: unknown): ErrorCode {
  return isContractError(error) ? error.code : "UPSTREAM_ERROR";
}

/**
 * The code for a non-2xx HTTP status that every backend shares (ADR-003 §6).
 * A client can refine it with facts from the response body.
 */
export function codeForStatus(status: number): ErrorCode {
  if (status === 401 || status === 403) {
    return "AUTH_FAILED";
  }
  if (status === 402) {
    return "BUDGET_EXCEEDED";
  }
  if (status === 408) {
    return "TIMEOUT";
  }
  if (status === 429) {
    return "RATE_LIMITED";
  }
  return "UPSTREAM_ERROR";
}

/** Returns true when `value` is a plain JSON object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
