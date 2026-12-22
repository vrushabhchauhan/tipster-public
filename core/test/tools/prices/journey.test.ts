// TIP-207: J5-style journeys through the real price_search tool handler (in-process MCP server),
// in fixture mode: a flight, a stay, a train and a bus, each searched and then kept. Offline:
// fixture replay only.
//
// TIP-209 filled the real Agoda city ids and the Booking.com Goa destination. A mock of the region
// registry sets them to null again in this file: Mumbai has no Agoda city id and Goa has no stay
// site id. So the J5 stay tests still cover a source that cannot serve a city (M2-CEO-10).
import { describe, expect, it, vi } from "vitest";
import type * as Regions from "../../../src/regions/index.js";
import { w } from "../../support/untrusted.js";
import { CANARY, NOW, createTrip, expectOk, filesText, getTrip, offersOf, oneNightMumbai, routesOf, session, tempFolder, type Session } from "./support.js";

vi.mock("../../../src/regions/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Regions>();
  return {
    ...actual,
    cityById: (id: string, regionId?: string) => {
      const city = actual.cityById(id, regionId);
      if (city?.id === "goa") {
        return { ...city, booking_dest: null, agoda_city_id: null };
      }
      return city?.id === "mumbai" ? { ...city, agoda_city_id: null } : city;
    },
  };
});

