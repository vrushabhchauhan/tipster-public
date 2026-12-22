import { describe, expect, it } from "vitest";
import {
  CITY_FIELDS,
  bboxSchema,
  buildCityIndex,
  cityConfigSchema,
  cityListSchema,
  hasValue,
  isTimeZone,
  parseCityList,
  type CityConfig,
} from "../../src/regions/city-config.js";
import raw from "../../src/regions/in/cities.json" with { type: "json" };

type RawCity = Record<string, unknown> & {
  id: string;
  region: string;
  name: string;
  aliases: string[];
  sources: { fields: string[]; url: string; accessed: string; note?: string }[];
  pending: { field: string; ticket: string; note: string }[];
};

/** A deep copy of the first real city, so each test can change it. */
function city(overrides: Record<string, unknown> = {}): RawCity {
  const copy = structuredClone(raw[0]) as unknown as RawCity;
  return { ...copy, ...overrides };
}

/**
 * The first real city with no Agoda city id, as it was before TIP-209 filled the id: no Agoda
 * source and one pending entry. It keeps the pending-entry tests on a city with a null field.
 */
function cityWithoutAgodaId(): RawCity {
  const base = city();
  return {
    ...base,
    agoda_city_id: null,
    sources: base.sources.filter((source) => !source.fields.includes("agoda_city_id")),
    pending: [{ field: "agoda_city_id", ticket: "TIP-209", note: "To fill in TIP-209 (approved recording)." }],
  };
}

function messages(result: { success: boolean; error?: { issues: { message: string }[] } }): string[] {
  return result.error?.issues.map((issue) => issue.message) ?? [];
}

describe("cityConfigSchema", () => {
  it("accepts every real city", () => {
    for (const entry of raw) {
      expect(cityConfigSchema.safeParse(entry).success).toBe(true);
    }
  });

  it("rejects unknown keys and bad formats", () => {
    expect(cityConfigSchema.safeParse(city({ extra: 1 })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ id: "Goa" })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ region: "IND" })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ airports: [] })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ airports: ["blr"] })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ rail_stations: ["sbc"] })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ agoda_city_id: 0 })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ agoda_city_id: 1.5 })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ booking_dest: { dest_id: 1, dest_type: "country" } })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ google_flights_place: { query: "X", kgmid: "m/1" } })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ instagram: { places: [], events: [] } })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ instagram: { places: ["#goa"], events: [] } })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ instagram: { places: ["Goa"], events: [] } })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ subreddits: ["r/goa"] })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ subreddits: ["Goa"] })).success).toBe(false);
    expect(cityConfigSchema.safeParse(city({ name: "Bad​Name" })).success).toBe(false);
  });

  it("rejects a time zone that is not IANA", () => {
    const result = cityConfigSchema.safeParse(city({ time_zone: "Mars/Olympus" }));
    expect(messages(result)).toContain("Must be an IANA time zone.");
  });

  it("rejects a source that is not https, has no fields or has no real date", () => {
    const base = city();
    const bad = [
      { ...base.sources[0], url: "http://example.com/" },
      { ...base.sources[0], fields: [] },
      { ...base.sources[0], fields: ["population"] },
      { ...base.sources[0], accessed: "2026-02-30" },
    ];
    for (const source of bad) {
      expect(cityConfigSchema.safeParse({ ...base, sources: [source, ...base.sources.slice(1)] }).success).toBe(false);
    }
    expect(cityConfigSchema.safeParse({ ...base, sources: [] }).success).toBe(false);
  });

  it("needs a source for every field group with a value", () => {
    const base = city();
    for (const field of CITY_FIELDS) {
      const sources = base.sources.filter((source) => !source.fields.includes(field));
      const result = cityConfigSchema.safeParse({ ...base, sources });
      if (sources.length === base.sources.length) {
        continue;
      }
      expect(messages(result)).toContain(`${field} has a value but no source.`);
    }
  });

  it("needs one pending entry for every field group with no value", () => {
    const base = cityWithoutAgodaId();
    expect(cityConfigSchema.safeParse(base).success).toBe(true);
    const missing = cityConfigSchema.safeParse({ ...base, pending: [] });
    expect(messages(missing)).toContain("agoda_city_id has no value, so it needs one pending entry.");

    const twice = cityConfigSchema.safeParse({ ...base, pending: [...base.pending, base.pending[0]] });
    expect(messages(twice)).toContain("agoda_city_id has no value, so it needs one pending entry.");

    const stale = { field: "airports", ticket: "TIP-209", note: "Stale." };
    const filled = cityConfigSchema.safeParse({ ...base, pending: [...base.pending, stale] });
    expect(messages(filled)).toContain("airports has a value, so it must not be pending.");

    const badTicket = { ...base.pending[0], ticket: "JIRA-1" };
    expect(cityConfigSchema.safeParse({ ...base, pending: [badTicket, ...base.pending.slice(1)] }).success).toBe(false);
  });

  it("treats an empty list as no value", () => {
    const base = city();
    const result = cityConfigSchema.safeParse({ ...base, rail_stations: [], subreddits: [] });
    expect(messages(result)).toContain("rail_stations has no value, so it needs one pending entry.");
    expect(messages(result)).toContain("subreddits has no value, so it needs one pending entry.");
  });

  it("accepts a city once its empty fields are pending", () => {
    const base = city();
    const pending = [
      ...base.pending,
      { field: "rail_stations", ticket: "TIP-206", note: "No station." },
      { field: "booking_dest", ticket: "TIP-209", note: "To fill in TIP-209." },
    ];
    const result = cityConfigSchema.safeParse({ ...base, rail_stations: [], booking_dest: null, pending });
    expect(result.success).toBe(true);
  });
});

