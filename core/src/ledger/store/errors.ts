import { ContractError } from "../../contracts/errors.js";

/** errno codes that a retry can clear, for example a file that an antivirus holds (ADR-002 §8). */
export const RETRYABLE_ERRNO: ReadonlySet<string> = new Set(["EBUSY", "EPERM", "EACCES"]);

/** An errno code is short and upper case. Anything else is reported as `EUNKNOWN`. */
const ERRNO_PATTERN = /^E[A-Z0-9]{1,20}$/;

/** The detail of a `STORAGE_ERROR` after a second stale version on save (ADR-002 §6). */
export const CONCURRENT_CHANGE = "concurrent change";

/** The detail of a `STORAGE_ERROR` when another process holds the trip lock for too long (TIP-320). */
export const TRIP_BUSY = "trip is busy";

/** Returns the `code` of a Node file system error, or `undefined`. */
export function errnoOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const { code } = error;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

/** Returns the errno code of `error` when it looks like one, else `EUNKNOWN`. Safe to show (SEC-2). */
export function safeErrno(error: unknown): string {
  const code = errnoOf(error);
  return code !== undefined && ERRNO_PATTERN.test(code) ? code : "EUNKNOWN";
}

/**
 * Turns any error into a {@link ContractError}. A `ContractError` passes through unchanged.
 * Any other error becomes `STORAGE_ERROR` (L1-8). The message holds the errno code only,
 * never a path, a file name or trip content (ADR-002 §8, SEC-2).
 */
export function toStoreError(error: unknown): ContractError {
  if (error instanceof ContractError) {
    return error;
  }
  const safe = safeErrno(error);
  return new ContractError("STORAGE_ERROR", `A trip file operation failed (${safe}).`, RETRYABLE_ERRNO.has(safe));
}

/** The `STORAGE_ERROR` for a second stale version on save. It is retryable (ADR-002 §6). */
export function concurrentChangeError(): ContractError {
  return new ContractError(
    "STORAGE_ERROR",
    `The trip changed in another session (${CONCURRENT_CHANGE}). Nothing was saved. Try again.`,
    true,
  );
}

/**
 * The `STORAGE_ERROR` when another session holds the trip lock for too long (ADR-002 §6, TIP-320).
 * It is retryable. The text holds no path, no trip content and no process id (SEC-2).
 */
export function tripBusyError(): ContractError {
  return new ContractError(
    "STORAGE_ERROR",
    `The trip is in use by another session (${TRIP_BUSY}). Nothing was saved. Try again.`,
    true,
  );
}
