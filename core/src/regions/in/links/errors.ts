/**
 * Typed errors of the train and bus link builders (TIP-206). The message holds Tipster text and
 * the caller's own input only, never provider text (ADR-003 §8 rule 6).
 */

/** Why a route link could not be built. */
export type RouteLinkErrorCode =
  | "UNKNOWN_CITY"
  | "SAME_PLACE"
  | "NO_STATION"
  | "INVALID_STATION"
  | "INVALID_CITY_NAME"
  | "INVALID_BUS_CITY"
  | "INVALID_DATE"
  | "INVALID_MODE"
  | "INVALID_LINK"
  | "HOST_NOT_ALLOWED";

/** A route link input or output that breaks a rule. Tools map it to `INVALID_INPUT`. */
export class RouteLinkError extends Error {
  readonly code: RouteLinkErrorCode;

  constructor(code: RouteLinkErrorCode, message: string) {
    super(message);
    this.name = "RouteLinkError";
    this.code = code;
  }
}
