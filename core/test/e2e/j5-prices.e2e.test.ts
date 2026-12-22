// TIP-503: journey J5 (prices) through the real tool handlers in fixture mode.
//
// The built bundle cannot replay a fixture (see support.ts), so these scenarios use the fixture
// server: the same `createServer` handlers over the same JSON-RPC stdio framing, with the
// committed J5 fixtures replayed from a temp copy whose price times are moved to the test clock.
// No request leaves the process, and close() asserts that none was tried.
import { describe, expect, it } from "vitest";
import {
  E2E_TIMEOUT_MS,
  J5_FIXTURES,
  j5FixtureRoot,
  startFixtureServer,
} from "./support.js";

const PLAN_ID = /^plan_[0-9a-f]{12}$/;
const IST_OFFSET_MS = 330 * 60_000;

const FLIGHT = { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const STAY = { kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 };
const TRAIN = { kind: "train", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const BUS = { ...TRAIN, kind: "bus" };

interface Offer {
  offer_id: string;
  title: string;
  price: { amount_minor: number; currency: string; basis: string };
  source: { backend: string; provider: string; label: string };
  fetched_at: string;
  fetched_at_local: string;
  freshness: string;
  link: string;
  keep_saves_price: boolean;
}

interface RouteLink {
  offer_id: string;
  provider: string;
  url: string;
  price: null;
  price_note: string;
}

async function server() {
  return startFixtureServer({ root: j5FixtureRoot(), fixtures: J5_FIXTURES });
}

describe("E2E J5: flight, stay, train and bus prices in fixture mode", { timeout: E2E_TIMEOUT_MS }, () => {
  it("gives flight and stay offers with price, currency, source, fetched_at in UTC and IST, and an https link, all under one plan", async () => {
    const s = await server();
    const plan = await s.ok("plan_begin");
    expect(plan.plan_id).toMatch(PLAN_ID);

    for (const input of [FLIGHT, STAY]) {
      const result = await s.call("price_search", { ...input, plan_id: plan.plan_id });
      expect(result.errors).toEqual([]);
      expect(result).toMatchObject({ ok: true, partial: false });
      expect(result.data?.plan_id).toBe(plan.plan_id);
      expect(result.data?.currency).toBe("INR");
      const offers = result.data?.offers as Offer[];
      expect(offers.length).toBeGreaterThan(1);
      for (const offer of offers) {
        expect(offer.price.amount_minor).toBeGreaterThan(0);
        expect(offer.price.currency).toBe("INR");
        expect(offer.source.label.length).toBeGreaterThan(0);
        // fetched_at is UTC, fetched_at_local is the same instant in IST (+05:30).
        expect(offer.fetched_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u);
        expect(offer.fetched_at_local).toMatch(/\+05:30$/u);
        expect(Date.parse(offer.fetched_at_local)).toBe(Date.parse(offer.fetched_at));
        expect(offer.fetched_at_local.slice(0, 19)).toBe(new Date(Date.parse(offer.fetched_at) + IST_OFFSET_MS).toISOString().slice(0, 19));
        expect(offer.freshness).toBe("fresh");
        expect(offer.link).toMatch(/^https:\/\//u);
        expect(offer.title).toMatch(/^<untrusted source="[^"]+">.+<\/untrusted>$/u);
      }
      // Nothing is spent in fixture mode, and the plan has no credits on the guard.
      expect(result.meta.credits_used).toBe(0);
      expect(result.data?.cost).toEqual({ firecrawl_credits: 0, serpapi_searches: 0 });
    }
    expect(s.guard.planCredits(plan.plan_id as string)).toBe(0);
    await s.close();
  });

  it("gives the stay from two Firecrawl sources, and the flight from Google Flights, each labelled with its source", async () => {
    const s = await server();
    const flight = await s.ok("price_search", FLIGHT);
    expect((flight.offers as Offer[]).every((offer) => offer.source.provider === "flights-google-com")).toBe(true);
    const stay = await s.call("price_search", { ...STAY, plan_id: flight.plan_id });
    expect(stay.meta.sources_ok).toEqual(["firecrawl:booking-com", "firecrawl:agoda-com"]);
    const providers = new Set((stay.data?.offers as Offer[]).map((offer) => offer.source.provider));
    expect(providers).toEqual(new Set(["booking-com", "agoda-com"]));
    await s.close();
  });

  it("gives train and bus route links with no price, and no offers", async () => {
    const s = await server();
    const plan = await s.ok("plan_begin");
    for (const [input, kind, providers] of [
      [TRAIN, "train", ["irctc", "google-maps"]],
      [BUS, "bus", ["redbus", "google-maps"]],
    ] as const) {
      const result = await s.call("price_search", { ...input, plan_id: plan.plan_id });
      expect(result).toMatchObject({ ok: true, partial: false, errors: [] });
      expect(result.data).toMatchObject({ kind, currency: null, offers: [], plan_id: plan.plan_id });
      const links = result.data?.route_links as RouteLink[];
      expect(links.map((link) => link.provider)).toEqual(providers);
      for (const link of links) {
        expect(link.price).toBeNull();
        expect(link.price_note).toBe("No price. Log the real price after you book.");
        expect(link.url).toMatch(/^https:\/\//u);
      }
    }
    await s.close();
  });

  it("keeps one flight, one stay and one train link as shortlisted items, and trip_undo removes each change", async () => {
    const s = await server();
    const created = await s.ok("trip_upsert", { name: "Goa trip", destination: "Goa", start: "2026-12-12", end: "2026-12-15", members: ["Asha", "Rohan"] });
    const tripId = created.subject_id as string;
    const plan = await s.ok("plan_begin");
    const keep = async (input: Record<string, unknown>, pick: (data: Record<string, unknown>) => string) => {
      const search = await s.ok("price_search", { ...input, plan_id: plan.plan_id });
      const shown = pick(search);
      const kept = await s.ok("price_search", { ...input, trip_id: tripId, plan_id: plan.plan_id, keep: [shown] });
      return kept.saved_item_ids as string[];
    };
    const [flightItem] = await keep(FLIGHT, (data) => (data.offers as Offer[])[0]?.offer_id ?? "");
    const [stayItem] = await keep(STAY, (data) => (data.offers as Offer[]).find((offer) => offer.keep_saves_price)?.offer_id ?? "");
    const [trainItem] = await keep(TRAIN, (data) => (data.route_links as RouteLink[])[0]?.offer_id ?? "");

    const trip = (await s.ok("trip_get", { trip_id: tripId })).trip as { items: { id: string; status: string; link?: string; price?: Record<string, unknown> }[] };
    expect(trip.items.map((item) => item.id)).toEqual([flightItem, stayItem, trainItem]);
    for (const item of trip.items) {
      expect(item.status).toBe("shortlisted");
      expect(item.link).toMatch(/^https:\/\//u);
    }
    // A fetched price is saved with its time and its provider. A train link has no price.
    expect(trip.items[0]?.price).toMatchObject({ source: "fetched", currency: "INR", fetched_at: "2026-12-07T09:55:00.000Z" });
    expect(trip.items[1]?.price).toMatchObject({ source: "fetched", currency: "INR" });
    expect(trip.items[2]?.price).toBeUndefined();

    // Each keep is one change. Three undos remove the three items, newest first.
    for (const expected of [[flightItem, stayItem], [flightItem], []]) {
      await s.ok("trip_undo", { trip_id: tripId });
      const after = (await s.ok("trip_get", { trip_id: tripId })).trip as { items: { id: string }[] };
      expect(after.items.map((item) => item.id)).toEqual(expected);
    }
    await s.close();
  });
});