const J5_FLIGHT = { kind: "flight", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const J5_STAY = { kind: "stay", destination: "mumbai", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 };
const J5_TRAIN = { kind: "train", origin: "mumbai", destination: "goa", date_from: "2026-12-12", adults: 2 };
const J5_BUS = { ...J5_TRAIN, kind: "bus" };

const PLAN_ID = /^plan_[0-9a-f]{12}$/;

async function flightSession(): Promise<Session> {
  return session({ fixtures: { flights: ["synthetic-j5-one-way"] } });
}

describe("J5 flight: search, then keep two offers in one change", () => {
  it("returns fresh offers with wrapped titles, plain notes and the source label, and writes nothing", async () => {
    const s = await flightSession();
    const tripId = await createTrip(s);
    const before = await getTrip(s, tripId);
    const result = await s.call("price_search", { ...J5_FLIGHT, trip_id: tripId });
    const data = expectOk(result);
    expect(data.plan_id).toMatch(PLAN_ID);
    expect(data).toMatchObject({ region: "in", kind: "flight", currency: "INR", route_links: [], saved_item_ids: [], kept: [], change: null });
    expect(result.meta).toMatchObject({ credits_used: 0, cache_hit: false, sources_ok: ["firecrawl:flights-google-com"], sources_failed: [] });
    const offers = offersOf(data);
    expect(offers.length).toBeGreaterThan(1);
    for (const offer of offers) {
      expect(offer.title).toMatch(/^<untrusted source="firecrawl:flights-google-com">.+<\/untrusted>$/u);
      expect(offer.freshness).toBe("fresh");
      expect(offer.fetched_at).toBe("2026-12-03T09:55:00.000Z");
      expect(offer.source.label).toBe("Google Flights");
      // A one_way_total price is the party total, also for 2 adults (M2-CEO-20 rule 2), so a
      // keep saves the price.
      expect(offer.price.basis).toBe("party_total");
      expect(offer.keep_saves_price).toBe(true);
      expect(offer.notes).not.toContain("It is not known if this price covers the whole group and the whole stay. Keeping it saves no price.");
    }
    // Rule 1: a search does not write.
    expect(await getTrip(s, tripId)).toEqual(before);
  });

  it("keeps two offers as shortlisted items with their price, in one change that one undo removes", async () => {
    const s = await flightSession();
    const tripId = await createTrip(s);
    const search = expectOk(await s.call("price_search", { ...J5_FLIGHT, trip_id: tripId }));
    const [first, second] = offersOf(search);
    const before = await getTrip(s, tripId);
    s.setNow(new Date(NOW.getTime() + 5 * 60_000));
    const keep = await s.call("price_search", { ...J5_FLIGHT, trip_id: tripId, plan_id: search.plan_id, keep: [first?.offer_id, second?.offer_id] });
    const kept = expectOk(keep);
    // A keep reads no source: no cache_hit claim (M2-CEO-13 item 9).
    expect(keep.meta).toMatchObject({ cache_hit: false, sources_ok: ["ledger"], credits_used: 0 });
    expect(kept.plan_id).toBe(search.plan_id);
    expect(kept.currency).toBeNull();
    expect(offersOf(kept).map((offer) => offer.offer_id)).toEqual([first?.offer_id, second?.offer_id]);
    expect(offersOf(kept).every((offer) => offer.freshness === "fresh")).toBe(true);
    const ids = kept.saved_item_ids as string[];
    expect(ids).toHaveLength(2);
    expect(kept.kept).toEqual([
      expect.objectContaining({ offer_id: first?.offer_id, item_id: ids[0], duplicate: false, price_saved: true, note: null }),
      expect.objectContaining({ offer_id: second?.offer_id, item_id: ids[1], duplicate: false, price_saved: true, note: null }),
    ]);

    const after = await getTrip(s, tripId);
    expect(after.version).toBe(before.version + 1);
    // The summary holds no title (M2-CEO-13), and trip_get wraps it as trip text.
    expect(after.history.at(-1)?.summary).toBe(w("Shortlisted 2 offers."));
    const [itemA, itemB] = after.items;
    // The offers come cheapest first (M2-CEO-13 item 7). The item time is the departure time.
    expect(first?.price.amount_minor).toBeLessThanOrEqual(second?.price.amount_minor ?? 0);
    expect(itemA).toMatchObject({ id: ids[0], type: "travel", travel_mode: "flight", status: "shortlisted", date: "2026-12-12", time: String(first?.details.depart_local).slice(11) });
    // The item holds the sanitized title. trip_get wraps it as trip text, never as bare text.
    expect(itemA?.title).toBe(w(first?.title.replace(/^<untrusted[^>]*>/u, "").replace(/<\/untrusted>$/u, "") ?? ""));
    expect(itemA?.link).toBe(first?.link);
    expect(itemA?.price).toMatchObject({ amount_minor: first?.price.amount_minor, currency: "INR", source: "fetched", provider: "Google Flights", fetched_at: first?.fetched_at });
    expect(itemB?.price).toMatchObject({ amount_minor: second?.price.amount_minor, currency: "INR", source: "fetched" });

    expectOk(await s.call("trip_undo", { trip_id: tripId }));
    const undone = await getTrip(s, tripId);
    expect(undone.items).toEqual([]);
  });
});

describe("J5 stay: Booking.com in Mumbai, with Agoda not available", () => {
  it("returns the Booking.com offers as a partial result and keeps a party-total price", async () => {
    const s = await session({ fixtures: { firecrawlRaw: [oneNightMumbai()] } });
    const tripId = await createTrip(s);
    const search = await s.call("price_search", { ...J5_STAY, date_to: "2026-12-13", trip_id: tripId });
    // Agoda has no city id for this city (the mock above), so it is a partial NOT_FOUND (M2-CEO-10).
    expect(search).toMatchObject({ ok: true, partial: true });
    expect(search.errors).toEqual([
      {
        code: "NOT_FOUND",
        source: "firecrawl:agoda-com",
        message: "firecrawl:agoda-com: This source cannot serve this search, or the named outbound offer is not in it. Search again.",
        retryable: false,
      },
    ]);
    expect(search.meta).toMatchObject({ sources_ok: ["firecrawl:booking-com"], sources_failed: ["firecrawl:agoda-com"] });
    const offers = offersOf(search.data ?? {});
    const total = offers.find((offer) => offer.price.basis === "party_total");
    expect(total).toBeDefined();
    expect(total?.keep_saves_price).toBe(true);
    expect(total?.title).toMatch(/^<untrusted source="firecrawl:booking-com">/u);
    expect(total?.details).toMatchObject({ check_in: "2026-12-12", check_out: "2026-12-13", nights: 1 });
    const unknown = offers.find((offer) => offer.price.basis === "unknown");
    expect(unknown?.keep_saves_price).toBe(false);
    expect(unknown?.notes).toContain("It is not known if this price covers the whole group and the whole stay. Keeping it saves no price.");

    const kept = expectOk(
      await s.call("price_search", { ...J5_STAY, date_to: "2026-12-13", trip_id: tripId, plan_id: search.data?.plan_id, keep: [total?.offer_id, unknown?.offer_id] }),
    );
    expect(kept.kept).toEqual([
      expect.objectContaining({ price_saved: true, note: null, duplicate: false }),
      expect.objectContaining({ price_saved: false, duplicate: false, shown_price: { amount_minor: unknown?.price.amount_minor, currency: "INR", basis: "unknown" } }),
    ]);
    expect((kept.kept as { note: string }[])[1]?.note).toContain("Saved without a price");
    const [item, unpriced] = (await getTrip(s, tripId)).items;
    expect(item).toMatchObject({
      type: "stay",
      status: "shortlisted",
      date: "2026-12-12",
      price: { amount_minor: total?.price.amount_minor, currency: "INR", source: "fetched", provider: "Booking.com", fetched_at: total?.fetched_at },
    });
    expect(item?.travel_mode).toBeUndefined();
    expect(unpriced?.price).toBeUndefined();
  });

  it("uses SerpApi Google Hotels when no Firecrawl key is set (Goa hostel)", async () => {
    const s = await session({ env: { FIRECRAWL_API_KEY: undefined }, fixtures: { serpHotels: ["synthetic-j5-hostel"] } });
    const result = await s.call("price_search", { ...J5_STAY, destination: "goa", stay_type: "hostel" });
    // M2-CEO-17: the primaries with no key are skipped, not failed, so the result is not partial.
    const data = expectOk(result);
    expect(result.meta.sources_skipped).toEqual([
      { source: "firecrawl:booking-com", code: "AUTH_MISSING" },
      { source: "firecrawl:agoda-com", code: "AUTH_MISSING" },
    ]);
    expect(result.meta.sources_ok).toEqual(["serpapi:google_hotels"]);
    const offers = offersOf(data);
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((offer) => offer.title.startsWith('<untrusted source="serpapi:google_hotels">'))).toBe(true);
    expect(offers.some((offer) => offer.notes.includes("The link opens without your dates and guests. Enter them on the site."))).toBe(true);
    expect(data.cost).toEqual({ firecrawl_credits: 0, serpapi_searches: 0 });
  });
});

