// TIP-207: one stay source fails and the other answers: a partial result (ADR-003 §6).
//
// This file gives Mumbai the FICTIONAL Agoda city id 990001 through a mock of the region
// registry (as the TIP-205 Agoda tests do for Goa), so the synthetic fixtures hold no real id
// (TIP-209 filled the real ids). Both stay sources run. Booking.com replays its HTTP 500 fixture. The mock also makes
// the route sources fail on 31 Dec and return no link on 30 Dec.
import { describe, expect, it, vi } from "vitest";
import type * as Regions from "../../../src/regions/index.js";
import { expectFailure, offersOf, session } from "./support.js";

vi.mock("../../../src/regions/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Regions>();
  return {
    ...actual,
    cityById: (id: string, regionId?: string) => {
      const city = actual.cityById(id, regionId);
      return city?.id === "mumbai" ? { ...city, agoda_city_id: 990001 } : city;
    },
    // A route source that fails with an error that is not a link error, on one date only.
    regionRouteSources: (regionId?: string) =>
      actual.regionRouteSources(regionId).map((source) => ({
        ...source,
        links: (route: Regions.RouteQuery) => {
          if (route.date === "2026-12-31") {
            throw new TypeError("raw failure text");
          }
          if (route.date === "2026-12-30") {
            return [];
          }
          return source.links(route);
        },
      })),
  };
});

const STAY = { kind: "stay", destination: "mumbai", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 };

describe("route links", () => {
  it("returns NO_ROUTE_LINKS with its note when no link source serves the route", async () => {
    const s = await session();
    const result = await s.call("price_search", { kind: "bus", origin: "mumbai", destination: "goa", adults: 1, date_from: "2026-12-30" });
    expect(result).toMatchObject({ ok: true, partial: false, errors: [] });
    expect(result.data).toMatchObject({
      route_links: [],
      warnings: [{ code: "NO_ROUTE_LINKS", note: "No link source covers this route and mode. Search on the operator's own site." }],
    });
    expect(result.meta.sources_ok).toEqual([]);
  });

  it("turns an unexpected route source failure into a fixed INVALID_INPUT", async () => {
    const s = await session();
    const train = { kind: "train", origin: "mumbai", destination: "goa", adults: 1 };
    expect(expectFailure(await s.call("price_search", { ...train, date_from: "2026-12-31" }), "INVALID_INPUT")).toBe(
      "The request could not be completed. Check the input and try again.",
    );
    expect(s.output()).not.toContain("raw failure text");
    expect(await s.call("price_search", { ...train, date_from: "2026-12-30" })).toMatchObject({ ok: true });
  });
});

describe("partial stay results", () => {
  it("returns the Agoda offers with the Booking.com error when Booking.com fails", async () => {
    const s = await session({ fixtures: { booking: ["synthetic-upstream-500"], agoda: ["synthetic-j5-goa"] } });
    const result = await s.call("price_search", STAY);
    expect(result).toMatchObject({ ok: true, partial: true });
    expect(result.errors).toEqual([
      { code: "UPSTREAM_ERROR", source: "firecrawl:booking-com", message: "firecrawl:booking-com: The source failed or could not be reached.", retryable: true },
    ]);
    expect(result.meta).toMatchObject({ sources_ok: ["firecrawl:agoda-com"], sources_failed: ["firecrawl:booking-com"] });
    const offers = offersOf(result.data ?? {});
    expect(offers.length).toBeGreaterThan(0);
    expect(offers.every((offer) => offer.source.label === "Agoda")).toBe(true);
  });

  it("fails when both stay sources fail and the SerpApi fallback has no saved response (TIP-218)", async () => {
    const s = await session({ fixtures: { booking: ["synthetic-upstream-500"], agoda: ["synthetic-upstream-500"] } });
    const result = await s.call("price_search", STAY);
    expect(result).toMatchObject({ ok: false, data: null });
    expect(result.errors.map((error) => [error.code, error.source])).toEqual([
      ["UPSTREAM_ERROR", "firecrawl:booking-com"],
      ["UPSTREAM_ERROR", "firecrawl:agoda-com"],
      ["LIVE_CALL_BLOCKED", "serpapi:google_hotels"],
    ]);
    expect(() => expectFailure(result, "UPSTREAM_ERROR", "firecrawl:booking-com")).toThrow();
  });
});
