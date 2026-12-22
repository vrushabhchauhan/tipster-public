// Shared HTTP sender of the clients (TIP-202, ADR-003 §6).
//
// Every request goes through undici's fetch and the global dispatcher, so the network
// guard sees it (TIP-004). assertLiveAllowed() runs before the first attempt.
// Retries: HTTP 429 and 5xx only, twice, after 1 s and 3 s (ADR-003 §6). No other status
// retries, also not 408. A client can set another wait from the response, or stop the retries
// (`retryWait`, M2-CEO-20 rule 8). Before each retry, `beforeRetry` (the budget guard) must hold
// one more attempt, because every attempt that leaves the process costs (ADR-003 §5 rule 5).
// Timeout: 20 s per attempt. The body is read as a stream and stops at 2 MB.
import { fetch } from "undici";
import type { Env } from "../../env.js";
import { assertLiveAllowed, isLiveCallBlocked } from "../live-gate.js";
import { ClientError } from "./errors.js";

/** Time limit of one attempt, in milliseconds (ADR-003 §6: 20 s per call). */
export const CALL_TIMEOUT_MS = 20_000;

/** Waits before the second and third attempt, in milliseconds (ADR-003 §6: 1 s and 3 s). */
export const RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

/** Largest response body that a client reads, in bytes (Red Team 6). A larger body is `UPSTREAM_ERROR`. */
export const MAX_BODY_BYTES = 2 * 1024 * 1024;

/** What a client needs to send a request. Tests replace the timing values. */
export interface HttpDeps {
  /** The environment: keys and the live gate variables. */
  readonly env: Env;
  /** Waits `ms` milliseconds between attempts. Defaults to a timer. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Time limit of one attempt. Defaults to {@link CALL_TIMEOUT_MS}. */
  readonly timeoutMs?: number;
  /** Waits before each retry. Defaults to {@link RETRY_DELAYS_MS}. */
  readonly retryDelaysMs?: readonly number[];
  /**
   * Runs before each retry. False: send no retry and return the last response. Pass the
   * budget guard's `AttemptMeter.reserveRetry`, so each attempt is held before it is sent.
   * Required (CEO ruling on PR #28): every backend bills per call, Google Places too after its free
   * monthly cap, so no caller can send a retry that the guard did not hold.
   */
  readonly beforeRetry: () => Promise<boolean>;
  /**
   * Stops the call from outside, for example at the time limit of a tool call (M2-CEO-17). After
   * the abort, no new attempt starts, and the running attempt ends with `TIMEOUT`. A retry wait
   * ends early at the abort (M2-CEO-21 rule 4).
   */
  readonly signal?: AbortSignal;
  /**
   * The milliseconds left before the time limit of the call, for example the 90 s limit of a
   * `price_search` call. A retry wait never passes it (M2-CEO-21 rule 4). A retry that could start
   * only at the limit is not held or sent, and no attempt starts when no time is left (M5-CEO-3
   * item 1). Undefined: no limit.
   */
  readonly timeLeftMs?: () => number;
}

/** The shortest retry wait, in milliseconds (M2-CEO-21 rule 4). */
export const RETRY_WAIT_MIN_MS = 250;

/**
 * The wait before a retry (M2-CEO-21 rule 4): at least {@link RETRY_WAIT_MIN_MS}, and never past
 * the time left before the call's time limit.
 */
export function retryWaitMs(wanted: number, timeLeft: number): number {
  return Math.max(0, Math.min(Math.max(wanted, RETRY_WAIT_MIN_MS), timeLeft));
}

