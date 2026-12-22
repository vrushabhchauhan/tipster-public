// The server's process-wide network guard (src/net/guard.ts).
import {
  Agent,
  fetch as undiciFetch,
  getGlobalDispatcher,
  request,
  setGlobalDispatcher,
  type Dispatcher,
} from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BlockingDispatcher, ensureNetworkGuard, installNetworkGuard, isNetworkGuard } from "../src/net/guard.js";
import {
  LIVE_CALL_BLOCKED,
  LiveCallBlockedError,
  assertLiveAllowed,
  isLiveCallBlocked,
  registerGuardCheck,
} from "../src/net/live-gate.js";

// TEST-NET-1 (RFC 5737). If the guard failed, the call would only time out.
const UNROUTABLE = "http://192.0.2.1:8080/probe";

let previous: Dispatcher;

beforeEach(() => {
  previous = getGlobalDispatcher();
});

afterEach(() => {
  // Put the test guard (test/support/net.ts) back for the next test.
  setGlobalDispatcher(previous);
});

describe("installNetworkGuard", () => {
  it.each([[{}], [{ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "test" }], [{ TIPSTER_FIXTURE_MODE: "1" }]])(
    "installs BlockingDispatcher when the gate is closed (%j)",
    (env) => {
      expect(installNetworkGuard(env)).toBe(true);
      expect(getGlobalDispatcher()).toBeInstanceOf(BlockingDispatcher);
    },
  );

  it("leaves the global dispatcher alone when the gate is open", () => {
    expect(installNetworkGuard({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" })).toBe(false);
    expect(getGlobalDispatcher()).toBe(previous);
  });
});

describe("guard re-check in assertLiveAllowed", () => {
  afterEach(() => {
    registerGuardCheck(undefined);
  });

  it("puts the guard back when other code replaced the global dispatcher, and still throws", () => {
    installNetworkGuard({});
    setGlobalDispatcher(new Agent());
    expect(() => {
      assertLiveAllowed({});
    }).toThrow(LiveCallBlockedError);
    expect(getGlobalDispatcher()).toBeInstanceOf(BlockingDispatcher);
  });

  it("keeps an installed guard (the server guard or the test guard)", () => {
    expect(isNetworkGuard(getGlobalDispatcher())).toBe(true);
    expect(ensureNetworkGuard()).toBe(false);
    expect(getGlobalDispatcher()).toBe(previous);
    installNetworkGuard({});
    const installed = getGlobalDispatcher();
    expect(ensureNetworkGuard()).toBe(false);
    expect(getGlobalDispatcher()).toBe(installed);
  });

  it("does not register a check when the gate is open", () => {
    const live = { TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" };
    installNetworkGuard({});
    installNetworkGuard(live);
    setGlobalDispatcher(new Agent());
    expect(() => {
      assertLiveAllowed(live);
    }).not.toThrow();
    expect(() => {
      assertLiveAllowed({});
    }).toThrow(LiveCallBlockedError);
    expect(getGlobalDispatcher()).toBeInstanceOf(Agent);
  });

  it("is not a guard: null, a plain object or a plain Agent", () => {
    expect(isNetworkGuard(null)).toBe(false);
    expect(isNetworkGuard({})).toBe(false);
    expect(isNetworkGuard(new Agent())).toBe(false);
  });
});

describe("BlockingDispatcher", () => {
  beforeEach(() => {
    installNetworkGuard({});
  });

  it("fails undici request() with LiveCallBlockedError", async () => {
    await expect(request(UNROUTABLE, { signal: AbortSignal.timeout(2000) })).rejects.toBeInstanceOf(
      LiveCallBlockedError,
    );
  });

  it("fails undici fetch and Node's global fetch with LIVE_CALL_BLOCKED", async () => {
    for (const fetchCopy of [undiciFetch, globalThis.fetch]) {
      const error: unknown = await fetchCopy(UNROUTABLE, { signal: AbortSignal.timeout(2000) }).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(isLiveCallBlocked(error)).toBe(true);
      expect((error as Error).cause).toMatchObject({ code: LIVE_CALL_BLOCKED });
    }
  });

  it("closes and destroys without error", async () => {
    const dispatcher = new BlockingDispatcher();
    await expect(dispatcher.close()).resolves.toBeUndefined();
    await expect(dispatcher.destroy()).resolves.toBeUndefined();
  });
});