describe("hasValue", () => {
  it("counts names always, and null or empty lists as no value", () => {
    const parsed = cityConfigSchema.parse(cityWithoutAgodaId());
    expect(hasValue(parsed, "names")).toBe(true);
    expect(hasValue(parsed, "airports")).toBe(true);
    expect(hasValue(parsed, "instagram")).toBe(true);
    expect(hasValue(parsed, "bus_city")).toBe(true);
    expect(hasValue(parsed, "agoda_city_id")).toBe(false);
    expect(hasValue(cityConfigSchema.parse(city()), "agoda_city_id")).toBe(true);
    expect(hasValue({ ...parsed, subreddits: [] }, "subreddits")).toBe(false);
  });
});

describe("isTimeZone", () => {
  it("knows IANA zones", () => {
    expect(isTimeZone("UTC")).toBe(true);
    expect(isTimeZone("Europe/Lisbon")).toBe(true);
    expect(isTimeZone("Not/AZone")).toBe(false);
  });
});

describe("bboxSchema", () => {
  it("needs south < north and west < east inside the degree ranges", () => {
    expect(bboxSchema.safeParse({ south: 1, west: 1, north: 2, east: 2 }).success).toBe(true);
    expect(bboxSchema.safeParse({ south: 2, west: 1, north: 1, east: 2 }).success).toBe(false);
    expect(bboxSchema.safeParse({ south: 1, west: 2, north: 2, east: 1 }).success).toBe(false);
    expect(bboxSchema.safeParse({ south: -91, west: 1, north: 2, east: 2 }).success).toBe(false);
    expect(bboxSchema.safeParse({ south: 1, west: 1, north: 2, east: 181 }).success).toBe(false);
  });
});

describe("cityListSchema", () => {
  it("rejects a duplicate city id", () => {
    const one = city();
    const two = city({ name: "Elsewhere", aliases: [] });
    expect(messages(cityListSchema.safeParse([one, two]))).toContain(`Duplicate city id ${one.id}.`);
  });

  it("rejects a name or alias that folds to a name of another city", () => {
    const one = city();
    const two = city({ id: "other", name: "Other", aliases: [`  ${one.name.toUpperCase()} `] });
    const result = cityListSchema.safeParse([one, two]);
    expect(messages(result)).toContain(`The name "  ${one.name.toUpperCase()} " of other is already a name of ${one.id}.`);
  });

  it("rejects an alias that repeats the city's own name", () => {
    const one = city({ aliases: ["bengaluru"] });
    expect(cityListSchema.safeParse([one]).success).toBe(false);
  });
});

describe("parseCityList", () => {
  it("returns frozen cities of the given region", () => {
    const cities = parseCityList(raw, "in");
    expect(cities).toHaveLength(raw.length);
    expect(Object.isFrozen(cities)).toBe(true);
  });

  it("throws on a city of another region and on invalid data", () => {
    expect(() => parseCityList([city({ region: "zz" })], "in")).toThrow("City bengaluru has region zz, not in.");
    expect(() => parseCityList([city({ airports: [] })], "in")).toThrow();
  });
});

describe("buildCityIndex", () => {
  it("finds by folded name and by id", () => {
    const cities: readonly CityConfig[] = parseCityList([city()], "in");
    const index = buildCityIndex(cities);
    expect(index.cities).toBe(cities);
    expect(index.find(" BANGALORE ")?.id).toBe("bengaluru");
    expect(index.find("Mysuru")).toBeUndefined();
    expect(index.byId("bengaluru")?.name).toBe("Bengaluru");
    expect(index.byId("Bengaluru")).toBeUndefined();
  });
});
