// TIP-309: a synthetic city for the trend_scout tests. Every post, name, id and number is made up.
// The fake answers Firecrawl and Google Places on the test MockAgent, so a test makes no real
// network call and uses no real key.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { expect } from "vitest";
import { z } from "zod";
import { envelopeSchema } from "../../../src/contracts/index.js";
import type { Env } from "../../../src/env.js";
import { createServer } from "../../../src/index.js";
import type { TrendToolOptions } from "../../../src/tools/trends/index.js";
import { liveEnv } from "../../net/support.js";
import { JsonRpcClient } from "../../support/json-rpc.js";
import { installTestNetGuard } from "../../support/net.js";

/** Monday 7 December 2026, 15:30 in India. */
export const NOW = new Date("2026-12-07T10:00:00.000Z");

/** Unix seconds `hours` hours before {@link NOW}. */
export function secondsAgo(hours: number): number {
  return Math.floor(NOW.getTime() / 1000) - hours * 3600;
}

/** One synthetic post, for Instagram or Reddit. */
export interface Post {
  readonly id: string;
  readonly text?: string;
  readonly hours?: number;
  /** An Instagram location tag. */
  readonly location?: { readonly id: string; readonly name: string };
}

/** One synthetic Google place. `name` is what posts and Text Search call it, `google` what Place Details says. */
export interface FakePlace {
  readonly id: string;
  readonly name: string;
  readonly google: string;
  /** Maps rating counts of October and November 2026. */
  readonly months?: readonly [number, number];
  /** False when the Maps category search does not list it, so a name search runs. */
  readonly inCategory?: boolean;
}

/** One request that reached the fake. */
export interface FirecrawlCall {
  readonly provider: string;
  readonly capability: string;
  readonly options: Record<string, unknown>;
}

export interface GoogleCall {
  readonly kind: "search" | "details";
  /** The text query, or the place id. */
  readonly value: string;
  readonly mask: string;
}

interface Reply {
  statusCode: number;
  data: string;
}

/** The latitude and longitude of Place Details. Maps rows use others, so a test can tell them apart. */
export const GOOGLE_LOCATION = { latitude: 15.5123456, longitude: 73.8123456 };

const json = (statusCode: number, body: unknown): Reply => ({ statusCode, data: JSON.stringify(body) });

/** The fake providers of one city. Every field can change between two runs. */
export class World {
  hashtags: Record<string, Post[]> = {};
  /** Reddit posts by search text. */
  reddit: Record<string, Post[]> = {};
  /** Location posts by location id. */
  locations: Record<string, Post[]> = {};
  places: FakePlace[] = [];
  /** The centre of the Maps and search rows. */
  centre = { latitude: 15.45, longitude: 73.85 };
  readonly firecrawl: FirecrawlCall[] = [];
  readonly google: GoogleCall[] = [];
  /** Replaces the answer of a Firecrawl call when it returns one. */
  onFirecrawl: (call: FirecrawlCall) => Reply | undefined = () => undefined;
  /** Replaces the answer of a Google call when it returns one. */
  onGoogle: (call: GoogleCall) => Reply | undefined = () => undefined;
  /** The credits that a response states. */
  credits: (call: FirecrawlCall) => number = (call) => (call.provider === "anyapi" ? 5 : 10);

  /** Puts a new MockAgent in place and answers both providers on it. */
  install(): void {
    const agent = installTestNetGuard();
    agent
      .get("https://api.firecrawl.dev")
      .intercept({ path: () => true, method: () => true })
      .reply((options) => this.answerFirecrawl(options.body as string))
      .persist();
    agent
      .get("https://places.googleapis.com")
      .intercept({ path: () => true, method: () => true })
      .reply((options) => this.answerGoogle(options.method, options.path, options.body as string, options.headers))
      .persist();
  }

  /** The calls of one capability. */
  callsOf(capability: string): FirecrawlCall[] {
    return this.firecrawl.filter((call) => call.capability === capability);
  }

  searches(): GoogleCall[] {
    return this.google.filter((call) => call.kind === "search");
  }

  details(): GoogleCall[] {
    return this.google.filter((call) => call.kind === "details");
  }

  reset(): void {
    this.firecrawl.length = 0;
    this.google.length = 0;
  }

  /** Alexandria answers `{success, data: {alexandria: [result]}}`. */
  alexandria(call: FirecrawlCall, data: unknown): Reply {
    return json(200, { success: true, data: { alexandria: [{ success: true, data, creditsCost: this.credits(call) }] } });
  }

  private posts(call: FirecrawlCall, rows: readonly Post[]): Reply {
    const reddit = call.capability === "reddit/subreddit-search";
    const data = rows.map((post) =>
      reddit
        ? { id: post.id, subreddit: String(call.options.subreddit), title: post.text ?? "", created_utc: secondsAgo(post.hours ?? 2), over_18: false }
        : { shortcode: post.id, caption: post.text ?? "", taken_at: secondsAgo(post.hours ?? 2), ...(post.location === undefined ? {} : { location: post.location }) },
    );
    return this.alexandria(call, { output: { data, found: data.length > 0 } });
  }

