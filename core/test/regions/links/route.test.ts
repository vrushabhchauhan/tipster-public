import { describe, expect, it } from "vitest";
import type { Price } from "../../../src/contracts/index.js";
import type { CityConfig } from "../../../src/regions/city-config.js";
import { IN_CITIES } from "../../../src/regions/in/index.js";
import { IN_ROUTE_LINK_SOURCES, RouteLinkError, isLoggedByUser, routeLinks } from "../../../src/regions/in/links/index.js";

/** Runs `run` and returns the code of the {@link RouteLinkError} that it throws. */
function errorCode(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(RouteLinkError);
    return (error as RouteLinkError).code;
  }
  throw new Error("Expected a RouteLinkError.");
}

/** A copy of a real city with some fields changed. */
function cityWith(id: string, overrides: Partial<CityConfig>): CityConfig {
  const base = IN_CITIES.find((city) => city.id === id);
  if (base === undefined) {
    throw new Error(`No city ${id}.`);
  }
  return { ...structuredClone(base), ...overrides };
}

describe("routeLinks", () => {
  it("refuses a mode that is not train or bus at run time", () => {
    for (const mode of ["flight", "", "TRAIN"]) {
      expect(
        errorCode(() => routeLinks({ from: "mumbai", to: "goa", date: "2026-12-12", mode } as unknown as Parameters<typeof routeLinks>[0])),
      ).toBe("INVALID_MODE");
    }
  });

  it("gives the IRCTC link with the primary stations and a Maps link for a train", () => {
    const links = routeLinks({ from: "mumbai", to: "goa", date: "2026-12-12", mode: "train" });
    expect(links.map((link) => link.provider)).toEqual(["irctc", "google-maps"]);
    expect(links[0].enter_on_site).toEqual({ from: "CSMT", to: "MAO", date: "12/12/2026" });
    expect(links[1].url).toBe("https://www.google.com/maps/dir/?api=1&origin=Mumbai&destination=Goa&travelmode=transit");
    expect(links.map((link) => [link.mode, link.link_kind])).toEqual([
      ["train", "search"],
      ["train", "search"],
    ]);
  });

  it("gives the dated redBus link and a Maps link for a bus between cities with a bus_city", () => {
    expect(routeLinks({ from: "mumbai", to: "goa", date: "2026-12-12", mode: "bus" })[0].url).toBe(
      "https://www.redbus.in/bus-tickets/mumbai-to-goa?fromCityId=462&fromCityName=Mumbai" +
        "&toCityId=210&toCityName=Goa&onward=12-Dec-2026&doj=12-Dec-2026",
    );
    expect(routeLinks({ from: "bengaluru", to: "goa", date: "2026-12-15", mode: "bus" })[0].url).toBe(
      "https://www.redbus.in/bus-tickets/bangalore-to-goa?fromCityId=122&fromCityName=Bengaluru" +
        "&toCityId=210&toCityName=Goa&onward=15-Dec-2026&doj=15-Dec-2026",
    );
    const links = routeLinks({ from: "goa", to: "mumbai", date: "2026-12-15", mode: "bus" });
    expect(links.map((link) => link.provider)).toEqual(["redbus", "google-maps"]);
    expect(links[0].enter_on_site).toBeNull();
  });

  it("falls back to the redBus search form when a city has no bus_city", () => {
    const cities = [cityWith("bengaluru", { bus_city: null }), cityWith("goa", {})];
    const links = routeLinks({ from: "bengaluru", to: "goa", date: "2026-12-15", mode: "bus" }, cities);
    expect(links[0].url).toBe("https://www.redbus.in/");
    expect(links[0].enter_on_site).toEqual({ from: "Bengaluru", to: "Goa", date: "15-Dec-2026" });
  });

  it("refuses an unknown city id with a typed error", () => {
    expect(errorCode(() => routeLinks({ from: "pune", to: "goa", date: "2026-12-12", mode: "train" }))).toBe(
      "UNKNOWN_CITY",
    );
    expect(errorCode(() => routeLinks({ from: "goa", to: "Goa", date: "2026-12-12", mode: "bus" }))).toBe("UNKNOWN_CITY");
  });

  it("names the unknown city id in the error message", () => {
    expect(() => routeLinks({ from: "pune", to: "goa", date: "2026-12-12", mode: "train" })).toThrow(/pune/);
  });

  it("refuses the same city at both ends", () => {
    expect(errorCode(() => routeLinks({ from: "goa", to: "goa", date: "2026-12-12", mode: "bus" }))).toBe("SAME_PLACE");
  });

  it("refuses a train route when a city has no railway station", () => {
    const cities = [cityWith("mumbai", {}), cityWith("goa", { rail_stations: [] })];
    expect(errorCode(() => routeLinks({ from: "mumbai", to: "goa", date: "2026-12-12", mode: "train" }, cities))).toBe(
      "NO_STATION",
    );
    expect(errorCode(() => routeLinks({ from: "goa", to: "mumbai", date: "2026-12-12", mode: "train" }, cities))).toBe(
      "NO_STATION",
    );
  });

  it("refuses an invalid date", () => {
    expect(errorCode(() => routeLinks({ from: "mumbai", to: "goa", date: "2026-02-30", mode: "train" }))).toBe(
      "INVALID_DATE",
    );
  });
});

describe("IN_ROUTE_LINK_SOURCES", () => {
  it("has one IRCTC source for trains and one redBus source for buses, with no timings", () => {
    expect(IN_ROUTE_LINK_SOURCES.map((source) => [source.id, source.modes])).toEqual([
      ["irctc", ["train"]],
      ["redbus", ["bus"]],
    ]);
    for (const source of IN_ROUTE_LINK_SOURCES) {
      expect("timings" in source).toBe(false);
    }
  });

  it("builds the links of its mode", () => {
    const [irctc, redbus] = IN_ROUTE_LINK_SOURCES;
    const route = { from: "mumbai", to: "goa", date: "2026-12-12" };
    expect(irctc?.links(route).map((link) => link.provider)).toEqual(["irctc", "google-maps"]);
    expect(redbus?.links(route).map((link) => link.provider)).toEqual(["redbus", "google-maps"]);
  });
});

describe("isLoggedByUser", () => {
  const at = "2026-12-12T10:00:00Z";

  it("is true only for a ledger price that the user logged", () => {
    const logged: Price = { amount_minor: 120000, currency: "INR", source: "logged", logged_at: at };
    const fetched: Price = { amount_minor: 120000, currency: "INR", source: "fetched", fetched_at: at };
    expect(isLoggedByUser(logged)).toBe(true);
    expect(isLoggedByUser(fetched)).toBe(false);
    expect(isLoggedByUser(undefined)).toBe(false);
    expect(isLoggedByUser(null)).toBe(false);
  });
});
