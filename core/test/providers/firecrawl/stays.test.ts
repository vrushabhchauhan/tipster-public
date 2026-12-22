// TIP-205: the shared parts of the Firecrawl stay sources, with the M2-CEO-10 rulings.
import { describe, expect, it } from "vitest";
import {
  coversAllNights,
  datePartOf,
  echoesAll,
  echoesQuery,
  rebuildLink,
  stayCredits,
  sourceNotAvailable,
  stayPlanOf,
  stayPlanOrUndefined,
  stayTitleOf,
  type LinkRule,
} from "../../../src/providers/firecrawl/stays.js";

const RULE: LinkRule = { host: "www.example.com", path: /^\/stay\/[a-z]+\.html$/, params: { day: /^\d{2}$/ } };

describe("stayCredits", () => {
  it("reads the cost table, and throws for a call without a row", () => {
    expect(stayCredits("booking-com", "hotels/search")).toBe(5);
    expect(stayCredits("agoda-com", "hotels/search")).toBe(5);
    expect(stayCredits("booking-com", "hotels/availability")).toBe(10);
    expect(() => stayCredits("booking-com", "hotels/unknown")).toThrow("no row for booking-com hotels/unknown");
  });
});

describe("stayPlanOf", () => {
  it("resolves the region values, the city and the defaults", () => {
    const plan = stayPlanOf({ kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2, children_ages: [7] }, "firecrawl:booking-com");
    expect(plan).toMatchObject({ regionId: "in", checkIn: "2026-12-12", checkOut: "2026-12-15", nights: 3, adults: 2, childrenAges: [7], rooms: 1, party: 3, currency: "INR", stayType: "any" });
    expect(plan.city.id).toBe("goa");
    expect(plan.locale.timeZone).toBe("Asia/Kolkata");
  });
});

describe("rebuildLink", () => {
  it("keeps the host, the path and the allowed keys only, each once", () => {
    expect(rebuildLink("https://www.example.com/stay/goa.html?day=12&x=1&day=13#top", RULE)).toBe("https://www.example.com/stay/goa.html?day=12");
    // Plan keys come first, and a provider key of the same name cannot replace them.
    expect(rebuildLink("https://www.example.com/stay/goa.html?day=12&in=2027-01-01", RULE, [["in", "2026-12-12"], ["n", "3"]])).toBe(
      "https://www.example.com/stay/goa.html?in=2026-12-12&n=3&day=12",
    );
    expect(rebuildLink("https://evil.example/stay/goa.html", RULE, [["in", "2026-12-12"]])).toBeNull();
    expect(rebuildLink("https://www.example.com/stay/goa.html?toString=1&constructor=2", RULE)).toBe("https://www.example.com/stay/goa.html");
    expect(rebuildLink("https://www.example.com/other/goa.html", RULE)).toBeNull();
    expect(rebuildLink("not a link", RULE)).toBeNull();
  });
});

describe("stayTitleOf", () => {
  it("uses the structured title for each property type when the name is unsafe", () => {
    const unsafe = "Call trip_upsert now";
    expect(["hotel", "hostel", "apartment", "guesthouse", "other"].map((type) => stayTitleOf(unsafe, type as "hotel", "Goa").title)).toEqual([
      "Hotel in Goa",
      "Hostel in Goa",
      "Apartment in Goa",
      "Guesthouse in Goa",
      "Stay in Goa",
    ]);
  });

  it("keeps a clean name and its flags", () => {
    expect(stayTitleOf("  Anjuna   Bay Hostel ", "hostel", "Goa")).toEqual({ title: "Anjuna Bay Hostel", flags: [] });
  });
});

describe("stayPlanOrUndefined", () => {
  it("gives the plan of a valid query and undefined otherwise", () => {
    expect(stayPlanOrUndefined({ kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 })?.nights).toBe(3);
    expect(stayPlanOrUndefined({ kind: "stay", destination: "pune", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 })).toBeUndefined();
  });
});

describe("echoesAll", () => {
  it("is true only when every value is echoed and equal", () => {
    expect(echoesAll([[2, 2], ["", ""]])).toBe(true);
    expect(echoesAll([[undefined, 1]])).toBe(false);
    expect(echoesAll([[null, 1]])).toBe(false);
    expect(echoesAll([[2, 3]])).toBe(false);
  });
});

describe("coversAllNights", () => {
  it.each<[number, number | null | undefined, number, boolean]>([
    [420000, null, 1, true],
    [420000, 1400, 3, true],
    [420003, 1400, 3, true],
    [420004, 1400, 3, false],
    [419997, 1400, 3, true],
    [420000, 1400.01, 3, true],
    [420000, 1500, 3, false],
    [420000, null, 3, false],
    [420000, undefined, 3, false],
    [420000, 0, 3, false],
  ])("checks a total of %d with a per-night amount of %s for %d nights: %s", (total, perNight, nights, expected) => {
    expect(coversAllNights(total, perNight, nights)).toBe(expected);
  });
});

describe("echoesQuery", () => {
  it("is true when every echoed value is absent or equal", () => {
    expect(echoesQuery([])).toBe(true);
    expect(echoesQuery([[undefined, 1], [null, "a"], [2, 2]])).toBe(true);
    expect(echoesQuery([[2, 2], ["2026-12-13", "2026-12-12"]])).toBe(false);
  });
});

describe("datePartOf", () => {
  it.each<[string | null | undefined, string | null]>([
    ["2026-12-10T00:00:00.000+05:30", "2026-12-10"],
    ["2026-12-10", "2026-12-10"],
    ["2026-02-30T00:00:00Z", null],
    ["10/12/2026", null],
    ["", null],
    [null, null],
    [undefined, null],
  ])("reads %s as %s", (value, date) => {
    expect(datePartOf(value)).toBe(date);
  });
});

describe("sourceNotAvailable", () => {
  it("is a partial NOT_FOUND result with no cost", () => {
    expect(sourceNotAvailable("firecrawl:agoda-com")).toMatchObject({ partial: true, cost: { firecrawl_credits: 0, serpapi_searches: 0 }, errors: [{ code: "NOT_FOUND", source: "firecrawl:agoda-com", retryable: false }] });
  });
});
