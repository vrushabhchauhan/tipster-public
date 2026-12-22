// API keys come from the environment only (TIP-202, SEC-2).
//
// An empty or blank value means "not configured". A key goes only into the request header
// or the documented query parameter. It never goes into a log, an error, a cache key or a
// usage record.
import type { Env } from "../../env.js";
import { ClientError, type Backend } from "./errors.js";

/** The environment variable that holds the key of each backend. */
export const KEY_ENV = {
  firecrawl: "FIRECRAWL_API_KEY",
  serpapi: "SERPAPI_API_KEY",
  google_places: "GOOGLE_PLACES_API_KEY",
} as const satisfies Record<Backend, string>;

/** Printable ASCII without spaces. Any other character could break a header or a URL. */
const KEY_CHARACTERS = /^[\x21-\x7e]+$/;

/** The trimmed key of `backend`, or undefined when the variable is missing, empty or blank. */
export function readKey(env: Env, backend: Backend): string | undefined {
  const value = env[KEY_ENV[backend]]?.trim();
  return value === undefined || value === "" ? undefined : value;
}

/** True when `backend` has a key (ADR-003 §2 `configured(env)`). */
export function isConfigured(env: Env, backend: Backend): boolean {
  return readKey(env, backend) !== undefined;
}

/**
 * The key of `backend`, ready to send.
 *
 * @throws ClientError `AUTH_MISSING` when no key is set, or `AUTH_FAILED` when the key has a
 *   character that cannot go into a header or a URL. Neither error leaves the process.
 */
export function requireKey(env: Env, backend: Backend, source: string): string {
  const key = readKey(env, backend);
  if (key === undefined) {
    throw new ClientError("AUTH_MISSING", source, { sent: false });
  }
  if (!KEY_CHARACTERS.test(key)) {
    throw new ClientError("AUTH_FAILED", source, { sent: false });
  }
  return key;
}
