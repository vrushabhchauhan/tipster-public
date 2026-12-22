// TIP-202: shared HTTP sender, keys and client errors (ADR-003 §6).
import { describe, expect, it } from "vitest";
import { ContractError } from "../../src/contracts/errors.js";
import { ClientError, codeForStatus, errorCodeOf, isClientError, isRecord } from "../../src/net/clients/errors.js";
import { CALL_TIMEOUT_MS, MAX_BODY_BYTES, RETRY_DELAYS_MS, RETRY_WAIT_MIN_MS, retryWaitMs, send, type HttpRequest } from "../../src/net/clients/http.js";
import { callAlexandria } from "../../src/net/clients/firecrawl.js";
import { callPlaces } from "../../src/net/clients/google-places.js";
import { KEY_ENV, isConfigured, readKey, requireKey } from "../../src/net/clients/keys.js";
import { callSerpApi } from "../../src/net/clients/serpapi.js";
import { testNetGuard } from "../support/net.js";
import { clientError, liveEnv, replySequence, testDeps } from "./support.js";

const ORIGIN = "https://api.example.test";

function request(extra: Partial<HttpRequest> = {}): HttpRequest {
  return { source: "test:source", method: "GET", url: new URL(`${ORIGIN}/x?secret=1`), headers: { accept: "application/json" }, ...extra };
}

describe("ClientError", () => {
  it("holds only the source, the code and the status in its message", () => {
    const error = new ClientError("RATE_LIMITED", "serpapi:google_flights", { sent: true, httpStatus: 429 });
    expect(error.message).toBe("serpapi:google_flights: RATE_LIMITED (HTTP 429)");
    expect(error).toBeInstanceOf(ContractError);
    expect(error.retryable).toBe(true);
    expect(error.httpStatus).toBe(429);
    expect(error.sent).toBe(true);
    expect(error.name).toBe("ClientError");
  });

  it("has no status part and is not retryable for a local refusal", () => {
    const error = new ClientError("AUTH_MISSING", "firecrawl:booking-com", { sent: false });
    expect(error.message).toBe("firecrawl:booking-com: AUTH_MISSING");
    expect(error.retryable).toBe(false);
    expect(error.httpStatus).toBeNull();
  });

  it.each([
    ["UPSTREAM_ERROR", true],
    ["TIMEOUT", true],
    ["AUTH_FAILED", false],
    ["BUDGET_EXCEEDED", false],
    ["SCHEMA_DRIFT", false],
    ["NOT_FOUND", false],
    ["LIVE_CALL_BLOCKED", false],
  ] as const)("%s retryable is %s", (code, retryable) => {
    expect(new ClientError(code, "s", { sent: true }).retryable).toBe(retryable);
  });

  it("isClientError, errorCodeOf and isRecord", () => {
    expect(isClientError(new ClientError("TIMEOUT", "s", { sent: true }))).toBe(true);
    expect(isClientError(new ContractError("TIMEOUT", "x"))).toBe(false);
    expect(errorCodeOf(new ContractError("NOT_FOUND", "x"))).toBe("NOT_FOUND");
    expect(errorCodeOf(new Error("x"))).toBe("UPSTREAM_ERROR");
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("x")).toBe(false);
  });

  it.each([
    [401, "AUTH_FAILED"],
    [403, "AUTH_FAILED"],
    [402, "BUDGET_EXCEEDED"],
    [408, "TIMEOUT"],
    [429, "RATE_LIMITED"],
    [400, "UPSTREAM_ERROR"],
    [404, "UPSTREAM_ERROR"],
    [500, "UPSTREAM_ERROR"],
    [503, "UPSTREAM_ERROR"],
  ] as const)("HTTP %i maps to %s", (status, code) => {
    expect(codeForStatus(status)).toBe(code);
  });
});

