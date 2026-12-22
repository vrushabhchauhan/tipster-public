// Plugin settings from userConfig (TIP-220, M2-CEO-12).
//
// plugin/.mcp.json maps each userConfig option to one env value. This module is the one
// place that reads and checks those values. createServer() reads them once at start, and
// the live gate reads the live prices value with the same rules.
//
// Rules for every value:
// - Unset, empty or white space only: the default, with no warning. Claude Code passes an
//   option with no value and no default as an empty string (TIP-002 check 4), and an option
//   with a default that the user did not set as that default (TIP-220 probe).
// - A good value: that value.
// - Any other value: one warning code, and the safe value. For a true or false setting the
//   safe value is false. For a credit cap it is 0, which refuses every call that costs
//   credits (M2-CEO-14). For the Google daily cap it is the default 30 (TIP-319): the cap is the
//   number in the user's own Google Cloud, so 0 would only stop every Google call. No warning,
//   error or output holds the raw value (SEC-2).
//
// This module has no imports at run time, so the live gate can load it.
import type { Env } from "./env.js";

/** The env value of each setting. plugin/.mcp.json sets each one from the userConfig option of the same name. */
export const SETTING_VARS = {
  live_prices: "TIPSTER_LIVE_PRICES",
  trvl_enabled: "TIPSTER_TRVL_ENABLED",
  plan_credit_cap: "TIPSTER_PLAN_CREDIT_CAP",
  trend_run_credit_cap: "TIPSTER_TREND_RUN_CREDIT_CAP",
  firecrawl_monthly_credit_cap: "TIPSTER_FIRECRAWL_MONTHLY_CAP",
  google_daily_cap: "TIPSTER_GOOGLE_DAILY_CAP",
} as const;

/** A setting name. It is also the userConfig option name. */
export type SettingName = keyof typeof SETTING_VARS;

/** The largest credit cap that a setting can hold. A larger value gives a cap of 0. */
export const MAX_CREDIT_CAP = 100_000;

/** The checked settings. */
export interface Settings {
  /** True lets the server make live provider calls (with the other gate rules, see net/live-gate.ts). */
  readonly live_prices: boolean;
  /** True turns on the trvl fallback sources (TIP-211). */
  readonly trvl_enabled: boolean;
  /** Firecrawl credits per plan_id, per server process. */
  readonly plan_credit_cap: number;
  /** Firecrawl credits of one trend run. */
  readonly trend_run_credit_cap: number;
  /** Firecrawl credits per UTC month (M2-CEO-13). */
  readonly firecrawl_monthly_credit_cap: number;
  /**
   * Google Places requests per Google day (America/Los_Angeles) for each quota class, `search` and
   * `details` (TIP-319). It is the number in the user's own Google Cloud quotas, from 1 to {@link MAX_CREDIT_CAP}.
   */
  readonly google_daily_cap: number;
}

/** The defaults for unset values. Live calls and trvl are off. The caps follow plan §4.6 and M2-CEO-13. */
export const DEFAULT_SETTINGS: Settings = {
  live_prices: false,
  trvl_enabled: false,
  plan_credit_cap: 350,
  trend_run_credit_cap: 300,
  firecrawl_monthly_credit_cap: 500,
  google_daily_cap: 30,
};

/**
 * Why a setting has a bad value. The setting then uses its safe value (false, or a cap of 0):
 * - `SETTING_NOT_SUBSTITUTED`: the value still holds `${...}` text, so Claude Code did not fill it in.
 * - `SETTING_NOT_BOOLEAN`: a true or false setting holds a value other than "true" or "false".
 * - `SETTING_NOT_WHOLE_NUMBER`: a cap is not a whole number in plain digits.
 * - `SETTING_OUT_OF_RANGE`: a cap is negative or more than {@link MAX_CREDIT_CAP}.
 */
export type SettingWarningCode = "SETTING_NOT_SUBSTITUTED" | "SETTING_NOT_BOOLEAN" | "SETTING_NOT_WHOLE_NUMBER" | "SETTING_OUT_OF_RANGE";

/** One setting that uses its safe value because of a bad value. It never holds the value. */
export interface SettingWarning {
  readonly setting: SettingName;
  readonly code: SettingWarningCode;
}

