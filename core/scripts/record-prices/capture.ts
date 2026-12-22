// Captures every HTTP exchange of the recording at the undici dispatcher, below the clients.
//
// The price sources keep only a stripped copy of a response, so the recorder taps the global
// dispatcher to see the raw request and response. Every text is passed through `redact` before
// it is kept, so no API key reaches memory that is written to disk (SEC-2). The tap never
// changes a request or a response.
import * as zlib from "node:zlib";
import { getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from "undici";

/** Request headers that a fixture keeps. Every other header is dropped. */
const KEPT_REQUEST_HEADERS: ReadonlySet<string> = new Set(["accept", "content-type"]);

/** Response headers that the raw copy drops: they can hold a session. */
const DROPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set(["set-cookie", "set-cookie2"]);

/** One HTTP attempt, with every key replaced. */
export interface Exchange {
  /** The step that was running when the request started, or null. */
  readonly step: string | null;
  /** Order of the attempt in the whole run, from 1. */
  readonly seq: number;
  readonly at: string;
  readonly method: string;
  readonly url: string;
  /** Only `accept` and `content-type`, and `authorization: [REDACTED]` when the request had one. */
  readonly requestHeaders: Record<string, string>;
  /** The request body text, or null. */
  readonly requestBody: string | null;
  /** The HTTP status, or null when no response arrived. */
  status: number | null;
  responseHeaders: Record<string, string>;
  /** The decoded response body text. */
  bodyText: string;
  /** Bytes on the wire, before decoding. */
  bodyBytes: number;
  /** Set when the response failed or its body could not be decoded. A code, never a message. */
  problem: "NO_RESPONSE" | "DECODE_FAILED" | null;
}

/** A header value as one text. */
function headerText(value: unknown): string {
  return Array.isArray(value) ? value.map(String).join(", ") : String(value);
}

/** The headers of a dispatch call as lower-case name and text pairs. */
function headerPairs(headers: Dispatcher.DispatchOptions["headers"]): [string, string][] {
  if (headers === null || headers === undefined) {
    return [];
  }
  if (Array.isArray(headers)) {
    const pairs: [string, string][] = [];
    for (let index = 0; index + 1 < headers.length; index += 2) {
      pairs.push([String(headers[index]).toLowerCase(), headerText(headers[index + 1])]);
    }
    return pairs;
  }
  const entries: Iterable<[string, unknown]> = Symbol.iterator in headers ? (headers as Iterable<[string, unknown]>) : Object.entries(headers);
  return [...entries].map(([name, value]) => [name.toLowerCase(), headerText(value)]);
}

function bodyText(body: Dispatcher.DispatchOptions["body"]): string | null {
  if (typeof body === "string") {
    return body;
  }
  if (body instanceof Uint8Array) {
    return Buffer.from(body).toString("utf8");
  }
  return null;
}

/** Decodes a body by its `content-encoding`, the last coding first. Throws on a coding it cannot read. */
export function decodeBody(bytes: Buffer, encoding: string | undefined): Buffer {
  const codings = (encoding ?? "")
    .split(",")
    .map((coding) => coding.trim().toLowerCase())
    .filter((coding) => coding !== "" && coding !== "identity")
    .reverse();
  let current = bytes;
  for (const coding of codings) {
    if (coding === "gzip" || coding === "x-gzip") {
      current = zlib.gunzipSync(current);
    } else if (coding === "deflate") {
      try {
        current = zlib.inflateSync(current);
      } catch {
        current = zlib.inflateRawSync(current);
      }
    } else if (coding === "br") {
      current = zlib.brotliDecompressSync(current);
    } else if (coding === "zstd" && typeof (zlib as { zstdDecompressSync?: unknown }).zstdDecompressSync === "function") {
      current = (zlib as unknown as { zstdDecompressSync: (input: Buffer) => Buffer }).zstdDecompressSync(current);
    } else {
      throw new Error("unknown content coding");
    }
  }
  return current;
}

/** Collects the exchanges of a run. */
export class Capture {
  /** The step that runs now. The recorder sets it before each step. */
  step: string | null = null;
  readonly exchanges: Exchange[] = [];
  private readonly redact: (text: string) => string;
  private readonly now: () => Date;

  constructor(redact: (text: string) => string, now: () => Date) {
    this.redact = redact;
    this.now = now;
  }

  /** An undici interceptor that records each attempt and passes every call through unchanged. */
  interceptor(): Dispatcher.DispatcherComposeInterceptor {
    const redact = this.redact;
    return (dispatch) => (options, handler) => {
      const exchange = this.open(options);
      const chunks: Buffer[] = [];
      let encoding: string | undefined;
      const finish = (problem: Exchange["problem"]): void => {
        const bytes = Buffer.concat(chunks);
        exchange.bodyBytes = bytes.byteLength;
        exchange.problem = problem;
        if (problem === "NO_RESPONSE") {
          return;
        }
        try {
          exchange.bodyText = redact(decodeBody(bytes, encoding).toString("utf8"));
        } catch {
          exchange.problem = "DECODE_FAILED";
        }
      };
      const tapped = new Proxy(handler, {
        get(target, property) {
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value !== "function") {
            return value;
          }
          const original = value as (...args: unknown[]) => unknown;
          if (property === "onResponseStart") {
            return (controller: unknown, status: number, headers: Record<string, unknown>, message?: string) => {
              exchange.status = status;
              const kept: Record<string, string> = {};
              for (const [name, raw] of Object.entries(headers)) {
                const lower = name.toLowerCase();
                if (!DROPPED_RESPONSE_HEADERS.has(lower)) {
                  kept[lower] = redact(headerText(raw));
                }
              }
              exchange.responseHeaders = kept;
              encoding = kept["content-encoding"];
              return original.call(target, controller, status, headers, message);
            };
          }
          if (property === "onResponseData") {
            return (controller: unknown, chunk: Buffer) => {
              chunks.push(Buffer.from(chunk));
              return original.call(target, controller, chunk);
            };
          }
          if (property === "onResponseEnd") {
            return (controller: unknown, trailers: unknown) => {
              finish(null);
              return original.call(target, controller, trailers);
            };
          }
          if (property === "onResponseError") {
            return (controller: unknown, error: unknown) => {
              finish(exchange.status === null ? "NO_RESPONSE" : "DECODE_FAILED");
              return original.call(target, controller, error);
            };
          }
          return original.bind(target);
        },
      });
      return dispatch(options, tapped);
    };
  }

  private open(options: Dispatcher.DispatchOptions): Exchange {
    const origin = options.origin === undefined ? "" : String(options.origin).replace(/\/$/u, "");
    const requestHeaders: Record<string, string> = {};
    for (const [name, value] of headerPairs(options.headers)) {
      if (KEPT_REQUEST_HEADERS.has(name)) {
        requestHeaders[name] = this.redact(value);
      } else if (name === "authorization") {
        requestHeaders[name] = "[REDACTED]";
      }
    }
    const body = bodyText(options.body);
    const exchange: Exchange = {
      step: this.step,
      seq: this.exchanges.length + 1,
      at: this.now().toISOString(),
      method: options.method,
      url: this.redact(`${origin}${options.path}`),
      requestHeaders,
      requestBody: body === null ? null : this.redact(body),
      status: null,
      responseHeaders: {},
      bodyText: "",
      bodyBytes: 0,
      problem: null,
    };
    this.exchanges.push(exchange);
    return exchange;
  }
}

