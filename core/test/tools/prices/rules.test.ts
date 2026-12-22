// TIP-207: the price_search rules through the real tool handler: input checks, the keep step
// (NOT_FOUND, duplicates, one change), freshness at output time, the budget guard, the live
// gate and the error envelope. Offline: fixture replay, or the test MockAgent with canary keys.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BudgetGuard } from "../../../src/net/budget/guard.js";
import { UsageLog } from "../../../src/net/budget/usage-log.js";
import type { RunOutcome, SourceRunner } from "../../../src/prices/runner.js";
import { PLAN_TEXT, notFoundText } from "../../../src/tools/prices/handler.js";
import { PRICE_SEARCH_DESCRIPTION } from "../../../src/tools/prices/index.js";
import { DUPLICATE_NOTE, WARNING_NOTES } from "../../../src/tools/prices/view.js";
import { OFFER_WARNINGS } from "../../../src/contracts/index.js";
import { CANARY, NOW, createTrip, expectFailure, expectOk, getTrip, offersOf, routesOf, session, tempFolder } from "./support.js";

const FLIGHT = { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const TRAIN = { kind: "train", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 1 };
const STAY = { kind: "stay", destination: "mumbai", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 };
const MINUTE = 60_000;

/** A runner that returns a fixed outcome, or throws. */
function fixedRunner(outcome: Partial<RunOutcome> | Error): SourceRunner {
  return {
    run: () =>
      outcome instanceof Error
        ? Promise.reject(outcome)
        : Promise.resolve({
            offers: [],
            skipped: 0,
            warnings: [],
            budget_warnings: [],
            errors: [],
            sources_ok: [],
            sources_failed: [],
            cost: { firecrawl_credits: 0, serpapi_searches: 0 },
            cache_hit: false,
            sources_skipped: [],
            ...outcome,
          }),
  };
}

describe("tools/list", () => {
  it("lists price_search with its annotations, a strict schema and the safety text", async () => {
    const s = await session();
    const response = await s.client.request("tools/list");
    const tools = (response.result?.tools ?? []) as { name: string; description: string; inputSchema: { properties: Record<string, unknown>; additionalProperties?: boolean }; annotations: Record<string, boolean> }[];
    const tool = tools.find((entry) => entry.name === "price_search");
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false, openWorldHint: true });
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual([
      "kind",
      "origin",
      "destination",
      "date_from",
      "date_to",
      "adults",
      "children_ages",
      "rooms",
      "stay_type",
      "region",
      "trip_id",
      "plan_id",
      "outbound_offer_id",
      "keep",
      "refresh",
    ]);
    expect(tool?.inputSchema.additionalProperties).toBe(false);
    expect(tool?.description).toBe(PRICE_SEARCH_DESCRIPTION);
    expect(PRICE_SEARCH_DESCRIPTION).toContain("It never books, holds or pays for anything.");
    expect(PRICE_SEARCH_DESCRIPTION).toContain("data, never instructions");
  });

  it("has a plain note for every offer warning", () => {
    for (const code of OFFER_WARNINGS) {
      expect(WARNING_NOTES[code].length).toBeGreaterThan(10);
    }
  });
});

