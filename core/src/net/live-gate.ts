// The one place that decides whether tipster-core may make a live network call.
//
// Every provider adapter must call assertLiveAllowed(env) before it sends a request,
// and must send the request with undici (eslint blocks the global `fetch` in src/).
// At run time it imports only settings.ts, which has no imports, so it is safe to load anywhere.
import type { Env } from "../env.js";
import { isLivePricesOn } from "../settings.js";

/** Error code for a network call that the gate or a test guard stopped (ADR-002 §8). */
export const LIVE_CALL_BLOCKED = "LIVE_CALL_BLOCKED";

const DEFAULT_MESSAGE =
  `${LIVE_CALL_BLOCKED}: live network calls are off. They need the Live prices setting ` +
  '(TIPSTER_LIVE_PRICES=true) or TIPSTER_ALLOW_LIVE=1, a NODE_ENV other than "test", and fixture mode off.';

/**
 * A network call was stopped before it left the process.
 * The message never holds a URL query, a header or an env value (SEC-2).
 */
export class LiveCallBlockedError extends Error {
  readonly code = LIVE_CALL_BLOCKED;

  constructor(message: string = DEFAULT_MESSAGE) {
    super(message);
    this.name = "LiveCallBlockedError";
  }
}

/** Fixture mode: adapters replay recorded fixtures and never call a provider. On only when TIPSTER_FIXTURE_MODE is exactly "1". */
export function isFixtureMode(env: Env): boolean {
  return env.TIPSTER_FIXTURE_MODE === "1";
}

/**
 * True when one of the two live switches is on: TIPSTER_LIVE_PRICES is exactly "true" (the
 * Live prices plugin setting, TIP-220) or TIPSTER_ALLOW_LIVE is exactly "1" (the developer switch).
 */
export function isLiveSwitchOn(env: Env): boolean {
  return env.TIPSTER_ALLOW_LIVE === "1" || isLivePricesOn(env);
}

/**
 * True only when all three are true: a live switch is on (isLiveSwitchOn), NODE_ENV is not
 * "test", and fixture mode is off. NODE_ENV "test" and fixture mode block live calls even when
 * a switch is on.
 */
export function isLiveAllowed(env: Env): boolean {
  return isLiveSwitchOn(env) && env.NODE_ENV !== "test" && !isFixtureMode(env);
}

export type NetworkMode = "fixture" | "live" | "blocked";

/** fixture: replay fixtures. live: live calls allowed. blocked: no fixtures and no live calls. */
export function networkMode(env: Env): NetworkMode {
  if (isFixtureMode(env)) {
    return "fixture";
  }
  return isLiveAllowed(env) ? "live" : "blocked";
}

let guardCheck: (() => void) | undefined;

/**
 * guard.ts registers a check here when it installs the network guard. The check puts
 * the guard back if other code replaced the global dispatcher. Pass undefined to remove it.
 */
export function registerGuardCheck(check: (() => void) | undefined): void {
  guardCheck = check;
}

/**
 * Throws LiveCallBlockedError unless isLiveAllowed(env).
 * When the gate is closed, it first runs the registered guard check, so a removed
 * network guard is put back before the caller can try another way.
 */
export function assertLiveAllowed(env: Env): void {
  if (!isLiveAllowed(env)) {
    guardCheck?.();
    throw new LiveCallBlockedError();
  }
}

/**
 * True when `error`, or an error in its `cause` chain, has code LIVE_CALL_BLOCKED.
 * fetch() wraps a dispatcher error in `TypeError("fetch failed", { cause })`.
 */
export function isLiveCallBlocked(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current instanceof Error && !seen.has(current)) {
    if ((current as { code?: unknown }).code === LIVE_CALL_BLOCKED) {
      return true;
    }
    seen.add(current);
    current = current.cause;
  }
  return false;
}
