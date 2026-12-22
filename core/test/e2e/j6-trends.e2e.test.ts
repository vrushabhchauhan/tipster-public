// TIP-503: journey J6 (trends and events) through the real tool handlers in fixture mode.
//
// The committed `synthetic-trend-*` fixtures hold one made-up Goa run. No fixture exists for
// Bengaluru or Mumbai, so those two cities have no passing J6 scenario here (see the todo and the
// blocked check below). When recorded trend fixtures land, the same scenarios replay them (TIP-311).
import { describe, expect, it } from "vitest";
import {
  E2E_TIMEOUT_MS,
  outsideUntrusted,
  startFixtureServer,
} from "./support.js";

const GOA = { city: "goa", window_days: 14 };

interface Entry {
  id: string;
  rank: number;
  name: string;
  evidence_count: number;
  evidence: { source: string; url: string }[];
}

describe("E2E J6: trends and events in fixture mode", { timeout: E2E_TIMEOUT_MS }, () => {
  it("shows events first, then places, each with 2 or more evidence links, and no Google name outside the untrusted wrappers", async () => {
    const s = await startFixtureServer({ trends: true, fixtures: {} });
    const result = await s.call("trend_scout", GOA);
    expect(result).toMatchObject({ ok: true, partial: false, errors: [] });
    const data = result.data ?? {};
    // Events come before places in the answer.
    const keys = Object.keys(data);
    expect(keys.indexOf("events")).toBeGreaterThan(-1);
    expect(keys.indexOf("events")).toBeLessThan(keys.indexOf("places"));
    const events = data.events as Entry[];
    const places = data.places as Entry[];
    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(places.length).toBeGreaterThanOrEqual(2);
    for (const entry of [...events, ...places]) {
      expect(entry.evidence_count).toBeGreaterThanOrEqual(2);
      expect(entry.evidence.length).toBeGreaterThanOrEqual(2);
      for (const link of entry.evidence) {
        expect(link.url).toMatch(/^https:\/\//u);
      }
    }
    expect(data).toMatchObject({ attribution: "Google Maps", city: "goa", google_calls: { text_search_pro: 0, place_details_enterprise: 0 } });
    expect(result.meta).toMatchObject({ credits_used: 0, sources_failed: [] });
    // Google's place names and hours sit only inside <untrusted> wrappers.
    const bare = outsideUntrusted(data);
    expect(bare).not.toContain("Official");
    expect(bare).not.toContain("Zzhours");
    expect(places.map((entry) => entry.name)).toEqual(expect.arrayContaining([expect.stringMatching(/^<untrusted source="google_places:places">Official /u)]));
    await s.close();
  });

  it("keeps a place and an event as idea items with no Google name, and trip_undo removes them", async () => {
    const s = await startFixtureServer({ trends: true, fixtures: {} });
    const tripId = (await s.ok("trip_upsert", { name: "Goa trip", destination: "Goa", start: "2026-12-10", end: "2026-12-15" })).subject_id as string;
    const search = await s.ok("trend_scout", GOA);
    const place = (search.places as Entry[])[0];
    const event = (search.events as Entry[])[0];
    const kept = await s.ok("trend_scout", { trip_id: tripId, plan_id: search.plan_id, keep: [place?.id, event?.id] });
    expect((kept.kept as { duplicate: boolean }[]).map((entry) => entry.duplicate)).toEqual([false, false]);

    const trip = (await s.ok("trip_get", { trip_id: tripId })).trip as { items: { status: string; title: string; google_place_id?: string; link?: string }[] };
    expect(trip.items.map((item) => item.status)).toEqual(["idea", "idea"]);
    for (const item of trip.items) {
      // The title is the name from the posts. Google's name and its other fields are not kept.
      expect(item.title).not.toContain("Official");
      expect(item.link).toMatch(/^https:\/\//u);
    }
    expect(trip.items[0]?.google_place_id).toBe(place?.id);
    expect(trip.items[1]?.google_place_id).toBeUndefined();
    expect(JSON.stringify(trip)).not.toContain("Official");

    await s.ok("trip_undo", { trip_id: tripId });
    expect(((await s.ok("trip_get", { trip_id: tripId })).trip as { items: unknown[] }).items).toEqual([]);
    await s.close();
  });

  it("makes up nothing for a city with no fixture: Mumbai answers LIVE_CALL_BLOCKED and has no place or event", async () => {
    const s = await startFixtureServer({ trends: true, fixtures: {} });
    for (const city of ["mumbai", "bengaluru"]) {
      const result = await s.call("trend_scout", { city, window_days: 14 });
      expect(result).toMatchObject({ ok: false, data: null });
      expect(result.errors.map((error) => error.code)).toEqual(["LIVE_CALL_BLOCKED", "LIVE_CALL_BLOCKED"]);
    }
    await s.close();
  });

  it("gives region_info with the city centres and the agent providers, with no key and no fixture", async () => {
    const s = await startFixtureServer({ fixtures: {}, env: { FIRECRAWL_API_KEY: undefined, SERPAPI_API_KEY: undefined, GOOGLE_PLACES_API_KEY: undefined } });
    const info = await s.ok("region_info");
    const cities = info.cities as { id: string; centre: { lat: number; lng: number } }[];
    expect(cities.map((city) => city.id)).toEqual(expect.arrayContaining(["bengaluru", "mumbai", "goa"]));
    for (const city of cities) {
      expect(Number.isFinite(city.centre.lat)).toBe(true);
      expect(Number.isFinite(city.centre.lng)).toBe(true);
    }
    expect(cities.find((city) => city.id === "goa")?.centre).toEqual({ lat: 15.2768, lng: 74.0059 });
    expect((info.agent_providers as { id: string }[]).map((provider) => provider.id)).toEqual(["district", "swiggy"]);
    await s.close();
  });

  it.todo("J6 for Bengaluru and Mumbai needs committed trend fixtures for both cities (none exists; TIP-311 adds recorded ones)");
});