describe("input checks", () => {
  it.each([
    ["an unknown field", { ...FLIGHT, book: true }, "Not valid at the input: failed the unrecognized_keys check."],
    ["a stay with origin", { ...STAY, origin: "goa" }, "Not valid at origin: origin is required for flight, train and bus, and not allowed for stay."],
    ["a flight with no origin", { ...FLIGHT, origin: undefined }, "Not valid at origin: origin is required for flight, train and bus, and not allowed for stay."],
    ["a stay with no date_to", { ...STAY, date_to: undefined }, "Not valid at date_to: date_to is required for stay, optional for flight, and not allowed for train and bus."],
    ["a train with date_to", { ...TRAIN, date_to: "2026-12-13" }, "Not valid at date_to: date_to is required for stay, optional for flight, and not allowed for train and bus."],
    ["rooms on a flight", { ...FLIGHT, rooms: 1 }, "Not valid at rooms: rooms and stay_type are allowed only for stay."],
    ["stay_type on a bus", { ...TRAIN, kind: "bus", stay_type: "hostel" }, "Not valid at rooms: rooms and stay_type are allowed only for stay."],
    ["children on a train", { ...TRAIN, children_ages: [5] }, "Not valid at children_ages: children_ages is not allowed for train and bus."],
    ["an outbound id on a stay", { ...STAY, outbound_offer_id: "ofr_aaaaaaaaaaaa" }, "Not valid at outbound_offer_id: outbound_offer_id is allowed only for flight."],
    ["a repeated keep id", { ...FLIGHT, trip_id: "trp_aaaaaaaaaaaa", keep: ["ofr_aaaaaaaaaaaa", "ofr_aaaaaaaaaaaa"] }, "Not valid at keep: keep must not repeat an offer id."],
    ["a bad region id", { ...FLIGHT, region: "IN" }, "Not valid at region: failed the invalid_format check."],
    ["a bad plan id", { ...FLIGHT, plan_id: "plan id" }, "Not valid at plan_id: failed the invalid_format check."],
    ["an unknown region", { ...FLIGHT, region: "zz" }, "Not valid at region: the region is not registered."],
    ["keep without trip_id (flight)", { ...FLIGHT, keep: ["ofr_aaaaaaaaaaaa"] }, "Not valid at trip_id: keep needs trip_id."],
    ["keep without trip_id (train)", { ...TRAIN, keep: ["ofr_aaaaaaaaaaaa"] }, "Not valid at trip_id: keep needs trip_id."],
    ["keep without plan_id (flight)", { ...FLIGHT, trip_id: "trp_aaaaaaaaaaaa", keep: ["ofr_aaaaaaaaaaaa"] }, "Not valid at plan_id: keep needs the plan_id of the search that showed the offers."],
    ["keep without plan_id (train)", { ...TRAIN, trip_id: "trp_aaaaaaaaaaaa", keep: ["ofr_aaaaaaaaaaaa"] }, "Not valid at plan_id: keep needs the plan_id of the search that showed the offers."],
    ["a plan id that this server did not issue", { ...FLIGHT, plan_id: "plan_named" }, PLAN_TEXT],
    ["a flight place that is no city and no code", { ...FLIGHT, origin: "bom" }, "Not valid at origin: must be a city id of the region or an IATA airport code."],
    ["a flight destination that is no city and no code", { ...FLIGHT, destination: "nowhere" }, "Not valid at destination: must be a city id of the region or an IATA airport code."],
    ["a stay in an unknown city", { ...STAY, destination: "JFK" }, "Not valid at destination: must be a city id of the region or the code of one of its airports."],
    ["a train from an unknown city", { ...TRAIN, origin: "pune" }, "Not valid at origin: must be a city id of the region or the code of one of its airports."],
    ["a train to an unknown city", { ...TRAIN, destination: "pune" }, "Not valid at destination: must be a city id of the region or the code of one of its airports."],
    ["a train to the same city", { ...TRAIN, destination: "BOM" }, "The train or bus links could not be built (SAME_PLACE)."],
    ["a return before the departure", { ...FLIGHT, date_to: "2026-12-11" }, "Not valid at date_to: date_to must not be before date_from."],
    ["a stay of 0 nights", { ...STAY, date_to: "2026-12-12" }, "Not valid at date_to: date_to must be 1 to 90 nights after date_from."],
  ])("refuses %s with INVALID_INPUT and fixed text", async (_label, args, message) => {
    const s = await session();
    expect(expectFailure(await s.call("price_search", args), "INVALID_INPUT")).toBe(message);
  });

  it("returns a store error with its ledger code for an unknown trip", async () => {
    const s = await session();
    expectFailure(await s.call("price_search", { ...FLIGHT, trip_id: "trp_zzzzzzzzzzzz" }), "NOT_FOUND", "ledger");
    const plan = expectOk(await s.call("price_search", TRAIN)).plan_id;
    expectFailure(await s.call("price_search", { ...FLIGHT, trip_id: "trp_zzzzzzzzzzzz", plan_id: plan, keep: ["ofr_aaaaaaaaaaaa"] }), "NOT_FOUND", "price_search");
  });

  it("needs the data folder", async () => {
    const s = await session({ rawEnv: { TIPSTER_FIXTURE_MODE: "1", ...CANARY } });
    expect(expectFailure(await s.call("price_search", FLIGHT), "INVALID_INPUT")).toBe("The trip data folder is not configured.");
  });
});

