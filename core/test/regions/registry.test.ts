import { describe, expect, it } from "vitest";
import { foldName } from "../../src/contracts/index.js";
import {
  CITY_FIELDS,
  DEFAULT_REGION_ID,
  cityById,
  cityConfigSchema,
  cityByIdOrAirport,
  cityNames,
  findCity,
  hasValue,
  isRegionId,
  parseCarrierTable,
  parseRegionLocale,
  regionCarriers,
  regionCities,
  regionIds,
  regionLocale,
  regionPrices,
  regionRouteSources,
} from "../../src/regions/index.js";

const cities = regionCities() ?? [];

/** The cities whose price ids the TIP-209 recording filled. */
const RECORDED_CITIES = ["bengaluru", "mumbai", "goa"];
/** The cities that TIP-309 added (M3-CEO-13 ruling 8), with their primary airports. */
const TIP_309_CITIES = { delhi: "DEL", hyderabad: "HYD", chennai: "MAA", kolkata: "CCU", ahmedabad: "AMD" } as const;

describe("region registry", () => {
  it("registers the default region with its 8 cities (TIP-309 item 27)", () => {
    expect(regionIds()).toEqual([DEFAULT_REGION_ID]);
    expect(isRegionId(DEFAULT_REGION_ID)).toBe(true);
    expect(isRegionId("zz")).toBe(false);
    expect(cities.map((city) => city.id)).toEqual([...RECORDED_CITIES, ...Object.keys(TIP_309_CITIES)]);
    expect(regionCities("zz")).toBeUndefined();
  });

  it("gives the locale of the default region (TIP-204, TIP-307 currency words)", () => {
    expect(regionLocale()).toEqual({ currency: "INR", timeZone: "Asia/Kolkata", marketCountry: "IN", language: "en", currencyWords: ["Rs", "₹"] });
    expect(regionLocale(DEFAULT_REGION_ID)).toBe(regionLocale());
    expect(Object.isFrozen(regionLocale())).toBe(true);
    expect(regionLocale("zz")).toBeUndefined();
  });

  it("gives the airline code table of the default region (M2-CEO-9 M5)", () => {
    expect([...regionCarriers().entries()]).toEqual([
      ["AI", "Air India"],
      ["6E", "IndiGo"],
      ["SG", "SpiceJet"],
      ["QP", "Akasa Air"],
      ["IX", "Air India Express"],
      ["9I", "Alliance Air"],
      ["S5", "Star Air"],
    ]);
    expect(regionCarriers(DEFAULT_REGION_ID)).toBe(regionCarriers());
    expect(regionCarriers("zz").size).toBe(0);
    expect(() => parseCarrierTable({ ai: "Air India" })).toThrow();
    expect(() => parseCarrierTable({ AI: " " })).toThrow();
  });

  it("gives the price sources and the route link sources of the default region (TIP-207)", () => {
    expect(regionPrices()).toEqual({
      flight: [
        { source: "firecrawl:flights-google-com", tier: "primary" },
        { source: "serpapi:google_flights", tier: "fallback" },
        { source: "trvl:flights", tier: "opt_in" },
      ],
      stay: [
        { source: "firecrawl:booking-com", tier: "primary" },
        { source: "firecrawl:agoda-com", tier: "primary" },
        { source: "serpapi:google_hotels", tier: "fallback" },
        { source: "trvl:hotels", tier: "opt_in" },
      ],
    });
    expect(Object.isFrozen(regionPrices()?.stay)).toBe(true);
    expect(regionPrices("zz")).toBeUndefined();
    expect(regionRouteSources().map((source) => [source.id, source.modes])).toEqual([
      ["irctc", ["train"]],
      ["redbus", ["bus"]],
    ]);
    expect(regionRouteSources("zz")).toEqual([]);
  });

  it("finds a city by id or by one of its airport codes (TIP-207)", () => {
    expect(cityByIdOrAirport("goa")?.id).toBe("goa");
    expect(cityByIdOrAirport("GOX")?.id).toBe("goa");
    expect(cityByIdOrAirport("NMI", DEFAULT_REGION_ID)?.id).toBe("mumbai");
    expect(cityByIdOrAirport("gox")).toBeUndefined();
    expect(cityByIdOrAirport("JFK")).toBeUndefined();
    expect(cityByIdOrAirport("goa", "zz")).toBeUndefined();
  });

  it("refuses a bad locale", () => {
    const good = { currency: "INR", timeZone: "Asia/Kolkata", marketCountry: "IN", language: "en" };
    expect(parseRegionLocale({ ...good, language: "en-gb" }).language).toBe("en-gb");
    expect(() => parseRegionLocale({ ...good, currency: "JPY" })).toThrow();
    expect(() => parseRegionLocale({ ...good, timeZone: "Mars/Olympus" })).toThrow();
    expect(() => parseRegionLocale({ ...good, marketCountry: "in" })).toThrow();
    expect(() => parseRegionLocale({ ...good, language: "EN" })).toThrow();
    expect(() => parseRegionLocale({ ...good, extra: 1 })).toThrow();
  });

  it("finds cities by id", () => {
    expect(cityById("goa")?.name).toBe("Goa");
    expect(cityById("goa", DEFAULT_REGION_ID)?.name).toBe("Goa");
    expect(cityById("pune")).toBeUndefined();
    expect(cityById("goa", "zz")).toBeUndefined();
  });
});

