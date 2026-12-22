// TIP-207: an in-process MCP server for the price_search tests. Every call goes through
// tools/call and the real handler. Offline: fixture replay, or the test MockAgent with
// fictional keys. No test makes a real network call or uses a real key.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { afterEach, expect } from "vitest";
import { z } from "zod";
import { envelopeSchema } from "../../../src/contracts/index.js";
import { createServer } from "../../../src/index.js";
import type { FixtureReplay } from "../../../src/prices/source.js";
import { createFixtureReplay } from "../../../src/providers/firecrawl/replay.js";
import { createSerpApiFixtureReplay } from "../../../src/providers/serpapi/replay.js";
import type { PriceToolOptions } from "../../../src/tools/prices/index.js";
import { JsonRpcClient } from "../../support/json-rpc.js";
import { loadFixture } from "../../support/fixtures.js";

const servers: McpServer[] = [];
const folders: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

/** The test clock: 5 minutes after the synthetic observed_at_ms and processed_at (09:55Z). */
export const NOW = new Date("2026-12-03T10:00:00.000Z");

/** Canary keys: they must never appear in any output, cache file or usage line (SEC-2). */
export const CANARY = {
  FIRECRAWL_API_KEY: "canary-firecrawl-207-not-a-key",
  SERPAPI_API_KEY: "canary-serpapi-207-not-a-key",
} as const;

/** A new temp folder, deleted after the test. */
export function tempFolder(): string {
  const root = mkdtempSync(path.join(tmpdir(), "tipster-prices-"));
  folders.push(root);
  return root;
}

/** Fixture names by folder, for {@link replayOf}. */
export interface FixtureNames {
  flights?: string[];
  booking?: string[];
  agoda?: string[];
  serpFlights?: string[];
  serpHotels?: string[];
  /** Firecrawl fixture objects built by a test. */
  firecrawlRaw?: unknown[];
}

/**
 * The J5 Mumbai Booking.com fixture for 1 night (check-out 13 Dec): its hotel row is a party
 * total (M2-CEO-10, M2-CEO-20 rule 4), so a keep saves its price. The last row does not price
 * every excluded charge, so its basis is unknown and a keep saves no price.
 */
export function oneNightMumbai(): unknown {
  const fixture = structuredClone(loadFixture("firecrawl", "booking-com-hotels-search", "synthetic-j5-mumbai")) as {
    request: { body: { alexandria: { options: Record<string, unknown> } } };
    response: { body: { data: { alexandria: [{ data: Record<string, unknown> }] } } };
  };
  fixture.request.body.alexandria.options.checkout = "2026-12-13";
  const data = fixture.response.body.data.alexandria[0].data;
  data.checkout = "2026-12-13";
  const rows = data.results as Record<string, unknown>[];
  const last = rows.at(-1);
  if (last !== undefined) {
    last.excluded_charges_all_priced = false;
  }
  return fixture;
}

/** One replay over Firecrawl and SerpApi fixtures. */
export function replayOf(names: FixtureNames): FixtureReplay {
  const firecrawl = createFixtureReplay([
    ...(names.flights ?? []).map((name) => loadFixture("firecrawl", "flights-google-com-flights-search-flights", name)),
    ...(names.booking ?? []).map((name) => loadFixture("firecrawl", "booking-com-hotels-search", name)),
    ...(names.agoda ?? []).map((name) => loadFixture("firecrawl", "agoda-com-hotels-search", name)),
    ...(names.firecrawlRaw ?? []),
  ]);
  const serpapi = createSerpApiFixtureReplay([
    ...(names.serpFlights ?? []).map((name) => loadFixture("serpapi", "google-flights", name)),
    ...(names.serpHotels ?? []).map((name) => loadFixture("serpapi", "google-hotels", name)),
  ]);
  return (request) => firecrawl(request) ?? serpapi(request);
}

/** The envelope as the tests read it. */
export interface Env {
  ok: boolean;
  partial: boolean;
  data: Record<string, unknown> | null;
  errors: { code: string; source: string; message: string; retryable: boolean }[];
  meta: {
    fetched_at: string;
    credits_used: number;
    cache_hit: boolean;
    sources_ok: string[];
    sources_failed: string[];
    sources_skipped?: { source: string; code: string }[];
    serpapi_searches?: number;
    warnings?: string[];
  };
}

/** One offer in the output, as the tests read it. */
export interface OfferOut {
  offer_id: string;
  kind: string;
  title: string;
  freshness: string;
  fetched_at: string;
  notes: string[];
  warnings: string[];
  keep_saves_price: boolean;
  link: string;
  source: { backend: string; provider: string; label: string };
  price: { amount_minor: number; currency: string; basis: string };
  details: Record<string, unknown>;
}

