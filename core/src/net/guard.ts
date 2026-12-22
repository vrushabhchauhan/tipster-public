// Process-wide network guard for the server.
//
// When the live gate is closed (live-gate.ts), startServer() installs BlockingDispatcher
// as undici's global dispatcher. Every request sent through undici then fails with
// LIVE_CALL_BLOCKED before a socket opens. undici 8 writes both global dispatcher
// symbols (`undici.globalDispatcher.2` and the legacy `.1`), so Node's own fetch uses
// this dispatcher too. That covers a bundled server that runs in a child process,
// where the test-only MockAgent (test/support/net.ts) does not apply.
import { Dispatcher, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import type { Env } from "../env.js";
import { LiveCallBlockedError, isLiveAllowed, registerGuardCheck } from "./live-gate.js";

/** Marks a dispatcher that blocks every live call: BlockingDispatcher, or the test guard. */
export const NETWORK_GUARD = Symbol.for("tipster.networkGuard");

/** True when `dispatcher` carries the NETWORK_GUARD mark. */
export function isNetworkGuard(dispatcher: unknown): boolean {
  return (
    typeof dispatcher === "object" &&
    dispatcher !== null &&
    (dispatcher as Record<symbol, unknown>)[NETWORK_GUARD] === true
  );
}

/** A dispatcher that fails every request with LiveCallBlockedError and never opens a socket. */
export class BlockingDispatcher extends Dispatcher {
  readonly [NETWORK_GUARD] = true;

  override dispatch(_options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const error = new LiveCallBlockedError();
    // The handler API has no controller before a request starts. undici's own
    // MockAgent passes null here too.
    handler.onResponseError?.(null as unknown as Dispatcher.DispatchController, error);
    return false;
  }

  override close(): Promise<void> {
    return Promise.resolve();
  }

  override destroy(): Promise<void> {
    return Promise.resolve();
  }
}

/**
 * Puts BlockingDispatcher back when the global dispatcher is not a network guard.
 * Returns true when it had to put the guard back.
 */
export function ensureNetworkGuard(): boolean {
  if (isNetworkGuard(getGlobalDispatcher())) {
    return false;
  }
  setGlobalDispatcher(new BlockingDispatcher());
  return true;
}

/**
 * Installs BlockingDispatcher as the global dispatcher unless isLiveAllowed(env), and
 * registers ensureNetworkGuard() with assertLiveAllowed(). Returns true when it installed the guard.
 */
export function installNetworkGuard(env: Env): boolean {
  if (isLiveAllowed(env)) {
    registerGuardCheck(undefined);
    return false;
  }
  setGlobalDispatcher(new BlockingDispatcher());
  registerGuardCheck(ensureNetworkGuard);
  return true;
}
