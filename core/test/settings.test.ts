import { describe, expect, it } from "vitest";
import {
  DEFAULT_SETTINGS,
  MAX_CREDIT_CAP,
  SETTING_VARS,
  isLivePricesOn,
  isTrvlEnabled,
  readSettings,
  type SettingName,
  type SettingWarningCode,
} from "../src/settings.js";

const BOOLEANS = ["live_prices", "trvl_enabled"] as const;
const CAPS = ["plan_credit_cap", "trend_run_credit_cap", "firecrawl_monthly_credit_cap"] as const;

/** The settings and warnings when only `name` is set to `raw`. */
function readOne(name: SettingName, raw: string | undefined) {
  const { settings, warnings } = readSettings({ [SETTING_VARS[name]]: raw });
  return { value: settings[name], warnings };
}

describe("setting names", () => {
  it("map each userConfig option to one env value", () => {
    expect(SETTING_VARS).toEqual({
      live_prices: "TIPSTER_LIVE_PRICES",
      trvl_enabled: "TIPSTER_TRVL_ENABLED",
      plan_credit_cap: "TIPSTER_PLAN_CREDIT_CAP",
      trend_run_credit_cap: "TIPSTER_TREND_RUN_CREDIT_CAP",
      firecrawl_monthly_credit_cap: "TIPSTER_FIRECRAWL_MONTHLY_CAP",
      google_daily_cap: "TIPSTER_GOOGLE_DAILY_CAP",
    });
  });

  it("have safe defaults: live calls and trvl off, caps from plan §4.6 and M2-CEO-13", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      live_prices: false,
      trvl_enabled: false,
      plan_credit_cap: 350,
      trend_run_credit_cap: 300,
      firecrawl_monthly_credit_cap: 500,
      google_daily_cap: 30,
    });
    expect(MAX_CREDIT_CAP).toBe(100_000);
  });

  it("use the defaults with no warning for an empty env", () => {
    expect(readSettings({})).toEqual({ settings: DEFAULT_SETTINGS, warnings: [] });
  });
});

describe.each(BOOLEANS)("true or false setting %s", (name) => {
  it.each([[undefined], [""], ["   "], ["\t\n"]])("uses false with no warning when the value is %j (unset)", (raw) => {
    expect(readOne(name, raw)).toEqual({ value: false, warnings: [] });
  });

  it('is true only for "true" and false for "false"', () => {
    expect(readOne(name, "true")).toEqual({ value: true, warnings: [] });
    expect(readOne(name, "false")).toEqual({ value: false, warnings: [] });
  });

  it.each([[`\${user_config.${name}}`], ["${user_config.other}"], ["x${y}"]])("uses false with SETTING_NOT_SUBSTITUTED for %j", (raw) => {
    expect(readOne(name, raw)).toEqual({ value: false, warnings: [{ setting: name, code: "SETTING_NOT_SUBSTITUTED" }] });
  });

  it.each([["1"], ["0"], ["TRUE"], ["True"], ["yes"], ["on"], [" true"], ["true "], ["CANARY-VALUE-7f3a"]])(
    "uses false with SETTING_NOT_BOOLEAN for %j",
    (raw) => {
      const result = readOne(name, raw);
      expect(result).toEqual({ value: false, warnings: [{ setting: name, code: "SETTING_NOT_BOOLEAN" }] });
      expect(JSON.stringify(result)).not.toContain("CANARY");
    },
  );
});

describe.each(CAPS)("credit cap %s", (name) => {
  const fallback = DEFAULT_SETTINGS[name];

  it.each([[undefined], [""], ["  "]])("uses the default with no warning when the value is %j (unset)", (raw) => {
    expect(readOne(name, raw)).toEqual({ value: fallback, warnings: [] });
  });

  it.each([
    ["0", 0],
    ["1", 1],
    ["5", 5],
    ["350", 350],
    ["100000", MAX_CREDIT_CAP],
  ])("takes the good value %j", (raw, value) => {
    expect(readOne(name, raw)).toEqual({ value, warnings: [] });
  });

  const cases: [string, SettingWarningCode][] = [
    [`\${user_config.${name}}`, "SETTING_NOT_SUBSTITUTED"],
    ["-1", "SETTING_OUT_OF_RANGE"],
    ["-0", "SETTING_OUT_OF_RANGE"],
    ["-500", "SETTING_OUT_OF_RANGE"],
    ["100001", "SETTING_OUT_OF_RANGE"],
    ["99999999999999999999999", "SETTING_OUT_OF_RANGE"],
    ["12.5", "SETTING_NOT_WHOLE_NUMBER"],
    ["350.0", "SETTING_NOT_WHOLE_NUMBER"],
    ["1e3", "SETTING_NOT_WHOLE_NUMBER"],
    ["0x10", "SETTING_NOT_WHOLE_NUMBER"],
    ["0350", "SETTING_NOT_WHOLE_NUMBER"],
    ["+5", "SETTING_NOT_WHOLE_NUMBER"],
    [" 5", "SETTING_NOT_WHOLE_NUMBER"],
    ["5 ", "SETTING_NOT_WHOLE_NUMBER"],
    ["1,000", "SETTING_NOT_WHOLE_NUMBER"],
    ["Infinity", "SETTING_NOT_WHOLE_NUMBER"],
    ["NaN", "SETTING_NOT_WHOLE_NUMBER"],
    ["true", "SETTING_NOT_WHOLE_NUMBER"],
    ["CANARY-CAP-7f3a", "SETTING_NOT_WHOLE_NUMBER"],
  ];
  it.each(cases)("uses a cap of 0 for %j with %s, and never holds the value (M2-CEO-14)", (raw, code) => {
    const result = readOne(name, raw);
    expect(result).toEqual({ value: 0, warnings: [{ setting: name, code }] });
    expect(JSON.stringify(result)).not.toContain(raw);
  });
});

