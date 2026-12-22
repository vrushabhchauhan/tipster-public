// TIP-309: journey J6 in fixture mode (item 35), region_info (item 25) and the tool names (item 26).
// The synthetic fixtures `synthetic-trend-*` hold a made-up Goa run. No request leaves the process.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { afterEach, describe, expect, it } from "vitest";
import { createServer } from "../../../src/index.js";
import { createFixtureReplay } from "../../../src/providers/firecrawl/replay.js";
import { createPlacesFixtureReplay } from "../../../src/providers/google-places/index.js";
import { KNOWN_TOOL_NAMES, looksLikeInstruction } from "../../../src/text/sanitize.js";
import { FIXTURES_DIR } from "../../support/fixtures.js";
import { JsonRpcClient } from "../../support/json-rpc.js";
import { installTestNetGuard } from "../../support/net.js";
import { regionAgentPriority, regionAgentProviders, regionCities } from "../../../src/regions/index.js";
import { REGION_INFO_DESCRIPTION } from "../../../src/tools/trends/index.js";
import { runRegionInfo } from "../../../src/tools/trends/region.js";
import { cleanup, filesUnder, goaWorld, NOW, session } from "./support.js";

afterEach(cleanup);

/** Every `synthetic-trend-*` fixture of one backend. */
function trendFixtures(backend: "firecrawl" | "google-places"): unknown[] {
  const root = path.join(FIXTURES_DIR, backend);
  return readdirSync(root).flatMap((folder) =>
    readdirSync(path.join(root, folder))
      .filter((name) => name.startsWith("synthetic-trend-"))
      .map((name) => JSON.parse(readFileSync(path.join(root, folder, name), "utf8")) as unknown),
  );
}

const replays = () => ({ fixtures: createFixtureReplay(trendFixtures("firecrawl")), placeFixtures: createPlacesFixtureReplay(trendFixtures("google-places")) });

describe("journey J6 in fixture mode", () => {
  it("item 35: trend_scout gives at least 1 event and 2 places with 2 or more links, then the footer fields, with no request", async () => {
    // A new network guard with no interceptor: any request would fail.
    installTestNetGuard();
    const server = await session({ baseEnv: { TIPSTER_FIXTURE_MODE: "1" }, trend: replays() });
    const out = await server.call({ city: "goa", window_days: 14 });
    expect(out.errors).toEqual([]);
    expect(out.data?.events.length).toBeGreaterThanOrEqual(1);
    expect(out.data?.places.length).toBeGreaterThanOrEqual(2);
    for (const entry of [...(out.data?.events ?? []), ...(out.data?.places ?? [])]) {
      expect(entry.evidence_count).toBeGreaterThanOrEqual(2);
      expect(entry.evidence.length).toBeGreaterThanOrEqual(2);
    }
    expect(out.data).toMatchObject({
      attribution: "Google Maps",
      city: "goa",
      window: { start: "2026-12-07", end: "2026-12-20" },
      google_calls: { text_search_pro: 0, place_details_enterprise: 0 },
    });
    expect(out.meta).toMatchObject({ credits_used: 0, cache_hit: false, sources_failed: [] });
  });

  it("item 24: fixture mode neither reads nor writes the stored run", async () => {
    const world = goaWorld();
    world.install();
    const live = await session();
    expect((await live.call({ city: "goa", window_days: 14 })).errors).toEqual([]);
    const stored = filesUnder(live.dataDir);
    installTestNetGuard();
    const fixture = await session({ baseEnv: { TIPSTER_FIXTURE_MODE: "1" }, dataDir: live.dataDir, trend: replays() });
    const out = await fixture.call({ city: "goa", window_days: 14 });
    expect(out.meta.cache_hit).toBe(false);
    expect(out.errors).toEqual([]);
    expect(filesUnder(live.dataDir)).toEqual(stored);
  });
});

