// TIP-204: the flight source refuses to run when the cost table has no row for its capability.
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/providers/firecrawl/costs.js", () => ({ firecrawlCost: () => undefined }));

const { googleFlightsSource, searchFlightsCredits } = await import("../../../src/providers/firecrawl/flights-google-com.js");

describe("cost table row", () => {
  it("throws when the row is missing, so the guard never runs a call without an estimate", () => {
    expect(() => searchFlightsCredits()).toThrow("no row for flights/search_flights");
    expect(() => googleFlightsSource.estimate({ kind: "flight", origin: "JFK", destination: "LAX", date_from: "2026-12-12", adults: 1 })).toThrow();
  });
});
