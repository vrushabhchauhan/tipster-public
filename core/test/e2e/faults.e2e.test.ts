// TIP-503: fault injection. Each fault gives the documented error code and leaves the data intact.
//
// Faults of the ledger, the plan id, the budget, the lint, a second server process and a restart
// run on the BUILT bundle. Faults of a provider answer (schema drift, a 500, a 429) need a fixture
// replay, which the bundle has no way to load, so they run on the fixture server with a temp copy
// of the fixtures in which one file is changed. The committed core/fixtures are never edited.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { PLAN_TEXT } from "../../src/tools/prices/handler.js";
import {
  type Bundle,
  daysFromToday,
  E2E_TIMEOUT_MS,
  editFixture,
  expectFailure,
  FIXTURES_ROOT,
  getTrip,
  GOA,
  J5_FIXTURES,
  j5FixtureRoot,
  obj,
  seedFixture,
  snapshotDir,
  startBundle,
  startFixtureServer,
  tempRoot,
  tripFiles,
} from "./support.js";

const FLIGHT = { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const STAY = { kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 };
const HOUR = 60 * 60_000;

const freshDataDir = () => path.join(tempRoot(), "data");

/** A train search for a day ahead of the real clock, for the bundle. */
function trainSearch(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: "train", origin: "mumbai", destination: "goa", date_from: daysFromToday(9), adults: 2, ...extra };
}

describe("E2E faults of the ledger (the data stays intact)", { timeout: E2E_TIMEOUT_MS }, () => {
  it("LEDGER_CORRUPT: restores a corrupt trip file from the newest backup and keeps the corrupt copy", async () => {
    const dataDir = freshDataDir();
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_cruise000001", status: "shortlisted" });
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_spice0000001", status: "shortlisted" });
    writeFileSync(path.join(dataDir, "trips", `${GOA}.json`), "{ broken");
    const restored = await bundle.call("trip_get", { trip_id: GOA });
    expect(restored).toMatchObject({ ok: true, partial: true });
    expect(restored.errors.map((error) => error.code)).toEqual(["LEDGER_CORRUPT"]);
    expect(tripFiles(dataDir)).toContain(`${GOA}.corrupt.json`);
    expect((await getTrip(bundle, GOA)).items.find((item) => item.id === "itm_cruise000001")?.status).toBe("shortlisted");
    await bundle.close();
  });

  it("ILLEGAL_TRANSITION and an unknown member change nothing", async () => {
    const dataDir = freshDataDir();
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    const before = snapshotDir(dataDir);
    expectFailure(await bundle.call("item_status", { trip_id: GOA, item_id: "itm_flights00001", status: "pending" }), "ILLEGAL_TRANSITION");
    expectFailure(await bundle.call("item_status", { trip_id: GOA, item_id: "itm_scooter00001", status: "paid", amount: { amount_minor: 1000 }, payer_id: "mem_nobody01" }), "INVALID_INPUT");
    expectFailure(await bundle.call("member_remove", { trip_id: GOA, member_id: "mem_nobody01" }), "NOT_FOUND");
    expect(snapshotDir(dataDir)).toEqual(before);
    await bundle.close();
  });
});

