// TIP-319 round 3 (review N8): the fallback budget guard of `price_search`, made when no guard is given,
// reads the usage logs of every tipster-* data folder, as the server guard does.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";
import type { BudgetGuard } from "../../../src/net/budget/guard.js";
import type { SourceRunner } from "../../../src/prices/runner.js";
import { DEFAULT_SETTINGS } from "../../../src/settings.js";
import { PRICE_SEARCH_TOOL, registerPriceTools } from "../../../src/tools/prices/index.js";
import { JsonRpcClient } from "../../support/json-rpc.js";

const NOW = new Date("2026-12-17T10:00:00.000Z");
const folders: string[] = [];
const servers: McpServer[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

describe("the fallback guard of price_search", () => {
  it("counts the Google lines of another tipster-* data folder (tipster-inline) in the day", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "tipster-prices-guard-"));
    folders.push(home);
    const data = path.join(home, ".claude", "plugins", "data");
    mkdirSync(path.join(data, "tipster-tipster"), { recursive: true });
    mkdirSync(path.join(data, "tipster-inline"));
    const line = JSON.stringify({ v: 1, ts: "2026-12-17T09:00:00.000Z", backend: "google_places", provider: "places", capability: "text_search", outcome: "OK", sent: true, attempts: 1, cache_hit: false, credits: 0, searches: 0, google_sku: "text_search_pro", google_calls: 1, duration_ms: 1 });
    writeFileSync(path.join(data, "tipster-inline", "usage-2026-12.jsonl"), `${Array.from({ length: 30 }, () => line).join("\n")}\n`);

    let seen: BudgetGuard | undefined;
    const runner: SourceRunner = {
      run: (request) => {
        seen = request.ctx.guard;
        return Promise.resolve({ offers: [], skipped: 0, warnings: [], budget_warnings: [], errors: [], sources_ok: [], sources_failed: [], cost: { firecrawl_credits: 0, serpapi_searches: 0 }, cache_hit: false, sources_skipped: [] });
      },
    };
    const server = new McpServer({ name: "test", version: "0.0.0" });
    servers.push(server);
    // No guard and no guardOf: the tool makes its own guard.
    registerPriceTools(server, { TIPSTER_DATA_DIR: path.join(data, "tipster-tipster"), TIPSTER_FIXTURE_MODE: "1" }, DEFAULT_SETTINGS, { now: () => NOW, runner });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    await server.connect(new StdioServerTransport(stdin, stdout));
    const client = new JsonRpcClient(stdin, stdout);
    await client.initialize();
    await client.request("tools/call", { name: PRICE_SEARCH_TOOL, arguments: { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-20", adults: 2 } });
    expect(seen).toBeDefined();
    await expect(seen?.googleToday()).resolves.toMatchObject({ counts: { search: 30 } });
  });
});
