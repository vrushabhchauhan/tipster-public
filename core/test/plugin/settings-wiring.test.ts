// TIP-220: the plugin settings reach the server. plugin/.claude-plugin/plugin.json declares each
// userConfig option, and plugin/.mcp.json maps it to the env value that src/settings.ts reads.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, MAX_CREDIT_CAP, SETTING_VARS, type SettingName } from "../../src/settings.js";

const PLUGIN = fileURLToPath(new URL("../../../plugin/", import.meta.url));

interface Option {
  type: string;
  title: string;
  description: string;
  default?: unknown;
  min?: number;
  max?: number;
  sensitive?: boolean;
}

const manifest = JSON.parse(readFileSync(`${PLUGIN}.claude-plugin/plugin.json`, "utf8")) as { userConfig: Record<string, Option> };
const mcp = JSON.parse(readFileSync(`${PLUGIN}.mcp.json`, "utf8")) as { mcpServers: Record<string, { env: Record<string, string> }> };
const env = mcp.mcpServers["tipster-core"]?.env ?? {};
const NAMES = Object.keys(SETTING_VARS) as SettingName[];

describe("settings wiring", () => {
  it.each(NAMES)("maps the userConfig option %s to its env value", (name) => {
    expect(env[SETTING_VARS[name]]).toBe(`\${user_config.${name}}`);
  });

  it.each(NAMES)("declares %s with the server's default, and not as sensitive", (name) => {
    const option = manifest.userConfig[name];
    const fallback = DEFAULT_SETTINGS[name];
    expect(option).toBeDefined();
    expect(option?.type).toBe(typeof fallback);
    expect(option?.default).toBe(fallback);
    expect(option?.sensitive).toBeUndefined();
    if (typeof fallback === "number") {
      // The Google daily cap (TIP-319) has a minimum of 1: a cap of 0 would stop every Google call.
      expect(option).toMatchObject({ min: name === "google_daily_cap" ? 1 : 0, max: MAX_CREDIT_CAP });
    }
  });

  it("declares the Google daily cap with the number of the user's own Google Cloud, per quota class, and the reset in Pacific time", () => {
    expect(manifest.userConfig.google_daily_cap).toMatchObject({ type: "number", title: "Google daily request cap", default: 30, min: 1, max: MAX_CREDIT_CAP });
    const text = manifest.userConfig.google_daily_cap?.description ?? "";
    for (const word of ["Google Cloud", "Text Search", "Place Details", "Pacific", "80%", "30", "only its own calls"]) {
      expect(text).toContain(word);
    }
  });

  it("declares Live prices off by default, with a description that names the spend", () => {
    expect(manifest.userConfig.live_prices).toMatchObject({ type: "boolean", title: "Live prices", default: false });
    const text = manifest.userConfig.live_prices?.description ?? "";
    for (const word of ["Firecrawl", "SerpApi", "Google Places", "your own keys", "credits", "searches", "caps", "250"]) {
      expect(text).toContain(word);
    }
  });

  it("never sets a developer or test switch in the plugin env", () => {
    for (const name of ["TIPSTER_ALLOW_LIVE", "TIPSTER_FIXTURE_MODE", "NODE_ENV"]) {
      expect(env).not.toHaveProperty(name);
    }
  });

  it("references only declared userConfig options", () => {
    for (const value of Object.values(env)) {
      const match = /^\$\{user_config\.([A-Za-z0-9_]+)\}$/.exec(value);
      if (match?.[1] !== undefined) {
        expect(manifest.userConfig).toHaveProperty(match[1]);
      }
    }
  });
});