// TIP-218, M2 exit 7: the fallback chain through the real handler, with the J5 fixtures.
describe("J5 fallback chain (TIP-218)", () => {
  it("M2 exit 7: with no Firecrawl key, J5 flights and stays come from SerpApi, labelled with their source", async () => {
    const s = await session({ env: { FIRECRAWL_API_KEY: undefined }, fixtures: { serpFlights: ["synthetic-j5-one-way"], serpHotels: ["synthetic-j5-hostel"] } });
    const flight = await s.call("price_search", J5_FLIGHT);
    const stay = await s.call("price_search", { ...J5_STAY, destination: "goa", stay_type: "hostel", plan_id: flight.data?.plan_id });
    for (const [result, primaries, fallback, label] of [
      [flight, ["firecrawl:flights-google-com"], "serpapi:google_flights", "Google Flights via SerpApi"],
      [stay, ["firecrawl:booking-com", "firecrawl:agoda-com"], "serpapi:google_hotels", "Google Hotels via SerpApi"],
    ] as const) {
      // M2-CEO-17: the Firecrawl sources sent no request, so they are skipped, not errors.
      expect(result).toMatchObject({ ok: true, partial: false, errors: [] });
      expect(result.meta.sources_skipped).toEqual(primaries.map((source) => ({ source, code: "AUTH_MISSING" })));
      expect(result.meta.sources_ok).toEqual([fallback]);
      expect(result.meta.sources_failed).toEqual([]);
      const offers = offersOf(result.data ?? {});
      expect(offers.length).toBeGreaterThan(1);
      for (const offer of offers) {
        expect(offer.source).toEqual({ backend: "serpapi", provider: fallback.slice("serpapi:".length), label });
        expect(offer.title.startsWith(`<untrusted source="${fallback}">`)).toBe(true);
      }
      // Cheapest first (M2-CEO-13 item 7).
      const amounts = offers.map((offer) => offer.price.amount_minor);
      expect(amounts).toEqual([...amounts].sort((a, b) => a - b));
    }
    expect(s.output()).not.toContain(CANARY.SERPAPI_API_KEY);
  });

  it("a stay with a Firecrawl key in a city with no stay site id: Booking.com and Agoda give NOT_FOUND, so SerpApi answers (M2-CEO-10)", async () => {
    const s = await session({ fixtures: { serpHotels: ["synthetic-j5-hostel"] } });
    const result = await s.call("price_search", { ...J5_STAY, destination: "goa", stay_type: "hostel" });
    expect(result).toMatchObject({ ok: true, partial: true });
    expect(result.errors.map((error) => [error.code, error.source])).toEqual([
      ["NOT_FOUND", "firecrawl:booking-com"],
      ["NOT_FOUND", "firecrawl:agoda-com"],
    ]);
    expect(result.meta).toMatchObject({ credits_used: 0, sources_ok: ["serpapi:google_hotels"], sources_failed: ["firecrawl:booking-com", "firecrawl:agoda-com"] });
    expect(offersOf(result.data ?? {}).every((offer) => offer.source.label === "Google Hotels via SerpApi")).toBe(true);
    expect(result.meta.sources_skipped).toBeUndefined();
  });

  it("with the live gate closed and no key, says LIVE_CALL_BLOCKED first, not AUTH_MISSING (M2-CEO-17)", async () => {
    const s = await session({ rawEnv: { TIPSTER_DATA_DIR: tempFolder() } });
    for (const [input, source] of [
      [J5_FLIGHT, "firecrawl:flights-google-com"],
      [J5_STAY, "firecrawl:booking-com"],
    ] as const) {
      const result = await s.call("price_search", input);
      expect(result).toMatchObject({ ok: false, errors: [{ code: "LIVE_CALL_BLOCKED", source }] });
      expect(result.errors).toHaveLength(1);
    }
  });

  it("does not fall back when the primary answers: the J5 Firecrawl flight has no SerpApi call", async () => {
    // The SerpApi fixture is there, so a fallback call would succeed and show up.
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"], serpFlights: ["synthetic-j5-one-way"] } });
    const data = expectOk(await s.call("price_search", J5_FLIGHT));
    expect(offersOf(data).every((offer) => offer.source.backend === "firecrawl")).toBe(true);
  });

  it("falls back to SerpApi after a Firecrawl provider error (T3)", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-upstream-500"], serpFlights: ["synthetic-j5-one-way"] } });
    const result = await s.call("price_search", J5_FLIGHT);
    expect(result).toMatchObject({ ok: true, partial: true, errors: [{ code: "UPSTREAM_ERROR", source: "firecrawl:flights-google-com" }] });
    expect(result.meta.sources_ok).toEqual(["serpapi:google_flights"]);
  });

  it("stops at a valid empty Firecrawl answer: no SerpApi call (ADR-003 A4)", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-empty"], serpFlights: ["synthetic-j5-one-way"] } });
    const result = await s.call("price_search", J5_FLIGHT);
    expect(result.meta.sources_ok).toEqual(["firecrawl:flights-google-com"]);
    expect(offersOf(result.data ?? {})).toEqual([]);
  });
});

