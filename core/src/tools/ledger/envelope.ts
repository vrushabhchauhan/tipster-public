import type { CallToolResult } from "@modelcontextprotocol/server";
import {
  type Envelope,
  type EnvelopeError,
  type LedgerErrorCode,
  envelopeError,
  fail,
  isContractError,
  ok,
  partial,
} from "../../contracts/index.js";
import { errnoOf, toStoreError } from "../../ledger/store/index.js";

/** The `source` of every ledger error, and the one entry of `sources_ok` or `sources_failed` (ADR-002 §8). */
export const LEDGER_SOURCE = "ledger";

/**
 * The fixed text of the `INVALID_INPUT` that replaces an unexpected throw (M1-CEO-12). It holds
 * no part of the thrown error, so no trip content, path, stack or environment value can leak.
 */
export const UNEXPECTED_ERROR = "The request could not be completed. Check the input and try again.";

/** Builds one ledger error. */
export function ledgerError(code: LedgerErrorCode, message: string, retryable = false): EnvelopeError {
  return envelopeError(code, message, { source: LEDGER_SOURCE, retryable });
}

/** A ledger success. `restoredFrom` is the backup number when the store restored the trip. */
export function success<T>(data: T, restoredFrom: number | null, now: Date): Envelope<T> {
  if (restoredFrom === null) {
    return ok(data, { now, sources_ok: [LEDGER_SOURCE] });
  }
  return restoredPartial(data, restoredFrom, now);
}

/**
 * A success after a restore from backup: `partial: true` with one `LEDGER_CORRUPT` error
 * (ADR-002 §6 and §8). The message names the backup number only.
 */
export function restoredPartial<T>(data: T, restoredFrom: number, now: Date): Envelope<T> {
  const message = `The trip file was corrupt. Tipster restored backup ${String(restoredFrom)}. The newest changes can be missing.`;
  return partial(data, [ledgerError("LEDGER_CORRUPT", message)], { now, sources_ok: [LEDGER_SOURCE] });
}

/** A ledger failure with one error. Nothing was saved. */
export function failure(code: LedgerErrorCode, message: string, now: Date, retryable = false): Envelope<never> {
  return fail(ledgerError(code, message, retryable), { now, sources_failed: [LEDGER_SOURCE] });
}

/**
 * Turns any thrown value into a failure envelope (M1-CEO-12, SEC-2):
 *
 * - A `ContractError` keeps its code, fixed message and retryable flag. The store, the ids and
 *   the operations throw only fixed messages.
 * - A file system error (it has an errno `code`) becomes `STORAGE_ERROR` with the errno code only.
 * - Anything else becomes `INVALID_INPUT` with {@link UNEXPECTED_ERROR}. The thrown message and
 *   stack are never used.
 */
export function failureFromError(error: unknown, now: Date): Envelope<never> {
  return fail(errorFrom(error), { now, sources_failed: [LEDGER_SOURCE] });
}

/** The one envelope error for any thrown value, by the rules of {@link failureFromError}. */
export function errorFrom(error: unknown): EnvelopeError {
  const known = isContractError(error) ? error : errnoOf(error) === undefined ? null : toStoreError(error);
  if (known === null) {
    return ledgerError("INVALID_INPUT", UNEXPECTED_ERROR);
  }
  return envelopeError(known.code, known.message, { source: LEDGER_SOURCE, retryable: known.retryable });
}

/** A success with problems: the data is usable, and `errors` says what failed. */
export function partialWith<T>(data: T, error: EnvelopeError, now: Date): Envelope<T> {
  return partial(data, [error], { now, sources_ok: [LEDGER_SOURCE] });
}

/**
 * Wraps an envelope as an MCP tool result: the JSON text and the same object as
 * `structuredContent` (ADR-002 §7). A failure also sets `isError`.
 */
export function toolResult(envelope: Envelope<unknown>): CallToolResult {
  const structured = envelope as unknown as Record<string, unknown>;
  return {
    content: [{ type: "text", text: JSON.stringify(envelope) }],
    structuredContent: structured,
    ...(envelope.ok ? {} : { isError: true }),
  };
}
