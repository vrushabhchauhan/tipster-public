// TIP-209 part B: the Agoda city ids and the Booking.com Goa destination in cities.json come from
// the recorded ids phase (2026-12-05). Each such source cites its recorded fixture. This test reads
// that fixture and checks that it holds the id, so a changed id or a changed fixture fails here.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { regionCities, type CityConfig } from "../../src/regions/index.js";
import { FIXTURES_DIR, fixtureSchema } from "../support/fixtures.js";

const cities = regionCities() ?? [];

/** The fields that the ids phase filled, per city. */
const RECORDED_FIELDS: Record<string, readonly ("agoda_city_id" | "booking_dest")[]> = {
  bengaluru: ["agoda_city_id"],
  mumbai: ["agoda_city_id"],
  goa: ["agoda_city_id", "booking_dest"],
  // TIP-309: no recording filled an id of these cities (item 29).
  delhi: [],
  hyderabad: [],
  chennai: [],
  kolkata: [],
  ahmedabad: [],
};

const FIXTURE_PATH = /core\/fixtures\/(firecrawl\/[a-z0-9-]+\/recorded-[a-z0-9-]+\.json)/u;

interface ManifestLine {
  file: string;
  phase: string;
  step_status: string;
}

const manifest = readFileSync(join(FIXTURES_DIR, "recorded-manifest.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line.trim() !== "")
  .map((line) => JSON.parse(line) as ManifestLine);

/** The single source of `field` and the recorded fixture that its note cites. */
function recordedSource(city: CityConfig, field: "agoda_city_id" | "booking_dest"): { url: string; accessed: string; file: string } {
  const sources = city.sources.filter((source) => source.fields.includes(field));
  expect(sources, `${city.id}.${field} sources`).toHaveLength(1);
  const [source] = sources;
  const file = FIXTURE_PATH.exec(source?.note ?? "")?.[1];
  expect(file, `${city.id}.${field} cites a recorded fixture`).toBeDefined();
  return { url: source?.url ?? "", accessed: source?.accessed ?? "", file: file ?? "" };
}

/** The rows of the Alexandria result in a recorded fixture. */
function resultRows(file: string): Record<string, unknown>[] {
  const fixture = fixtureSchema.parse(JSON.parse(readFileSync(join(FIXTURES_DIR, file), "utf8")));
  expect(fixture.header.kind).toBe("recorded");
  const body = fixture.response.body as { data: { alexandria: { data: { results: Record<string, unknown>[] } }[] } };
  const first = body.data.alexandria[0];
  expect(first).toBeDefined();
  return first?.data.results ?? [];
}

describe("city ids from the recorded ids phase (TIP-209)", () => {
  it("cover every city of region `in`", () => {
    expect(Object.keys(RECORDED_FIELDS)).toEqual(cities.map((city) => city.id));
  });

  it.each(cities.flatMap((city) => (RECORDED_FIELDS[city.id] ?? []).map((field) => [city.id, field, city] as const)))(
    "%s %s is in its recorded fixture, and the fixture is an ok ids step of the manifest",
    (_id, field, city) => {
      const { url, accessed, file } = recordedSource(city, field);
      expect(accessed).toBe("2026-12-05");
      expect(manifest).toContainEqual(expect.objectContaining({ file, phase: "ids", step_status: "ok" }));
      const rows = resultRows(file);
      if (field === "agoda_city_id") {
        const match = rows.filter((row) => row.category === "City" && row.country_code === "IN" && row.city_id === city.agoda_city_id);
        expect(match).toHaveLength(1);
        expect(match[0]?.search_url).toBe(url);
      } else {
        const dest = city.booking_dest;
        const match = rows.filter((row) => row.country_code === "in" && row.dest_id === dest?.dest_id);
        expect(match).toHaveLength(1);
        // The response gives the type in upper case. cities.json keeps the lower case of the search link.
        expect(String(match[0]?.dest_type).toLowerCase()).toBe(dest?.dest_type);
        expect(match[0]?.search_url).toBe(url);
      }
    },
  );

  it("chose the whole Goa state on Booking.com, so North Goa stays are inside it", () => {
    const goa = cities.find((city) => city.id === "goa");
    if (goa === undefined) {
      throw new Error("Region in has no Goa.");
    }
    const rows = resultRows(recordedSource(goa, "booking_dest").file);
    const chosen = rows.find((row) => row.dest_id === goa.booking_dest?.dest_id);
    expect(chosen?.label).toBe("Goa, India");
    expect(chosen?.dest_type).toBe("REGION");
    expect(rows.find((row) => row.label === "North Goa, India")?.dest_type).toBe("REGION");
  });
});
