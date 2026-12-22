import { describe, expect, it } from "vitest";
import { KEY_VARS, healthResult, healthResultSchema } from "../src/tools/health.js";
import { isFixtureMode, isLiveAllowed } from "../src/net/live-gate.js";
import { DEFAULT_SETTINGS } from "../src/settings.js";
import { VERSION } from "../src/version.js";

type Flag = keyof typeof KEY_VARS;
const FLAGS = Object.keys(KEY_VARS) as Flag[];

describe("health keys_present", () => {
  it("reads the three documented env var names", () => {
    expect(KEY_VARS).toEqual({
      firecrawl: "FIRECRAWL_API_KEY",
      google_places: "GOOGLE_PLACES_API_KEY",
      serpapi: "SERPAPI_API_KEY",
    });
  });

  it.each(FLAGS)("%s is false when its env var is unset", (flag) => {
    const result = healthResult({});
    expect(result.data.keys_present[flag]).toBe(false);
  });

  it.each(FLAGS)("%s is false when its env var is an empty string", (flag) => {
    const result = healthResult({ [KEY_VARS[flag]]: "" });
    expect(result.data.keys_present[flag]).toBe(false);
  });

  it.each(FLAGS)("%s is false when its env var holds only white space", (flag) => {
    const result = healthResult({ [KEY_VARS[flag]]: "  \t" });
    expect(result.data.keys_present[flag]).toBe(false);
  });

  it.each(FLAGS)('%s is true when its env var is "test"', (flag) => {
    const result = healthResult({ [KEY_VARS[flag]]: "test" });
    expect(result.data.keys_present[flag]).toBe(true);
  });

  it("sets each flag from its own env var only", () => {
    const result = healthResult({ GOOGLE_PLACES_API_KEY: "test", SERPAPI_API_KEY: "" });
    expect(result.data.keys_present).toEqual({
      firecrawl: false,
      google_places: true,
      serpapi: false,
    });
  });
});

