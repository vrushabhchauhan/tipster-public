import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  type Envelope,
  envelopeError,
  envelopeErrorSchema,
  envelopeSchema,
  fail,
  metaSchema,
  ok,
  partial,
} from "../../src/contracts/envelope.js";

const NOW = new Date("2026-12-01T08:35:00.000Z");
const dataSchema = z.strictObject({ n: z.number() });
const schema = envelopeSchema(dataSchema);

const storageError = envelopeError("STORAGE_ERROR", "EBUSY", { source: "ledger", retryable: true });
const corrupt = envelopeError("LEDGER_CORRUPT", "The trip file was restored from a backup.", { source: "ledger" });

describe("envelopeError", () => {
  it("builds an error with retryable false by default", () => {
    expect(envelopeError("NOT_FOUND", "No active trip.", { source: "ledger" })).toEqual({
      code: "NOT_FOUND",
      source: "ledger",
      message: "No active trip.",
      retryable: false,
    });
  });

  it("keeps retryable true when asked", () => {
    expect(storageError.retryable).toBe(true);
  });

  it("rejects unknown codes, empty sources, empty messages and extra keys", () => {
    const base = { code: "NOT_FOUND", source: "ledger", message: "x", retryable: false };
    expect(envelopeErrorSchema.safeParse(base).success).toBe(true);
    expect(envelopeErrorSchema.safeParse({ ...base, code: "NOPE" }).success).toBe(false);
    expect(envelopeErrorSchema.safeParse({ ...base, source: "" }).success).toBe(false);
    expect(envelopeErrorSchema.safeParse({ ...base, message: "" }).success).toBe(false);
    expect(envelopeErrorSchema.safeParse({ ...base, detail: "x" }).success).toBe(false);
  });
});

describe("ok()", () => {
  it("builds a success envelope with default meta", () => {
    const result = ok({ n: 1 }, { now: NOW });
    expect(result).toEqual({
      ok: true,
      partial: false,
      data: { n: 1 },
      errors: [],
      meta: {
        fetched_at: "2026-12-01T08:35:00.000Z",
        credits_used: 0,
        cache_hit: false,
        sources_ok: [],
        sources_failed: [],
      },
    });
    expect(schema.parse(result)).toEqual(result);
  });

  it("uses the current time when no time is given", () => {
    const before = Date.now();
    const result = ok({ n: 1 });
    const at = Date.parse(result.meta.fetched_at);
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it("copies the meta options", () => {
    const sources = ["ledger"];
    const result = ok({ n: 1 }, { now: NOW, credits_used: 3, cache_hit: true, sources_ok: sources, sources_failed: ["x"] });
    expect(result.meta).toEqual({
      fetched_at: "2026-12-01T08:35:00.000Z",
      credits_used: 3,
      cache_hit: true,
      sources_ok: ["ledger"],
      sources_failed: ["x"],
    });
    sources.push("other");
    expect(result.meta.sources_ok).toEqual(["ledger"]);
  });
});

describe("partial()", () => {
  it("builds ok: true, partial: true with the given errors", () => {
    const result = partial({ n: 2 }, [corrupt], { now: NOW, sources_ok: ["ledger"] });
    expect(result.ok).toBe(true);
    expect(result.partial).toBe(true);
    expect(result.data).toEqual({ n: 2 });
    expect(result.errors).toEqual([corrupt]);
    expect(schema.parse(result)).toEqual(result);
  });
});

describe("fail()", () => {
  it("builds ok: false, data: null from one error", () => {
    const result = fail(storageError, { now: NOW, sources_failed: ["ledger"] });
    expect(result).toEqual({
      ok: false,
      partial: false,
      data: null,
      errors: [storageError],
      meta: {
        fetched_at: "2026-12-01T08:35:00.000Z",
        credits_used: 0,
        cache_hit: false,
        sources_ok: [],
        sources_failed: ["ledger"],
      },
    });
    expect(schema.parse(result)).toEqual(result);
  });

  it("accepts a list of errors", () => {
    const result = fail([storageError, corrupt], { now: NOW });
    expect(result.errors).toEqual([storageError, corrupt]);
    expect(schema.parse(result)).toEqual(result);
  });

  it("reports the SerpApi searches and the warning codes of a failure (M2-CEO-18)", () => {
    const warnings = ["COST_MAY_BE_INCOMPLETE"];
    const result = fail(storageError, { now: NOW, credits_used: 10, serpapi_searches: 3, warnings });
    warnings.push("CHANGED_AFTER");
    expect(result.meta).toMatchObject({ credits_used: 10, serpapi_searches: 3, warnings: ["COST_MAY_BE_INCOMPLETE"] });
    expect(schema.parse(result)).toEqual(result);
    // Codes only: free text, a lower-case word and a negative count are refused.
    for (const meta of [
      { ...result.meta, warnings: ["Taxes are not included."] },
      { ...result.meta, warnings: ["cost"] },
      { ...result.meta, serpapi_searches: -1 },
    ]) {
      expect(metaSchema.safeParse(meta).success).toBe(false);
    }
  });
});

describe("envelopeSchema", () => {
  const meta = ok({ n: 1 }, { now: NOW }).meta;

  it("types the parsed value as Envelope<T>", () => {
    const parsed: Envelope<{ n: number }> = schema.parse(ok({ n: 1 }, { now: NOW }));
    expect(parsed.ok).toBe(true);
  });

  it.each([
    ["success with errors", { ok: true, partial: false, data: { n: 1 }, errors: [corrupt], meta }],
    ["partial with no errors", { ok: true, partial: true, data: { n: 1 }, errors: [], meta }],
    ["success with null data", { ok: true, partial: false, data: null, errors: [], meta }],
    ["success with bad data", { ok: true, partial: false, data: { n: "1" }, errors: [], meta }],
    ["failure with data", { ok: false, partial: false, data: { n: 1 }, errors: [corrupt], meta }],
    ["failure with no errors", { ok: false, partial: false, data: null, errors: [], meta }],
    ["failure marked partial", { ok: false, partial: true, data: null, errors: [corrupt], meta }],
    ["missing meta", { ok: true, partial: false, data: { n: 1 }, errors: [] }],
    ["extra key", { ok: true, partial: false, data: { n: 1 }, errors: [], meta, error: null }],
  ])("rejects %s", (_name, value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });

  it.each([
    ["a fetched_at with an offset", { fetched_at: "2026-12-01T08:35:00+05:30" }],
    ["a negative credits_used", { credits_used: -1 }],
    ["a fractional credits_used", { credits_used: 0.5 }],
    ["a non-boolean cache_hit", { cache_hit: "no" }],
  ])("meta rejects %s", (_name, change) => {
    expect(metaSchema.safeParse({ ...meta, ...change }).success).toBe(false);
  });
});
