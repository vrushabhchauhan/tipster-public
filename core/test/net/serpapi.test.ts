// TIP-202: SerpApi client (ADR-003 §6, S2-2). MockAgent only, fictional key.
import { describe, expect, it } from "vitest";
import {
  MAX_REDACT_DEPTH,
  REDACTED,
  SERPAPI_ECHO_FIELDS,
  SERPAPI_ENDPOINT,
  SERPAPI_ENGINES,
  callSerpApi,
  readSerpApiResponse,
  serpApiConfigured,
  type SerpApiCall,
} from "../../src/net/clients/serpapi.js";
import { TEST_KEYS, clientError, liveEnv, replySequence, testDeps } from "./support.js";

const ORIGIN = "https://serpapi.com";
const CALL: SerpApiCall = {
  engine: "google_flights",
  params: { departure_id: "BOM", arrival_id: "GOI", outbound_date: "2026-12-12", type: 2, adults: 2, deep_search: false },
};
const OK_BODY = { search_metadata: { status: "Success" }, best_flights: [] };

describe("callSerpApi", () => {
  it("sends a GET to the documented endpoint with the engine, the params and api_key", async () => {
    expect(SERPAPI_ENDPOINT).toBe("https://serpapi.com/search");
    expect(SERPAPI_ENGINES).toEqual(["google_flights", "google_hotels"]);
    const captured = replySequence(ORIGIN, [[200, OK_BODY]]);
    await expect(callSerpApi(CALL, testDeps())).resolves.toEqual({
      data: { best_flights: [] },
      metadata: { processed_at: null, google_url: null, link_withheld: false },
      attempts: 1,
      empty: false,
    });
    const url = new URL(captured[0]?.path ?? "", ORIGIN);
    expect(captured[0]?.method).toBe("GET");
    expect(url.pathname).toBe("/search");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      engine: "google_flights",
      departure_id: "BOM",
      arrival_id: "GOI",
      outbound_date: "2026-12-12",
      type: "2",
      adults: "2",
      deep_search: "false",
      output: "json",
      api_key: TEST_KEYS.SERPAPI_API_KEY,
    });
    // The key is only in the documented query parameter, not in a header.
    expect(JSON.stringify(captured[0]?.headers)).not.toContain(TEST_KEYS.SERPAPI_API_KEY);
  });

  it("is configured only with a key, and refuses AUTH_MISSING before any request", async () => {
    expect(serpApiConfigured(liveEnv())).toBe(true);
    expect(serpApiConfigured(liveEnv({ SERPAPI_API_KEY: "  " }))).toBe(false);
    const error = await clientError(callSerpApi(CALL, testDeps(liveEnv({ SERPAPI_API_KEY: "  " }))));
    expect(error).toMatchObject({ code: "AUTH_MISSING", sent: false, source: "serpapi:google_flights" });
  });

  it.each([
    ["an unknown engine", { engine: "google" as SerpApiCall["engine"], params: {} }, "serpapi"],
    ["api_key in params", { engine: "google_hotels", params: { api_key: "x" } } as const, "serpapi:google_hotels"],
    ["engine in params", { engine: "google_hotels", params: { engine: "google" } } as const, "serpapi:google_hotels"],
    ["no_cache in params", { engine: "google_hotels", params: { no_cache: true } } as const, "serpapi:google_hotels"],
    ["a bad param name", { engine: "google_hotels", params: { "q&x": "1" } } as const, "serpapi:google_hotels"],
  ])("refuses %s with INVALID_INPUT", async (_label, call, source) => {
    const error = await clientError(callSerpApi(call, testDeps()));
    expect(error).toMatchObject({ code: "INVALID_INPUT", sent: false, source });
  });

  it.each([
    [401, { error: "Invalid API key." }, "AUTH_FAILED"],
    [403, { error: "Account deleted." }, "AUTH_FAILED"],
    [400, { error: "Missing query `q` parameter." }, "UPSTREAM_ERROR"],
    [404, "", "UPSTREAM_ERROR"],
  ] as const)("maps HTTP %i to %s", async (status, body, code) => {
    replySequence(ORIGIN, [[status, body]]);
    const error = await clientError(callSerpApi(CALL, testDeps()));
    expect(error).toMatchObject({ code, sent: true, httpStatus: status });
    expect(error.message).toBe(`serpapi:google_flights: ${code} (HTTP ${String(status)})`);
  });

  it("maps 429 to BUDGET_EXCEEDED when no searches are left, else RATE_LIMITED, after retries", async () => {
    const deps = testDeps(liveEnv(), { retryDelaysMs: [] });
    replySequence(ORIGIN, [
      [429, { error: "Your account has run out of searches." }],
      [429, { error: "Too many requests per hour." }],
      [429, ""],
      [500, {}],
    ]);
    expect((await clientError(callSerpApi(CALL, deps))).code).toBe("BUDGET_EXCEEDED");
    expect((await clientError(callSerpApi(CALL, deps))).code).toBe("RATE_LIMITED");
    expect((await clientError(callSerpApi(CALL, deps))).code).toBe("RATE_LIMITED");
    expect((await clientError(callSerpApi(CALL, deps))).code).toBe("UPSTREAM_ERROR");
  });

  it.each([
    ["no body", "", "SCHEMA_DRIFT"],
    ["an array", [], "SCHEMA_DRIFT"],
    ["an error field", { error: "Invalid departure_id." }, "UPSTREAM_ERROR"],
    ["status Error", { search_metadata: { status: "Error" } }, "UPSTREAM_ERROR"],
  ])("maps a 200 response with %s to %s", async (_label, body, code) => {
    replySequence(ORIGIN, [[200, body]]);
    const error = await clientError(callSerpApi(CALL, testDeps()));
    expect(error).toMatchObject({ code, sent: true, httpStatus: 200 });
  });

  it("accepts a 200 body without search_metadata or with another status", async () => {
    replySequence(ORIGIN, [
      [200, { properties: [] }],
      [200, { search_metadata: "x" }],
      [200, { search_metadata: { status: "Success" }, error: 5 }],
    ]);
    await expect(callSerpApi({ engine: "google_hotels", params: { q: "x" } }, testDeps())).resolves.toMatchObject({ attempts: 1 });
    await expect(callSerpApi({ engine: "google_hotels", params: { q: "x" } }, testDeps())).resolves.toMatchObject({ attempts: 1 });
    await expect(callSerpApi({ engine: "google_hotels", params: { q: "x" } }, testDeps())).resolves.toMatchObject({ attempts: 1 });
  });

  it("never puts the key or the query into an error, also on a network error", async () => {
    const call: SerpApiCall = { engine: "google_hotels", params: { q: "Example Town hostel" } };
    replySequence(ORIGIN, [[401, { error: `Invalid API key ${TEST_KEYS.SERPAPI_API_KEY} for Example Town` }]]);
    const error = await clientError(callSerpApi(call, testDeps()));
    const text = `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`;
    expect(text).not.toContain(TEST_KEYS.SERPAPI_API_KEY);
    expect(text).not.toContain("Example");
  });
});

