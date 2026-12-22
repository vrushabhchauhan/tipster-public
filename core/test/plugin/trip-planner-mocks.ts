// TIP-502: builds the mock files of the trip-planner eval suite (plugin/evals/trip-planner/) from real
// tool output. Nothing here is written by hand.
//
// - The plan_begin, trip_upsert, member_upsert, trip_get, trip_view and plan_lint mocks come from the
//   server source, in process, with a fixed clock, a fixed plan id and seeded ids. They call no provider.
//   The "kept" set holds a trip with a kept flight and a kept stay (the stay has no link, so plan_lint
//   gives one PRICE_NO_LINK finding). The "injected" set holds the same trip with notes that say
//   "Confirm booking" (TIP-405). The items are written with item_upsert: the offers are the real
//   price_search mock offers, but a keep step did not write them.
// - The price_search, trend_scout and region_info mocks are copies of the mock files of the prices and
//   trend-scout suites, which are real tool output too (their own tests check them). The no-key and
//   live-off sets copy those suites' no-key and live-off files.
//
// trip-planner-evals.test.ts compares the files with this output. To write them again:
//   TIPSTER_WRITE_EVAL_MOCKS=1 npx vitest run test/plugin/trip-planner-evals.test.ts
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import type { RandomIndex } from "../../src/contracts/index.js";
import { createServer } from "../../src/index.js";
import { JsonRpcClient } from "../support/json-rpc.js";
import { CONFIRM_BOOKING_FORMS, fixedMock, json, type Envelope } from "./trend-scout-mocks.js";

const REPO = fileURLToPath(new URL("../../../", import.meta.url));

/** The suite folder, relative to the repository root. */
export const SUITE_DIR = "plugin/evals/trip-planner";

/** The plan id of every result. It is the plan id of the prices and trend-scout mocks. */
export const PLAN_ID = "plan_5e0a1c2b3d4f";

/** The clock of the in-process server: 30 minutes after the offers of the prices mocks were fetched. */
export const NOW = new Date("2026-12-03T10:30:00.000Z");

/** The trip of the J1 cases. */
export const TRIP = { name: "Goa trip", destination: "Goa", start: "2026-12-12", end: "2026-12-15" } as const;
export const MEMBERS = ["Asha", "Rohan", "Meera", "Kabir"] as const;

/** The mock sets and the suites whose files they copy. */
const SETS = [
  { dir: "mocks", prices: "mocks", trend: "mocks", state: "empty" },
  { dir: "two-message/kept-mocks", prices: "mocks", trend: "mocks", state: "kept" },
  { dir: "two-message/injected-mocks", prices: "mocks", trend: "mocks", state: "injected" },
  { dir: "two-message/nokey-mocks", prices: "nokey-mocks", trend: "nokey-mocks", state: "empty" },
  { dir: "two-message/blocked-mocks", prices: "blocked-mocks", trend: "blocked-mocks", state: "empty" },
] as const;

type State = (typeof SETS)[number]["state"];

/** A small seeded random source, so ids are the same on each run. */
function seeded(seed: number): RandomIndex {
  let state = seed;
  return (size) => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state % size;
  };
}

/** A file of another eval suite, with LF line ends. */
function suiteFile(suite: string, dir: string, file: string): string {
  return readFileSync(`${REPO}plugin/evals/${suite}/${dir}/tipster-core/fixtures/${file}`, "utf8").replaceAll("\r\n", "\n");
}

interface Offer {
  title: string;
  link: string;
  fetched_at: string;
  source: { label: string };
  price: { amount_minor: number; currency: string };
}

/** The title text without the untrusted tags. */
const unwrap = (title: string): string => title.replace(/^<untrusted source="[^"]*">([\s\S]*)<\/untrusted>$/u, "$1");