  private mapsRows(places: readonly FakePlace[]): unknown {
    return {
      results: places.map((place) => ({
        feature_id: this.featureId(place),
        place_id: place.id,
        name: place.name,
        latitude: this.centre.latitude,
        longitude: this.centre.longitude,
        review_count: 10,
        business_status: "operational",
      })),
    };
  }

  featureId(place: FakePlace): string {
    return `0x1:0x${(this.places.indexOf(place) + 1).toString(16)}`;
  }

  private answerFirecrawl(body: string): Reply {
    const call = (JSON.parse(body) as { alexandria: FirecrawlCall }).alexandria;
    this.firecrawl.push(call);
    const replaced = this.onFirecrawl(call);
    if (replaced !== undefined) {
      return replaced;
    }
    const { capability, options } = call;
    if (capability === "instagram/hashtag-recent-posts") {
      return this.posts(call, this.hashtags[String(options.hashtag)] ?? []);
    }
    if (capability === "reddit/subreddit-search") {
      return this.posts(call, this.reddit[String(options.query)] ?? []);
    }
    if (capability === "instagram/location-posts") {
      return this.posts(call, this.locations[String(options.locationId)] ?? []);
    }
    if (capability === "businesses/search") {
      const query = String(options.query);
      // A category search asks "<category> in <city>", a name search "<name>, <city>".
      const name = query.slice(0, query.lastIndexOf(", "));
      const rows = options.limit === 20 ? this.places.filter((place) => place.inCategory !== false) : this.places.filter((place) => place.google === name);
      return this.alexandria(call, this.mapsRows(rows));
    }
    const place = this.places.find((entry) => this.featureId(entry) === options.feature_id);
    const [previous, recent] = place?.months ?? [0, 0];
    return this.alexandria(call, {
      feature_id: options.feature_id,
      months: [
        { month: "2026-10", review_count: previous },
        { month: "2026-11", review_count: recent },
      ],
      sample_size: previous + recent,
    });
  }

  private answerGoogle(method: string, requestPath: string, body: string, headers: unknown): Reply {
    const mask = new Headers(headers as Record<string, string>).get("x-goog-fieldmask") ?? "";
    const call: GoogleCall =
      method === "POST"
        ? { kind: "search", value: (JSON.parse(body) as { textQuery: string }).textQuery, mask }
        : { kind: "details", value: requestPath.slice("/v1/places/".length).split("?")[0] ?? "", mask };
    this.google.push(call);
    const replaced = this.onGoogle(call);
    if (replaced !== undefined) {
      return replaced;
    }
    if (call.kind === "search") {
      const name = call.value.slice(0, call.value.lastIndexOf(", ")).toLowerCase();
      const found = this.places.filter((place) => place.name.toLowerCase() === name);
      return json(200, {
        places: found.map((place) => ({ id: place.id, displayName: { text: place.name }, location: this.centre })),
      });
    }
    const place = this.places.find((entry) => entry.id === call.value);
    return place === undefined ? json(404, {}) : json(200, this.detailsBody(place));
  }

  detailsBody(place: FakePlace): Record<string, unknown> {
    return {
      id: place.id,
      displayName: { text: place.google },
      location: GOOGLE_LOCATION,
      rating: 4.3,
      userRatingCount: 987_654,
      regularOpeningHours: { weekdayDescriptions: ["Monday: Zzhours 9 to 5"] },
      attributions: [{ provider: "Example Data Provider" }],
    };
  }
}

/** Posts that name `place` with its location tag: `count` posts, ids from `prefix`. */
export function tagged(place: FakePlace, locationId: string, count: number, prefix: string): Post[] {
  return Array.from({ length: count }, (_value, index) => ({
    id: `${prefix}${String(index)}xxxx`,
    hours: 2 + index,
    location: { id: locationId, name: place.name },
  }));
}

export const ZEPHYR: FakePlace = { id: "ChIJ_synthetic_zephyr", name: "Zephyr Orchard", google: "Official Alpha Rooms", months: [5, 5] };
export const QUARTZ: FakePlace = { id: "ChIJ_synthetic_quartz", name: "Quartz Lantern", google: "Official Beta Rooms", months: [5, 5] };

/** A Goa world with 2 places and 1 event, each with 2 or more posts. */
export function goaWorld(): World {
  const world = new World();
  world.places = [ZEPHYR, QUARTZ];
  world.hashtags = {
    goa: [...tagged(ZEPHYR, "111", 2, "zeph"), ...tagged(QUARTZ, "222", 2, "qrtz")],
    goaevents: [
      { id: "event0xxxx", text: "Moonrise Beach Party on 12 December" },
      { id: "event1xxxx", text: "Moonrise Beach Party on 12 December", hours: 5 },
    ],
  };
  return world;
}