/** One route link in the output. */
export interface RouteOut {
  offer_id: string;
  kind: string;
  title: string;
  provider: string;
  url: string;
  price: null;
  price_note: string;
  date: string;
}

const anyEnvelope = envelopeSchema(z.unknown());

/** A connected client and its data folder and clock. */
export interface Session {
  client: JsonRpcClient;
  dataDir: string;
  /** Moves the clock. */
  setNow(date: Date): void;
  call(name: string, args?: Record<string, unknown>): Promise<Env>;
  /** Every JSON-RPC line the server wrote. */
  output(): string;
}

export interface SessionOptions {
  /** Env values on top of the defaults (fixture mode, both canary keys, a temp data folder). */
  env?: Record<string, string | undefined>;
  /** Replaces the default env completely. The data folder is still added unless set to undefined. */
  rawEnv?: Record<string, string | undefined>;
  fixtures?: FixtureNames;
  price?: Omit<PriceToolOptions, "now" | "fixtures">;
  /** True starts the server with every price tool default: the system clock, no fixtures. */
  bare?: boolean;
}

/** Starts the server in process with fixture mode on by default, and initializes it. */
export async function session(options: SessionOptions = {}): Promise<Session> {
  const dataDir = path.join(tempFolder(), "data");
  const env = options.rawEnv ?? { TIPSTER_FIXTURE_MODE: "1", ...CANARY, TIPSTER_DATA_DIR: dataDir, ...options.env };
  let now = NOW;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server =
    options.bare === true
      ? createServer(env)
      : createServer(
          env,
          { now: () => now },
          { ...options.price, now: () => now, ...(options.fixtures === undefined ? {} : { fixtures: replayOf(options.fixtures) }) },
        );
  servers.push(server);
  await server.connect(new StdioServerTransport(stdin, stdout));
  const client = new JsonRpcClient(stdin, stdout);
  await client.initialize();
  return {
    client,
    dataDir,
    setNow(date) {
      now = date;
    },
    output: () => client.lines.join("\n"),
    async call(name, args = {}) {
      const response = await client.request("tools/call", { name, arguments: args });
      expect(response.error).toBeUndefined();
      const result = response.result as { content: { type: string; text: string }[]; structuredContent: unknown; isError?: boolean };
      const [content] = result.content;
      expect(content?.type).toBe("text");
      const parsed = JSON.parse(content?.text ?? "null") as unknown;
      expect(parsed).toEqual(result.structuredContent);
      expect(anyEnvelope.safeParse(parsed).success).toBe(true);
      const envelope = parsed as Env;
      expect(result.isError === true).toBe(!envelope.ok);
      return envelope;
    },
  };
}

/** Asserts a full success and returns `data`. */
export function expectOk(envelope: Env): Record<string, unknown> {
  expect(envelope.errors).toEqual([]);
  expect(envelope).toMatchObject({ ok: true, partial: false });
  return envelope.data ?? {};
}

/** Asserts a failure with one error of `code` from `source`, and returns the message. */
export function expectFailure(envelope: Env, code: string, source = "price_search"): string {
  expect(envelope).toMatchObject({ ok: false, partial: false, data: null });
  expect(envelope.errors).toHaveLength(1);
  const [error] = envelope.errors;
  expect(error).toMatchObject({ code, source });
  return error?.message ?? "";
}

/** The offers of a result. */
export function offersOf(data: Record<string, unknown>): OfferOut[] {
  return data.offers as OfferOut[];
}

/** The route links of a result. */
export function routesOf(data: Record<string, unknown>): RouteOut[] {
  return data.route_links as RouteOut[];
}

/** Creates a trip through trip_upsert and returns its id. */
export async function createTrip(s: Session, extra: Record<string, unknown> = {}): Promise<string> {
  const created = expectOk(await s.call("trip_upsert", { name: "Coast trip", members: ["Asha", "Rohan"], ...extra }));
  return (created.change as { trip_id: string }).trip_id;
}

/** The trip as trip_get returns it. */
export interface TripOut {
  version: number;
  items: {
    id: string;
    type: string;
    travel_mode?: string;
    title: string;
    date?: string;
    time?: string;
    status: string;
    link?: string;
    price?: { amount_minor: number; currency: string; source: string; provider?: string; fetched_at?: string };
  }[];
  history: { version: number; summary: string }[];
}

/** Reads a trip through trip_get. */
export async function getTrip(s: Session, tripId: string): Promise<TripOut> {
  const data = expectOk(await s.call("trip_get", { trip_id: tripId }));
  return data.trip as TripOut;
}

/** The text of every file under `dir`. */
export function filesText(dir: string): string {
  let text = "";
  for (const name of readdirSync(dir)) {
    const file = path.join(dir, name);
    text += statSync(file).isDirectory() ? filesText(file) : readFileSync(file, "utf8");
  }
  return text;
}
