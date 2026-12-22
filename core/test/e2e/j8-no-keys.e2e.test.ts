// TIP-503: journey J8 (no Firecrawl key, no live calls) on the built bundle, plus the SerpApi-only
// variant. The bundle runs with no provider key. The scenarios run the tool order of the trip
// planner with one plan_id: plan_begin, trip_upsert, member_upsert, price_search (flight, stay,
// train, bus), trend_scout, place_lookup, a keep, plan_lint and trip_view.
//
// The bundle runs with the live gate closed, as the harness starts it (LIVE_CALL_BLOCKED). A second
// case, with a live switch on and no key (AUTH_MISSING), runs on the fixture server with an
// injected env, because a spawned bundle never gets an open gate in a test. The dates follow the
// real clock on the bundle, which reads it.
import { describe, expect, it } from "vitest";
import {
  type Bundle,
  daysFromToday,
  E2E_KEYS,
  E2E_TIMEOUT_MS,
  expectEveryItemHasStatus,
  getTrip,
  J5_FIXTURES,
  j5FixtureRoot,
  outsideUntrusted,
  startBundle,
  startFixtureServer,
  tempRoot,
} from "./support.js";
import path from "node:path";

const PLAN_ID = /^plan_[0-9a-f]{12}$/;

interface RouteLink {
  offer_id: string;
  provider: string;
  url: string;
  price: unknown;
}

/** The planner's tool order on a bundle with no provider key. `blockedCode` is the code of every provider call. */
async function runPlan(bundle: Pick<Bundle, "ok" | "call">, blockedCode: "LIVE_CALL_BLOCKED" | "AUTH_MISSING"): Promise<void> {
  const from = daysFromToday(10);
  const to = daysFromToday(13);
  const plan = await bundle.ok("plan_begin");
  const planId = plan.plan_id as string;
  expect(planId).toMatch(PLAN_ID);

  const created = await bundle.ok("trip_upsert", { name: "Goa trip", destination: "Goa", start: from, end: to });
  const tripId = created.subject_id as string;
  await bundle.ok("member_upsert", { trip_id: tripId, display_name: "Asha" });
  await bundle.ok("member_upsert", { trip_id: tripId, display_name: "Rohan" });

  // Flight and stay: the error code, no data, no price, no offer.
  for (const input of [
    { kind: "flight", origin: "mumbai", destination: "goa", date_from: from, adults: 2 },
    { kind: "stay", destination: "goa", date_from: from, date_to: to, adults: 2 },
  ]) {
    const result = await bundle.call("price_search", { ...input, plan_id: planId });
    expect(result).toMatchObject({ ok: false, partial: false, data: null });
    expect(result.errors.length).toBeGreaterThan(0);
    expect(new Set(result.errors.map((error) => error.code))).toEqual(new Set([blockedCode]));
    expect(result.meta).toMatchObject({ credits_used: 0, sources_ok: [] });
    expect(JSON.stringify(result)).not.toMatch(/amount_minor|"offers"/u);
  }

  // Train and bus links still work, with no price.
  const trainSearch = { kind: "train", origin: "mumbai", destination: "goa", date_from: from, adults: 2 };
  const train = await bundle.ok("price_search", { ...trainSearch, plan_id: planId });
  const links = train.route_links as RouteLink[];
  expect(links.map((link) => link.provider)).toEqual(["irctc", "google-maps"]);
  expect(links.every((link) => link.price === null && link.url.startsWith("https://"))).toBe(true);
  const bus = await bundle.ok("price_search", { ...trainSearch, kind: "bus", plan_id: planId });
  expect((bus.route_links as RouteLink[]).map((link) => link.provider)).toEqual(["redbus", "google-maps"]);
  expect(train.plan_id).toBe(planId);

  // Trends: the key error, no place and no event.
  const trend = await bundle.call("trend_scout", { city: "goa", window_days: 4, start: from, plan_id: planId });
  expect(trend).toMatchObject({ ok: false, data: null });
  expect(trend.errors.length).toBeGreaterThan(0);
  expect(trend.errors.map((error) => error.code).every((code) => code === blockedCode)).toBe(true);

  // A place lookup gives the same error and no phone.
  const place = await bundle.call("place_lookup", { name: "Anjuna Cafe", city: "goa", plan_id: planId });
  expect(place).toMatchObject({ ok: false, data: null });
  expect(place.errors.map((error) => error.code)).toEqual([blockedCode]);

  // The call script and the region facts need no key.
  const script = await bundle.ok("call_script", { date: to, time: "20:30", party_size: 4 });
  expect((script.en as string[]).length).toBeGreaterThan(1);
  expect((script.hi as string[]).length).toBeGreaterThan(1);
  expect(await bundle.ok("region_info")).toMatchObject({ region: "in", currency: "INR" });

  // The plan goes on: keep the IRCTC link, lint, and show both views. Every item has a status.
  const kept = await bundle.ok("price_search", { ...trainSearch, plan_id: planId, trip_id: tripId, keep: [links[0]?.offer_id] });
  expect((kept.saved_item_ids as string[]).length).toBe(1);
  const lint = await bundle.ok("plan_lint", { trip_id: tripId });
  expect(lint).toMatchObject({ pass: true, findings: [], items_checked: 1 });
  const trip = await getTrip(bundle, tripId);
  expect(trip.items.map((item) => item.status)).toEqual(["shortlisted"]);
  await expectEveryItemHasStatus(bundle, tripId);
  const checklist = await bundle.ok("trip_view", { trip_id: tripId, view: "checklist", format: "markdown" });
  expect(checklist.text).toContain("Mumbai");
  // Nothing is made up: no price, no provider offer and no place in the trip.
  expect(trip.items.every((item) => item.price === undefined)).toBe(true);
  expect(outsideUntrusted(checklist)).not.toMatch(/₹\s?[1-9]/u);
}

