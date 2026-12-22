// Shared helpers for the TIP-202 client and budget tests. Every request goes to the test
// MockAgent (test/support/net.ts). No test makes a real network call or uses a real key.
import { expect } from "vitest";
import type { Env } from "../../src/env.js";
import { ClientError } from "../../src/net/clients/errors.js";
import type { HttpDeps } from "../../src/net/clients/http.js";
import { testNetGuard } from "../support/net.js";

/** Fictional keys. None has the form of a real provider key. */
export const TEST_KEYS = {
  FIRECRAWL_API_KEY: "test-firecrawl-key-not-real",
  SERPAPI_API_KEY: "test-serpapi-key-not-real",
  GOOGLE_PLACES_API_KEY: "test-google-key-not-real",
} as const;

/**
 * An env with the live gate open and all keys set. The gate reads this object, not
 * process.env, so the test MockAgent still answers every request.
 */
export function liveEnv(extra: Env = {}): Env {
  return { TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production", ...TEST_KEYS, ...extra };
}

/** Dependencies with no real waits. `waits` records each backoff delay. Every retry is granted unless `extra` says otherwise. */
export function testDeps(env: Env = liveEnv(), extra: Partial<HttpDeps> = {}): HttpDeps & { waits: number[] } {
  const waits: number[] = [];
  return {
    env,
    beforeRetry: () => Promise.resolve(true),
    sleep: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
    timeoutMs: 2_000,
    ...extra,
    waits,
  };
}

/** One captured request. */
export interface Captured {
  path: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

function headersOf(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (raw instanceof Headers) {
    raw.forEach((value, name) => {
      out[name.toLowerCase()] = value;
    });
  } else if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) {
      out[String(raw[i]).toLowerCase()] = String(raw[i + 1]);
    }
  } else if (typeof raw === "object" && raw !== null) {
    for (const [name, value] of Object.entries(raw)) {
      out[name.toLowerCase()] = String(value);
    }
  }
  return out;
}

/**
 * Replies to the next requests to `origin` in order, one reply per status and body, and
 * records each request.
 */
export function replySequence(origin: string, replies: readonly (readonly [number, unknown])[]): Captured[] {
  const captured: Captured[] = [];
  const pool = testNetGuard().get(origin);
  for (const [status, body] of replies) {
    pool.intercept({ path: () => true, method: () => true }).reply((options) => {
      captured.push({
        path: options.path,
        method: options.method,
        headers: headersOf(options.headers),
        body: typeof options.body === "string" ? options.body : "",
      });
      return { statusCode: status, data: typeof body === "string" ? body : JSON.stringify(body) };
    });
  }
  return captured;
}

/** Awaits `promise`, expects a ClientError and returns it. */
export async function clientError(promise: Promise<unknown>): Promise<ClientError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ClientError);
  return error as ClientError;
}
