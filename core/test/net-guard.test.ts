// The test network guard (test/support/net.ts), installed by vitest setupFiles.
// The target is TEST-NET-1 (192.0.2.0/24, RFC 5737): no host answers there. If a
// guard failed, the call would only time out, and the timeout signal ends it.
import { fetch as undiciFetch, getGlobalDispatcher, request } from "undici";
import { describe, expect, it } from "vitest";
import { LIVE_CALL_BLOCKED, LiveCallBlockedError, isLiveCallBlocked } from "../src/net/live-gate.js";
import { GuardMockAgent, testNetGuard } from "./support/net.js";

const UNROUTABLE = "http://192.0.2.1:8080/probe?key=CANARY-KEY-7f3a";

async function failure(call: () => Promise<unknown>): Promise<unknown> {
  try {
    await call();
  } catch (error: unknown) {
    return error;
  }
  throw new Error("The call did not fail.");
}

describe("test network guard", () => {
  it("is the global dispatcher in every test file (vitest setupFiles)", () => {
    expect(getGlobalDispatcher()).toBeInstanceOf(GuardMockAgent);
    expect(testNetGuard()).toBe(getGlobalDispatcher());
  });

  it("is also set under the legacy dispatcher symbol that older Node fetch copies read", () => {
    const legacy = (globalThis as Record<symbol, unknown>)[Symbol.for("undici.globalDispatcher.1")];
    expect(legacy).toBeDefined();
  });

  it("blocks undici fetch with LIVE_CALL_BLOCKED", async () => {
    const error = await failure(() => undiciFetch(UNROUTABLE, { signal: AbortSignal.timeout(2000) }));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).cause).toBeInstanceOf(LiveCallBlockedError);
    expect(isLiveCallBlocked(error)).toBe(true);
  });

  it("blocks Node's global fetch (its own bundled undici copy) with LIVE_CALL_BLOCKED", async () => {
    const error = await failure(() => globalThis.fetch(UNROUTABLE, { signal: AbortSignal.timeout(2000) }));
    expect(error).toBeInstanceOf(TypeError);
    expect((error as Error).cause).toMatchObject({ code: LIVE_CALL_BLOCKED });
    expect(isLiveCallBlocked(error)).toBe(true);
  });

  it("blocks undici request() with the error itself", async () => {
    const error = await failure(() => request(UNROUTABLE, { signal: AbortSignal.timeout(2000) }));
    expect(error).toBeInstanceOf(LiveCallBlockedError);
    expect(error).toMatchObject({ code: LIVE_CALL_BLOCKED });
  });

  it("names the method and host only: no userinfo, path or query (SEC-2)", async () => {
    const url = "http://canary-user:CANARY-PASS@192.0.2.1:8080/CANARY-PATH/x?key=CANARY-KEY-7f3a";
    const error = await failure(() => request(url, { signal: AbortSignal.timeout(2000) }));
    const message = (error as Error).message;
    expect(message.startsWith(LIVE_CALL_BLOCKED)).toBe(true);
    expect(message).toContain("GET request to 192.0.2.1:8080");
    expect(message.toLowerCase()).not.toContain("canary");
    expect(message).not.toContain("/x");
  });

  it("blocks a request to an origin that has interceptors, when no interceptor matches", async () => {
    testNetGuard().get("https://api.example.test").intercept({ path: "/a" }).reply(200, "ok");
    const error = await failure(() => undiciFetch("https://api.example.test/b"));
    expect(isLiveCallBlocked(error)).toBe(true);
  });

  it("replays an interceptor through both fetch copies", async () => {
    const pool = testNetGuard().get("https://api.example.test");
    pool.intercept({ path: "/hello", method: "GET" }).reply(200, { hello: "world" });
    pool.intercept({ path: "/hello", method: "GET" }).reply(200, { hello: "again" });
    const viaUndici = await undiciFetch("https://api.example.test/hello");
    expect(await viaUndici.json()).toEqual({ hello: "world" });
    const viaGlobal = await globalThis.fetch("https://api.example.test/hello");
    expect(await viaGlobal.json()).toEqual({ hello: "again" });
  });

  it("does not let a test turn live connections back on", () => {
    expect(() => {
      testNetGuard().enableNetConnect();
    }).toThrow("does not allow live connections");
  });

  it("passes through an error that is not a missing match", async () => {
    testNetGuard().get("https://api.example.test").intercept({ path: "/boom" }).replyWithError(new Error("boom"));
    const error = await failure(() => request("https://api.example.test/boom"));
    expect(error).toMatchObject({ message: "boom" });
    expect(isLiveCallBlocked(error)).toBe(false);
  });
});
