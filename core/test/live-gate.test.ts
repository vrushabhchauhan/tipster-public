import { describe, expect, it } from "vitest";
import {
  LIVE_CALL_BLOCKED,
  LiveCallBlockedError,
  assertLiveAllowed,
  isFixtureMode,
  isLiveAllowed,
  isLiveCallBlocked,
  isLiveSwitchOn,
  networkMode,
} from "../src/net/live-gate.js";

const LIVE = { TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" };

describe("isLiveAllowed", () => {
  it("is true only when TIPSTER_ALLOW_LIVE is 1, NODE_ENV is not test and fixture mode is off", () => {
    expect(isLiveAllowed(LIVE)).toBe(true);
    expect(isLiveAllowed({ TIPSTER_ALLOW_LIVE: "1" })).toBe(true);
  });

  it.each([
    [{}],
    [{ TIPSTER_ALLOW_LIVE: "" }],
    [{ TIPSTER_ALLOW_LIVE: "0" }],
    [{ TIPSTER_ALLOW_LIVE: "true" }],
    [{ TIPSTER_ALLOW_LIVE: " 1" }],
    [{ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "test" }],
    [{ TIPSTER_ALLOW_LIVE: "1", TIPSTER_FIXTURE_MODE: "1" }],
    [{ NODE_ENV: "production" }],
  ])("is false for %j", (env) => {
    expect(isLiveAllowed(env)).toBe(false);
  });

  it("is false in this test process, whatever the caller's shell sets", () => {
    expect(process.env.NODE_ENV).toBe("test");
    expect(isLiveAllowed(process.env)).toBe(false);
  });
});

// TIP-220: the gate matrix. Two live switches (the Live prices setting and the developer switch)
// times NODE_ENV "test" times fixture mode. Live calls need a switch, a NODE_ENV other than
// "test", and fixture mode off.
describe("live gate matrix (TIP-220)", () => {
  const SWITCHES = [
    ["no switch", {}, false],
    ["Live prices on", { TIPSTER_LIVE_PRICES: "true" }, true],
    ["Live prices off", { TIPSTER_LIVE_PRICES: "false" }, false],
    ["Live prices unsubstituted", { TIPSTER_LIVE_PRICES: "${user_config.live_prices}" }, false],
    ["Live prices bad value", { TIPSTER_LIVE_PRICES: "1" }, false],
    ["developer switch", { TIPSTER_ALLOW_LIVE: "1" }, true],
    ["both switches", { TIPSTER_LIVE_PRICES: "true", TIPSTER_ALLOW_LIVE: "1" }, true],
    ["Live prices off, developer switch on", { TIPSTER_LIVE_PRICES: "false", TIPSTER_ALLOW_LIVE: "1" }, true],
  ] as const;
  const NODE_ENVS = [
    ["NODE_ENV unset", {}, true],
    ["NODE_ENV production", { NODE_ENV: "production" }, true],
    ["NODE_ENV test", { NODE_ENV: "test" }, false],
  ] as const;
  const FIXTURES = [
    ["fixture mode off", {}, true],
    ["fixture mode on", { TIPSTER_FIXTURE_MODE: "1" }, false],
  ] as const;
  const rows = SWITCHES.flatMap(([switchName, switchEnv, switchOn]) =>
    NODE_ENVS.flatMap(([nodeName, nodeEnv, nodeOk]) =>
      FIXTURES.map(
        ([fixtureName, fixtureEnv, fixtureOk]) =>
          [`${switchName}, ${nodeName}, ${fixtureName}`, { ...switchEnv, ...nodeEnv, ...fixtureEnv }, switchOn, switchOn && nodeOk && fixtureOk, !fixtureOk] as const,
      ),
    ),
  );

  it("has 48 rows", () => {
    expect(rows).toHaveLength(48);
  });

  it.each(rows)("%s", (_name, env, switchOn, live, fixture) => {
    expect(isLiveSwitchOn(env)).toBe(switchOn);
    expect(isLiveAllowed(env)).toBe(live);
    expect(networkMode(env)).toBe(fixture ? "fixture" : live ? "live" : "blocked");
    if (live) {
      expect(() => {
        assertLiveAllowed(env);
      }).not.toThrow();
    } else {
      expect(() => {
        assertLiveAllowed(env);
      }).toThrow(LiveCallBlockedError);
    }
  });

  it("names both switches in the blocked message, with no env value", () => {
    expect(new LiveCallBlockedError().message).toBe(
      'LIVE_CALL_BLOCKED: live network calls are off. They need the Live prices setting (TIPSTER_LIVE_PRICES=true) or TIPSTER_ALLOW_LIVE=1, a NODE_ENV other than "test", and fixture mode off.',
    );
  });
});

describe("isFixtureMode", () => {
  it('is true only when TIPSTER_FIXTURE_MODE is exactly "1"', () => {
    expect(isFixtureMode({ TIPSTER_FIXTURE_MODE: "1" })).toBe(true);
    for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
      expect(isFixtureMode({ TIPSTER_FIXTURE_MODE: value })).toBe(false);
    }
  });
});

