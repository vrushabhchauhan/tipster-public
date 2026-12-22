import { expect } from "vitest";
import { historyEntrySchema, tripSchema, type FailEnvelope, type Item, type RandomIndex, type Trip } from "../../../src/contracts/index.js";
import type { OpContext, OpResult, OpSuccess } from "../../../src/ledger/ops/index.js";

export const START = Date.parse("2026-12-01T08:00:00.000Z");
export const T0 = "2026-12-01T07:00:00.000Z";

export const ASHA = "mem_asha0001";
export const ROHAN = "mem_rohan001";
export const MEERA = "mem_meera001";
export const KABIR = "mem_kabir001";
export const ALL = [ASHA, ROHAN, MEERA, KABIR];

/** A xorshift random source: the same seed gives the same ids. */
export function seeded(seed: number): RandomIndex {
  let state = seed | 0 || 1;
  return (size) => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % size;
  };
}

/** A fake clock that moves 1 second per call, and a seeded random source. */
export function context(seed = 7): OpContext & { calls: () => number } {
  let calls = 0;
  return {
    now: () => {
      calls += 1;
      return new Date(START + calls * 1000);
    },
    random: seeded(seed),
    calls: () => calls,
  };
}

/** Freezes a value and everything in it, so a mutation throws. */
export function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) {
      deepFreeze(child);
    }
  }
  return value;
}

export function item(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: "itm_flights00001",
    type: "travel",
    title: "Flights",
    status: "idea",
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
}

export const logged = (amount: number, currency = "INR") => ({
  amount_minor: amount,
  currency,
  source: "logged",
  logged_at: T0,
});

/** The Goa trip (ADR-002 §10) with 4 members and the given items, parsed by the contract. */
export function goa(items: Record<string, unknown>[] = [], overrides: Record<string, unknown> = {}): Trip {
  return deepFreeze(
    tripSchema.parse({
      schema_version: 1,
      id: "trp_goa000000001",
      version: 1,
      name: "Goa trip",
      destination: "Goa",
      start: "2026-12-19",
      end: "2026-12-21",
      currency: "INR",
      created_at: T0,
      updated_at: T0,
      members: [
        { id: ASHA, display_name: "Asha" },
        { id: ROHAN, display_name: "Rohan" },
        { id: MEERA, display_name: "Meera" },
        { id: KABIR, display_name: "Kabir" },
      ],
      items,
      history: [],
      ...overrides,
    }),
  );
}

/**
 * Asserts a changed success: the new trip passes the contract, the file fields that the store
 * owns are untouched (M1-CEO-7), and the entry is ready for the store to append.
 */
export function expectChanged(result: OpResult, before: Trip): OpSuccess {
  if (!result.ok) {
    throw new Error(`Expected success, got ${JSON.stringify(result.errors)}`);
  }
  expect(result.changed).toBe(true);
  expect(() => tripSchema.parse(result.trip)).not.toThrow();
  expect(result.trip.version).toBe(before.version);
  expect(result.trip.updated_at).toBe(before.updated_at);
  expect(result.trip.history).toEqual(before.history);
  expect(result.entry).not.toBeNull();
  expect(() => historyEntrySchema.parse(result.entry)).not.toThrow();
  expect(result.entry?.version).toBe(before.version + 1);
  expect(result.entry?.summary).toBe(result.summary);
  expect(result.entry?.previous.items).toEqual(before.items);
  expect(result.entry?.previous.members).toEqual(before.members);
  return result;
}

/** Asserts a no-op: the same trip object, no entry. */
export function expectUnchanged(result: OpResult, before: Trip): OpSuccess {
  if (!result.ok) {
    throw new Error(`Expected a no-op, got ${JSON.stringify(result.errors)}`);
  }
  expect(result.changed).toBe(false);
  expect(result.trip).toBe(before);
  expect(result.entry).toBeNull();
  return result;
}

/** Asserts a failure with one ledger error of `code`. */
export function expectFailure(result: OpResult, code: string, message?: RegExp): FailEnvelope {
  if (result.ok) {
    throw new Error(`Expected ${code}, got success: ${result.summary}`);
  }
  expect(result.data).toBeNull();
  expect(result.errors).toHaveLength(1);
  expect(result.errors[0]?.code).toBe(code);
  expect(result.errors[0]?.source).toBe("ledger");
  expect(result.errors[0]?.retryable).toBe(false);
  expect(result.meta.sources_failed).toEqual(["ledger"]);
  if (message !== undefined) {
    expect(result.errors[0]?.message).toMatch(message);
  }
  return result;
}

/** Returns the item with `id` from a successful result. */
export function itemOf(result: OpResult, id: string): Item {
  if (!result.ok) {
    throw new Error("Expected success.");
  }
  const found = result.trip.items.find((entry) => entry.id === id);
  if (found === undefined) {
    throw new Error(`Item ${id} is missing.`);
  }
  return found;
}