/** The 12 places of the largest run, in Bengaluru. Places 6 to 10 are not in the Maps category rows. */
export function largeWorld(): World {
  const words = ["Orchard", "Lantern", "Harbour", "Meadow", "Cinder", "Pebble", "Willow", "Falcon", "Juniper", "Saffron", "Tamarind", "Banyan"];
  const world = new World();
  world.centre = { latitude: 12.97, longitude: 77.6 };
  world.places = words.map((word, index) => ({
    id: `ChIJ_large_${String(index).padStart(2, "0")}`,
    name: `Zephyr ${word}`,
    google: `Official ${word} Rooms`,
    inCategory: index < 5,
  }));
  const all = world.places.flatMap((place, index) => tagged(place, String(500 + index), 2, `big${String(index)}p`));
  world.hashtags = {
    bengaluru: all,
    nammabengaluru: [],
    bangalorediaries: [],
    bangaloreevents: [{ id: "bigevent1x", text: "Moonrise Beach Party on 12 December" }],
    bengaluruevents: [{ id: "bigevent2x", text: "Moonrise Beach Party on 12 December" }],
  };
  return world;
}

export interface Out {
  ok: boolean;
  partial: boolean;
  data: ScoutData | null;
  errors: { code: string; source: string; message: string; retryable: boolean }[];
  meta: { credits_used: number; cache_hit: boolean; sources_ok: string[]; sources_failed: string[]; warnings?: string[] };
}

export interface ScoutData {
  plan_id: string;
  city: string;
  window: { start: string; end: string };
  events: { id: string; rank: number; name: string; dates: string[]; evidence_count: number; evidence: { url: string }[] }[];
  places: {
    id: string;
    rank: number;
    google_place_id: string;
    name: string;
    google_maps_uri: string;
    attributions: string[];
    rating: number | null;
    new_opening_reason: string | null;
    evidence_count: number;
    evidence: { url: string }[];
  }[];
  attribution: string;
  google_calls: { text_search_pro: number; place_details_enterprise: number };
  dropped: Record<string, number>;
}

const anyEnvelope = envelopeSchema(z.unknown());

export interface Session {
  readonly dataDir: string;
  setNow(date: Date): void;
  call(args: Record<string, unknown>, name?: string): Promise<Out>;
  tools(): Promise<{ name: string; description?: string }[]>;
}

export interface SessionOptions {
  readonly env?: Env;
  /** Replaces the live env. The data folder is still set. */
  readonly baseEnv?: Env;
  readonly trend?: TrendToolOptions;
  readonly dataDir?: string;
}

const servers: McpServer[] = [];
const folders: string[] = [];

/** Closes every server and removes every folder of {@link session}. */
export async function cleanup(): Promise<void> {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function tempFolder(): string {
  const folder = mkdtempSync(path.join(tmpdir(), "tipster-trends-"));
  folders.push(folder);
  return folder;
}

const HTTP = { sleep: () => Promise.resolve(), timeoutMs: 2_000, retryDelaysMs: [] };

/** A server with the real tools, called through `tools/call`. */
export async function session(options: SessionOptions = {}): Promise<Session> {
  const dataDir = options.dataDir ?? path.join(tempFolder(), "data");
  const env = { ...(options.baseEnv ?? liveEnv()), TIPSTER_DATA_DIR: dataDir, ...options.env };
  let now = NOW;
  const clock = (): Date => now;
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server = createServer(env, { now: clock }, { now: clock }, {}, { now: clock, http: HTTP }, { now: clock, http: HTTP, ...options.trend });
  servers.push(server);
  await server.connect(new StdioServerTransport(stdin, stdout));
  const client = new JsonRpcClient(stdin, stdout);
  await client.initialize();
  return {
    dataDir,
    setNow(date) {
      now = date;
    },
    async call(args, name = "trend_scout") {
      // The largest run can pass 10 s under the full coverage run on a busy PC: wait up to the test timeout.
      const response = await client.request("tools/call", { name, arguments: args }, 20_000);
      expect(response.error).toBeUndefined();
      const result = response.result as { content: { text: string }[]; structuredContent: unknown; isError?: boolean };
      const parsed = JSON.parse(result.content[0]?.text ?? "null") as unknown;
      expect(parsed).toEqual(result.structuredContent);
      expect(anyEnvelope.safeParse(parsed).success).toBe(true);
      const envelope = parsed as Out;
      expect(result.isError === true).toBe(!envelope.ok);
      return envelope;
    },
    async tools() {
      const response = await client.request("tools/list");
      return (response.result?.tools ?? []) as { name: string; description?: string }[];
    },
  };
}

/** Every file under `dir`, by path relative to it. Empty when the folder does not exist. */
export function filesUnder(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (folder: string): void => {
    let names: string[];
    try {
      names = readdirSync(folder);
    } catch {
      return;
    }
    for (const name of names) {
      const file = path.join(folder, name);
      if (statSync(file).isDirectory()) {
        walk(file);
      } else {
        out[path.relative(dir, file).split(path.sep).join("/")] = readFileSync(file, "utf8");
      }
    }
  };
  walk(dir);
  return out;
}