describe("E2E faults of the plan id and the budget", { timeout: E2E_TIMEOUT_MS }, () => {
  it("an unknown plan_id is INVALID_INPUT in price_search and place_lookup, and the trip is not written", async () => {
    const dataDir = freshDataDir();
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir, { ledgerOnly: false, expectBlocked: true });
    const before = snapshotDir(dataDir);
    const fake = "plan_000000000000";
    for (const [tool, args] of [
      ["price_search", trainSearch({ plan_id: fake })],
      ["price_search", trainSearch({ plan_id: fake, trip_id: GOA, keep: ["ofr_000000000000"] })],
      ["place_lookup", { name: "Anjuna Cafe", city: "goa", plan_id: fake }],
    ] as const) {
      const result = await bundle.call(tool, args);
      expect(expectFailure(result, "INVALID_INPUT")).toBe(PLAN_TEXT);
      expect(result.errors[0]?.source).toBe(tool);
    }
    expect(snapshotDir(dataDir)).toEqual(before);
    await bundle.close();
  });

  it("an expired plan_id (2 hours and 1 minute old) is INVALID_INPUT in price_search, place_lookup and a trend keep, with the trip intact", async () => {
    const s = await startFixtureServer({ root: j5FixtureRoot(), trends: true, fixtures: J5_FIXTURES });
    const tripId = (await s.ok("trip_upsert", { name: "Goa trip", destination: "Goa", start: "2026-12-12", end: "2026-12-15" })).subject_id as string;
    const search = await s.ok("price_search", FLIGHT);
    const scout = await s.ok("trend_scout", { city: "goa", window_days: 14, plan_id: search.plan_id });
    const before = snapshotDir(s.dataDir);

    s.setNow(new Date(Date.parse("2026-12-07T10:00:00.000Z") + 2 * HOUR + 60_000));
    const stale = await s.call("price_search", { ...FLIGHT, plan_id: search.plan_id });
    expect(expectFailure(stale, "INVALID_INPUT")).toBe(PLAN_TEXT);
    const keep = await s.call("trend_scout", { trip_id: tripId, plan_id: search.plan_id, keep: [(scout.places as { id: string }[])[0]?.id] });
    expect(expectFailure(keep, "INVALID_INPUT")).toBe(PLAN_TEXT);
    expectFailure(await s.call("place_lookup", { name: "Anjuna Cafe", city: "goa", plan_id: search.plan_id }), "INVALID_INPUT");
    expect(snapshotDir(s.dataDir)).toEqual(before);
    await s.close();

    function expectFailure(envelope: { ok: boolean; data: unknown; errors: { code: string; message: string }[] }, code: string): string {
      expect(envelope).toMatchObject({ ok: false, data: null });
      expect(envelope.errors.map((error) => error.code)).toEqual([code]);
      return envelope.errors[0]?.message ?? "";
    }
  });

  it("BUDGET_EXCEEDED: a plan past its credit cap is refused before any request and spends nothing", async () => {
    // This runs on the fixture server, not on the bundle, so the live gate is open only in an env
    // object that the test injects: fixture mode off, the live switch on, NODE_ENV=production and a
    // made-up Firecrawl key. The call reaches the budget guard, whose plan cap is 4 credits, and the
    // guard refuses it before it leaves the process. close() checks that the test network guard saw
    // no request.
    const s = await startFixtureServer({
      fixtures: {},
      env: { TIPSTER_FIXTURE_MODE: undefined, TIPSTER_LIVE_PRICES: "true", NODE_ENV: "production", TIPSTER_PLAN_CREDIT_CAP: "4", SERPAPI_API_KEY: undefined, GOOGLE_PLACES_API_KEY: undefined },
    });
    const planId = (await s.ok("plan_begin")).plan_id as string;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const result = await s.call("price_search", { ...FLIGHT, plan_id: planId });
      expect(result).toMatchObject({ ok: false, data: null, meta: { credits_used: 0 } });
      expect(result.errors.map((error) => [error.code, error.source])).toEqual([
        ["BUDGET_EXCEEDED", "firecrawl:flights-google-com"],
        ["AUTH_MISSING", "serpapi:google_flights"],
      ]);
    }
    // The usage log holds only the refusals: nothing was sent, no attempt was made, nothing was spent.
    const files = readdirSync(s.dataDir).filter((name) => name.startsWith("usage-"));
    expect(files).toHaveLength(1);
    const lines = readFileSync(path.join(s.dataDir, files[0] ?? ""), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatchObject({ outcome: "BUDGET_EXCEEDED", sent: false, attempts: 0, credits: 0, searches: 0 });
    }
    expect(s.guard.planCredits(planId)).toBe(0);
    await s.close();
  });

  it("in fixture mode the guard is never reached: a 1-credit plan cap does not stop a replayed search, and nothing is spent", async () => {
    // This is why the BUDGET_EXCEEDED scenario above turns fixture mode off: fixture mode bills nothing.
    const s = await startFixtureServer({ root: j5FixtureRoot(), fixtures: J5_FIXTURES, env: { TIPSTER_PLAN_CREDIT_CAP: "1" } });
    const result = await s.call("price_search", FLIGHT);
    expect(result).toMatchObject({ ok: true, partial: false, meta: { credits_used: 0 } });
    expect(s.guard.planCredits(result.data?.plan_id as string)).toBe(0);
    await s.close();
  });
});