/** Waits `ms` with `sleep`, and ends early when `signal` aborts. */
async function waitOrAbort(sleep: (ms: number) => Promise<void>, ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) {
    await sleep(ms);
    return;
  }
  if (signal.aborted) {
    return;
  }
  let wake = (): void => undefined;
  const aborted = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const stop = (): void => {
    wake();
  };
  signal.addEventListener("abort", stop, { once: true });
  try {
    await Promise.race([sleep(ms), aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** One request. The URL and the headers can hold a key, so they never go into an error or a log. */
export interface HttpRequest {
  /** The source id for errors, for example `serpapi:google_hotels`. */
  readonly source: string;
  readonly method: "GET" | "POST";
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  /** True for a 429 or 5xx response that must not be retried, for example "no searches left". */
  readonly noRetry?: (status: number, body: unknown) => boolean;
  /**
   * The wait before the retry of a 429 or 5xx response, in milliseconds, from the response.
   * `planned` is the wait of {@link HttpDeps.retryDelaysMs}. Null sends no retry and returns the
   * response. Undefined uses `planned`.
   */
  readonly retryWait?: (status: number, body: unknown, planned: number) => number | null;
}

/** The last response. `body` is the parsed JSON, or undefined when the body is empty or not JSON. */
export interface HttpResponse {
  readonly status: number;
  readonly body: unknown;
  /** Number of attempts that were sent, 1 to 3. */
  readonly attempts: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isRetryable(status: number): boolean {
  return status === 429 || status >= 500;
}

/** The body text, read as a stream. A body larger than {@link MAX_BODY_BYTES} is cancelled. */
async function readBody(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (body === null) {
    return "";
  }
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) {
      return text + decoder.decode();
    }
    size += chunk.value.byteLength;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new Error("response body too large");
    }
    text += decoder.decode(chunk.value, { stream: true });
  }
}

async function attempt(request: HttpRequest, timeoutMs: number, outer: AbortSignal | undefined): Promise<{ status: number; body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  const signal = outer === undefined ? controller.signal : AbortSignal.any([controller.signal, outer]);
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      signal,
      // A redirect could send the key header to another host. No backend needs one.
      redirect: "error",
    });
    const text = await readBody(response.body);
    return { status: response.status, body: parseJson(text) };
  } catch (error: unknown) {
    // The original error can hold the URL with its query (SerpApi key). It is not kept.
    if (isLiveCallBlocked(error)) {
      throw new ClientError("LIVE_CALL_BLOCKED", request.source, { sent: false });
    }
    if (signal.aborted) {
      throw new ClientError("TIMEOUT", request.source, { sent: true });
    }
    throw new ClientError("UPSTREAM_ERROR", request.source, { sent: true });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Sends `request` and returns the last response, whatever its status.
 *
 * @throws ClientError `LIVE_CALL_BLOCKED` when the live gate or the network guard stops the
 *   call, `TIMEOUT` when an attempt passes its time limit or `deps.signal` aborts, `UPSTREAM_ERROR` on a network error
 *   or a body larger than {@link MAX_BODY_BYTES}. Its `attempts` counts every attempt that
 *   may have left the process, also the earlier ones. `INVALID_INPUT` before any request when
 *   `deps.beforeRetry` is not a function (a JavaScript caller can pass none).
 */
export async function send(request: HttpRequest, deps: HttpDeps): Promise<HttpResponse> {
  if (typeof (deps as Partial<HttpDeps>).beforeRetry !== "function") {
    throw new ClientError("INVALID_INPUT", request.source, { sent: false });
  }
  try {
    assertLiveAllowed(deps.env);
  } catch {
    throw new ClientError("LIVE_CALL_BLOCKED", request.source, { sent: false });
  }
  const sleep = deps.sleep ?? defaultSleep;
  const delays = deps.retryDelaysMs ?? RETRY_DELAYS_MS;
  const timeoutMs = deps.timeoutMs ?? CALL_TIMEOUT_MS;
  let attempts = 0;
  for (;;) {
    if (deps.signal?.aborted === true || (deps.timeLeftMs?.() ?? 1) <= 0) {
      // The caller stopped the call, or its time is up: no new attempt starts (M2-CEO-17). A wait
      // timer can fire after the time limit and before the abort timer (TIP-226 RT-7).
      throw new ClientError("TIMEOUT", request.source, { sent: attempts > 0, attempts });
    }
    let response: { status: number; body: unknown };
    try {
      response = await attempt(request, timeoutMs, deps.signal);
    } catch (error: unknown) {
      // attempt() throws only ClientError. Add the attempts that left before this one.
      const failed = error as ClientError;
      throw new ClientError(failed.code, failed.source, {
        sent: failed.sent || attempts > 0,
        attempts: attempts + (failed.sent ? 1 : 0),
      });
    }
    const delay = delays[attempts];
    attempts += 1;
    if (!isRetryable(response.status) || delay === undefined || request.noRetry?.(response.status, response.body) === true) {
      return { ...response, attempts };
    }
    // The response can ask for another wait, or for no retry (M2-CEO-20 rule 8).
    const wait = request.retryWait === undefined ? delay : request.retryWait(response.status, response.body, delay);
    if (wait === null) {
      return { ...response, attempts };
    }
    const left = deps.timeLeftMs?.() ?? Number.POSITIVE_INFINITY;
    const pause = retryWaitMs(wait, left);
    if (pause >= left) {
      // The retry could start only at the time limit: hold none, wait to the limit as before, and
      // end with `TIMEOUT` (M5-CEO-3 item 1). An earlier `TIMEOUT` would start a price fallback.
      await waitOrAbort(sleep, pause, deps.signal);
      throw new ClientError("TIMEOUT", request.source, { sent: true, attempts });
    }
    if (!(await deps.beforeRetry())) {
      return { ...response, attempts };
    }
    // The wait ends at the call abort and ends before the time limit (M2-CEO-21 rule 4). After
    // an abort, the next loop pass ends the call with `TIMEOUT`.
    await waitOrAbort(sleep, pause, deps.signal);
  }
}