describe("google_daily_cap (TIP-319)", () => {
  it.each([[undefined], [""], ["  "]])("uses the default 30 with no warning when the value is %j (unset)", (raw) => {
    expect(readOne("google_daily_cap", raw)).toEqual({ value: 30, warnings: [] });
  });

  it.each([
    ["1", 1],
    ["15", 15],
    ["30", 30],
    ["100000", MAX_CREDIT_CAP],
  ])("takes the good value %j", (raw, value) => {
    expect(readOne("google_daily_cap", raw)).toEqual({ value, warnings: [] });
  });

  // A bad value uses the default 30 (not 0), and `health` shows settings_fallback (spec item 1).
  it.each<[string, SettingWarningCode]>([
    ["${user_config.google_daily_cap}", "SETTING_NOT_SUBSTITUTED"],
    ["0", "SETTING_OUT_OF_RANGE"],
    ["-1", "SETTING_OUT_OF_RANGE"],
    ["100001", "SETTING_OUT_OF_RANGE"],
    ["12.5", "SETTING_NOT_WHOLE_NUMBER"],
    ["thirty", "SETTING_NOT_WHOLE_NUMBER"],
    ["030", "SETTING_NOT_WHOLE_NUMBER"],
  ])("uses the default 30 for %j with %s", (raw, code) => {
    expect(readOne("google_daily_cap", raw)).toEqual({ value: 30, warnings: [{ setting: "google_daily_cap", code }] });
  });

  it("never holds a bad value in its result", () => {
    expect(JSON.stringify(readOne("google_daily_cap", "CANARY-CAP-7f3a"))).not.toContain("CANARY");
  });
});

describe("readSettings", () => {
  it("reads every setting at once, and lists one warning per bad value in a fixed order", () => {
    const result = readSettings({
      TIPSTER_LIVE_PRICES: "true",
      TIPSTER_TRVL_ENABLED: "maybe",
      TIPSTER_PLAN_CREDIT_CAP: "40",
      TIPSTER_TREND_RUN_CREDIT_CAP: "-3",
      TIPSTER_FIRECRAWL_MONTHLY_CAP: "${user_config.firecrawl_monthly_credit_cap}",
    });
    expect(result).toEqual({
      settings: { live_prices: true, trvl_enabled: false, plan_credit_cap: 40, trend_run_credit_cap: 0, firecrawl_monthly_credit_cap: 0, google_daily_cap: 30 },
      warnings: [
        { setting: "trvl_enabled", code: "SETTING_NOT_BOOLEAN" },
        { setting: "trend_run_credit_cap", code: "SETTING_OUT_OF_RANGE" },
        { setting: "firecrawl_monthly_credit_cap", code: "SETTING_NOT_SUBSTITUTED" },
      ],
    });
  });

  it("ignores other env values, the developer switch included", () => {
    expect(readSettings({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production", PLAN_CREDIT_CAP: "1" })).toEqual({ settings: DEFAULT_SETTINGS, warnings: [] });
  });
});

describe("isLivePricesOn and isTrvlEnabled", () => {
  it('are true only for "true"', () => {
    expect(isLivePricesOn({ TIPSTER_LIVE_PRICES: "true" })).toBe(true);
    expect(isTrvlEnabled({ TIPSTER_TRVL_ENABLED: "true" })).toBe(true);
    for (const raw of [undefined, "", "false", "1", "TRUE", "${user_config.live_prices}"]) {
      expect(isLivePricesOn({ TIPSTER_LIVE_PRICES: raw })).toBe(false);
      expect(isTrvlEnabled({ TIPSTER_TRVL_ENABLED: raw })).toBe(false);
    }
  });

  it("read only their own env value", () => {
    expect(isLivePricesOn({ TIPSTER_TRVL_ENABLED: "true", TIPSTER_ALLOW_LIVE: "1" })).toBe(false);
    expect(isTrvlEnabled({ TIPSTER_LIVE_PRICES: "true" })).toBe(false);
  });
});