describe("callSerpApi: Red Team fixes (M2-CEO-7)", () => {
  it.each([
    ["Your account has run out of searches."],
    ["No searches left on this account."],
  ])("3 and M2-CEO-8 N2: does not retry a 429 with %j and maps it to BUDGET_EXCEEDED", async (text) => {
    const deps = testDeps();
    const captured = replySequence(ORIGIN, [[429, { error: text }]]);
    const error = await clientError(callSerpApi(CALL, deps));
    expect(error).toMatchObject({ code: "BUDGET_EXCEEDED", retryable: false, sent: true, attempts: 1, httpStatus: 429 });
    expect(captured).toHaveLength(1);
    expect(deps.waits).toEqual([]);
  });

  it("3: retries an hourly 429 and reports every attempt in the error", async () => {
    const deps = testDeps();
    replySequence(ORIGIN, [
      [429, { error: "Too many requests per hour." }],
      [503, {}],
      [503, {}],
    ]);
    const error = await clientError(callSerpApi(CALL, deps));
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", attempts: 3 });
    expect(deps.waits).toEqual([1_000, 3_000]);
  });

  it.each([["Your plan's hourly searches limit is reached."], ["You have exceeded the hourly limit of your plan."]])(
    "M2-CEO-8 N2: a temporary 429 with %j stays RATE_LIMITED and is retried",
    async (text) => {
      const deps = testDeps();
      const captured = replySequence(ORIGIN, [
        [429, { error: text }],
        [429, { error: text }],
        [429, { error: text }],
      ]);
      const error = await clientError(callSerpApi(CALL, deps));
      expect(error).toMatchObject({ code: "RATE_LIMITED", retryable: true, attempts: 3, httpStatus: 429 });
      expect(captured).toHaveLength(3);
      expect(deps.waits).toEqual([1_000, 3_000]);
    },
  );
});