describe("E2E faults of a provider answer, in fixture mode", { timeout: E2E_TIMEOUT_MS }, () => {
  it("SCHEMA_DRIFT: a drifted Firecrawl answer gives a partial result that keeps the SerpApi offers, and the trip is unchanged", async () => {
    const s = await startFixtureServer({
      fixtures: {
        firecrawl: [["flights-google-com-flights-search-flights", "synthetic-schema-drift"]],
        serpapi: [["google-flights", "synthetic-j5-one-way"]],
      },
      // The committed SerpApi fixture is for 3 Dec: the clock of this scenario is that day.
      now: new Date("2026-12-03T10:00:00.000Z"),
    });
    const result = await s.call("price_search", FLIGHT);
    expect(result).toMatchObject({ ok: true, partial: true });
    expect(result.errors.map((error) => [error.code, error.source])).toEqual([["SCHEMA_DRIFT", "firecrawl:flights-google-com"]]);
    expect(result.meta).toMatchObject({ sources_ok: ["serpapi:google_flights"], sources_failed: ["firecrawl:flights-google-com"], credits_used: 0 });
    expect((result.data?.offers as unknown[]).length).toBeGreaterThan(0);
    await s.close();
  });

  it("UPSTREAM_ERROR: a Firecrawl 500 gives a partial result that keeps the SerpApi offers", async () => {
    const s = await startFixtureServer({
      fixtures: {
        firecrawl: [["flights-google-com-flights-search-flights", "synthetic-upstream-500"]],
        serpapi: [["google-flights", "synthetic-j5-one-way"]],
      },
      now: new Date("2026-12-03T10:00:00.000Z"),
    });
    const result = await s.call("price_search", FLIGHT);
    expect(result).toMatchObject({ ok: true, partial: true, errors: [{ code: "UPSTREAM_ERROR", source: "firecrawl:flights-google-com", retryable: true }] });
    expect(result.meta.sources_ok).toEqual(["serpapi:google_flights"]);
    await s.close();
  });

  it("RATE_LIMITED: an Agoda answer changed to a 429 in a temp copy keeps the Booking.com offers and says which source failed", async () => {
    const root = j5FixtureRoot();
    const agoda = ["agoda-com-hotels-search", "synthetic-j5-goa"] as const;
    editFixture(root, "firecrawl", agoda, (fixture) => {
      Object.assign(obj(fixture, "response"), { status: 429, body: {} });
    });
    const s = await startFixtureServer({ root, fixtures: J5_FIXTURES });
    const result = await s.call("price_search", STAY);
    expect(result).toMatchObject({ ok: true, partial: true });
    expect(result.errors.map((error) => [error.code, error.source])).toEqual([["RATE_LIMITED", "firecrawl:agoda-com"]]);
    expect(result.meta).toMatchObject({ sources_ok: ["firecrawl:booking-com"], sources_failed: ["firecrawl:agoda-com"] });
    const providers = new Set((result.data?.offers as { source: { provider: string } }[]).map((offer) => offer.source.provider));
    expect(providers).toEqual(new Set(["booking-com"]));
    // The committed fixture was not edited: only the temp copy changed.
    expect(readFixtureStatus(path.join(FIXTURES_ROOT, "firecrawl", agoda[0], `${agoda[1]}.json`))).toBe(200);
    expect(readFixtureStatus(path.join(root, "firecrawl", agoda[0], `${agoda[1]}.json`))).toBe(429);
    await s.close();
  });

  it("a SerpApi 429 with no other source is RATE_LIMITED with no offer", async () => {
    const s = await startFixtureServer({
      fixtures: { serpapi: [["google-flights", "synthetic-http-429-hourly"]] },
      env: { FIRECRAWL_API_KEY: undefined },
    });
    const result = await s.call("price_search", FLIGHT);
    expect(result).toMatchObject({ ok: false, data: null });
    // The Firecrawl source has no key and gives AUTH_MISSING. The SerpApi 429 is the other error.
    expect(result.errors.map((error) => [error.code, error.source])).toEqual([
      ["AUTH_MISSING", "firecrawl:flights-google-com"],
      ["RATE_LIMITED", "serpapi:google_flights"],
    ]);
    await s.close();
  });

  it.todo("a provider that times out: replay answers at once, so no fixture can express a timeout (the in-process unit tests of TIP-202 cover it, per TIP-503 ruling 4) (unverified here)");
});

