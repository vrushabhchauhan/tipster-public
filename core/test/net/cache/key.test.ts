// TIP-203: the price cache key (ADR-003 §7). Offline, no file system.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ContractError } from "../../../src/contracts/errors.js";
import { type CacheKeyInput, cacheKey, normalizeOptions } from "../../../src/net/cache/index.js";

const BASE: CacheKeyInput = {
  kind: "serpapi",
  backend: "serpapi",
  provider: "google_flights",
  capability: "search",
  region_id: "in",
  options: { departure_id: "BOM", arrival_id: "GOI", outbound_date: "2026-12-12", adults: 2, currency: "INR" },
};

function withOptions(options: Record<string, unknown>): CacheKeyInput {
  return { ...BASE, options };
}

function invalidInput(fn: () => unknown): ContractError {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ContractError);
    expect((error as ContractError).code).toBe("INVALID_INPUT");
    return error as ContractError;
  }
  throw new Error("expected INVALID_INPUT");
}

/** Rebuilds an object (deeply) with its keys in reverse insertion order. */
function reverseKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(reverseKeys);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([k, v]) => [k, reverseKeys(v)]),
    );
  }
  return value;
}

describe("cacheKey", () => {
  it("is a SHA-256 hex digest and is stable", () => {
    const key = cacheKey(BASE);
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(cacheKey({ ...BASE, options: { ...BASE.options } })).toBe(key);
  });

  it("gives two keys for two kinds of the same provider call", () => {
    expect(cacheKey({ ...BASE, kind: "route_timing" })).not.toBe(cacheKey(BASE));
  });

  it.each([
    ["backend", { backend: "firecrawl" as const }],
    ["provider", { provider: "google_hotels" }],
    ["capability", { capability: "other" }],
    ["region_id", { region_id: "xx" }],
  ])("changes when the %s changes", (_name, change) => {
    expect(cacheKey({ ...BASE, ...change })).not.toBe(cacheKey(BASE));
  });

  it("keeps SerpApi search tokens such as departure_token in the key", () => {
    const outbound = cacheKey(withOptions({ ...BASE.options, departure_token: "abc" }));
    expect(outbound).not.toBe(cacheKey(withOptions({ ...BASE.options, departure_token: "abd" })));
    expect(outbound).not.toBe(cacheKey(BASE));
  });

  it("does not depend on key order, at any depth", () => {
    const a = withOptions({ b: 1, a: { y: [1, { q: 1, p: 2 }], x: "s" } });
    const b = withOptions({ a: { x: "s", y: [1, { p: 2, q: 1 }] }, b: 1 });
    expect(cacheKey(a)).toBe(cacheKey(b));
  });

  it("keeps array order", () => {
    expect(cacheKey(withOptions({ list: [1, 2] }))).not.toBe(cacheKey(withOptions({ list: [2, 1] })));
  });

  it("drops an undefined field, as JSON does", () => {
    expect(cacheKey(withOptions({ a: 1, b: undefined }))).toBe(cacheKey(withOptions({ a: 1 })));
  });

  it("writes a Date as its UTC calendar date", () => {
    const asDate = withOptions({ outbound_date: new Date(Date.UTC(2026, 11, 12, 18, 30)) });
    expect(cacheKey(asDate)).toBe(cacheKey(withOptions({ outbound_date: "2026-12-12" })));
  });
});

describe("normalizeOptions", () => {
  it.each(["origin", "destination", "departure_id", "arrival_id", "airport_id"])("upper-cases a 3-letter code in %s", (field) => {
    expect(normalizeOptions({ [field]: "bom" })).toEqual({ [field]: "BOM" });
  });

  it("upper-cases a 3-letter lowercase value in any field that ends in _id", () => {
    expect(normalizeOptions({ hub_id: "goi" })).toEqual({ hub_id: "GOI" });
  });

  it("upper-cases a comma list of codes, and codes in an array", () => {
    expect(normalizeOptions({ departure_id: "bom,nmi", arrival_id: ["goi", "gox"] })).toEqual({
      departure_id: "BOM,NMI",
      arrival_id: ["GOI", "GOX"],
    });
  });

  it("does not change other strings", () => {
    expect(normalizeOptions({ q: "goa", origin: "Mumbai", city_id: "12345", currency: "inr" })).toEqual({
      q: "goa",
      origin: "Mumbai",
      city_id: "12345",
      currency: "inr",
    });
  });

  it("sorts keys recursively", () => {
    expect(JSON.stringify(normalizeOptions({ b: { d: 1, c: 2 }, a: [{ f: 1, e: 2 }] }))).toBe(
      '{"a":[{"e":2,"f":1}],"b":{"c":2,"d":1}}',
    );
  });

  it("keeps null, booleans and finite numbers", () => {
    expect(normalizeOptions({ a: null, b: true, c: 1.5, d: -0 })).toEqual({ a: null, b: true, c: 1.5, d: 0 });
  });
});