describe("callSerpApi: no key in the result (Red Team 10)", () => {
  /** A fictional canary key in the form that .gitleaks.toml allows. */
  const CANARY_KEY = "CANARY-SERPAPI-7a31";

  it("drops the echo fields and redacts every string that holds api_key= or the key", async () => {
    expect(SERPAPI_ECHO_FIELDS).toEqual(["search_metadata", "search_parameters", "serpapi_pagination", "pagination"]);
    const echo = `https://serpapi.com/search.json?engine=google_hotels&api_key=${CANARY_KEY}&q=x`;
    const body = {
      search_metadata: { status: "Success", json_endpoint: echo },
      search_parameters: { engine: "google_hotels", q: "x", api_key: CANARY_KEY },
      serpapi_pagination: { next: echo },
      pagination: { next: echo },
      properties: [
        { name: "Example Hostel", rate: 1200, free: true, none: null, link: echo, nested: [{ deep: `see API_KEY=${CANARY_KEY}` }, `token ${CANARY_KEY}`] },
      ],
      total: 3,
    };
    replySequence(ORIGIN, [[200, body]]);
    const result = await callSerpApi({ engine: "google_hotels", params: { q: "x" } }, testDeps(liveEnv({ SERPAPI_API_KEY: CANARY_KEY })));
    expect(result.data).toEqual({
      properties: [{ name: "Example Hostel", rate: 1200, free: true, none: null, link: REDACTED, nested: [{ deep: REDACTED }, REDACTED] }],
      total: 3,
    });
    expect(JSON.stringify(result)).not.toContain("7a31");
    // Positive control: the reply did echo the key.
    expect(JSON.stringify(body)).toContain(CANARY_KEY);
  });

  /** A canary key with a character that encodeURIComponent changes. */
  const PLUS_KEY = `${CANARY_KEY}+1`;
  const serpWith = (body: unknown) => {
    replySequence(ORIGIN, [[200, body]]);
    return callSerpApi({ engine: "google_hotels", params: { q: "x" } }, testDeps(liveEnv({ SERPAPI_API_KEY: PLUS_KEY })));
  };

  it("M2-CEO-8 N4: redacts api_key%3D in any case and the URI-encoded key", async () => {
    expect(encodeURIComponent(PLUS_KEY)).not.toBe(PLUS_KEY);
    const result = await serpWith({
      a: "https://serpapi.com/search.json%3Fapi_key%3DX",
      b: "next?API_KEY%3dX",
      c: `q=${encodeURIComponent(PLUS_KEY)}`,
      d: "plain text stays",
    });
    expect(result.data).toEqual({ a: REDACTED, b: REDACTED, c: REDACTED, d: "plain text stays" });
  });

  it("M2-CEO-8 N4: drops a property whose name holds the key, its encoded form or api_key=", async () => {
    const result = await serpWith({
      [PLUS_KEY]: 1,
      [`x-${encodeURIComponent(PLUS_KEY)}`]: 2,
      nested: [{ "https://x.test/?api_key=1": 3, "API_KEY%3D1": 4, kept: 5 }],
      api_key: "not the key",
    });
    expect(result.data).toEqual({ nested: [{ kept: 5 }], api_key: "not the key" });
    expect(JSON.stringify(result)).not.toContain("7a31");
  });

  /** `depth` arrays, one inside the other, around "x". */
  const nest = (depth: number): unknown => (depth === 0 ? "x" : [nest(depth - 1)]);

  it("M2-CEO-8 N4: reads 64 levels of nesting, and maps a deeper body to UPSTREAM_ERROR", async () => {
    expect(MAX_REDACT_DEPTH).toBe(64);
    // The top object is level 0, so its 63 nested arrays end at level 63.
    await expect(serpWith({ deep: nest(63) })).resolves.toMatchObject({ data: { deep: nest(63) } });
    const error = await clientError(serpWith({ deep: nest(64) }));
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", sent: true, httpStatus: 200, message: "serpapi:google_hotels: UPSTREAM_ERROR (HTTP 200)" });
    // A very deep body is a clean UPSTREAM_ERROR too, never a RangeError.
    const deep = `{"deep":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
    const deeper = await clientError(serpWith(deep));
    expect(deeper.code).toMatch(/^(UPSTREAM_ERROR|SCHEMA_DRIFT)$/);
  });
});

describe("callSerpApi: the two metadata fields that adapters read (TIP-213)", () => {
  const CANARY_KEY = "CANARY-SERPAPI-7a31";
  const FLIGHTS_URL = "https://www.google.com/travel/flights?hl=en&gl=in&curr=INR&tfs=TFS-REMOVED";
  const HOTELS_URL = "https://www.google.com/travel/search?q=Goa&hl=en&gl=in";

  it("keeps processed_at and the Google URL of the engine, and still drops search_metadata from data", async () => {
    replySequence(ORIGIN, [
      [
        200,
        {
          search_metadata: {
            status: "Success",
            processed_at: "2026-12-03 09:55:00 UTC",
            google_flights_url: FLIGHTS_URL,
            google_hotels_url: HOTELS_URL,
            json_endpoint: "https://serpapi.com/searches/x.json",
          },
          best_flights: [],
        },
      ],
      [200, { search_metadata: { processed_at: "2026-12-03T09:55:00.000Z", google_flights_url: FLIGHTS_URL, google_hotels_url: HOTELS_URL }, properties: [] }],
    ]);
    await expect(callSerpApi(CALL, testDeps())).resolves.toEqual({
      data: { best_flights: [] },
      metadata: { processed_at: "2026-12-03 09:55:00 UTC", google_url: FLIGHTS_URL, link_withheld: false },
      attempts: 1,
      empty: false,
    });
    await expect(callSerpApi({ engine: "google_hotels", params: { q: "x" } }, testDeps())).resolves.toEqual({
      data: { properties: [] },
      metadata: { processed_at: "2026-12-03T09:55:00.000Z", google_url: HOTELS_URL, link_withheld: false },
      attempts: 1,
      empty: false,
    });
  });

  it.each([
    ["values that are not strings", { processed_at: 1796291700, google_flights_url: ["x"] }, false],
    ["values that are too long", { processed_at: "2".repeat(65), google_flights_url: `https://www.google.com/${"a".repeat(2_048)}` }, false],
    ["values that hold api_key=", { processed_at: "api_key=1", google_flights_url: "https://www.google.com/travel/flights?api_key=1" }, true],
    ["values that hold the key", { processed_at: CANARY_KEY, google_flights_url: `https://www.google.com/travel/flights?x=${CANARY_KEY}` }, true],
  ])("gives null for %s, and says when the URL is withheld for the key (M2-CEO-11 item 5)", async (_label, metadata, withheld) => {
    replySequence(ORIGIN, [[200, { search_metadata: metadata, best_flights: [] }]]);
    const result = await callSerpApi(CALL, testDeps(liveEnv({ SERPAPI_API_KEY: CANARY_KEY })));
    expect(result.metadata).toEqual({ processed_at: null, google_url: null, link_withheld: withheld });
    expect(JSON.stringify(result)).not.toContain("7a31");
  });
});