describe("findCity", () => {
  it.each([
    ["Bengaluru", "bengaluru"],
    ["Bangalore", "bengaluru"],
    ["bangalore", "bengaluru"],
    ["BANGALORE", "bengaluru"],
    ["  Bengaluru\t", "bengaluru"],
    ["Mumbai", "mumbai"],
    ["Bombay", "mumbai"],
    ["bombay", "mumbai"],
    ["Bambai", "mumbai"],
    ["Goa", "goa"],
    ["Panaji", "goa"],
    ["panjim", "goa"],
  ])("finds %j as %s", (name, id) => {
    expect(findCity(name)?.id).toBe(id);
  });

  it("matches NFC and NFD spellings", () => {
    const nfc = "Beṅgaḷūru".normalize("NFC");
    const nfd = nfc.normalize("NFD");
    expect(nfd).not.toBe(nfc);
    expect(findCity(nfc)?.id).toBe("bengaluru");
    expect(findCity(nfd)?.id).toBe("bengaluru");
    expect(findCity(nfd.toUpperCase())?.id).toBe("bengaluru");
  });

  it("returns undefined for unknown names and unknown regions", () => {
    expect(findCity("Pune")).toBeUndefined();
    expect(findCity("")).toBeUndefined();
    expect(findCity("Bangalore, India")).toBeUndefined();
    expect(findCity("Goa", "zz")).toBeUndefined();
    expect(findCity("Goa", DEFAULT_REGION_ID)?.id).toBe("goa");
  });
});

describe("fixture cities", () => {
  it("have no duplicate names or aliases across cities", () => {
    const names = cities.flatMap((city) => cityNames(city).map(foldName));
    expect(new Set(names).size).toBe(names.length);
  });

  it("have a source for every field group with a value, and a pending entry for each without", () => {
    for (const city of cities) {
      const sourced = new Set(city.sources.flatMap((source) => source.fields));
      const pending = new Set(city.pending.map((entry) => entry.field));
      for (const field of CITY_FIELDS) {
        if (hasValue(city, field)) {
          expect(sourced.has(field), `${city.id}.${field} source`).toBe(true);
        } else {
          expect(pending.has(field), `${city.id}.${field} pending`).toBe(true);
        }
      }
    }
  });

  it("have every price id that the approved recording filled, and no TIP-209 pending entry (TIP-209)", () => {
    for (const city of cities.filter((entry) => RECORDED_CITIES.includes(entry.id))) {
      for (const field of ["booking_dest", "agoda_city_id"] as const) {
        expect(city[field], `${city.id}.${field}`).not.toBeNull();
        expect(city.pending.find((item) => item.field === field)).toBeUndefined();
      }
      expect(city.pending.filter((item) => item.ticket === "TIP-209")).toEqual([]);
    }
  });

  it("have a primary airport, events hashtags and a subreddit each", () => {
    for (const city of cities) {
      expect(city.airports.length).toBeGreaterThan(0);
      expect(city.instagram.events.length).toBeGreaterThan(0);
      expect(city.subreddits.length).toBeGreaterThan(0);
      expect(new Set(city.airports).size).toBe(city.airports.length);
      expect(new Set(city.rail_stations).size).toBe(city.rail_stations.length);
    }
  });
});

describe("the 5 cities of TIP-309 (items 27 and 28)", () => {
  it.each(Object.entries(TIP_309_CITIES))("item 27: %s has the primary airport %s, a box, hashtags and a subreddit, with sources read on a date", (id, airport) => {
    const city = cityById(id);
    expect(city).toBeDefined();
    expect(cityConfigSchema.safeParse(city).success).toBe(true);
    expect(city?.airports[0]).toBe(airport);
    expect(city?.bbox.south).toBeLessThan(city?.bbox.north ?? 0);
    expect(city?.instagram.places.length).toBeGreaterThan(0);
    expect(city?.instagram.events.length).toBeGreaterThan(0);
    expect(city?.subreddits.length).toBeGreaterThan(0);
    const sourced = new Set(city?.sources.flatMap((entry) => entry.fields));
    for (const field of CITY_FIELDS) {
      if (city !== undefined && hasValue(city, field)) {
        expect(sourced.has(field), `${id}.${field}`).toBe(true);
      }
    }
    expect(city?.sources.every((entry) => /^\d{4}-\d{2}-\d{2}$/.test(entry.accessed) && entry.url.startsWith("https://"))).toBe(true);
  });

  it.each(Object.keys(TIP_309_CITIES))("item 28: each value of %s with no free source is empty, with one pending entry for TIP-311", (id) => {
    const city = cityById(id);
    expect(city).toBeDefined();
    const empty = CITY_FIELDS.filter((field) => city !== undefined && !hasValue(city, field));
    expect(empty.length).toBeGreaterThan(0);
    expect(city?.pending.map((entry) => entry.field).sort()).toEqual([...empty].sort());
    expect(city?.pending.every((entry) => entry.ticket === "TIP-311")).toBe(true);
  });
});
