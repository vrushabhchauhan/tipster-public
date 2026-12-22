import { z } from "zod";

/**
 * Every error code a Tipster tool can return: the `ErrorCode` list of ADR-002 §8, with
 * `STORAGE_ERROR` added by ruling L1-8 (docs/decisions.md).
 */
export const ERROR_CODES = [
  "AUTH_MISSING",
  "AUTH_FAILED",
  "BUDGET_EXCEEDED",
  "RATE_LIMITED",
  "UPSTREAM_ERROR",
  "TIMEOUT",
  "STORAGE_ERROR",
  "NOT_FOUND",
  "INVALID_INPUT",
  "SCHEMA_DRIFT",
  "LIVE_CALL_BLOCKED",
  "ILLEGAL_TRANSITION",
  "LEDGER_CORRUPT",
] as const;

/** Schema for one {@link ErrorCode}. */
export const errorCodeSchema = z.enum(ERROR_CODES);

/** One error code from the ADR-002 §8 list. */
export type ErrorCode = z.infer<typeof errorCodeSchema>;

/**
 * The only codes a ledger tool returns (ADR-002 §8). A ledger tool that returns any other
 * code, for example `LIVE_CALL_BLOCKED`, has a bug.
 */
export const LEDGER_ERROR_CODES = [
  "INVALID_INPUT",
  "NOT_FOUND",
  "ILLEGAL_TRANSITION",
  "LEDGER_CORRUPT",
  "STORAGE_ERROR",
] as const satisfies readonly ErrorCode[];

/** One of the {@link LEDGER_ERROR_CODES}. */
export type LedgerErrorCode = (typeof LEDGER_ERROR_CODES)[number];

/**
 * An error with a Tipster error code. A tool turns it into one envelope error.
 *
 * The message must hold no trip content, no file path and no environment value
 * (ADR-002 §8, SEC-2). It can hold ids, field names, statuses and errno codes.
 */
export class ContractError extends Error {
  /** The Tipster error code. */
  readonly code: ErrorCode;
  /** True when the same call can succeed if the caller tries again. */
  readonly retryable: boolean;

  /**
   * @param code - The Tipster error code.
   * @param message - A fixed message with no trip content and no environment value.
   * @param retryable - True when a retry can succeed. Defaults to false.
   */
  constructor(code: ErrorCode, message: string, retryable = false) {
    super(message);
    this.name = "ContractError";
    this.code = code;
    this.retryable = retryable;
  }
}

/** Returns true when `value` is a {@link ContractError}. */
export function isContractError(value: unknown): value is ContractError {
  return value instanceof ContractError;
}
