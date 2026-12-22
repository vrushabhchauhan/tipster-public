// TIP-503: journey J1 (the plan) in fixture mode. It runs the tool order that the trip planner
// is told to run, with one plan_id: plan_begin (once), trip_upsert and member_upsert, price_search
// (flight, stay, train, bus), trend_scout, place_lookup, the keeps, plan_lint, and trip_view for
// the itinerary and the checklist. It drives the tools, not a model: the model's own behaviour
// with the skills is a maintainer's live run.
//
// The fixture server runs the real handlers in this process (the bundle cannot replay a fixture).
// In fixture mode nothing is billed, so the credit and Google counts are 0. The checks of the caps
// (350 credits, 18 Google calls) are still made, but they cannot fail in fixture mode (they hold
// when the guard is not connected), so they are (unverified) as a proof of the counting. The real
// counting is proved by the TIP-202 guard tests and by the BUDGET_EXCEEDED scenario with an
// injected open gate in faults.e2e.test.ts.
import { describe, expect, it } from "vitest";
import {
  E2E_TIMEOUT_MS,
  expectEveryItemHasStatus,
  FIXTURE_PHONE,
  goaPlaceFixtures,
  J5_FIXTURES,
  j5FixtureRoot,
  PLACE_FIXTURES,
  snapshotDir,
  startFixtureServer,
  type ToolEnv,
} from "./support.js";

const PLAN_ID = /^plan_[0-9a-f]{12}$/;
const CREDIT_CAP = 350;
const GOOGLE_CALL_CAP = 18;

const DATES = { date_from: "2026-12-12", adults: 2 };
const FLIGHT = { kind: "flight", origin: "mumbai", destination: "goa", ...DATES };
const STAY = { kind: "stay", destination: "goa", date_to: "2026-12-15", ...DATES };
const TRAIN = { kind: "train", origin: "mumbai", destination: "goa", ...DATES };
const BUS = { ...TRAIN, kind: "bus" };

interface Offer {
  offer_id: string;
  keep_saves_price: boolean;
}
interface Link {
  offer_id: string;
}
interface Entry {
  id: string;
}

