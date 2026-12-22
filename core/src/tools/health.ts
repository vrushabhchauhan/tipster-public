import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "../env.js";
import { isFixtureMode, isLiveAllowed } from "../net/live-gate.js";
import { readSettings, type SettingsResult } from "../settings.js";
import { VERSION } from "../version.js";

// Env var for each provider key. health reports only whether a key is set (SEC-2):
// it never returns, logs or echoes a key value.
export const KEY_VARS = {
  firecrawl: "FIRECRAWL_API_KEY",
  google_places: "GOOGLE_PLACES_API_KEY",
  serpapi: "SERPAPI_API_KEY",
} as const;

export const healthDataSchema = z.object({
  version: z.string(),
  keys_present: z.object({
    firecrawl: z.boolean(),
    google_places: z.boolean(),
    serpapi: z.boolean(),
  }),
  data_dir_set: z.boolean(),
  fixture_mode: z.boolean(),
  live_prices: z.boolean(),
  live_calls: z.boolean(),
  settings_fallback: z.boolean(),
  /** The checked values of the settings that health shows. A number only, never a key (TIP-319). */
  settings: z.object({ google_daily_cap: z.number() }),
});

export const healthResultSchema = z.object({
  ok: z.literal(true),
  data: healthDataSchema,
});

export type HealthResult = z.infer<typeof healthResultSchema>;

// Claude Code passes an unset userConfig key as an empty string (TIP-002 check 4).
// Unset, empty and white-space-only values all mean "not configured".
function isSet(value: string | undefined): boolean {
  return value !== undefined && value.trim() !== "";
}

/**
 * Builds the health result from `env` and the checked settings (TIP-220). By default it reads
 * the settings from `env`. Every env-derived field is a boolean. No env value is returned (SEC-2):
 * a key is a secret, and the data folder path holds the user's account name.
 *
 * - `live_prices`: the Live prices setting is on.
 * - `live_calls`: the live gate is open (net/live-gate.ts): a live switch is on (the Live prices
 *   setting or TIPSTER_ALLOW_LIVE=1), NODE_ENV is not "test", and fixture mode is off (M2-CEO-14).
 * - `settings_fallback`: at least one setting had a bad value and uses its safe value.
 * - `settings.google_daily_cap`: the Google Places requests per Google day for each quota class (TIP-319), a number.
 */
export function healthResult(env: Env, settings: SettingsResult = readSettings(env)): HealthResult {
  return {
    ok: true,
    data: {
      version: VERSION,
      keys_present: {
        firecrawl: isSet(env[KEY_VARS.firecrawl]),
        google_places: isSet(env[KEY_VARS.google_places]),
        serpapi: isSet(env[KEY_VARS.serpapi]),
      },
      data_dir_set: isSet(env.TIPSTER_DATA_DIR),
      // The one definition of fixture mode is in net/live-gate.ts (TIP-004).
      fixture_mode: isFixtureMode(env),
      live_prices: settings.settings.live_prices,
      live_calls: isLiveAllowed(env),
      settings_fallback: settings.warnings.length > 0,
      settings: { google_daily_cap: settings.settings.google_daily_cap },
    },
  };
}

/** Registers the `health` tool with the settings that the server read at start. It takes no input. */
export function registerHealthTool(server: McpServer, env: Env, settings: SettingsResult): void {
  server.registerTool(
    "health",
    {
      title: "Tipster health check",
      description:
        "Reports the tipster-core version, which provider keys are configured, whether the data folder is configured, whether fixture mode is on, whether the Live prices setting is on, whether live provider calls are allowed now, and whether a setting had a bad value and uses its safe value. It also reports the Google daily cap setting as a number. Every other check is true or false only. Takes no input.",
      inputSchema: z.object({}),
      outputSchema: healthResultSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => {
      const result = healthResult(env, settings);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result,
      };
    },
  );
}