describe("E2E J8: no provider key", { timeout: E2E_TIMEOUT_MS }, () => {
  it("with live calls off, flight, stay, trend and place answer LIVE_CALL_BLOCKED, and the plan goes on with links, the ledger and the views", async () => {
    const bundle = await startBundle(path.join(tempRoot(), "data"), { ledgerOnly: false, expectBlocked: true });
    expect(await bundle.callRaw("health", {})).toMatchObject({
      data: { keys_present: { firecrawl: false, google_places: false, serpapi: false }, fixture_mode: false, live_calls: false },
    });
    await runPlan(bundle, "LIVE_CALL_BLOCKED");
    await bundle.close();
  });

  it("with fixture mode on and fictional keys, the bundle has no fixture loader: every provider call answers LIVE_CALL_BLOCKED and the plan goes on", async () => {
    // The keys are made-up text. In fixture mode no request is sent, and the audit proves it.
    const bundle = await startBundle(path.join(tempRoot(), "data"), { fixtureMode: true, env: E2E_KEYS, ledgerOnly: false, expectBlocked: true });
    expect(await bundle.callRaw("health", {})).toMatchObject({ data: { fixture_mode: true, live_calls: false, keys_present: { firecrawl: true } } });
    await runPlan(bundle, "LIVE_CALL_BLOCKED");
    await bundle.close();
  });

  it("with a live switch on and no key (an injected env on the fixture server), the same calls answer AUTH_MISSING, and no network request is tried", async () => {
    // Fixture mode is off, the live switch is on and NODE_ENV is production, so the gate is open.
    // With no key, no request is made, and close() checks that the test network guard saw none.
    const s = await startFixtureServer({
      fixtures: {},
      env: {
        TIPSTER_FIXTURE_MODE: undefined,
        TIPSTER_LIVE_PRICES: "true",
        NODE_ENV: "production",
        FIRECRAWL_API_KEY: undefined,
        SERPAPI_API_KEY: undefined,
        GOOGLE_PLACES_API_KEY: undefined,
      },
    });
    await runPlan(s, "AUTH_MISSING");
    await s.close();
  });
});

describe("E2E J8: SerpApi only", { timeout: E2E_TIMEOUT_MS }, () => {
  it("gives flight and stay prices from SerpApi when only the SerpApi fixture answers, and skips the Firecrawl sources", async () => {
    const s = await startFixtureServer({
      root: j5FixtureRoot(),
      fixtures: { serpapi: J5_FIXTURES.serpapi },
      env: { FIRECRAWL_API_KEY: undefined, GOOGLE_PLACES_API_KEY: undefined },
    });
    const plan = await s.ok("plan_begin");
    const flight = await s.call("price_search", { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2, plan_id: plan.plan_id });
    const stay = await s.call("price_search", { kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2, stay_type: "hostel", plan_id: plan.plan_id });
    for (const [result, source, label] of [
      [flight, "serpapi:google_flights", "Google Flights via SerpApi"],
      [stay, "serpapi:google_hotels", "Google Hotels via SerpApi"],
    ] as const) {
      expect(result).toMatchObject({ ok: true, partial: false, errors: [] });
      expect(result.meta.sources_ok).toEqual([source]);
      expect(result.meta.sources_skipped?.every((entry) => entry.code === "AUTH_MISSING")).toBe(true);
      const offers = result.data?.offers as { price: { amount_minor: number }; source: { label: string }; link: string; fetched_at: string }[];
      expect(offers.length).toBeGreaterThan(0);
      for (const offer of offers) {
        expect(offer.price.amount_minor).toBeGreaterThan(0);
        expect(offer.source.label).toBe(label);
        expect(offer.link).toMatch(/^https:\/\//u);
        expect(offer.fetched_at).toMatch(/Z$/u);
      }
    }
    await s.close();
  });
});