/** The settings and the warnings of the values that were bad. */
export interface SettingsResult {
  readonly settings: Settings;
  readonly warnings: readonly SettingWarning[];
}

type BooleanSetting = "live_prices" | "trvl_enabled";
type NumberSetting = Exclude<SettingName, BooleanSetting>;
type CreditCapSetting = Exclude<NumberSetting, "google_daily_cap">;

/** A parsed value, or the code of why the value is bad (null: unset, so the default applies). */
type Parsed<T> = { readonly value: T } | { readonly code: SettingWarningCode | null };

const UNSUBSTITUTED = /\$\{[^}]*\}/;
const WHOLE = /^(?:0|[1-9][0-9]*)$/;
const NEGATIVE = /^-[0-9]+$/;

/**
 * Checks of every value before its type rule: unset, empty or white space only gives the default
 * with no warning, and `${...}` text gives the default with `SETTING_NOT_SUBSTITUTED`.
 */
function parseValue<T>(raw: string | undefined, rule: (text: string) => Parsed<T>): Parsed<T> {
  if (raw === undefined || raw.trim() === "") {
    return { code: null };
  }
  return UNSUBSTITUTED.test(raw) ? { code: "SETTING_NOT_SUBSTITUTED" } : rule(raw);
}

/**
 * A true or false value. Only "true" and "false" count. Claude Code 2.1.318 gives a boolean
 * option as this text, and an unset option as its default (TIP-220 probe, docs/notes/tip-220.md).
 */
function booleanRule(text: string): Parsed<boolean> {
  if (text === "true" || text === "false") {
    return { value: text === "true" };
  }
  return { code: "SETTING_NOT_BOOLEAN" };
}

/** A rule for a whole number from `min` to {@link MAX_CREDIT_CAP}, in plain digits with no sign, point or space. */
function capRule(min: number): (text: string) => Parsed<number> {
  return (text) => {
    if (WHOLE.test(text)) {
      const value = Number(text);
      return value >= min && value <= MAX_CREDIT_CAP ? { value } : { code: "SETTING_OUT_OF_RANGE" };
    }
    return { code: NEGATIVE.test(text) ? "SETTING_OUT_OF_RANGE" : "SETTING_NOT_WHOLE_NUMBER" };
  };
}

/** The parsed value, the default for an unset value, or the safe value for a bad value (with a warning). */
function pick<T>(parsed: Parsed<T>, unset: T, bad: T, setting: SettingName, warnings: SettingWarning[]): T {
  if ("value" in parsed) {
    return parsed.value;
  }
  if (parsed.code === null) {
    return unset;
  }
  warnings.push({ setting, code: parsed.code });
  return bad;
}

/** Reads and checks every setting in `env`. It never throws. */
export function readSettings(env: Env): SettingsResult {
  const warnings: SettingWarning[] = [];
  const flag = (name: BooleanSetting): boolean => pick(parseValue(env[SETTING_VARS[name]], booleanRule), DEFAULT_SETTINGS[name], false, name, warnings);
  const cap = (name: CreditCapSetting): number => pick(parseValue(env[SETTING_VARS[name]], capRule(0)), DEFAULT_SETTINGS[name], 0, name, warnings);
  const google = DEFAULT_SETTINGS.google_daily_cap;
  const settings: Settings = {
    live_prices: flag("live_prices"),
    trvl_enabled: flag("trvl_enabled"),
    plan_credit_cap: cap("plan_credit_cap"),
    trend_run_credit_cap: cap("trend_run_credit_cap"),
    firecrawl_monthly_credit_cap: cap("firecrawl_monthly_credit_cap"),
    google_daily_cap: pick(parseValue(env[SETTING_VARS.google_daily_cap], capRule(1)), google, google, "google_daily_cap", warnings),
  };
  return { settings, warnings };
}

/** True only when the live prices setting is exactly "true". */
export function isLivePricesOn(env: Env): boolean {
  return readSettings(env).settings.live_prices;
}

/**
 * True only when the trvl setting is exactly "true". The trvl sources (TIP-211) use it in their
 * `configured()` check and before each run.
 */
export function isTrvlEnabled(env: Env): boolean {
  return readSettings(env).settings.trvl_enabled;
}
