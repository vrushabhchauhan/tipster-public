// TIP-204: fixture replay for fixture mode (ADR-003 §2).
import { describe, expect, it } from "vitest";
import { createFixtureReplay } from "../../../src/providers/firecrawl/replay.js";
import { loadFixture } from "../../support/fixtures.js";

const CAP = "flights-google-com-flights-search-flights";
const ONE_WAY = loadFixture("firecrawl", CAP, "synthetic-j5-one-way");
const EMPTY = loadFixture("firecrawl", CAP, "synthetic-empty");
const { provider, capability, options } = (ONE_WAY.request.body as { alexandria: { provider: string; capability: string; options: Record<string, unknown> } })
  .alexandria;

describe("createFixtureReplay", () => {
  it("matches provider, capability and options after normalization", () => {
    const replay = createFixtureReplay([ONE_WAY]);
    const reordered = Object.fromEntries(Object.entries(options).reverse());
    const saved = replay({ backend: "firecrawl", provider, capability, options: { ...reordered, origin: "bom" } });
    expect(saved).toEqual({ status: 200, body: ONE_WAY.response.body });
  });

  it("gives undefined for other options, another capability or another backend", () => {
    const replay = createFixtureReplay([ONE_WAY]);
    expect(replay({ backend: "firecrawl", provider, capability, options: { ...options, adults: 3 } })).toBeUndefined();
    expect(replay({ backend: "firecrawl", provider, capability: "flights/suggest_places", options })).toBeUndefined();
    expect(replay({ backend: "serpapi", provider, capability, options })).toBeUndefined();
  });

  it("gives undefined for options with a secret field name, and never matches them", () => {
    const secret = { ...ONE_WAY, request: { ...ONE_WAY.request, body: { alexandria: { provider, capability, options: { ...options, api_key: "x" } } } } };
    const replay = createFixtureReplay([secret]);
    expect(replay({ backend: "firecrawl", provider, capability, options: { ...options, api_key: "x" } })).toBeUndefined();
    expect(replay({ backend: "firecrawl", provider, capability, options })).toBeUndefined();
  });

  it("uses the first fixture for the same call", () => {
    const replay = createFixtureReplay([ONE_WAY, { ...EMPTY, request: ONE_WAY.request }]);
    expect(replay({ backend: "firecrawl", provider, capability, options })?.body).toEqual(ONE_WAY.response.body);
  });

  it.each([
    ["a fixture of another provider", { ...ONE_WAY, header: { ...ONE_WAY.header, provider: "serpapi" } }],
    ["a body without the catalog call", { ...ONE_WAY, request: { ...ONE_WAY.request, body: { url: "https://example.com" } } }],
    ["a response without a status", { ...ONE_WAY, response: { body: {} } }],
    ["a value that is not an object", "fixture"],
  ])("refuses %s", (_label, value) => {
    expect(() => createFixtureReplay([value])).toThrow();
  });
});