describe("networkMode", () => {
  it("is fixture when fixture mode is on, even when live calls are requested", () => {
    expect(networkMode({ ...LIVE, TIPSTER_FIXTURE_MODE: "1" })).toBe("fixture");
  });

  it("is live when the gate is open", () => {
    expect(networkMode(LIVE)).toBe("live");
  });

  it("is blocked when neither fixture mode nor the gate is on", () => {
    expect(networkMode({})).toBe("blocked");
    expect(networkMode({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "test" })).toBe("blocked");
  });
});

describe("assertLiveAllowed", () => {
  it("returns when the gate is open", () => {
    expect(() => {
      assertLiveAllowed(LIVE);
    }).not.toThrow();
  });

  it("throws LiveCallBlockedError with code LIVE_CALL_BLOCKED when the gate is closed", () => {
    let caught: unknown;
    try {
      assertLiveAllowed({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "test" });
    } catch (error: unknown) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LiveCallBlockedError);
    expect(caught).toMatchObject({ code: LIVE_CALL_BLOCKED, name: "LiveCallBlockedError" });
    expect((caught as Error).message.startsWith(LIVE_CALL_BLOCKED)).toBe(true);
  });

  it("never puts an env value in the error (SEC-2)", () => {
    const canary = "CANARY-KEY-7f3a";
    try {
      assertLiveAllowed({ TIPSTER_ALLOW_LIVE: canary, FIRECRAWL_API_KEY: canary });
    } catch (error: unknown) {
      expect(JSON.stringify(error)).not.toContain(canary);
      expect((error as Error).message).not.toContain(canary);
    }
    expect.assertions(2);
  });
});

describe("isLiveCallBlocked", () => {
  it("finds the code on the error or anywhere in its cause chain", () => {
    const blocked = new LiveCallBlockedError();
    expect(isLiveCallBlocked(blocked)).toBe(true);
    expect(isLiveCallBlocked(new TypeError("fetch failed", { cause: blocked }))).toBe(true);
    const deep = new Error("a", { cause: new Error("b", { cause: blocked }) });
    expect(isLiveCallBlocked(deep)).toBe(true);
  });

  it("is false for other errors and non-errors", () => {
    expect(isLiveCallBlocked(new Error("x"))).toBe(false);
    expect(isLiveCallBlocked(new TypeError("fetch failed", { cause: new Error("ECONNREFUSED") }))).toBe(false);
    expect(isLiveCallBlocked("LIVE_CALL_BLOCKED")).toBe(false);
    expect(isLiveCallBlocked(undefined)).toBe(false);
  });

  it("stops on a cause cycle", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    Object.defineProperty(a, "cause", { value: b });
    expect(isLiveCallBlocked(a)).toBe(false);
  });
});