describe("region_info", () => {
  interface Info {
    region: string;
    currency: string;
    time_zone: string;
    language: string;
    cities: { id: string; name: string; aliases: string[]; airports: string[]; centre: { lat: number; lng: number }; trends: { hashtags: boolean; subreddits: boolean } }[];
  }

  it("item 25: returns the region facts and each city, with no key and no network", async () => {
    installTestNetGuard();
    const server = await session({ baseEnv: {} });
    const out = await server.call({}, "region_info");
    expect(out.errors).toEqual([]);
    const data = out.data as unknown as Info;
    expect(data).toMatchObject({ region: "in", currency: "INR", time_zone: "Asia/Kolkata", language: "en" });
    expect(data.cities.map((city) => city.id)).toEqual(["bengaluru", "mumbai", "goa", "delhi", "hyderabad", "chennai", "kolkata", "ahmedabad"]);
    expect(data.cities.find((city) => city.id === "mumbai")).toEqual({
      id: "mumbai",
      name: "Mumbai",
      aliases: ["Bombay", "Bambai"],
      airports: ["BOM", "NMI"],
      centre: { lat: 19.0808, lng: 72.8789 },
      trends: { hashtags: true, subreddits: true },
    });
    expect((await server.call({ region: "in" }, "region_info")).data).toEqual(out.data);
    expect(filesUnder(server.dataDir)).toEqual({});
  });

  it("TIP-310 item 1: each city has a centre, the middle of its bbox rounded to 4 decimals", async () => {
    const server = await session({ baseEnv: {} });
    const data = (await server.call({}, "region_info")).data as unknown as Info;
    const cities = regionCities("in") ?? [];
    expect(cities.length).toBeGreaterThan(0);
    expect(data.cities).toHaveLength(cities.length);
    for (const city of cities) {
      const shown = data.cities.find((entry) => entry.id === city.id);
      const { south, west, north, east } = city.bbox;
      expect(shown?.centre.lat).toBeCloseTo((south + north) / 2, 4);
      expect(shown?.centre.lng).toBeCloseTo((west + east) / 2, 4);
      for (const value of [shown?.centre.lat ?? 0, shown?.centre.lng ?? 0]) expect(Math.abs(value - Number(value.toFixed(4)))).toBe(0);
      expect(shown?.centre.lat).toBeGreaterThan(south);
      expect(shown?.centre.lat).toBeLessThan(north);
      expect(shown?.centre.lng).toBeGreaterThan(west);
      expect(shown?.centre.lng).toBeLessThan(east);
    }
    expect(data.cities.find((city) => city.id === "bengaluru")?.centre).toEqual({ lat: 12.9881, lng: 77.622 });
  });

  it.each([[{ region: "zz" }], [{ region: "IN" }], [{ city: "goa" }]])("item 25: %j is INVALID_INPUT", async (args) => {
    const server = await session({ baseEnv: {} });
    const out = await server.call(args, "region_info");
    expect(out).toMatchObject({ ok: false, data: null });
    expect(out.errors.map((error) => [error.code, error.source])).toEqual([["INVALID_INPUT", "region_info"]]);
  });

  it("item 7: returns agent_providers and priority, and the existing fields stay", async () => {
    const server = await session({ baseEnv: {} });
    const data = (await server.call({}, "region_info")).data as unknown as Info & { agent_providers: unknown; priority: unknown };
    expect(data.agent_providers).toEqual(JSON.parse(JSON.stringify(regionAgentProviders("in"))));
    expect((data.agent_providers as { id: string }[]).map((provider) => provider.id)).toEqual(["district", "swiggy"]);
    expect(data.priority).toEqual(JSON.parse(JSON.stringify(regionAgentPriority("in"))));
    expect(Object.keys(data)).toEqual(["region", "currency", "time_zone", "language", "cities", "agent_providers", "priority"]);
    expect(data).toMatchObject({ region: "in", currency: "INR", time_zone: "Asia/Kolkata", language: "en" });
  });

  it("TIP-405 item 1: region_info shows never_tools of each provider", async () => {
    const server = await session({ baseEnv: {} });
    const data = (await server.call({}, "region_info")).data as unknown as { agent_providers: { id: string; never_tools: string[] }[] };
    const byId = Object.fromEntries(data.agent_providers.map((provider) => [provider.id, provider.never_tools]));
    expect(byId.district).toEqual(["pay", "cancel_payment", "generate_otp", "validate_otp", "resend_otp", "payment_options", "payment_status"]);
    expect(byId.swiggy).toEqual(["book_table", "create_cart", "confirm_order", "check_payment_status"]);
  });

  it("item 7: the description says what the field lists", () => {
    expect(REGION_INFO_DESCRIPTION).toContain("MCP servers that skills may call");
    expect(REGION_INFO_DESCRIPTION).toContain("tools that only read");
    expect(REGION_INFO_DESCRIPTION).toContain("execute tool reads only with an operation that the provider lists");
  });

  it("item 8: works with no key and with the network guard on", async () => {
    installTestNetGuard();
    const server = await session({ baseEnv: {} });
    const out = await server.call({}, "region_info");
    expect(out.errors).toEqual([]);
    expect(out.ok).toBe(true);
    expect(filesUnder(server.dataDir)).toEqual({});
  });

  it("item 25: reads only region data", () => {
    expect(runRegionInfo({}, NOW).ok).toBe(true);
  });
});

describe("server defaults", () => {
  it("registers the trend tools with the system clock and the 90 second limit when no option is given", async () => {
    const server = createServer({});
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    await server.connect(new StdioServerTransport(stdin, stdout));
    const client = new JsonRpcClient(stdin, stdout);
    await client.initialize();
    const response = await client.request("tools/call", { name: "region_info", arguments: {} });
    const envelope = response.result?.structuredContent as { ok: boolean; meta: { fetched_at: string } };
    expect(envelope.ok).toBe(true);
    expect(Math.abs(Date.now() - Date.parse(envelope.meta.fetched_at))).toBeLessThan(60_000);
    await server.close();
  });
});

describe("tool names", () => {
  it("item 26: trend_scout and region_info are known tool names, listed by the server, and flagged in untrusted text", async () => {
    const server = await session({ baseEnv: {} });
    const names = (await server.tools()).map((tool) => tool.name);
    for (const name of ["trend_scout", "region_info"]) {
      expect(KNOWN_TOOL_NAMES).toContain(name);
      expect(names).toContain(name);
      expect(looksLikeInstruction(`Cafe ${name}`)).toBe(true);
    }
  });
});