describe("J5 train and bus: links, no price, and the keep step", () => {
  it("returns IRCTC and Google Maps train links for city ids or airport codes, and keeps one without a price", async () => {
    const s = await session();
    const tripId = await createTrip(s);
    const byCode = expectOk(await s.call("price_search", { ...J5_TRAIN, origin: "BOM", destination: "GOX" }));
    const result = await s.call("price_search", J5_TRAIN);
    const data = expectOk(result);
    expect(routesOf(byCode)).toEqual(routesOf(data));
    expect(data).toMatchObject({ kind: "train", currency: null, offers: [] });
    expect(result.meta.sources_ok).toEqual(["irctc", "google-maps"]);
    const links = routesOf(data);
    expect(links.map((link) => link.provider)).toEqual(["irctc", "google-maps"]);
    for (const link of links) {
      expect(link).toMatchObject({ kind: "train", title: "Mumbai → Goa train", price: null, price_note: "No price. Log the real price after you book.", date: "2026-12-12" });
      expect(link.offer_id).toMatch(/^ofr_[0-9a-f]{12}$/u);
    }
    // The ids do not depend on the clock: the keep 90 minutes later, under the same plan, finds them.
    s.setNow(new Date(NOW.getTime() + 90 * 60_000));
    const [irctc, maps] = links;
    const kept = expectOk(await s.call("price_search", { ...J5_TRAIN, trip_id: tripId, plan_id: data.plan_id, keep: [irctc?.offer_id, maps?.offer_id] }));
    // Both links name the same route: the second is a duplicate of the first (rule 6).
    expect(kept.kept).toEqual([
      expect.objectContaining({ offer_id: irctc?.offer_id, duplicate: false, price_saved: false, shown_price: null, note: "No price. Log the real price after you book." }),
      expect.objectContaining({ offer_id: maps?.offer_id, duplicate: true }),
    ]);
    expect(kept.saved_item_ids).toHaveLength(1);
    expect(routesOf(kept)).toHaveLength(2);
    const trip = await getTrip(s, tripId);
    expect(trip.items).toHaveLength(1);
    expect(trip.items[0]).toMatchObject({ type: "travel", travel_mode: "train", title: w("Mumbai → Goa train"), date: "2026-12-12", status: "shortlisted", link: irctc?.url });
    expect(trip.items[0]?.price).toBeUndefined();
    // The user logs the real price later with amount_text (rule 7).
    const logged = expectOk(
      await s.call("item_status", { trip_id: tripId, item_id: trip.items[0]?.id, status: "booked", amount: { amount_text: "Rs 950" } }),
    );
    expect(logged.changed).toBe(true);
    expect((await getTrip(s, tripId)).items[0]?.price).toMatchObject({ amount_minor: 95000, source: "logged" });
  });

  it("returns the dated redBus link and keeps a bus", async () => {
    const s = await session();
    const tripId = await createTrip(s);
    const data = expectOk(await s.call("price_search", J5_BUS));
    const [redbus] = routesOf(data);
    expect(redbus).toMatchObject({ provider: "redbus", kind: "bus", title: "Mumbai → Goa bus" });
    expect(redbus?.url).toContain("doj=12-Dec-2026");
    const kept = expectOk(await s.call("price_search", { ...J5_BUS, trip_id: tripId, plan_id: data.plan_id, keep: [redbus?.offer_id] }));
    expect(kept.change).toMatchObject({ trip_id: tripId, changed: true, summary: "Shortlisted 1 offer." });
    expect((await getTrip(s, tripId)).items[0]).toMatchObject({ travel_mode: "bus", link: redbus?.url });
  });
});

describe("secrets", () => {
  it("puts no key in any output, cache file or log", async () => {
    const s = await session({ fixtures: { flights: ["synthetic-j5-one-way"], booking: ["synthetic-j5-mumbai"] } });
    const tripId = await createTrip(s);
    const flight = expectOk(await s.call("price_search", { ...J5_FLIGHT, trip_id: tripId }));
    await s.call("price_search", { ...J5_STAY, trip_id: tripId });
    expectOk(await s.call("price_search", { ...J5_FLIGHT, trip_id: tripId, plan_id: flight.plan_id, keep: [offersOf(flight)[0]?.offer_id] }));
    await s.call("price_search", { ...J5_FLIGHT, date_from: "2026-12-13" });
    const text = `${s.output()}\n${filesText(s.dataDir)}`;
    for (const key of Object.values(CANARY)) {
      expect(text).not.toContain(key);
    }
  });
});