/**
 * Puts the capture in front of the current global dispatcher. Returns a function that puts the
 * old dispatcher back.
 */
export function installCapture(capture: Capture): () => void {
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(previous.compose(capture.interceptor()));
  return () => {
    setGlobalDispatcher(previous);
  };
}

/**
 * A function that replaces each key, its URL-encoded form and its URLSearchParams form with `[REDACTED]`. Keys shorter
 * than 4 characters are not replaced: such a key would match ordinary text.
 */
export function keyRedactor(keys: readonly (string | undefined)[]): (text: string) => string {
  const forms = new Set<string>();
  for (const key of keys) {
    const value = key?.trim();
    if (value !== undefined && value.length >= 4) {
      forms.add(value);
      forms.add(encodeURIComponent(value));
      // The URLSearchParams form: a space becomes "+", and "*" and "~" differ from encodeURIComponent.
      forms.add(new URLSearchParams([["k", value]]).toString().slice(2));
    }
  }
  const ordered = [...forms].sort((a, b) => b.length - a.length);
  return (text: string) =>
    ordered.reduce((out, form) => (out.normalize("NFKC") === out ? out.split(form).join("[REDACTED]") : redactFolded(out, form)), text);
}

/**
 * Replaces each span of `text` whose NFKC form equals `form` (TIP-232, TIP-229 RT-6): a key in
 * fullwidth characters. Each code point is folded alone, so the span maps back to whole original
 * characters. Every other character stays as it is.
 */
function redactFolded(text: string, form: string): string {
  const target = form.normalize("NFKC");
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  for (const char of text) {
    const part = char.normalize("NFKC");
    starts.push(...new Array<number>(part.length).fill(index));
    ends.push(...new Array<number>(part.length).fill(index + char.length));
    folded += part;
    index += char.length;
  }
  let out = "";
  let copied = 0;
  for (let at = folded.indexOf(target); at !== -1; at = folded.indexOf(target, at + 1)) {
    const start = starts[at] ?? 0;
    const end = ends[at + target.length - 1] ?? text.length;
    if (start < copied) {
      continue;
    }
    out += `${text.slice(copied, start)}[REDACTED]`;
    copied = end;
  }
  return out + text.slice(copied);
}

/** True when `text` holds a key or its URL-encoded form. */
export function holdsKey(text: string, keys: readonly (string | undefined)[]): boolean {
  return keyRedactor(keys)(text) !== text;
}
