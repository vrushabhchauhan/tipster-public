import type { Readable, Writable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { Env } from "./env.js";
import { BudgetGuard, limitsFromSettings } from "./net/budget/guard.js";
import { SharedUsageLog } from "./net/budget/shared-usage.js";
import { installNetworkGuard } from "./net/guard.js";
import { readSettings } from "./settings.js";
import { registerCallScriptTool } from "./tools/call-script/index.js";
import { registerHealthTool } from "./tools/health.js";
import { type TripToolOptions, registerTripTools } from "./tools/ledger/index.js";
import { type PlaceToolOptions, registerPlaceTools } from "./tools/places/index.js";
import { registerPlanTools } from "./tools/plan/index.js";
import { type TrendToolOptions, registerTrendTools } from "./tools/trends/index.js";
import { newPlanId } from "./tools/prices/handler.js";
import { type PriceToolOptions, registerPriceTools } from "./tools/prices/index.js";
import { PlanRegistry } from "./tools/prices/plans.js";
import { type UsageToolOptions, registerUsageTools } from "./tools/usage/index.js";
import { VERSION } from "./version.js";

/**
 * Creates the tipster-core MCP server with all its tools: `health`, the 10 ledger tools,
 * `price_search`, `place_lookup`, `call_script`, `trend_scout`, `region_info`, `plan_begin`,
 * `plan_lint` and `usage_report`. It reads and checks the plugin settings once (settings.ts,
 * TIP-220). `tripOptions`, `priceOptions`, `usageOptions`, `placeOptions` and `trendOptions` let
 * tests inject a clock, a random source, file faults, a budget guard, a source runner and fixtures.
 */
export function createServer(
  env: Env = process.env,
  tripOptions: TripToolOptions = {},
  priceOptions: PriceToolOptions = {},
  usageOptions: UsageToolOptions = {},
  placeOptions: PlaceToolOptions = {},
  trendOptions: TrendToolOptions = {},
): McpServer {
  const server = new McpServer({ name: "tipster-core", version: VERSION });
  const settings = readSettings(env);
  // One plan registry per server process, shared by price_search, place_lookup, trend_scout and
  // plan_begin (M2-CEO-13, TIP-402, TIP-501): a plan id from one tool is valid in the others.
  const plans = priceOptions.plans ?? new PlanRegistry(priceOptions.newPlanId ?? newPlanId);
  // One budget guard per server process, shared the same way (ADR-003 §5, M4-CEO-1 item 14): the
  // per-plan Google caps count every Google call of the plan, from any tool. It is made at its
  // first use, because the usage log needs the data folder.
  let guard = priceOptions.guard ?? placeOptions.guard ?? trendOptions.guard;
  const now = priceOptions.now ?? (() => new Date());
  const guardOf = (): BudgetGuard => (guard ??= new BudgetGuard({ usage: SharedUsageLog.fromEnv(env), now, limits: limitsFromSettings(settings.settings) }));
  registerHealthTool(server, env, settings);
  registerTripTools(server, env, tripOptions);
  registerPriceTools(server, env, settings.settings, { ...priceOptions, plans, guardOf });
  registerPlaceTools(server, env, { plans, guard: guardOf }, placeOptions);
  registerCallScriptTool(server);
  registerTrendTools(server, env, { plans, guard: guardOf }, { random: tripOptions.random, store: tripOptions.store, ...trendOptions });
  registerPlanTools(server, env, { plans, creditCap: settings.settings.plan_credit_cap, now }, tripOptions);
  // usage_report stays the last tool of the list (TIP-504).
  registerUsageTools(server, env, settings.settings, usageOptions);
  return server;
}

export interface StartOptions {
  env?: Env;
  /** Defaults to process.stdin. */
  stdin?: Readable;
  /** Defaults to process.stdout. */
  stdout?: Writable;
}

/**
 * Starts the server on stdio. Uses the SDK's default (2025-era) protocol versions.
 * Unless the live gate is open (net/live-gate.ts), it first installs a process-wide
 * guard that fails every undici and global fetch request with LIVE_CALL_BLOCKED.
 */
export async function startServer(options: StartOptions = {}): Promise<McpServer> {
  const env = options.env ?? process.env;
  installNetworkGuard(env);
  const server = createServer(env);
  await server.connect(new StdioServerTransport(options.stdin, options.stdout));
  return server;
}