describe("keys from env (SEC-2)", () => {
  it("names one variable per backend", () => {
    expect(KEY_ENV).toEqual({
      firecrawl: "FIRECRAWL_API_KEY",
      serpapi: "SERPAPI_API_KEY",
      google_places: "GOOGLE_PLACES_API_KEY",
    });
  });

  it.each([[undefined], [""], ["   "], ["\t\n"]])("treats %j as not configured", (value) => {
    const env = { FIRECRAWL_API_KEY: value };
    expect(readKey(env, "firecrawl")).toBeUndefined();
    expect(isConfigured(env, "firecrawl")).toBe(false);
    const error = (() => {
      try {
        requireKey(env, "firecrawl", "firecrawl:x");
      } catch (caught: unknown) {
        return caught as ClientError;
      }
      throw new Error("requireKey did not throw");
    })();
    expect(error.code).toBe("AUTH_MISSING");
    expect(error.sent).toBe(false);
  });

  it("trims the key", () => {
    expect(readKey({ SERPAPI_API_KEY: "  abc  " }, "serpapi")).toBe("abc");
    expect(requireKey({ SERPAPI_API_KEY: " abc " }, "serpapi", "s")).toBe("abc");
    expect(isConfigured({ GOOGLE_PLACES_API_KEY: "k" }, "google_places")).toBe(true);
  });

  it.each([["a b"], ["ke\u0000y"], ["kéy"], ["a\r\nX-Evil: 1"]])("refuses a key with an unsafe character (%j) without echoing it", (key) => {
    expect(() => requireKey({ FIRECRAWL_API_KEY: key }, "firecrawl", "firecrawl:x")).toThrow(
      expect.objectContaining({ code: "AUTH_FAILED", sent: false, message: "firecrawl:x: AUTH_FAILED" }),
    );
  });
});