describe("E2E faults of a kept price: plan_lint finds PRICE_STALE and PRICE_NO_LINK", { timeout: E2E_TIMEOUT_MS }, () => {
  it("PRICE_STALE: a kept flight price older than 6 hours is a finding, and a booked item with the same price is not", async () => {
    const s = await startFixtureServer({ root: j5FixtureRoot(), fixtures: J5_FIXTURES });
    const tripId = (await s.ok("trip_upsert", { name: "Goa trip", destination: "Goa", start: "2026-12-12", end: "2026-12-15" })).subject_id as string;
    const search = await s.ok("price_search", FLIGHT);
    const [shortlisted, booked] = (search.offers as { offer_id: string }[]).map((offer) => offer.offer_id);
    const kept = await s.ok("price_search", { ...FLIGHT, trip_id: tripId, plan_id: search.plan_id, keep: [shortlisted, booked] });
    const [itemId, bookedId] = kept.saved_item_ids as string[];
    // The second kept flight is booked. It keeps its fetched price.
    await s.ok("item_status", { trip_id: tripId, item_id: bookedId, status: "booked" });
    const trip = (await s.ok("trip_get", { trip_id: tripId })).trip as { items: { id: string; status: string; price?: { source: string } }[] };
    expect(trip.items.map((item) => [item.id, item.status, item.price?.source])).toEqual([
      [itemId, "shortlisted", "fetched"],
      [bookedId, "booked", "fetched"],
    ]);
    expect(await s.ok("plan_lint", { trip_id: tripId })).toMatchObject({ pass: true, findings: [] });

    // The prices were fetched at 09:55. Six hours and six minutes later they are stale, but only
    // the shortlisted item gives a finding: a booked price is the price that the group committed to.
    s.setNow(new Date(Date.parse("2026-12-07T10:00:00.000Z") + 6 * HOUR + 60_000));
    const lint = await s.ok("plan_lint", { trip_id: tripId });
    expect(lint).toMatchObject({ pass: false, items_checked: 2, findings: [{ item_id: itemId, rule: "PRICE_STALE" }] });
    expect(lint.findings).toHaveLength(1);
    await s.close();
  });

  it("PRICE_NO_LINK: a fetched price with no link is a finding, with the link and a fresh price it is not", async () => {
    const dataDir = freshDataDir();
    const bundle = await startBundle(dataDir, { ledgerOnly: false });
    const tripId = (await bundle.ok("trip_upsert", { name: "Goa trip", destination: "Goa" })).subject_id as string;
    const fetchedAt = new Date().toISOString();
    const price = { source: "fetched", amount_minor: 390000, provider: "Example Stays", fetched_at: fetchedAt };
    const noLink = (await bundle.ok("item_upsert", { trip_id: tripId, item: { type: "stay", title: "Stay with no link", price } })).subject_id as string;
    await bundle.ok("item_upsert", { trip_id: tripId, item: { type: "stay", title: "Stay with a link", link: "https://example.com/stay", price } });
    const old = new Date(Date.now() - 7 * HOUR).toISOString();
    const stale = (
      await bundle.ok("item_upsert", { trip_id: tripId, item: { type: "stay", title: "Old price", link: "https://example.com/old", price: { ...price, fetched_at: old } } })
    ).subject_id as string;

    const lint = await bundle.ok("plan_lint", { trip_id: tripId });
    expect(lint).toMatchObject({ pass: false, items_checked: 3 });
    expect(lint.findings).toEqual([
      { item_id: noLink, rule: "PRICE_NO_LINK" },
      { item_id: stale, rule: "PRICE_STALE" },
    ]);
    // Lint is read only: the trip is the same after it.
    expect((await getTrip(bundle, tripId)).items).toHaveLength(3);
    await bundle.close();
  });
});