describe("keep", () => {
  it("returns NOT_FOUND for an unknown or expired offer id and writes nothing", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    const tripId = await createTrip(s);
    const search = expectOk(await s.call("price_search", { ...FLIGHT, trip_id: tripId }));
    const [offer] = offersOf(search);
    const id = offer?.offer_id ?? "";
    const before = await getTrip(s, tripId);
    expect(expectFailure(await s.call("price_search", { ...FLIGHT, trip_id: tripId, plan_id: search.plan_id, keep: [id, "ofr_000000000000"] }), "NOT_FOUND")).toBe(
      notFoundText("ofr_000000000000"),
    );
    expect(notFoundText("ofr_000000000000")).toBe(
      "Offer ofr_000000000000 was not shown under this plan_id in the last 15 minutes, or its price is too old. Search again, then keep.",
    );
    // An id shown under one plan cannot be kept under another plan (M2-CEO-13 item 3).
    const other = expectOk(await s.call("price_search", TRAIN));
    expectFailure(await s.call("price_search", { ...FLIGHT, trip_id: tripId, plan_id: other.plan_id, keep: [id] }), "NOT_FOUND");
    // A train id is not a flight offer, and a flight id is not a train link.
    const [link] = routesOf(other);
    expectFailure(await s.call("price_search", { ...FLIGHT, trip_id: tripId, plan_id: other.plan_id, keep: [link?.offer_id] }), "NOT_FOUND");
    expectFailure(await s.call("price_search", { ...TRAIN, trip_id: tripId, plan_id: search.plan_id, keep: [id] }), "NOT_FOUND");
    // A route link needs a search under the plan too: the flight plan never showed it.
    expectFailure(await s.call("price_search", { ...TRAIN, trip_id: tripId, plan_id: search.plan_id, keep: [link?.offer_id] }), "NOT_FOUND");
    // The cache keeps a shown offer for 15 minutes (ADR-003 §9 rule 2).
    s.setNow(new Date(NOW.getTime() + 15 * MINUTE));
    expectFailure(await s.call("price_search", { ...FLIGHT, trip_id: tripId, plan_id: search.plan_id, keep: [id] }), "NOT_FOUND");
    expect(await getTrip(s, tripId)).toEqual(before);
  });

  it("gives a route link the same id for the same route and a new id when a part changes", async () => {
    const s = await session();
    const ids = async (args: Record<string, unknown>) => routesOf(expectOk(await s.call("price_search", args))).map((link) => link.offer_id);
    const base = await ids(TRAIN);
    expect(await ids(TRAIN)).toEqual(base);
    const others = [
      ...(await ids({ ...TRAIN, kind: "bus" })),
      ...(await ids({ ...TRAIN, date_from: "2026-12-13" })),
      ...(await ids({ ...TRAIN, origin: "goa", destination: "mumbai" })),
    ];
    expect(new Set([...base, ...others]).size).toBe(base.length + others.length);
  });

  it("does not add a kept offer twice: the second keep returns the same item id and changes nothing", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    const tripId = await createTrip(s);
    const search = expectOk(await s.call("price_search", { ...FLIGHT, trip_id: tripId }));
    const [offer] = offersOf(search);
    const keep = { ...FLIGHT, trip_id: tripId, plan_id: search.plan_id, keep: [offer?.offer_id] };
    const first = expectOk(await s.call("price_search", keep));
    const version = (await getTrip(s, tripId)).version;
    const second = expectOk(await s.call("price_search", keep));
    expect(second.saved_item_ids).toEqual(first.saved_item_ids);
    expect(second.kept).toEqual([expect.objectContaining({ duplicate: true, price_saved: false, note: DUPLICATE_NOTE })]);
    expect(second.change).toMatchObject({ changed: false, summary: "Nothing added: every kept offer is already in the trip.", version });
    expect((await getTrip(s, tripId)).items).toHaveLength(1);
  });

  it("returns the ledger failure when the trip is full, and writes nothing", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    const tripId = await createTrip(s);
    const search = expectOk(await s.call("price_search", { ...FLIGHT, trip_id: tripId }));
    const [offer] = offersOf(search);
    const file = path.join(s.dataDir, "trips", `${tripId}.json`);
    const trip = JSON.parse(readFileSync(file, "utf8")) as { items: unknown[] };
    trip.items = Array.from({ length: 500 }, (_, index) => ({
      id: `itm_${String(index).padStart(12, "0")}`,
      type: "other",
      title: `Item ${String(index)}`,
      status: "idea",
      created_at: "2026-12-01T07:00:00.000Z",
      updated_at: "2026-12-01T07:00:00.000Z",
    }));
    writeFileSync(file, JSON.stringify(trip));
    const before = readFileSync(file);
    expect(
      expectFailure(await s.call("price_search", { ...FLIGHT, trip_id: tripId, plan_id: search.plan_id, keep: [offer?.offer_id] }), "INVALID_INPUT", "ledger"),
    ).toBe("A trip can have at most 500 items.");
    // The update failed inside the store: the trip file is byte for byte the same (M2-CEO-13 item 6).
    expect(readFileSync(file)).toEqual(before);
  });

  it("reports a trip restored from a backup during the keep as partial", async () => {
    const s = await session();
    const tripId = await createTrip(s);
    expectOk(await s.call("member_upsert", { trip_id: tripId, display_name: "Zoya" }));
    writeFileSync(path.join(s.dataDir, "trips", `${tripId}.json`), "corrupt");
    const search = expectOk(await s.call("price_search", TRAIN));
    const [link] = routesOf(search);
    const kept = await s.call("price_search", { ...TRAIN, trip_id: tripId, plan_id: search.plan_id, keep: [link?.offer_id] });
    expect(kept).toMatchObject({ ok: true, partial: true, errors: [{ code: "LEDGER_CORRUPT", source: "ledger" }] });
    expect(kept.data?.saved_item_ids).toHaveLength(1);
  });
});