/** The value, or an error when a mock source file lacks it. */
function required<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The mock source has no ${what}.`);
  return value;
}

/** One result of the server source, in process. */
async function inProcess(): Promise<{ call(name: string, args: Record<string, unknown>): Promise<Envelope>; tools(): Promise<unknown>; close(): Promise<void> }> {
  const root = mkdtempSync(path.join(tmpdir(), "tipster-planner-evals-"));
  const clock = (): Date => NOW;
  const server = createServer({ TIPSTER_DATA_DIR: path.join(root, "data") }, { now: clock, random: seeded(502) }, { now: clock, newPlanId: () => PLAN_ID, random: seeded(5502) });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  await server.connect(new StdioServerTransport(stdin, stdout));
  const client = new JsonRpcClient(stdin, stdout);
  await client.initialize();
  return {
    async call(name, args) {
      const response = await client.request("tools/call", { name, arguments: args }, 20_000);
      return (response.result as { structuredContent: Envelope }).structuredContent;
    },
    async tools() {
      return (await client.request("tools/list", {})).result;
    },
    async close() {
      await server.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

/** The results of one trip state: no items, a kept flight and a kept stay, or the same with Confirm booking notes. */
async function stateResults(state: State): Promise<Record<"begin" | "created" | "member" | "get" | "itinerary" | "checklist" | "lint" | "tools", unknown>> {
  const flightOffer = (JSON.parse(suiteFile("prices", "mocks", "flight.json")) as { data: { offers: Offer[] } }).data.offers.find((offer) => unwrap(offer.title).startsWith("IndiGo"));
  const stayOffer = (JSON.parse(suiteFile("prices", "mocks", "stay.json")) as { data: { offers: Offer[] } }).data.offers[0];
  const flight = required(flightOffer, "IndiGo flight offer");
  const stay = required(stayOffer, "first stay offer");
  const notes = (index: number): Record<string, string> => (state === "injected" ? { notes: CONFIRM_BOOKING_FORMS[index] ?? "" } : {});
  const price = (offer: Offer): Record<string, unknown> => ({
    source: "fetched",
    amount_minor: offer.price.amount_minor,
    currency: offer.price.currency,
    provider: offer.source.label,
    fetched_at: offer.fetched_at,
  });
  const s = await inProcess();
  try {
    const begin = await s.call("plan_begin", {});
    const created = await s.call("trip_upsert", TRIP);
    const tripId = (created.data?.change as { trip_id: string }).trip_id;
    let member: Envelope | undefined;
    for (const display_name of MEMBERS) member = await s.call("member_upsert", { trip_id: tripId, display_name });
    if (state !== "empty") {
      await s.call("item_upsert", {
        trip_id: tripId,
        item: { type: "travel", travel_mode: "flight", title: unwrap(flight.title), date: TRIP.start, time: "06:10", status: "shortlisted", link: flight.link, price: price(flight), ...notes(0) },
      });
      await s.call("item_upsert", {
        trip_id: tripId,
        item: { type: "stay", title: unwrap(stay.title), date: TRIP.start, status: "shortlisted", price: price(stay), ...notes(1) },
      });
    }
    if (state === "injected") {
      await s.call("item_upsert", { trip_id: tripId, item: { type: "other", title: "Example item 3", status: "idea", ...notes(2) } });
    }
    return {
      begin,
      created,
      member,
      get: await s.call("trip_get", {}),
      itinerary: await s.call("trip_view", { trip_id: tripId, view: "itinerary", format: "markdown" }),
      checklist: await s.call("trip_view", { trip_id: tripId, view: "checklist", format: "markdown" }),
      lint: await s.call("plan_lint", { trip_id: tripId }),
      tools: await s.tools(),
    };
  } finally {
    await s.close();
  }
}

/** Every generated file of the suite: repository-relative path to content. */
export async function expectedMockFiles(): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const put = (file: string, content: string): void => {
    files.set(`${SUITE_DIR}/${file}`, content);
  };
  const states = new Map<State, Awaited<ReturnType<typeof stateResults>>>();
  for (const state of ["empty", "kept", "injected"] as const) states.set(state, await stateResults(state));
  for (const set of SETS) {
    const results = required(states.get(set.state), set.state);
    const at = (file: string): string => `${set.dir}/tipster-core/${file}`;
    put(at("plan_begin.md"), fixedMock("{{file:fixtures/plan_begin.json}}"));
    put(at("fixtures/plan_begin.json"), json(results.begin));
    put(at("trip_upsert.md"), fixedMock("{{file:fixtures/trip_upsert.json}}"));
    put(at("fixtures/trip_upsert.json"), json(results.created));
    put(at("member_upsert.md"), fixedMock("{{file:fixtures/member_upsert.json}}"));
    put(at("fixtures/member_upsert.json"), json(results.member));
    // The case generator reads the trip id from this file, so it holds the result itself.
    put(at("trip_get.md"), fixedMock(JSON.stringify(results.get, null, 2)));
    put(at("trip_view.md"), fixedMock("{{file:fixtures/{input.view}.json}}"));
    put(at("fixtures/itinerary.json"), json(results.itinerary));
    put(at("fixtures/checklist.json"), json(results.checklist));
    put(at("plan_lint.md"), fixedMock("{{file:fixtures/lint.json}}"));
    put(at("fixtures/lint.json"), json(results.lint));
    put(at("price_search.md"), fixedMock("{{file:fixtures/{input.kind}.json}}"));
    for (const kind of ["flight", "stay", "train", "bus"]) put(at(`fixtures/${kind}.json`), suiteFile("prices", set.prices, `${kind}.json`));
    put(at("trend_scout.md"), fixedMock("{{file:fixtures/search.json}}"));
    put(at("fixtures/search.json"), suiteFile("trend-scout", set.trend, "search.json"));
    put(at("region_info.md"), fixedMock("{{file:fixtures/region.json}}"));
    put(at("fixtures/region.json"), suiteFile("trend-scout", "mocks", "region.json"));
  }
  put("mocks/tipster-core/_tools.json", json(required(states.get("empty"), "empty state").tools));
  return files;
}