describe("cacheKey refuses a secret or a plan id in its input", () => {
  it.each([
    "api_key",
    "API_KEY",
    "Api-Key",
    "apikey",
    "serpapi_api_key",
    "key",
    "token",
    "access_token",
    "authorization",
    "Authorization",
    "secret",
    "password",
    "plan_id",
  ])("refuses a field named %s, and the message holds no value", (name) => {
    const error = invalidInput(() => cacheKey(withOptions({ ...BASE.options, [name]: "sk-live-SECRET123" })));
    expect(error.message).not.toContain("SECRET123");
  });

  it("refuses a nested secret, also inside an array", () => {
    invalidInput(() => cacheKey(withOptions({ headers: { authorization: "Bearer x" } })));
    invalidInput(() => cacheKey(withOptions({ list: [{ plan_id: "pln_1" }] })));
  });

  it("the key never depends on an API key or a plan_id: any input that holds one is refused", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("api_key", "key", "token", "authorization", "plan_id"),
        fc.string(),
        fc.boolean(),
        (name, secret, nested) => {
          const options = nested ? { ...BASE.options, extra: { [name]: secret } } : { ...BASE.options, [name]: secret };
          invalidInput(() => cacheKey(withOptions(options)));
        },
      ),
    );
  });
});

describe("cacheKey refuses values that have no single JSON form", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  it.each([
    ["a function", () => 1],
    ["a bigint", 1n],
    ["a symbol", Symbol("s")],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["an invalid Date", new Date(Number.NaN)],
    ["a Map", new Map()],
    ["undefined in an array", [1, undefined]],
    ["a cycle", cyclic],
  ])("refuses %s", (_name, value) => {
    invalidInput(() => cacheKey(withOptions({ v: value })));
  });

  it("refuses options that are not a plain object", () => {
    invalidInput(() => cacheKey({ ...BASE, options: [] as unknown as Record<string, unknown> }));
    invalidInput(() => cacheKey({ ...BASE, options: null as unknown as Record<string, unknown> }));
  });

  it.each([
    ["an unknown backend", { backend: "google" as unknown as "serpapi" }],
    ["an empty provider", { provider: "" }],
    ["an empty kind", { kind: "" }],
    ["a long capability", { capability: "c".repeat(201) }],
    ["a region id that is not a string", { region_id: 1 as unknown as string }],
  ])("refuses %s", (_name, change) => {
    invalidInput(() => cacheKey({ ...BASE, ...change }));
  });
});

describe("cacheKey properties (fast-check)", () => {
  const code = fc.stringMatching(/^[a-z]{3}$/);
  const scalar = fc.oneof(fc.string(), fc.integer(), fc.boolean(), fc.constant(null));
  const fieldName = fc.stringMatching(/^[a-z]{1,8}$/).filter((name) => !["key", "token", "apikey", "secret", "password", "bearer"].includes(name));
  const extra = fc.dictionary(fieldName, fc.oneof(scalar, fc.dictionary(fieldName, scalar)), { maxKeys: 5 });

  it("key order and code case do not change the key", () => {
    fc.assert(
      fc.property(code, code, extra, (from, to, rest) => {
        const lower = withOptions({ ...rest, origin: from, destination: to });
        const upper = withOptions(reverseKeys({ ...rest, origin: from.toUpperCase(), destination: to.toUpperCase() }) as Record<string, unknown>);
        expect(cacheKey(upper)).toBe(cacheKey(lower));
      }),
    );
  });

  it("a different value changes the key", () => {
    fc.assert(
      fc.property(extra, fc.integer(), fc.integer(), (rest, a, b) => {
        fc.pre(a !== b);
        expect(cacheKey(withOptions({ ...rest, adults: a }))).not.toBe(cacheKey(withOptions({ ...rest, adults: b })));
      }),
    );
  });
});