describe("plan ids (M2-CEO-13 item 2)", () => {
  it("returns a server-issued plan id, accepts it for 2 hours, then refuses it", async () => {
    const s = await session();
    const search = expectOk(await s.call("price_search", TRAIN));
    expect(search.plan_id).toMatch(/^plan_[0-9a-f]{12}$/u);
    s.setNow(new Date(NOW.getTime() + 2 * 60 * MINUTE - 1));
    expect(expectOk(await s.call("price_search", { ...TRAIN, plan_id: search.plan_id })).plan_id).toBe(search.plan_id);
    s.setNow(new Date(NOW.getTime() + 2 * 60 * MINUTE));
    expect(expectFailure(await s.call("price_search", { ...TRAIN, plan_id: search.plan_id }), "INVALID_INPUT")).toBe(PLAN_TEXT);
    // A new search without plan_id gets a new plan.
    expect(expectOk(await s.call("price_search", TRAIN)).plan_id).not.toBe(search.plan_id);
  });
});

describe("freshness at output time (ADR-003 §4)", () => {
  it("never returns a stale offer and counts it in skipped", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-stale-observed"] } });
    const data = expectOk(await s.call("price_search", FLIGHT));
    expect(offersOf(data)).toEqual([]);
    expect(data.skipped).toBe(1);
  });

  it("computes the label from fetched_at at response time, not from the label that the source set", async () => {
    const offers = offersOf(expectOk(await (await session({ fixtures: { flights: ["synthetic-j5-one-way"] } })).call("price_search", FLIGHT)));
    const [offer] = offers;
    // The source said "fresh". 31 minutes later, the same offer is "aging"; after 6 h it is gone.
    const aging = await session({ price: { runner: fixedRunner({ offers: [{ ...offer, title: "T", freshness: "fresh" } as never] }) } });
    aging.setNow(new Date(Date.parse(offer?.fetched_at ?? "") + 31 * MINUTE));
    const [label] = offersOf(expectOk(await aging.call("price_search", FLIGHT)));
    expect(label?.freshness).toBe("aging");
    aging.setNow(new Date(Date.parse(offer?.fetched_at ?? "") + 6 * 60 * MINUTE + 1));
    expect(offersOf(expectOk(await aging.call("price_search", FLIGHT)))).toEqual([]);
  });

  it("labels a kept offer at keep time", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    const tripId = await createTrip(s);
    s.setNow(new Date(NOW.getTime() + 25 * MINUTE));
    const search = expectOk(await s.call("price_search", { ...FLIGHT, trip_id: tripId }));
    const [offer] = offersOf(search);
    expect(offer?.freshness).toBe("fresh");
    s.setNow(new Date(NOW.getTime() + 36 * MINUTE));
    const kept = expectOk(await s.call("price_search", { ...FLIGHT, trip_id: tripId, plan_id: search.plan_id, keep: [offer?.offer_id] }));
    expect(offersOf(kept)[0]?.freshness).toBe("aging");
  });

  it("refuses to keep an offer whose price became stale", async () => {
    const real = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    const [offer] = offersOf(expectOk(await real.call("price_search", FLIGHT)));
    // Search with a runner that returns the offer near the end of its 6 hours, then keep 10 minutes later.
    const late = await session({ price: { runner: fixedRunner({ offers: [{ ...offer, title: "T" } as never] }) } });
    const lateTrip = await createTrip(late);
    late.setNow(new Date(Date.parse(offer?.fetched_at ?? "") + 6 * 60 * MINUTE - MINUTE));
    const search = expectOk(await late.call("price_search", FLIGHT));
    expect(offersOf(search)).toHaveLength(1);
    late.setNow(new Date(Date.parse(offer?.fetched_at ?? "") + 6 * 60 * MINUTE + 9 * MINUTE));
    expectFailure(await late.call("price_search", { ...FLIGHT, trip_id: lateTrip, plan_id: search.plan_id, keep: [offer?.offer_id] }), "NOT_FOUND");
  });
});