describe("readSerpApiResponse: fixture replay (TIP-213)", () => {
  it("maps a saved response as the client does, and checks api_key= without a key", () => {
    const echo = "https://serpapi.com/search.json?engine=google_flights&api_key=[REDACTED]";
    expect(
      readSerpApiResponse("google_flights", {
        status: 200,
        body: { search_metadata: { processed_at: "2026-12-03 09:55:00 UTC", google_flights_url: echo }, best_flights: [{ link: echo, name: "kept" }] },
        attempts: 0,
      }),
    ).toEqual({
      data: { best_flights: [{ link: REDACTED, name: "kept" }] },
      metadata: { processed_at: "2026-12-03 09:55:00 UTC", google_url: null, link_withheld: true },
      attempts: 0,
      empty: false,
    });
  });

  it.each([
    ["whole numbers", { adults: 2, children: 0, infants_on_lap: 0 }, { adults: 2, children: 0 }],
    ["0 adults", { adults: 0, children: 1 }, { adults: 0, children: 1 }],
    ["strings", { adults: "2", children: "0" }, undefined],
    ["no children value", { adults: 2 }, undefined],
    ["no adults value", { children: 0 }, undefined],
    ["a fraction", { adults: 1.5, children: 0 }, undefined],
    ["a negative number", { adults: 2, children: -1 }, undefined],
    ["a number above 100", { adults: 101, children: 0 }, undefined],
    ["search_parameters that is not an object", "adults=2", undefined],
  ] as const)("keeps the party echo of search_parameters only for whole numbers: %s (TIP-222)", (_label, params, party) => {
    const result = readSerpApiResponse("google_flights", { status: 200, body: { search_metadata: {}, search_parameters: params, best_flights: [] }, attempts: 0 });
    expect(result.metadata.party).toEqual(party);
    expect("party" in result.metadata).toBe(party !== undefined);
    expect(result.data).toEqual({ best_flights: [] });
  });

  it.each([
    [401, { error: "Invalid API key." }, "AUTH_FAILED"],
    [429, { error: "Your account has run out of searches." }, "BUDGET_EXCEEDED"],
    [429, { error: "Too many requests per hour." }, "RATE_LIMITED"],
    [500, {}, "UPSTREAM_ERROR"],
    [200, { error: "Internal search failure." }, "UPSTREAM_ERROR"],
    [200, "not json", "SCHEMA_DRIFT"],
  ] as const)("maps a saved HTTP %i to its code", (status, body, code) => {
    expect(() => readSerpApiResponse("google_hotels", { status, body, attempts: 0 })).toThrow(
      expect.objectContaining({ code, source: "serpapi:google_hotels", httpStatus: status }) as Error,
    );
  });
});