describe("send", () => {
  it("uses the ADR-003 timings by default", () => {
    expect(CALL_TIMEOUT_MS).toBe(20_000);
    expect(RETRY_DELAYS_MS).toEqual([1_000, 3_000]);
  });

  it("refuses before any request when the live gate is closed", async () => {
    for (const env of [{}, { TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "test" }, liveEnv({ TIPSTER_FIXTURE_MODE: "1" })]) {
      const captured = replySequence(ORIGIN, [[200, {}]]);
      const error = await clientError(send(request(), testDeps(env)));
      expect(error.code).toBe("LIVE_CALL_BLOCKED");
      expect(error.sent).toBe(false);
      expect(captured).toEqual([]);
      // Use up the interceptor, so the next test starts clean.
      await send(request(), testDeps());
    }
  });

  it("returns the parsed JSON body and the status", async () => {
    const captured = replySequence(ORIGIN, [[200, { a: 1 }]]);
    await expect(send(request({ method: "POST", body: "{}" }), testDeps())).resolves.toEqual({ status: 200, body: { a: 1 }, attempts: 1 });
    expect(captured[0]).toMatchObject({ method: "POST", path: "/x?secret=1", body: "{}" });
  });

  it("returns an undefined body for an empty or non-JSON body", async () => {
    replySequence(ORIGIN, [
      [204, ""],
      [200, "not json"],
    ]);
    await expect(send(request(), testDeps())).resolves.toMatchObject({ status: 204, body: undefined });
    await expect(send(request(), testDeps())).resolves.toMatchObject({ status: 200, body: undefined });
  });

  it("retries 429 and 5xx twice after 1 s and 3 s, then returns the last response", async () => {
    const deps = testDeps(liveEnv(), { retryDelaysMs: undefined });
    replySequence(ORIGIN, [
      [429, {}],
      [503, {}],
      [500, { last: true }],
    ]);
    await expect(send(request(), deps)).resolves.toEqual({ status: 500, body: { last: true }, attempts: 3 });
    expect(deps.waits).toEqual([1_000, 3_000]);
  });

  it("stops retrying at the first response that is not 429 or 5xx", async () => {
    const deps = testDeps();
    replySequence(ORIGIN, [
      [502, {}],
      [200, { ok: true }],
    ]);
    await expect(send(request(), deps)).resolves.toEqual({ status: 200, body: { ok: true }, attempts: 2 });
    expect(deps.waits).toEqual([1_000]);
  });

  it("waits at least 250 ms before a retry (M2-CEO-21 rule 4)", async () => {
    expect(RETRY_WAIT_MIN_MS).toBe(250);
    expect(retryWaitMs(0, Number.POSITIVE_INFINITY)).toBe(250);
    expect(retryWaitMs(3_000, Number.POSITIVE_INFINITY)).toBe(3_000);
    const deps = testDeps(liveEnv(), { retryDelaysMs: [0, 10] });
    replySequence(ORIGIN, [
      [503, {}],
      [503, {}],
      [200, {}],
    ]);
    await expect(send(request(), deps)).resolves.toMatchObject({ status: 200, attempts: 3 });
    expect(deps.waits).toEqual([250, 250]);
  });

  it("never waits past the time left before the call's time limit (M2-CEO-21 rule 4)", async () => {
    expect(retryWaitMs(3_000, 1_200)).toBe(1_200);
    expect(retryWaitMs(3_000, 100)).toBe(100);
    expect(retryWaitMs(3_000, 0)).toBe(0);
    // A fake clock: each wait uses up its time. 1,040 ms are left at the start.
    let left = 1_040;
    let held = 0;
    const deps = testDeps(liveEnv(), {
      timeLeftMs: () => left,
      beforeRetry: () => {
        held += 1;
        return Promise.resolve(true);
      },
      sleep: (ms) => {
        deps.waits.push(ms);
        left -= ms;
        return Promise.resolve();
      },
    });
    const captured = replySequence(ORIGIN, [
      [503, {}],
      [503, {}],
    ]);
    // The first retry waits 1,000 ms of the 1,040 left, so it starts before the limit. The second
    // retry wants 3,000 ms, but only 40 are left: it could start only at the limit (TIP-226 RT-7).
    // The client holds no retry, waits the 40 ms and ends with TIMEOUT (M5-CEO-3 item 1).
    const error = await clientError(send(request(), deps));
    expect(error).toMatchObject({ code: "TIMEOUT", sent: true, attempts: 2 });
    expect(captured).toHaveLength(2);
    expect(deps.waits).toEqual([1_000, 40]);
    expect(held).toBe(1);
  });

  it("holds no retry when its wait reaches the time limit, so the held attempts equal the sent ones (TIP-226 RT-7)", async () => {
    let held = 0;
    const deps = testDeps(liveEnv(), {
      timeLeftMs: () => 1_000,
      beforeRetry: () => {
        held += 1;
        return Promise.resolve(true);
      },
    });
    const captured = replySequence(ORIGIN, [[503, {}]]);
    expect(await clientError(send(request(), deps))).toMatchObject({ code: "TIMEOUT", sent: true, attempts: 1 });
    expect(captured).toHaveLength(1);
    expect(held).toBe(0);
    expect(deps.waits).toEqual([1_000]);
  });

  it("still sends a retry whose wait ends before the time limit (M2-CEO-21 rule 4)", async () => {
    const deps = testDeps(liveEnv(), { timeLeftMs: () => 1_500 });
    replySequence(ORIGIN, [
      [503, {}],
      [200, { ok: true }],
    ]);
    await expect(send(request(), deps)).resolves.toEqual({ status: 200, body: { ok: true }, attempts: 2 });
    expect(deps.waits).toEqual([1_000]);
  });

  it("sends no retry when the time is up after the wait, also before the abort fires (TIP-226 RT-7)", async () => {
    // A fake clock whose wait ends 50 ms late, as a busy timer can: 1,040 ms left, a 1,000 ms wait.
    let left = 1_040;
    let held = 0;
    const deps = testDeps(liveEnv(), {
      timeLeftMs: () => left,
      beforeRetry: () => {
        held += 1;
        return Promise.resolve(true);
      },
      sleep: (ms) => {
        left -= ms + 50;
        return Promise.resolve();
      },
    });
    const captured = replySequence(ORIGIN, [[503, {}]]);
    expect(await clientError(send(request(), deps))).toMatchObject({ code: "TIMEOUT", sent: true, attempts: 1 });
    expect(captured).toHaveLength(1);
    // The guard held the retry before the wait. It settles by the attempts that were sent.
    expect(held).toBe(1);
  });

  it("ends a retry wait early when the call aborts, and sends no retry (M2-CEO-21 rule 4)", async () => {
    const controller = new AbortController();
    let held = 0;
    const deps = {
      env: liveEnv(),
      signal: controller.signal,
      beforeRetry: () => {
        held += 1;
        return Promise.resolve(true);
      },
      // A wait that never ends by itself: only the abort can end it.
      sleep: () => {
        controller.abort();
        return new Promise<void>(() => undefined);
      },
    };
    const captured = replySequence(ORIGIN, [[503, {}]]);
    const error = await clientError(send(request(), deps));
    expect(error).toMatchObject({ code: "TIMEOUT", sent: true, attempts: 1 });
    expect(captured).toHaveLength(1);
    expect(held).toBe(1);
  });

  it("ends a real retry wait at once when the call already aborted", async () => {
    const controller = new AbortController();
    const deps = {
      env: liveEnv(),
      signal: controller.signal,
      retryDelaysMs: [60_000],
      beforeRetry: () => {
        controller.abort();
        return Promise.resolve(true);
      },
    };
    replySequence(ORIGIN, [[503, {}]]);
    const started = Date.now();
    expect(await clientError(send(request(), deps))).toMatchObject({ code: "TIMEOUT", attempts: 1 });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  // ADR-003 §6 retries 429 and 5xx only. 408 is not retried (Red Team 13).
  it.each([400, 401, 402, 403, 404, 408])("does not retry HTTP %i", async (status) => {
    const deps = testDeps();
    replySequence(ORIGIN, [[status, {}]]);
    await expect(send(request(), deps)).resolves.toMatchObject({ status, attempts: 1 });
    expect(deps.waits).toEqual([]);
  });

  it("waits with a real timer when no sleep is given", async () => {
    replySequence(ORIGIN, [
      [500, {}],
      [200, {}],
    ]);
    const deps = { env: liveEnv(), retryDelaysMs: [1], beforeRetry: () => Promise.resolve(true) };
    await expect(send(request(), deps)).resolves.toMatchObject({ status: 200, attempts: 2 });
  });

  it("maps a timeout to TIMEOUT and does not retry it", async () => {
    const deps = testDeps(liveEnv(), { timeoutMs: 20 });
    testNetGuard().get(ORIGIN).intercept({ path: () => true }).reply(200, {}).delay(500);
    const error = await clientError(send(request(), deps));
    expect(error).toMatchObject({ code: "TIMEOUT", sent: true, retryable: true, message: "test:source: TIMEOUT" });
    expect(deps.waits).toEqual([]);
  });

  it("maps a network error to UPSTREAM_ERROR without its text", async () => {
    testNetGuard()
      .get(ORIGIN)
      .intercept({ path: () => true })
      .replyWithError(new Error(`${ORIGIN}/x?secret=1 refused`));
    const error = await clientError(send(request(), testDeps()));
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", sent: true, message: "test:source: UPSTREAM_ERROR" });
    expect(error.cause).toBeUndefined();
  });

  it("maps a request that the test network guard blocks to LIVE_CALL_BLOCKED", async () => {
    const error = await clientError(send(request({ url: new URL("https://unmatched.example.test/") }), testDeps()));
    expect(error).toMatchObject({ code: "LIVE_CALL_BLOCKED", sent: false });
  });

  it("refuses to follow a redirect", async () => {
    testNetGuard()
      .get(ORIGIN)
      .intercept({ path: () => true })
      .reply(302, "", { headers: { location: "https://elsewhere.example.test/" } });
    const error = await clientError(send(request(), testDeps()));
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", sent: true });
  });
});

describe("send: Red Team fixes (M2-CEO-7)", () => {
  it("3: asks beforeRetry before each retry and stops with the last response when it refuses", async () => {
    const deps = testDeps(liveEnv(), { beforeRetry: () => Promise.resolve(false) });
    const captured = replySequence(ORIGIN, [
      [500, { first: true }],
      [200, {}],
    ]);
    await expect(send(request(), deps)).resolves.toEqual({ status: 500, body: { first: true }, attempts: 1 });
    expect(captured).toHaveLength(1);
    expect(deps.waits).toEqual([]);
    // Use up the interceptor.
    await send(request(), testDeps());
  });

  it("3: sends each retry that beforeRetry grants", async () => {
    let asked = 0;
    const deps = testDeps(liveEnv(), {
      beforeRetry: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    replySequence(ORIGIN, [
      [429, {}],
      [503, {}],
      [200, { ok: true }],
    ]);
    await expect(send(request(), deps)).resolves.toEqual({ status: 200, body: { ok: true }, attempts: 3 });
    expect(asked).toBe(2);
  });

  it("3: does not retry a response that noRetry names", async () => {
    const deps = testDeps();
    replySequence(ORIGIN, [[429, { stop: true }]]);
    const noRetry = (status: number, body: unknown) => status === 429 && isRecord(body) && body.stop === true;
    await expect(send(request({ noRetry }), deps)).resolves.toMatchObject({ status: 429, attempts: 1 });
    expect(deps.waits).toEqual([]);
  });

  it("3: an error after a retry counts the attempts that left before it", async () => {
    // The second attempt times out.
    const timeout = testDeps(liveEnv(), { timeoutMs: 20 });
    replySequence(ORIGIN, [[500, {}]]);
    testNetGuard().get(ORIGIN).intercept({ path: () => true }).reply(200, {}).delay(500);
    expect(await clientError(send(request(), timeout))).toMatchObject({ code: "TIMEOUT", sent: true, attempts: 2 });
    // The network guard blocks the second attempt: the first one still left.
    replySequence(ORIGIN, [[500, {}]]);
    expect(await clientError(send(request(), testDeps()))).toMatchObject({ code: "LIVE_CALL_BLOCKED", sent: true, attempts: 1 });
    // A first attempt that never left.
    expect(await clientError(send(request({ url: new URL("https://unmatched.example.test/") }), testDeps()))).toMatchObject({ sent: false, attempts: 0 });
  });

  it("6: reads a body of exactly 2 MB", async () => {
    expect(MAX_BODY_BYTES).toBe(2 * 1024 * 1024);
    replySequence(ORIGIN, [[200, `"${"x".repeat(MAX_BODY_BYTES - 2)}"`]]);
    const response = await send(request(), testDeps());
    expect(response).toMatchObject({ status: 200, attempts: 1 });
    expect(typeof response.body === "string" && response.body.length).toBe(MAX_BODY_BYTES - 2);
  });

  it("6: cancels a body larger than 2 MB and maps it to UPSTREAM_ERROR", async () => {
    replySequence(ORIGIN, [[200, "x".repeat(MAX_BODY_BYTES + 1)]]);
    const error = await clientError(send(request(), testDeps()));
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", sent: true, attempts: 1, message: "test:source: UPSTREAM_ERROR" });
  });

  it("6: decodes multi-byte UTF-8 characters from the stream", async () => {
    replySequence(ORIGIN, [[200, { text: "caf\u00e9 \u20b9" }]]);
    await expect(send(request(), testDeps())).resolves.toMatchObject({ body: { text: "caf\u00e9 \u20b9" } });
  });
});

describe("beforeRetry is required for every billed client (CEO ruling on PR #28)", () => {
  const noHook = { env: liveEnv(), retryDelaysMs: [] };

  it("the type refuses deps without beforeRetry, and send refuses them at run time before any request", async () => {
    const captured = [
      ...replySequence("https://serpapi.com", [[200, {}]]),
      ...replySequence("https://api.firecrawl.dev", [[200, {}]]),
      ...replySequence("https://places.googleapis.com", [[200, {}]]),
    ];
    const calls = [
      // @ts-expect-error -- beforeRetry is required: SerpApi bills each search.
      callSerpApi({ engine: "google_flights", params: { departure_id: "BOM" } }, noHook),
      // @ts-expect-error -- beforeRetry is required: Firecrawl bills credits per call.
      callAlexandria({ provider: "booking-com", capability: "hotels/search", options: {} }, noHook),
      // @ts-expect-error -- beforeRetry is required: Google Places bills per call after the free cap.
      callPlaces({ operation: "text_search", textQuery: "x", fieldMask: ["places.id"] }, noHook),
      // @ts-expect-error -- beforeRetry must be a function.
      send(request(), { ...noHook, beforeRetry: true }),
    ];
    for (const call of calls) {
      expect(await clientError(call)).toMatchObject({ code: "INVALID_INPUT", sent: false, attempts: 0 });
    }
    expect(captured).toEqual([]);
    // Use up the interceptors.
    await callSerpApi({ engine: "google_flights", params: {} }, testDeps());
    await callAlexandria({ provider: "booking-com", capability: "hotels/search", options: {} }, testDeps()).catch(() => undefined);
    await callPlaces({ operation: "text_search", textQuery: "x", fieldMask: ["places.id"] }, testDeps());
  });
});

describe("send: abort signal of the tool call (M2-CEO-17)", () => {
  it("starts no attempt when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const error = await clientError(send(request(), testDeps(liveEnv(), { signal: controller.signal })));
    expect(error).toMatchObject({ code: "TIMEOUT", sent: false, attempts: 0 });
  });

  it("ends the running attempt with TIMEOUT when the signal aborts", async () => {
    const controller = new AbortController();
    const deps = testDeps(liveEnv(), { signal: controller.signal, timeoutMs: 5_000 });
    testNetGuard().get(ORIGIN).intercept({ path: () => true }).reply(200, {}).delay(2_000);
    setTimeout(() => {
      controller.abort();
    }, 20);
    const error = await clientError(send(request(), deps));
    expect(error).toMatchObject({ code: "TIMEOUT", sent: true });
    expect(deps.waits).toEqual([]);
  });

  it("starts no retry after the signal aborts during the wait", async () => {
    const controller = new AbortController();
    const deps = testDeps(liveEnv(), {
      signal: controller.signal,
      sleep: () => {
        controller.abort();
        return Promise.resolve();
      },
    });
    const captured = replySequence(ORIGIN, [
      [500, {}],
      [200, {}],
    ]);
    const error = await clientError(send(request(), deps));
    expect(error).toMatchObject({ code: "TIMEOUT", sent: true, attempts: 1 });
    expect(captured).toHaveLength(1);
    // Use up the interceptor.
    await send(request(), testDeps());
  });

  it("does not change a call whose signal does not abort", async () => {
    const controller = new AbortController();
    replySequence(ORIGIN, [[200, { ok: 1 }]]);
    await expect(send(request(), testDeps(liveEnv(), { signal: controller.signal }))).resolves.toEqual({ status: 200, body: { ok: 1 }, attempts: 1 });
  });
});