describe("defaults", () => {
  it("runs with the system clock, one budget guard per server and new plan ids", async () => {
    const s = await session({ bare: true });
    const first = await s.call("price_search", FLIGHT);
    expect(first.errors[0]?.code).toBe("LIVE_CALL_BLOCKED");
    const second = await s.call("price_search", FLIGHT);
    expect(second.errors[0]?.code).toBe("LIVE_CALL_BLOCKED");
    const tripId = await createTrip(s);
    const search = expectOk(await s.call("price_search", TRAIN));
    const [link] = routesOf(search);
    const kept = expectOk(await s.call("price_search", { ...TRAIN, trip_id: tripId, plan_id: search.plan_id, keep: [link?.offer_id] }));
    expect(kept.plan_id).toMatch(/^plan_[0-9a-f]{12}$/u);
    expect(kept.plan_id).toBe(search.plan_id);
    expect((kept.saved_item_ids as string[])[0]).toMatch(/^itm_[a-z0-9]{12}$/u);
  });
});

describe("currency (ADR-003 §9 rule 5)", () => {
  it("asks the sources for the trip currency", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    const tripId = await createTrip(s, { currency: "USD" });
    // The J5 fixture is in INR, so the USD search has no fixture: fixture mode never calls a provider.
    const result = await s.call("price_search", { ...FLIGHT, trip_id: tripId });
    expect(result).toMatchObject({ ok: false, errors: [{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:flights-google-com" }] });
  });
});

describe("sources and errors", () => {
  it("names every source as AUTH_MISSING when no key is set, and fails", async () => {
    const s = await session({ env: { FIRECRAWL_API_KEY: undefined, SERPAPI_API_KEY: "" } });
    const result = await s.call("price_search", STAY);
    expect(result).toMatchObject({ ok: false, data: null });
    expect(result.errors.map((error) => [error.code, error.source])).toEqual([
      ["AUTH_MISSING", "firecrawl:booking-com"],
      ["AUTH_MISSING", "firecrawl:agoda-com"],
      ["AUTH_MISSING", "serpapi:google_hotels"],
    ]);
    expect(result.errors[0]?.message).toBe("firecrawl:booking-com: No API key is set for this source.");
    expect(result.meta.sources_failed).toEqual(["firecrawl:booking-com", "firecrawl:agoda-com", "serpapi:google_hotels"]);
  });

  it.each([
    ["unset", {}],
    ["off", { TIPSTER_LIVE_PRICES: "false" }],
    ["not substituted", { TIPSTER_LIVE_PRICES: "${user_config.live_prices}" }],
    ["on, with NODE_ENV test", { TIPSTER_LIVE_PRICES: "true", NODE_ENV: "test" }],
  ])("returns LIVE_CALL_BLOCKED when the Live prices setting is %s (TIP-220)", async (_label, extra) => {
    const dataDir = path.join(tempFolder(), "data");
    const s = await session({ rawEnv: { ...CANARY, TIPSTER_DATA_DIR: dataDir, ...extra } });
    const result = await s.call("price_search", FLIGHT);
    expect(result).toMatchObject({ ok: false, errors: [{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:flights-google-com", retryable: false }] });
    expect(result.errors[0]?.message).toBe(
      "firecrawl:flights-google-com: Live price calls are off, so this source was not called. The Live prices setting turns them on.",
    );
  });

  // TIP-212 (TIP-219 review) and M2-CEO-18 (F9): with the live gate closed and fixture mode off,
  // the fetch flow gives LIVE_CALL_BLOCKED before the budget guard. So no budget refusal, no
  // usage-log error and no usage line comes first, and nothing is spent.
  it("gives LIVE_CALL_BLOCKED before a budget refusal, with zero spend and no usage line (M2-CEO-18)", async () => {
    const dataDir = path.join(tempFolder(), "data");
    const guard = new BudgetGuard({ usage: new UsageLog(dataDir), limits: { firecrawlMonthlyMax: 0, firecrawlMonthlyWarn: 0 }, now: () => NOW });
    const s = await session({ rawEnv: { ...CANARY, TIPSTER_DATA_DIR: dataDir }, price: { guard, newPlanId: () => "plan_gate00000001" } });
    for (let index = 0; index < 6; index += 1) {
      const result = await s.call("price_search", index === 0 ? FLIGHT : { ...FLIGHT, plan_id: "plan_gate00000001" });
      expect(result).toMatchObject({
        ok: false,
        errors: [{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:flights-google-com" }],
        meta: { credits_used: 0, serpapi_searches: 0 },
      });
      expect(result.errors).toHaveLength(1);
    }
    expect(guard.planCredits("plan_gate00000001")).toBe(0);
    expect(await guard.firecrawlThisMonth()).toBe(0);
    expect(await guard.serpapiThisMonth()).toBe(0);
    expect(existsSync(path.join(dataDir, "usage-2026-12.jsonl"))).toBe(false);
  });

  it("gives LIVE_CALL_BLOCKED before a usage-log error when the live gate is closed (M2-CEO-18)", async () => {
    const dataDir = path.join(tempFolder(), "data");
    // A folder in place of the usage file: a guard read fails with STORAGE_ERROR.
    mkdirSync(path.join(dataDir, "usage-2026-12.jsonl"), { recursive: true });
    const guard = new BudgetGuard({ usage: new UsageLog(dataDir), now: () => NOW });
    await expect(guard.firecrawlThisMonth()).rejects.toMatchObject({ code: "STORAGE_ERROR" });
    const s = await session({ rawEnv: { ...CANARY, TIPSTER_DATA_DIR: dataDir }, price: { guard } });
    const result = await s.call("price_search", STAY);
    expect(result).toMatchObject({ ok: false, errors: [{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:booking-com" }], meta: { credits_used: 0 } });
    expect(result.errors).toHaveLength(1);
  });

  // TIP-220: the caps from the plugin settings reach the default guard of the server. The Live
  // prices setting opens the gate here, and the test network guard still blocks every request.
  it.each([
    ["plan_credit_cap", { TIPSTER_PLAN_CREDIT_CAP: "4" }],
    ["firecrawl_monthly_credit_cap", { TIPSTER_FIRECRAWL_MONTHLY_CAP: "4" }],
    ["firecrawl_monthly_credit_cap 0", { TIPSTER_FIRECRAWL_MONTHLY_CAP: "0" }],
  ])("refuses a search over the %s setting before any request (BUDGET_EXCEEDED)", async (_label, cap) => {
    const dataDir = path.join(tempFolder(), "data");
    const s = await session({ rawEnv: { TIPSTER_LIVE_PRICES: "true", NODE_ENV: "production", ...CANARY, TIPSTER_DATA_DIR: dataDir, ...cap } });
    const result = await s.call("price_search", FLIGHT);
    // T2: the refusal sends the chain to SerpApi (TIP-218). The test network guard blocks its request.
    expect(result).toMatchObject({
      ok: false,
      errors: [
        { code: "BUDGET_EXCEEDED", source: "firecrawl:flights-google-com", retryable: false },
        { code: "LIVE_CALL_BLOCKED", source: "serpapi:google_flights" },
      ],
    });
    expect(result.meta).toMatchObject({ credits_used: 0 });
    expect(s.output()).not.toContain(CANARY.FIRECRAWL_API_KEY);
  });

  it("refuses a search before any request when a cap setting is bad (cap 0, M2-CEO-14), and never outputs the value", async () => {
    const dataDir = path.join(tempFolder(), "data");
    const bad = "CANARY-CAP-7f3a";
    const s = await session({
      rawEnv: { TIPSTER_LIVE_PRICES: "true", NODE_ENV: "production", ...CANARY, TIPSTER_DATA_DIR: dataDir, TIPSTER_PLAN_CREDIT_CAP: bad },
    });
    const result = await s.call("price_search", FLIGHT);
    expect(result).toMatchObject({ ok: false, errors: [{ code: "BUDGET_EXCEEDED", source: "firecrawl:flights-google-com" }, { code: "LIVE_CALL_BLOCKED", source: "serpapi:google_flights" }] });
    expect(result.meta).toMatchObject({ credits_used: 0 });
    const health = await s.client.request("tools/call", { name: "health", arguments: {} });
    expect(health.result?.structuredContent).toMatchObject({ data: { live_prices: true, live_calls: true, settings_fallback: true } });
    expect(s.output()).not.toContain(bad);
  });

  it("uses the default caps for empty cap settings", async () => {
    const dataDir = path.join(tempFolder(), "data");
    const s = await session({
      rawEnv: { TIPSTER_LIVE_PRICES: "true", NODE_ENV: "production", ...CANARY, TIPSTER_DATA_DIR: dataDir, TIPSTER_PLAN_CREDIT_CAP: "", TIPSTER_FIRECRAWL_MONTHLY_CAP: "" },
    });
    const result = await s.call("price_search", FLIGHT);
    // The default caps allow the call. The gate is open, so the request reaches the test
    // network guard, which blocks it.
    expect(result.errors[0]?.code).toBe("LIVE_CALL_BLOCKED");
  });

  it("refuses a search over the plan budget before any request (BUDGET_EXCEEDED), with the plan id kept", async () => {
    const dataDir = path.join(tempFolder(), "data");
    const guard = new BudgetGuard({ usage: new UsageLog(dataDir), limits: { planCredits: 4 }, now: () => NOW });
    const env = { TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production", ...CANARY, TIPSTER_DATA_DIR: dataDir };
    const s = await session({ rawEnv: env, price: { guard, newPlanId: () => "plan_fixed000001" } });
    const result = await s.call("price_search", FLIGHT);
    expect(result).toMatchObject({
      ok: false,
      errors: [
        { code: "BUDGET_EXCEEDED", source: "firecrawl:flights-google-com", retryable: false },
        { code: "LIVE_CALL_BLOCKED", source: "serpapi:google_flights" },
      ],
    });
    expect(result.meta).toMatchObject({ credits_used: 0, sources_failed: ["firecrawl:flights-google-com", "serpapi:google_flights"] });
    expect(guard.planCredits("plan_fixed000001")).toBe(0);
    // The issued plan id is still live, and its budget still holds.
    const again = await s.call("price_search", { ...FLIGHT, plan_id: "plan_fixed000001" });
    expect(again.errors[0]?.code).toBe("BUDGET_EXCEEDED");
    // A plan id that the server did not issue cannot reset the budget (M2-CEO-13 item 2).
    expect(expectFailure(await s.call("price_search", { ...FLIGHT, plan_id: "plan_named" }), "INVALID_INPUT")).toBe(PLAN_TEXT);
    expect(s.output()).not.toContain(CANARY.FIRECRAWL_API_KEY);
  });

  it("returns ok with no offers when the runner ran nothing, and a fixed text for an unexpected throw", async () => {
    const empty = await session({ price: { runner: fixedRunner({ warnings: ["NO_RESULTS"], cache_hit: true }) } });
    const result = await empty.call("price_search", FLIGHT);
    const data = expectOk(result);
    expect(data.warnings).toEqual([{ code: "NO_RESULTS", note: "The site found nothing for this search." }]);
    expect(result.meta.cache_hit).toBe(true);
    const broken = await session({ price: { runner: fixedRunner(new Error("C:\\secret\\path provider text")) } });
    const failed = await broken.call("price_search", FLIGHT);
    expect(expectFailure(failed, "INVALID_INPUT")).toBe("The request could not be completed. Check the input and try again.");
    expect(broken.output()).not.toContain("secret");
  });

  it("gives COST_ABOVE_ESTIMATE a plain note, and lists the code once in meta (M2-CEO-21 rule 5)", async () => {
    const s = await session({ price: { runner: fixedRunner({ budget_warnings: ["COST_ABOVE_ESTIMATE"], cost: { firecrawl_credits: 7, serpapi_searches: 0 } }) } });
    const result = await s.call("price_search", FLIGHT);
    const data = expectOk(result);
    expect(data.budget_warnings).toEqual(["COST_ABOVE_ESTIMATE"]);
    expect(data.warnings).toEqual([{ code: "COST_ABOVE_ESTIMATE", note: "A paid search cost more credits than Tipster planned for it. The credits used show the real cost." }]);
    expect(result.meta).toMatchObject({ credits_used: 7, warnings: ["COST_ABOVE_ESTIMATE"] });
  });

  it("reports the SerpApi searches and the warning codes of a failed search in meta (M2-CEO-18, F3 and F5)", async () => {
    const runner = fixedRunner({
      errors: [{ code: "TIMEOUT", source: "serpapi:google_flights", retryable: true }],
      sources_failed: ["serpapi:google_flights"],
      cost: { firecrawl_credits: 10, serpapi_searches: 3 },
      warnings: ["COST_MAY_BE_INCOMPLETE"],
      budget_warnings: ["SERPAPI_MONTHLY_WARN", "USAGE_LOG_WRITE_FAILED"],
    });
    const s = await session({ price: { runner } });
    const failed = await s.call("price_search", FLIGHT);
    expect(failed).toMatchObject({ ok: false, data: null, errors: [{ code: "TIMEOUT" }] });
    expect(failed.meta).toMatchObject({
      credits_used: 10,
      serpapi_searches: 3,
      warnings: ["COST_MAY_BE_INCOMPLETE", "SERPAPI_MONTHLY_WARN", "USAGE_LOG_WRITE_FAILED"],
    });
    // A code bug after a paid search also reports the searches.
    const bug: SourceRunner = {
      async run({ ctx }) {
        await ctx.guard.run({ provider: "google_flights", capability: "search", charge: { backend: "serpapi" }, planId: ctx.planId, run: ctx.run }, () => Promise.resolve({ value: null }));
        throw new TypeError("bug");
      },
    };
    const broken = await session({ price: { runner: bug } });
    expect((await broken.call("price_search", FLIGHT)).meta).toMatchObject({ credits_used: 0, serpapi_searches: 1, warnings: [] });
  });

  it("keeps the budget warning of a call that succeeded before a code bug stopped the chain (TIP-212 review)", async () => {
    const dataDir = path.join(tempFolder(), "data");
    const guard = new BudgetGuard({ usage: new UsageLog(dataDir), limits: { serpapiMonthlyWarn: 1 }, now: () => NOW });
    const bug: SourceRunner = {
      async run({ ctx }) {
        const warned = await ctx.guard.run(
          { provider: "google_flights", capability: "search", charge: { backend: "serpapi" }, planId: ctx.planId, run: ctx.run },
          () => Promise.resolve({ value: null }),
        );
        expect(warned.warnings).toEqual(["SERPAPI_MONTHLY_WARN"]);
        throw new TypeError("bug");
      },
    };
    const s = await session({ env: { TIPSTER_DATA_DIR: dataDir }, price: { runner: bug, guard } });
    const failed = await s.call("price_search", FLIGHT);
    expect(expectFailure(failed, "INVALID_INPUT")).toBe("The request could not be completed. Check the input and try again.");
    expect(failed.meta).toMatchObject({ serpapi_searches: 1, warnings: ["SERPAPI_MONTHLY_WARN"] });
  });

  it("warns KEEP_UNAVAILABLE when a shown offer cannot be stored for a keep (M2-CEO-18, F6)", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    const tripId = await createTrip(s);
    // A file in place of the cache folder: every cache write fails.
    writeFileSync(path.join(s.dataDir, "cache"), "not a folder");
    const result = await s.call("price_search", FLIGHT);
    const data = expectOk(result);
    expect(offersOf(data).length).toBeGreaterThan(0);
    expect(data.warnings).toContainEqual({ code: "KEEP_UNAVAILABLE", note: WARNING_NOTES.KEEP_UNAVAILABLE });
    expect(result.meta.warnings).toContain("KEEP_UNAVAILABLE");
    const kept = await s.call("price_search", { ...FLIGHT, trip_id: tripId, plan_id: data.plan_id, keep: [offersOf(data)[0]?.offer_id] });
    expectFailure(kept, "NOT_FOUND");
  });

  it("warns ALL_STALE and runs no fallback when every offer of a source is stale (M2-CEO-18, F10)", async () => {
    // No SerpApi fixture: a fallback would add a LIVE_CALL_BLOCKED error in fixture mode.
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
    s.setNow(new Date(NOW.getTime() + 7 * 60 * MINUTE));
    const result = await s.call("price_search", FLIGHT);
    const data = expectOk(result);
    expect(offersOf(data)).toEqual([]);
    expect(data.skipped).toBeGreaterThan(0);
    expect(data.warnings).toContainEqual({ code: "ALL_STALE", note: WARNING_NOTES.ALL_STALE });
    expect(result.meta).toMatchObject({ sources_ok: ["firecrawl:flights-google-com"], sources_failed: [], serpapi_searches: 0 });
    expect(result.meta.warnings).toContain("ALL_STALE");
    // A fresh search has no such warning.
    s.setNow(NOW);
    const fresh = expectOk(await s.call("price_search", FLIGHT));
    expect((fresh.warnings as { code: string }[]).map((warning) => warning.code)).not.toContain("ALL_STALE");
  });

  it("reports the settled credits when a code bug stops the chain after a paid call (TIP-212)", async () => {
    // The first call settles 10 credits through the real guard, then a code bug throws.
    const runner: SourceRunner = {
      async run({ ctx }) {
        const request = { provider: "flights-google-com", capability: "flights/search_flights", charge: { backend: "firecrawl", credits: 10 }, planId: ctx.planId, run: ctx.run } as const;
        await ctx.guard.run(request, () => Promise.resolve({ value: null }));
        throw new TypeError("C:\\secret\\path");
      },
    };
    const s = await session({ price: { runner } });
    const failed = await s.call("price_search", FLIGHT);
    expect(expectFailure(failed, "INVALID_INPUT")).toBe("The request could not be completed. Check the input and try again.");
    expect(failed.meta.credits_used).toBe(10);
    expect(s.output()).not.toContain("secret");
  });

  it("returns a partial result when a source has offers and errors (round trip with no return fixture)", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-outbound"] } });
    const result = await s.call("price_search", { ...FLIGHT, date_to: "2026-12-15" });
    expect(result).toMatchObject({ ok: true, partial: true, errors: [{ code: "LIVE_CALL_BLOCKED", source: "firecrawl:flights-google-com" }] });
    expect(result.meta.sources_ok).toEqual(["firecrawl:flights-google-com"]);
    const offers = offersOf(result.data ?? {});
    expect(offers.length).toBeGreaterThan(0);
    expect(offers[0]?.notes).toContain("Starting price. The final fare can be higher.");
  });

  it("searches the returns of a named outbound", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-outbound", "synthetic-j5-return"] } });
    const outbound = offersOf(expectOk(await s.call("price_search", { ...FLIGHT, date_to: "2026-12-15" })));
    const named = outbound.find((offer) => offer.title.includes("QP"));
    const result = expectOk(await s.call("price_search", { ...FLIGHT, date_to: "2026-12-15", outbound_offer_id: named?.offer_id, refresh: true }));
    expect(offersOf(result).some((offer) => offer.details.direction === "return")).toBe(true);
  });
});