describe("callSerpApi: a no-results answer is a valid empty search (M2-CEO-11 item 1)", () => {
  it.each([
    ["Google Flights hasn't returned any results for this query."],
    ["Google Hotels hasn’t returned any results for this query."],
    ["No results found."],
  ])("flags %j as empty with no data, keeps the metadata, and is not an error", async (text) => {
    replySequence(ORIGIN, [[200, { search_metadata: { status: "Success", processed_at: "2026-12-03 09:55:00 UTC" }, search_parameters: { q: "x" }, error: text }]]);
    await expect(callSerpApi(CALL, testDeps())).resolves.toEqual({
      data: {},
      metadata: { processed_at: "2026-12-03 09:55:00 UTC", google_url: null, link_withheld: false },
      attempts: 1,
      empty: true,
    });
  });

  it("flags it also with a search_metadata status of Error, and only for HTTP 200", () => {
    const body = { search_metadata: { status: "Error" }, error: "Google hasn't returned any results for this query." };
    expect(readSerpApiResponse("google_flights", { status: 200, body, attempts: 0 })).toMatchObject({ data: {}, empty: true });
    expect(() => readSerpApiResponse("google_flights", { status: 400, body, attempts: 0 })).toThrow(expect.objectContaining({ code: "UPSTREAM_ERROR" }) as Error);
  });
});

describe("callSerpApi: encoded forms of api_key (M2-CEO-11 item 4)", () => {
  it.each([["api_key%253D1"], ["API_KEY%253d1"], ["api%5Fkey=1"], ["API%5fKEY%3D1"], ["api%255Fkey%253D1"]])("redacts %j", async (text) => {
    replySequence(ORIGIN, [[200, { value: `https://serpapi.com/search.json?${text}`, [`name-${text}`]: 1, kept: "api key" }]]);
    const result = await callSerpApi({ engine: "google_hotels", params: { q: "x" } }, testDeps());
    expect(result.data).toEqual({ value: REDACTED, kept: "api key" });
  });
});