describe("health result", () => {
  it("matches the output schema", () => {
    const result = healthResult({ FIRECRAWL_API_KEY: "test" });
    expect(healthResultSchema.parse(result)).toEqual(result);
    expect(result.ok).toBe(true);
    expect(result.data.version).toBe(VERSION);
  });

  it("never contains a key value", () => {
    const canary = "CANARY-KEY-7f3a";
    const result = healthResult({
      FIRECRAWL_API_KEY: canary,
      GOOGLE_PLACES_API_KEY: canary,
      SERPAPI_API_KEY: canary,
    });
    expect(JSON.stringify(result)).not.toContain(canary);
    expect(result.data.keys_present).toEqual({
      firecrawl: true,
      google_places: true,
      serpapi: true,
    });
  });

  it("sets data_dir_set when TIPSTER_DATA_DIR has a value, and never returns the path (SEC-2)", () => {
    const path = "C:/Users/CANARY-USER-7f3a/.claude/plugins/data/tipster-tipster";
    const result = healthResult({ TIPSTER_DATA_DIR: path });
    expect(result.data.data_dir_set).toBe(true);
    expect(JSON.stringify(result)).not.toContain("CANARY-USER-7f3a");
    expect(result.data).not.toHaveProperty("data_dir");
  });

  it.each([[undefined], [""], ["  \t"]])("sets data_dir_set false when TIPSTER_DATA_DIR is %j", (value) => {
    const result = healthResult({ TIPSTER_DATA_DIR: value });
    expect(result.data.data_dir_set).toBe(false);
  });

  it('sets fixture_mode only when TIPSTER_FIXTURE_MODE is "1"', () => {
    expect(healthResult({}).data.fixture_mode).toBe(false);
    expect(healthResult({ TIPSTER_FIXTURE_MODE: "" }).data.fixture_mode).toBe(false);
    expect(healthResult({ TIPSTER_FIXTURE_MODE: "0" }).data.fixture_mode).toBe(false);
    expect(healthResult({ TIPSTER_FIXTURE_MODE: "1" }).data.fixture_mode).toBe(true);
  });

  it.each([undefined, "", "0", "1", " 1", "true", "yes"])(
    "uses the one fixture-mode definition in net/live-gate.ts (TIPSTER_FIXTURE_MODE=%j)",
    (value) => {
      const env = { TIPSTER_FIXTURE_MODE: value };
      expect(healthResult(env).data.fixture_mode).toBe(isFixtureMode(env));
    },
  );

  it("does not change fixture_mode when live calls are allowed", () => {
    expect(healthResult({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" }).data.fixture_mode).toBe(false);
  });
});

// TIP-220: the Live prices setting and the settings check. Both fields are true or false only (SEC-2).
describe("health live_prices and settings_fallback", () => {
  it("are false for an empty env", () => {
    expect(healthResult({}).data).toMatchObject({ live_prices: false, settings_fallback: false });
  });

  it('sets live_prices only when TIPSTER_LIVE_PRICES is "true"', () => {
    expect(healthResult({ TIPSTER_LIVE_PRICES: "true" }).data).toMatchObject({ live_prices: true, settings_fallback: false });
    expect(healthResult({ TIPSTER_LIVE_PRICES: "false" }).data).toMatchObject({ live_prices: false, settings_fallback: false });
    expect(healthResult({ TIPSTER_LIVE_PRICES: "" }).data).toMatchObject({ live_prices: false, settings_fallback: false });
  });

  it("does not set live_prices for the developer switch", () => {
    expect(healthResult({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" }).data.live_prices).toBe(false);
  });

  // M2-CEO-14: live_calls reports the gate, not the setting. A shell can export TIPSTER_ALLOW_LIVE
  // or NODE_ENV, and Claude Code passes them to the server (TIP-220 probe).
  it("sets live_calls for a shell TIPSTER_ALLOW_LIVE=1 with live_prices unset", () => {
    expect(healthResult({ TIPSTER_ALLOW_LIVE: "1" }).data).toMatchObject({ live_prices: false, live_calls: true });
  });

  it.each([
    [{}, false, false],
    [{ TIPSTER_LIVE_PRICES: "true" }, true, true],
    [{ TIPSTER_LIVE_PRICES: "true", NODE_ENV: "test" }, true, false],
    [{ TIPSTER_LIVE_PRICES: "true", TIPSTER_FIXTURE_MODE: "1" }, true, false],
    [{ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "test" }, false, false],
    [{ TIPSTER_LIVE_PRICES: "false", TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" }, false, true],
  ])("reports live_calls as isLiveAllowed for %j", (env, livePrices, liveCalls) => {
    expect(healthResult(env).data).toMatchObject({ live_prices: livePrices, live_calls: liveCalls });
    expect(healthResult(env).data.live_calls).toBe(isLiveAllowed(env));
  });

  it.each([
    ["TIPSTER_LIVE_PRICES", "${user_config.live_prices}"],
    ["TIPSTER_LIVE_PRICES", "yes"],
    ["TIPSTER_TRVL_ENABLED", "1"],
    ["TIPSTER_PLAN_CREDIT_CAP", "-5"],
    ["TIPSTER_TREND_RUN_CREDIT_CAP", "12.5"],
    ["TIPSTER_FIRECRAWL_MONTHLY_CAP", "100001"],
    ["TIPSTER_GOOGLE_DAILY_CAP", "0"],
    ["TIPSTER_GOOGLE_DAILY_CAP", "many"],
  ])("sets settings_fallback when %s is %j", (name, value) => {
    expect(healthResult({ [name]: value }).data).toMatchObject({ live_prices: false, settings_fallback: true });
  });

  it("returns no setting value and no warning text (SEC-2)", () => {
    const canary = "CANARY-SETTING-7f3a";
    const result = healthResult({
      TIPSTER_LIVE_PRICES: canary,
      TIPSTER_TRVL_ENABLED: canary,
      TIPSTER_PLAN_CREDIT_CAP: canary,
      TIPSTER_TREND_RUN_CREDIT_CAP: canary,
      TIPSTER_FIRECRAWL_MONTHLY_CAP: canary,
      TIPSTER_GOOGLE_DAILY_CAP: canary,
    });
    expect(result.data).toMatchObject({ live_prices: false, settings_fallback: true });
    expect(JSON.stringify(result)).not.toContain(canary);
    expect(JSON.stringify(result)).not.toContain("SETTING_");
    expect(Object.keys(result.data).sort()).toEqual(["data_dir_set", "fixture_mode", "keys_present", "live_calls", "live_prices", "settings", "settings_fallback", "version"]);
  });

  // TIP-319 item 7: settings.google_daily_cap is a number only. A bad value shows the default 30 and settings_fallback.
  it("shows settings.google_daily_cap as a number: the default, the user value, or the default after a bad value", () => {
    expect(healthResult({}).data.settings).toEqual({ google_daily_cap: 30 });
    expect(healthResult({ TIPSTER_GOOGLE_DAILY_CAP: "15" }).data).toMatchObject({ settings: { google_daily_cap: 15 }, settings_fallback: false });
    expect(healthResult({ TIPSTER_GOOGLE_DAILY_CAP: "abc" }).data).toMatchObject({ settings: { google_daily_cap: 30 }, settings_fallback: true });
    expect(healthResult({ TIPSTER_GOOGLE_DAILY_CAP: "0" }).data).toMatchObject({ settings: { google_daily_cap: 30 }, settings_fallback: true });
    expect(healthResult({ GOOGLE_PLACES_API_KEY: "CANARY-KEY-7f3a" }).data.settings).toEqual({ google_daily_cap: 30 });
  });

  it("uses the settings that it is given", () => {
    const given = { settings: { ...DEFAULT_SETTINGS, live_prices: true }, warnings: [{ setting: "plan_credit_cap", code: "SETTING_OUT_OF_RANGE" }] } as const;
    expect(healthResult({}, given).data).toMatchObject({ live_prices: true, settings_fallback: true });
  });
});
