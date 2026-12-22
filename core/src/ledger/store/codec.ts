import type { TripId } from "../../contracts/ids.js";
import { SCHEMA_VERSION, type Trip, type TripBody, tripSchema } from "../../contracts/trip.js";

/**
 * One migration step: it takes a parsed trip file of schema version `n` and returns the
 * file for version `n + 1`, with `schema_version` set to `n + 1`. A step is pure. It never
 * drops user data, and it throws when it cannot keep the data (ADR-002 §6).
 */
export type Migration = (file: Readonly<Record<string, unknown>>) => unknown;

/** Migration steps by the version that they start from. */
export type Migrations = Readonly<Partial<Record<number, Migration>>>;

/** The migration steps of this code. Schema version 1 is the first version, so there are none. */
export const MIGRATIONS: Migrations = Object.freeze({});

/** Result of reading one trip file. */
export type ParsedTrip =
  | { readonly kind: "ok"; readonly trip: Trip; readonly migratedFrom: number | null }
  /** The file has a higher `schema_version` than this code knows. Never change it. */
  | { readonly kind: "newer" }
  /** A migration step is missing, throws or gives an invalid trip. The file stays unchanged. */
  | { readonly kind: "migration-failed" }
  /** Bad JSON, a failed schema check or an id that is not the file name stem. */
  | { readonly kind: "corrupt" };

const CORRUPT: ParsedTrip = { kind: "corrupt" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parses the text of a trip file (ADR-002 §6, load step 1): JSON, schema version (with
 * migration of an older file in memory), zod check, and `id` equal to the file name stem.
 *
 * @param text - The file content.
 * @param id - The checked id from the file name.
 * @param migrations - The migration steps. Tests can pass their own.
 */
export function parseTripText(text: string, id: TripId, migrations: Migrations = MIGRATIONS): ParsedTrip {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return CORRUPT;
  }
  if (!isRecord(raw)) {
    return CORRUPT;
  }
  const version = raw.schema_version;
  if (typeof version !== "number" || !Number.isSafeInteger(version)) {
    return CORRUPT;
  }
  if (version > SCHEMA_VERSION) {
    return { kind: "newer" };
  }
  let file: Record<string, unknown> = raw;
  for (let from = version; from < SCHEMA_VERSION; from += 1) {
    const step = migrations[from];
    if (step === undefined) {
      return { kind: "migration-failed" };
    }
    let next: unknown;
    try {
      next = step(file);
    } catch {
      return { kind: "migration-failed" };
    }
    if (!isRecord(next)) {
      return { kind: "migration-failed" };
    }
    file = next;
  }
  const migrated = version < SCHEMA_VERSION;
  const result = tripSchema.safeParse(file);
  if (!result.success) {
    return migrated ? { kind: "migration-failed" } : CORRUPT;
  }
  if (result.data.id !== id) {
    return CORRUPT;
  }
  return { kind: "ok", trip: result.data, migratedFrom: migrated ? version : null };
}

/** The JSON text that the store writes for a trip: two-space indent and a final line feed. */
export function serializeTrip(trip: Trip): string {
  return `${JSON.stringify(trip, null, 2)}\n`;
}

/** Returns only the {@link TripBody} fields of a trip or a body, in schema order. */
export function bodyOf(value: TripBody): TripBody {
  return {
    name: value.name,
    destination: value.destination,
    start: value.start,
    end: value.end,
    currency: value.currency,
    members: value.members,
    items: value.items,
  };
}
