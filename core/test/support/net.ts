// Test network guard. test/support/setup-net.ts installs it before every test file.
//
// It is an undici MockAgent with net connect disabled, set as the global dispatcher.
// A request that no interceptor matches fails with LiveCallBlockedError (code
// LIVE_CALL_BLOCKED). undici's own request() rejects with that error. fetch(), both
// undici's and Node's global one, rejects with TypeError("fetch failed") whose
// `cause` is that error. Use isLiveCallBlocked() to check either form.
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";
import { LiveCallBlockedError } from "../../src/net/live-gate.js";
import { NETWORK_GUARD } from "../../src/net/guard.js";

const MOCK_NOT_MATCHED = "UND_MOCK_ERR_MOCK_NOT_MATCHED";

function isMockNotMatched(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === MOCK_NOT_MATCHED;
}

/**
 * The message names the method and host only. Userinfo, a path or a query string
 * can hold a key or personal data (SEC-2).
 */
function blockedError(options: Dispatcher.DispatchOptions): LiveCallBlockedError {
  let host = "an unknown host";
  try {
    host = new URL(String(options.origin)).host;
  } catch {
    // Keep the generic text. Never print a value that does not parse as a URL.
  }
  return new LiveCallBlockedError(
    `LIVE_CALL_BLOCKED: no fixture or interceptor matches a ${options.method} request to ${host}, and tests never call the network.`,
  );
}

/** A MockAgent that reports every unmatched request as LIVE_CALL_BLOCKED. */
export class GuardMockAgent extends MockAgent {
  // Counts as a network guard for ensureNetworkGuard(), so the server check keeps it.
  readonly [NETWORK_GUARD] = true;

  constructor() {
    super();
    this.disableNetConnect();
  }

  override dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    const translate = (error: Error): Error => (isMockNotMatched(error) ? blockedError(options) : error);
    const guarded = new Proxy(handler, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property, target);
        if (typeof value !== "function") {
          return value;
        }
        if (property === "onResponseError") {
          return (controller: Dispatcher.DispatchController, error: Error) => {
            target.onResponseError?.(controller, translate(error));
          };
        }
        return (value as (...args: unknown[]) => unknown).bind(target);
      },
    });
    try {
      return super.dispatch(options, guarded);
    } catch (error: unknown) {
      throw error instanceof Error ? translate(error) : error;
    }
  }

  /** Never allow a real connection, whatever a test asks for. */
  override enableNetConnect(): void {
    throw new Error("The test network guard does not allow live connections.");
  }
}

/** Installs a new GuardMockAgent as the global dispatcher and returns it. */
export function installTestNetGuard(): GuardMockAgent {
  const agent = new GuardMockAgent();
  setGlobalDispatcher(agent);
  return agent;
}

/** The GuardMockAgent of this test file. Add interceptors to it to replay responses. */
export function testNetGuard(): GuardMockAgent {
  const dispatcher = getGlobalDispatcher();
  if (!(dispatcher instanceof GuardMockAgent)) {
    throw new Error("The test network guard is not the global dispatcher. Check vitest setupFiles.");
  }
  return dispatcher;
}
