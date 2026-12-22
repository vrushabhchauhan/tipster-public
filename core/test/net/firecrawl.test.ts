// TIP-202: Firecrawl Alexandria client (ADR-003 §6, C8). MockAgent only, fictional key.
import { describe, expect, it } from "vitest";
import {
  CAPABILITY_PATTERN,
  FIRECRAWL_ENDPOINT,
  PROVIDER_PATTERN,
  RETRY_AFTER_MAX_SECONDS,
  callAlexandria,
  firecrawlConfigured,
  firecrawlRetryWait,
} from "../../src/net/clients/firecrawl.js";
import { TEST_KEYS, clientError, liveEnv, replySequence, testDeps } from "./support.js";

const ORIGIN = "https://api.firecrawl.dev";
const CALL = { provider: "booking-com", capability: "hotels/search", options: { query: "Example Town", rows: 10 } };

/** The raw HTTP wrapper: the SDK result in `data` (Alexandria docs). */
function wrapped(result: Record<string, unknown>, success = true) {
  return { success, data: { alexandria: [result] } };
}

describe("callAlexandria", () => {
  it("posts the catalog call shape to the documented endpoint with a Bearer key", async () => {
    expect(FIRECRAWL_ENDPOINT).toBe("https://api.firecrawl.dev/v2/scrape");
    const captured = replySequence(ORIGIN, [[200, wrapped({ success: true, data: { results: [] }, creditsCost: 7 })]]);
    const result = await callAlexandria(CALL, testDeps());
    expect(result).toEqual({ data: { results: [] }, creditsCost: 7, attempts: 1 });
    expect(captured).toHaveLength(1);
    expect(captured[0]?.method).toBe("POST");
    expect(captured[0]?.path).toBe("/v2/scrape");
    expect(captured[0]?.headers.authorization).toBe(`Bearer ${TEST_KEYS.FIRECRAWL_API_KEY}`);
    expect(captured[0]?.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(captured[0]?.body ?? "")).toEqual({ alexandria: CALL });
    // The key is only in the header.
    expect(captured[0]?.body).not.toContain(TEST_KEYS.FIRECRAWL_API_KEY);
  });

  it("returns a null creditsCost when the result states none", async () => {
    replySequence(ORIGIN, [[200, wrapped({ data: 1 })]]);
    await expect(callAlexandria(CALL, testDeps())).resolves.toEqual({ data: 1, creditsCost: null, attempts: 1 });
  });

  it("is configured only with a key", () => {
    expect(firecrawlConfigured(liveEnv())).toBe(true);
    expect(firecrawlConfigured(liveEnv({ FIRECRAWL_API_KEY: " " }))).toBe(false);
  });

  it("refuses AUTH_MISSING before any request when the key is blank", async () => {
    const captured = replySequence(ORIGIN, [[200, wrapped({ data: 1 })]]);
    const error = await clientError(callAlexandria(CALL, testDeps(liveEnv({ FIRECRAWL_API_KEY: "" }))));
    expect(error).toMatchObject({ code: "AUTH_MISSING", sent: false, source: "firecrawl:booking-com" });
    expect(captured).toEqual([]);
    await callAlexandria(CALL, testDeps());
  });

  it.each([
    ["an upper-case provider", { ...CALL, provider: "Booking" }],
    ["a provider with a slash", { ...CALL, provider: "a/b" }],
    ["a capability with ..", { ...CALL, capability: "../x" }],
    ["an empty capability", { ...CALL, capability: "" }],
  ])("refuses %s with INVALID_INPUT", async (_label, call) => {
    const error = await clientError(callAlexandria(call, testDeps()));
    expect(error).toMatchObject({ code: "INVALID_INPUT", source: "firecrawl", sent: false });
  });

  it("refuses options that cannot be sent as JSON", async () => {
    const error = await clientError(callAlexandria({ ...CALL, options: { big: 1n } }, testDeps()));
    expect(error).toMatchObject({ code: "INVALID_INPUT", source: "firecrawl:booking-com", sent: false });
  });

  it("accepts the catalog provider and capability forms", () => {
    for (const provider of ["flights-google-com", "booking-com", "agoda-com", "firecrawl_maps"]) {
      expect(PROVIDER_PATTERN.test(provider)).toBe(true);
    }
    for (const capability of ["flights/search_flights", "hotels/property_rooms", "coupon-waterfall", "a/b/c/d"]) {
      expect(CAPABILITY_PATTERN.test(capability)).toBe(true);
    }
    expect(CAPABILITY_PATTERN.test("a/b/c/d/e")).toBe(false);
  });

  it.each([
    [401, {}, "AUTH_FAILED"],
    [403, {}, "AUTH_FAILED"],
    [400, { success: false, code: "THIRD_PARTY_DATA_TERMS_REQUIRED" }, "AUTH_FAILED"],
    [403, { success: false, error: { code: "third_party_data_terms_required" } }, "AUTH_FAILED"],
    [402, { success: false, error: "Payment required" }, "BUDGET_EXCEEDED"],
    [408, {}, "TIMEOUT"],
    [400, { success: false, error: "Bad request" }, "UPSTREAM_ERROR"],
    [404, "", "UPSTREAM_ERROR"],
  ] as const)("maps HTTP %i %j to %s", async (status, body, code) => {
    replySequence(ORIGIN, [[status, body]]);
    const error = await clientError(callAlexandria(CALL, testDeps()));
    expect(error).toMatchObject({ code, sent: true, httpStatus: status });
    expect(error.message).toBe(`firecrawl:booking-com: ${code} (HTTP ${String(status)})`);
  });

  it("maps 429 after two retries to RATE_LIMITED and 5xx to UPSTREAM_ERROR", async () => {
    const deps = testDeps();
    replySequence(ORIGIN, [
      [429, {}],
      [429, {}],
      [429, {}],
      [500, {}],
      [502, {}],
      [503, {}],
    ]);
    expect((await clientError(callAlexandria(CALL, deps))).code).toBe("RATE_LIMITED");
    expect((await clientError(callAlexandria(CALL, deps))).code).toBe("UPSTREAM_ERROR");
    expect(deps.waits).toEqual([1_000, 3_000, 1_000, 3_000]);
  });

  it("waits retry_after_seconds up to 10 before the next retry (M2-CEO-20 rule 8)", async () => {
    let held = 0;
    const deps = testDeps(liveEnv(), {
      beforeRetry: () => {
        held += 1;
        return Promise.resolve(true);
      },
    });
    const captured = replySequence(ORIGIN, [
      [429, { success: false, error: "Rate limit exceeded", retry_after_seconds: 10 }],
      [503, { success: false, error: "busy", retry_after_seconds: 0.5 }],
      [200, wrapped({ data: 1, creditsCost: 5 })],
    ]);
    await expect(callAlexandria(CALL, deps)).resolves.toEqual({ data: 1, creditsCost: 5, attempts: 3 });
    expect(captured).toHaveLength(3);
    expect(deps.waits).toEqual([10_000, 500]);
    expect(held).toBe(2);
  });

  it.each([
    ["11", 11],
    ["15, as recorded on 2026-12-05", 15],
  ])("stops the retries for retry_after_seconds %s, before the guard holds a retry (M2-CEO-20 rule 8)", async (_label, seconds) => {
    let held = 0;
    const deps = testDeps(liveEnv(), {
      beforeRetry: () => {
        held += 1;
        return Promise.resolve(true);
      },
    });
    const captured = replySequence(ORIGIN, [[429, { success: false, error: "Rate limit exceeded", retry_after_seconds: seconds }]]);
    const error = await clientError(callAlexandria(CALL, deps));
    expect(error).toMatchObject({ code: "RATE_LIMITED", httpStatus: 429, attempts: 1, sent: true });
    expect(captured).toHaveLength(1);
    expect(deps.waits).toEqual([]);
    expect(held).toBe(0);
  });

  it.each([
    ["missing", {}],
    ["a string", { retry_after_seconds: "5" }],
    ["negative", { retry_after_seconds: -1 }],
    ["null", { retry_after_seconds: null }],
  ])("keeps the planned waits when retry_after_seconds is %s (M2-CEO-20 rule 8)", async (_label, extra) => {
    const deps = testDeps();
    replySequence(ORIGIN, [
      [429, { success: false, ...extra }],
      [429, { success: false, ...extra }],
      [429, { success: false, ...extra }],
    ]);
    expect((await clientError(callAlexandria(CALL, deps))).code).toBe("RATE_LIMITED");
    expect(deps.waits).toEqual([1_000, 3_000]);
  });

  it("reads retry_after_seconds only from a JSON object body", () => {
    expect(firecrawlRetryWait(429, "retry after 5", 1_000)).toBe(1_000);
    expect(firecrawlRetryWait(429, [5], 1_000)).toBe(1_000);
    expect(firecrawlRetryWait(429, { retry_after_seconds: Number.POSITIVE_INFINITY }, 3_000)).toBe(3_000);
    expect(firecrawlRetryWait(503, { retry_after_seconds: 0 }, 3_000)).toBe(0);
    expect(firecrawlRetryWait(503, { retry_after_seconds: RETRY_AFTER_MAX_SECONDS }, 3_000)).toBe(10_000);
    expect(firecrawlRetryWait(503, { retry_after_seconds: 10.001 }, 3_000)).toBeNull();
  });

  it.each([
    ["no body", ""],
    ["an array", []],
    ["no success flag", { data: { alexandria: [{}] } }],
    ["no alexandria array", { success: true, data: {} }],
    ["an empty alexandria array", { success: true, data: { alexandria: [] } }],
    ["a negative creditsCost", wrapped({ data: 1, creditsCost: -1 })],
  ])("maps a 200 response with %s to SCHEMA_DRIFT", async (_label, body) => {
    replySequence(ORIGIN, [[200, body]]);
    expect((await clientError(callAlexandria(CALL, testDeps()))).code).toBe("SCHEMA_DRIFT");
  });

  it.each([
    ["a failed wrapper", wrapped({ data: 1 }, false), "UPSTREAM_ERROR"],
    ["success false in the result", wrapped({ success: false }), "UPSTREAM_ERROR"],
    ["a terms error", wrapped({ success: false, code: "THIRD_PARTY_DATA_TERMS_REQUIRED", error: "x" }), "AUTH_FAILED"],
    ["a not_found error code", wrapped({ error: { code: "not_found", message: "no destination" } }), "NOT_FOUND"],
    ["a credit error code", wrapped({ error: { code: "INSUFFICIENT_CREDITS" } }), "BUDGET_EXCEEDED"],
    ["an error string", wrapped({ error: "provider failed" }), "UPSTREAM_ERROR"],
    ["an error object without a code", wrapped({ error: { message: "x" } }), "UPSTREAM_ERROR"],
  ])("maps a result with %s", async (_label, body, code) => {
    replySequence(ORIGIN, [[200, body]]);
    const error = await clientError(callAlexandria(CALL, testDeps()));
    expect(error).toMatchObject({ code, sent: true, httpStatus: 200 });
  });

  it("never puts the key, the options or provider text into an error", async () => {
    replySequence(ORIGIN, [[500, { error: `${TEST_KEYS.FIRECRAWL_API_KEY} Example Town` }]]);
    const error = await clientError(callAlexandria(CALL, testDeps(liveEnv(), { retryDelaysMs: [] })));
    const text = `${error.message} ${JSON.stringify(error)} ${String(error.stack)}`;
    expect(text).not.toContain(TEST_KEYS.FIRECRAWL_API_KEY);
    expect(text).not.toContain("Example Town");
  });
});