describe("E2E J1: the planner's tool order, in fixture mode", { timeout: E2E_TIMEOUT_MS }, () => {
  it("runs one plan_id through every tool, keeps what the user chose, and ends with a clean lint and both views", async () => {
    const root = j5FixtureRoot();
    goaPlaceFixtures(root);
    const s = await startFixtureServer({
      root,
      trends: true,
      fixtures: { ...J5_FIXTURES, ...PLACE_FIXTURES },
    });
    const results: ToolEnv[] = [];
    const names: string[] = [];
    const tool = async (name: string, args: Record<string, unknown>): Promise<ToolEnv> => {
      const result = await s.call(name, args);
      names.push(name);
      results.push(result);
      return result;
    };

    // 1. plan_begin, once.
    const plan = await tool("plan_begin", {});
    const planId = plan.data?.plan_id as string;
    expect(planId).toMatch(PLAN_ID);
    expect(plan.data?.credit_cap).toBe(CREDIT_CAP);

    // 2. The trip and its members.
    const created = await tool("trip_upsert", { name: "Goa trip", destination: "Goa", start: "2026-12-12", end: "2026-12-15" });
    const tripId = created.data?.subject_id as string;
    for (const name of ["Asha", "Rohan", "Meera"]) {
      expect(await tool("member_upsert", { trip_id: tripId, display_name: name })).toMatchObject({ ok: true });
    }

    // 3. Prices: flight, stay, train, bus. Every call carries the same plan_id.
    const flight = await tool("price_search", { ...FLIGHT, plan_id: planId });
    const stay = await tool("price_search", { ...STAY, plan_id: planId });
    const train = await tool("price_search", { ...TRAIN, plan_id: planId });
    const bus = await tool("price_search", { ...BUS, plan_id: planId });
    for (const result of [flight, stay, train, bus]) {
      expect(result).toMatchObject({ ok: true, partial: false, errors: [] });
      expect(result.data?.plan_id).toBe(planId);
    }
    expect((flight.data?.offers as Offer[]).length).toBeGreaterThan(0);
    expect((stay.data?.offers as Offer[]).length).toBeGreaterThan(0);
    expect(train.data?.offers).toEqual([]);
    expect((bus.data?.route_links as Link[]).length).toBeGreaterThan(0);

    // 4. Trends and events.
    const trend = await tool("trend_scout", { city: "goa", window_days: 14, plan_id: planId });
    expect(trend).toMatchObject({ ok: true, partial: false, errors: [] });
    expect(trend.data?.plan_id).toBe(planId);
    const places = trend.data?.places as Entry[];
    const events = trend.data?.events as Entry[];
    expect(places.length).toBeGreaterThanOrEqual(2);
    expect(events.length).toBeGreaterThanOrEqual(1);

    // 5. Table checks: at most 8 for the plan. A name search, then the same place by its id.
    const lookup = await tool("place_lookup", { name: "Example Filter Coffee House", city: "goa", plan_id: planId });
    expect(lookup).toMatchObject({ ok: true, partial: false, errors: [] });
    expect(lookup.data?.plan_id).toBe(planId);
    expect(lookup.data?.place).toMatchObject({ phone_e164: FIXTURE_PHONE.e164 });
    const byId = await tool("place_lookup", { name: "Example Filter Coffee House", city: "goa", google_place_id: "ChIJ_synthetic_cafe_1", plan_id: planId });
    expect(byId).toMatchObject({ ok: true, errors: [] });
    expect(names.filter((name) => name === "place_lookup").length).toBeLessThanOrEqual(8);

    // 6. The keeps: only what the user chose. A flight, a stay, a train link, a place and an event.
    const keepOne = async (input: Record<string, unknown>, ids: string[]): Promise<string[]> => {
      const kept = await tool("price_search", { ...input, trip_id: tripId, plan_id: planId, keep: ids });
      expect(kept).toMatchObject({ ok: true, partial: false, errors: [] });
      return kept.data?.saved_item_ids as string[];
    };
    const flightId = (flight.data?.offers as Offer[]).find((offer) => offer.keep_saves_price)?.offer_id ?? "";
    const stayId = (stay.data?.offers as Offer[]).find((offer) => offer.keep_saves_price)?.offer_id ?? "";
    expect(flightId).toBeTruthy();
    expect(stayId).toBeTruthy();
    const itemIds = [
      ...(await keepOne(FLIGHT, [flightId])),
      ...(await keepOne(STAY, [stayId])),
      ...(await keepOne(TRAIN, [(train.data?.route_links as Link[])[0]?.offer_id ?? ""])),
    ];
    const kept = await tool("trend_scout", { trip_id: tripId, plan_id: planId, keep: [places[0]?.id, events[0]?.id] });
    expect(kept).toMatchObject({ ok: true, partial: false, errors: [] });
    itemIds.push(...(kept.data?.saved_item_ids as string[]));
    expect(itemIds).toHaveLength(5);

    // 7. plan_lint: no finding.
    const lint = await tool("plan_lint", { trip_id: tripId });
    expect(lint.data).toEqual({ trip_id: tripId, pass: true, items_checked: 5, findings: [] });

    // 8. The views: every item has a status, and every fetched price has fetched_at and a link.
    await expectEveryItemHasStatus(s, tripId);
    const itinerary = await tool("trip_view", { trip_id: tripId, view: "itinerary", format: "markdown" });
    const checklist = await tool("trip_view", { trip_id: tripId, view: "checklist", format: "markdown" });
    expect(itinerary.data?.text).toContain("shortlisted");
    expect(checklist.data?.text).toContain("Not booked yet (3)");
    expect(checklist.data?.text).toContain("Ideas (2)");
    const trip = (await s.ok("trip_get", { trip_id: tripId })).trip as {
      members: unknown[];
      items: { id: string; status: string; link?: string; price?: { source: string; fetched_at?: string } }[];
    };
    expect(trip.members).toHaveLength(3);
    expect(trip.items.map((item) => item.id).sort()).toEqual([...itemIds].sort());
    expect(trip.items.map((item) => item.status).sort()).toEqual(["idea", "idea", "shortlisted", "shortlisted", "shortlisted"]);
    const fetched = trip.items.filter((item) => item.price?.source === "fetched");
    expect(fetched).toHaveLength(2);
    for (const item of fetched) {
      expect(item.price?.fetched_at).toMatch(/Z$/u);
      expect(item.link).toMatch(/^https:\/\//u);
    }

    // One plan_id on every call that took one, and one plan_begin.
    for (const result of results) {
      if (result.data?.plan_id !== undefined) {
        expect(result.data.plan_id).toBe(planId);
      }
    }
    expect(names.filter((name) => name === "plan_begin")).toHaveLength(1);

    // The budget: the sums of the credits and the Google calls stay inside the caps. In fixture
    // mode they are 0, and the guard holds no line for the plan.
    const credits = results.reduce((sum, result) => sum + result.meta.credits_used, 0);
    const googleCalls = results.reduce((sum, result) => {
      const calls = result.data?.google_calls as { text_search_pro: number; place_details_enterprise: number } | undefined;
      return sum + (calls === undefined ? 0 : calls.text_search_pro + calls.place_details_enterprise);
    }, 0);
    expect(credits).toBeLessThanOrEqual(CREDIT_CAP);
    expect(googleCalls).toBeLessThanOrEqual(GOOGLE_CALL_CAP);
    const guarded = s.guard.googlePlanCalls(planId);
    expect(s.guard.planCredits(planId)).toBeLessThanOrEqual(CREDIT_CAP);
    expect(guarded.text_search + guarded.details_rating + guarded.details_phone).toBeLessThanOrEqual(GOOGLE_CALL_CAP);
    expect(Object.keys(snapshotDir(s.dataDir)).filter((file) => file.startsWith("usage-"))).toEqual([]);
    await s.close();
  });
});
