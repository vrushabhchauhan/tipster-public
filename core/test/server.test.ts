import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import { getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { createServer, startServer } from "../src/index.js";
import { BlockingDispatcher } from "../src/net/guard.js";
import { TRIP_TOOL_NAMES } from "../src/tools/ledger/index.js";
import { PRICE_SEARCH_TOOL } from "../src/tools/prices/index.js";
import { PLACE_LOOKUP_TOOL } from "../src/tools/places/index.js";
import { USAGE_REPORT_TOOL } from "../src/tools/usage/index.js";
import { VERSION } from "../src/version.js";
import { JsonRpcClient, PROTOCOL_VERSION } from "./support/json-rpc.js";

const servers: McpServer[] = [];
// startServer() installs the server's network guard. Put the test guard back after each test.
const testGuard = getGlobalDispatcher();

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  setGlobalDispatcher(testGuard);
});

async function connect(env: Record<string, string | undefined> | undefined): Promise<JsonRpcClient> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  servers.push(await startServer({ env, stdin, stdout }));
  return new JsonRpcClient(stdin, stdout);
}

describe("version", () => {
  it("equals the version in core/package.json", () => {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
      version: string;
    };
    expect(VERSION).toBe(pkg.version);
  });
});

describe("tipster-core server (in process)", () => {
  it("creates a server with the default env", () => {
    expect(createServer()).toBeDefined();
  });

  it("installs the network guard when the live gate is closed, and it stays after tool calls", async () => {
    const client = await connect({});
    expect(getGlobalDispatcher()).toBeInstanceOf(BlockingDispatcher);
    await client.initialize();
    await client.request("tools/list");
    await client.request("tools/call", { name: "health", arguments: {} });
    expect(getGlobalDispatcher()).toBeInstanceOf(BlockingDispatcher);
  });

  it("reads process.env when no env is given (NODE_ENV is test, so the guard is installed)", async () => {
    const client = await connect(undefined);
    expect((await client.initialize()).error).toBeUndefined();
    expect(getGlobalDispatcher()).toBeInstanceOf(BlockingDispatcher);
  });

  it("does not install the network guard when the live gate is open", async () => {
    await connect({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production" });
    expect(getGlobalDispatcher()).toBe(testGuard);
  });

  // TIP-220: the Live prices setting opens the gate like the developer switch. The test
  // network guard (testGuard) stays the global dispatcher, so no request can leave.
  it("does not install the server's network guard when the Live prices setting is on", async () => {
    const client = await connect({ TIPSTER_LIVE_PRICES: "true", NODE_ENV: "production" });
    expect(getGlobalDispatcher()).toBe(testGuard);
    await client.initialize();
    const health = await client.request("tools/call", { name: "health", arguments: {} });
    expect(health.result?.structuredContent).toMatchObject({ data: { live_prices: true, live_calls: true, settings_fallback: false } });
  });

  it.each([
    ["off", { TIPSTER_LIVE_PRICES: "false", NODE_ENV: "production" }],
    ["on with NODE_ENV test", { TIPSTER_LIVE_PRICES: "true", NODE_ENV: "test" }],
    ["on in fixture mode", { TIPSTER_LIVE_PRICES: "true", NODE_ENV: "production", TIPSTER_FIXTURE_MODE: "1" }],
    ["a bad value", { TIPSTER_LIVE_PRICES: "1", NODE_ENV: "production" }],
  ])("installs the network guard when the Live prices setting is %s", async (_label, env) => {
    await connect(env);
    expect(getGlobalDispatcher()).toBeInstanceOf(BlockingDispatcher);
  });

  it("answers initialize with its name, version and a 2025-era protocol", async () => {
    const client = await connect({});
    const response = await client.initialize();
    expect(response.error).toBeUndefined();
    expect(response.result).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      serverInfo: { name: "tipster-core", version: VERSION },
      capabilities: { tools: {} },
    });
  });

  it("lists health with an empty input schema, then the 10 ledger tools, price_search, place_lookup, call_script, trend_scout, region_info, plan_begin, plan_lint and usage_report", async () => {
    const client = await connect({});
    await client.initialize();
    const response = await client.request("tools/list");
    const tools = (response.result?.tools ?? []) as { name: string; inputSchema: unknown }[];
    expect(tools.map((tool) => tool.name)).toEqual(["health", ...TRIP_TOOL_NAMES, PRICE_SEARCH_TOOL, PLACE_LOOKUP_TOOL, "call_script", "trend_scout", "region_info", "plan_begin", "plan_lint", USAGE_REPORT_TOOL]);
    expect(tools[0]?.inputSchema).toMatchObject({ type: "object", properties: {} });
  });

  it("calls health and returns the flags as structured content", async () => {
    const client = await connect({
      FIRECRAWL_API_KEY: "test",
      GOOGLE_PLACES_API_KEY: "",
      TIPSTER_DATA_DIR: "/tmp/tipster",
    });
    await client.initialize();
    const response = await client.request("tools/call", { name: "health", arguments: {} });
    expect(response.result?.isError).not.toBe(true);
    expect(response.result?.structuredContent).toEqual({
      ok: true,
      data: {
        version: VERSION,
        keys_present: { firecrawl: true, google_places: false, serpapi: false },
        data_dir_set: true,
        fixture_mode: false,
        live_prices: false,
        live_calls: false,
        settings_fallback: false,
        settings: { google_daily_cap: 30 },
      },
    });
  });
});