describe("E2E: a second server process and a restart", { timeout: E2E_TIMEOUT_MS }, () => {
  it("two server processes on one data folder lose no write when the writes come one after the other, and each sees the other's", async () => {
    const dataDir = freshDataDir();
    const first = await startBundle(dataDir);
    const second = await startBundle(dataDir);
    const tripId = (await first.ok("trip_upsert", { name: "Goa trip", destination: "Goa", members: ["Asha"] })).subject_id as string;
    expect((await getTrip(second, tripId)).members).toHaveLength(1);

    const added: string[] = [];
    for (const [bundle, title] of [
      [first, "A1"],
      [second, "B1"],
      [first, "A2"],
      [second, "B2"],
      [second, "B3"],
      [first, "A3"],
    ] as const) {
      added.push((await bundle.ok("item_upsert", { trip_id: tripId, item: { type: "activity", title } })).subject_id as string);
    }
    for (const bundle of [first, second]) {
      const trip = await getTrip(bundle, tripId);
      expect(trip.items.map((item) => item.id)).toEqual(added);
      expect(trip.version).toBe(7);
      expect(trip.members.map((member) => member.display_name)).toEqual(["Asha"]);
    }
    await first.close();
    await second.close();
  });

  it("two server processes that write at the same moment leave a valid trip: every item is one that a write acknowledged, and a failed write has a code", async () => {
    // This scenario checks integrity: every item is one that a write acknowledged, and a failed
    // write has a code. Since TIP-320 a lock file also keeps every acknowledged save, and
    // lock.e2e.test.ts checks that.
    const dataDir = freshDataDir();
    const first = await startBundle(dataDir);
    const second = await startBundle(dataDir);
    const tripId = (await first.ok("trip_upsert", { name: "Goa trip", destination: "Goa" })).subject_id as string;
    const acknowledged: string[] = [];
    const add = async (bundle: Bundle, title: string): Promise<void> => {
      const result = await bundle.call("item_upsert", { trip_id: tripId, item: { type: "activity", title } });
      if (result.ok) {
        acknowledged.push((result.data as { subject_id: string }).subject_id);
      } else {
        expect(result.errors.map((error) => error.code)).toEqual(["STORAGE_ERROR"]);
      }
    };
    await Promise.all(["A1", "A2", "A3"].map((title) => add(first, title)).concat(["B1", "B2", "B3"].map((title) => add(second, title))));
    const trip = await getTrip(first, tripId);
    const ids = trip.items.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.every((id) => acknowledged.includes(id))).toBe(true);
    expect(ids.length).toBeGreaterThan(0);
    expect(await getTrip(second, tripId)).toEqual(trip);
    expect(tripFiles(dataDir).filter((name) => name.includes("corrupt"))).toEqual([]);
    await first.close();
    await second.close();
  });

  it("a restart in the middle of a plan forgets the plan_id, keeps the trip, and gives a new plan_id on demand", async () => {
    const dataDir = freshDataDir();
    const before = await startBundle(dataDir, { ledgerOnly: false });
    const planId = (await before.ok("plan_begin")).plan_id as string;
    const tripId = (await before.ok("trip_upsert", { name: "Goa trip", destination: "Goa", members: ["Asha", "Rohan"] })).subject_id as string;
    const search = trainSearch({ plan_id: planId });
    const train = await before.ok("price_search", search);
    const link = (train.route_links as { offer_id: string }[])[0]?.offer_id;
    await before.ok("price_search", { ...search, trip_id: tripId, keep: [link] });
    const tripBefore = await getTrip(before, tripId);
    await before.close();

    const after = await startBundle(dataDir, { ledgerOnly: false });
    const snapshot = snapshotDir(dataDir);
    // The old plan_id is gone after the restart: search and keep both refuse it.
    for (const args of [search, { ...search, trip_id: tripId, keep: [link] }]) {
      const result = await after.call("price_search", args);
      expect(expectFailure(result, "INVALID_INPUT")).toBe(PLAN_TEXT);
    }
    expect(snapshotDir(dataDir)).toEqual(snapshot);
    expect(await getTrip(after, tripId)).toEqual(tripBefore);
    const next = (await after.ok("plan_begin")).plan_id as string;
    expect(next).not.toBe(planId);
    expect(await after.ok("price_search", { ...search, plan_id: next })).toMatchObject({ plan_id: next });
    await after.close();
  });
});

function readFixtureStatus(file: string): number {
  return (JSON.parse(readFileSync(file, "utf8")) as { response: { status: number } }).response.status;
}
