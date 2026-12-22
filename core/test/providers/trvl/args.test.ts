// TIP-211, M2-CEO-16 item 4: every argument value that Tipster gives trvl starts with a letter or
// a digit, so trvl can never read a value as an option. Only Tipster's own fixed flags start with
// "--". Tipster adds no "--" before the positionals: the trvl docs do not say that its CLI accepts it.
import { describe, expect, it } from "vitest";
import type { FlightQuery, StayQuery } from "../../../src/prices/source.js";
import { createTrvlFlightsSource } from "../../../src/providers/trvl/flights.js";
import { createTrvlHotelsSource } from "../../../src/providers/trvl/hotels.js";
import { regionCities, regionIds } from "../../../src/regions/index.js";
import { context, exitWith, fakeRunner } from "./support.js";

const VALUE = /^[A-Za-z0-9]/;

/** The flags that Tipster passes. Every other argument is a value. */
const FLAGS = new Set(["--format", "--adults", "--cabin", "--currency", "--sort", "--checkin", "--checkout", "--guests", "--enrich-rooms=false", "--children", "--property-type"]);

function checkArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (arg.startsWith("-")) {
      expect(FLAGS.has(arg), arg).toBe(true);
    } else {
      expect(arg, arg).toMatch(VALUE);
    }
  }
}

describe("trvl argument values", () => {
  it("start with a letter or digit for every city of every region, flights and stays", async () => {
    const empty = exitWith({ success: true, flights: [], hotels: [] });
    for (const regionId of regionIds()) {
      const cities = regionCities(regionId) ?? [];
      for (const city of cities) {
        expect(city.stay_query).toMatch(VALUE);
        for (const airport of city.airports) {
          expect(airport).toMatch(VALUE);
        }
        const other = cities.find((candidate) => candidate.id !== city.id);
        const stays = fakeRunner([empty]);
        const stay: StayQuery = { kind: "stay", destination: city.id, date_from: "2026-12-12", date_to: "2026-12-15", adults: 2, children_ages: [5], stay_type: "hostel", region: regionId };
        await createTrvlHotelsSource(stays).search(stay, context());
        checkArgs(stays.calls.flatMap((call) => call.args));
        if (other !== undefined) {
          const flights = fakeRunner([empty, empty]);
          const flight: FlightQuery = { kind: "flight", origin: city.id, destination: other.id, date_from: "2026-12-12", date_to: "2026-12-15", adults: 9, cabin: "premium_economy", region: regionId };
          await createTrvlFlightsSource(flights).search(flight, context());
          expect(flights.calls).toHaveLength(2);
          checkArgs(flights.calls.flatMap((call) => call.args));
        }
      }
    }
  });
});
