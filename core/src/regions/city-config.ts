import { z } from "zod";
import { dateSchema, foldName, notesSchema, text120Schema, urlSchema } from "../contracts/index.js";

/**
 * `CityConfig` (TIP-216, ADR-003 §1): the fixed facts about one city of a region. Price
 * adapters read the city ids from here, so a price lookup set needs no extra lookup call
 * (ADR-003 §2 and §5, M2-CEO-2). This file holds no region value. Each region keeps its
 * cities in `core/src/regions/<id>/`.
 */

/** A city id: lower case letters, digits and hyphens, 2 to 40 characters (ADR-003 §1). */
export const CITY_ID_PATTERN = /^[a-z0-9-]{2,40}$/;

/** A region id: a lower-case ISO 3166-1 alpha-2 code, or "zz" for the test region (ADR-003 §1). */
export const REGION_ID_PATTERN = /^[a-z]{2}$/;

/** An IATA airport code: 3 upper-case letters. */
export const IATA_PATTERN = /^[A-Z]{3}$/;

/** A railway station code: 1 to 5 upper-case letters. */
export const STATION_CODE_PATTERN = /^[A-Z]{1,5}$/;

/** An Instagram hashtag without "#": lower-case letters, digits and "_". */
export const HASHTAG_PATTERN = /^[a-z0-9_]{2,100}$/;

/** A subreddit name without "r/", in lower case (Reddit names do not depend on case). */
export const SUBREDDIT_PATTERN = /^[a-z0-9][a-z0-9_]{1,20}$/;

/** A Google Knowledge Graph or Freebase machine id, for example "/m/09c17". */
export const KG_MID_PATTERN = /^\/[gm]\/[0-9a-z_]+$/;

/** A Tipster ticket id, for example "TIP-209". */
export const TICKET_PATTERN = /^TIP-[0-9]{3}$/;

/**
 * The field groups that need a public source. `names` covers `name` and `aliases`.
 * `id`, `region` and `stay_query` are Tipster's own values, so they need no source.
 */
export const CITY_FIELDS = [
  "names",
  "airports",
  "rail_stations",
  "bus_city",
  "booking_dest",
  "agoda_city_id",
  "google_flights_place",
  "instagram",
  "subreddits",
  "bbox",
  "time_zone",
] as const;

/** One field group of {@link CITY_FIELDS}. */
export type CityField = (typeof CITY_FIELDS)[number];

const cityFieldSchema = z.enum(CITY_FIELDS);

/** Returns true when `zone` is an IANA time zone that this Node.js runtime knows. */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** A map bounding box in degrees (WGS 84). It does not cross the 180° meridian. */
export const bboxSchema = z
  .strictObject({
    south: z.number().min(-90).max(90),
    west: z.number().min(-180).max(180),
    north: z.number().min(-90).max(90),
    east: z.number().min(-180).max(180),
  })
  .refine((box) => box.south < box.north && box.west < box.east, {
    message: "south must be less than north and west less than east.",
  });

/** One public source: the field groups it supports, its URL and the date it was read. */
export const citySourceSchema = z.strictObject({
  fields: z.array(cityFieldSchema).min(1),
  url: urlSchema,
  accessed: dateSchema,
  note: notesSchema.optional(),
});

/** A field group with no value yet, and the ticket that fills it. */
export const cityPendingSchema = z.strictObject({
  field: cityFieldSchema,
  ticket: z.string().regex(TICKET_PATTERN),
  note: notesSchema,
});

const cityShape = z.strictObject({
  id: z.string().regex(CITY_ID_PATTERN),
  region: z.string().regex(REGION_ID_PATTERN),
  /** The display name. */
  name: text120Schema,
  /** Other names and common spellings. Lookups fold case and Unicode form (foldName). */
  aliases: z.array(text120Schema),
  /** IATA codes. The first code is the primary airport. The others are alternates. */
  airports: z.array(z.string().regex(IATA_PATTERN)).min(1),
  /** Nearest railway station codes for IRCTC links (TIP-206). The first code is the primary station. */
  rail_stations: z.array(z.string().regex(STATION_CODE_PATTERN)),
  /** The redBus city name (TIP-206). */
  bus_city: text120Schema.nullable(),
  /** Booking.com destination for `hotels/search` without a `locations` call. */
  booking_dest: z
    .strictObject({
      dest_id: z.number().int(),
      dest_type: z.enum(["city", "region", "district", "landmark"]),
    })
    .nullable(),
  /** Agoda city id for `hotels/search` without a `suggest` call. */
  agoda_city_id: z.number().int().positive().nullable(),
  /** Google Flights place hint: a search text and, when known, a Knowledge Graph machine id. */
  google_flights_place: z.strictObject({
    query: text120Schema,
    kgmid: z.string().regex(KG_MID_PATTERN).nullable(),
  }),
  /** Booking.com `query` and SerpApi `q` when no id is set (ADR-003 §1). */
  stay_query: text120Schema,
  /** Instagram hashtags without "#", for places and for events (M3). */
  instagram: z.strictObject({
    places: z.array(z.string().regex(HASHTAG_PATTERN)).min(1),
    events: z.array(z.string().regex(HASHTAG_PATTERN)),
  }),
  /** Subreddit names without "r/" (M3). */
  subreddits: z.array(z.string().regex(SUBREDDIT_PATTERN)),
  /** Map bounding box (M3). */
  bbox: bboxSchema,
  /** IANA time zone of the city. */
  time_zone: z.string().refine(isTimeZone, { message: "Must be an IANA time zone." }),
  sources: z.array(citySourceSchema).min(1),
  pending: z.array(cityPendingSchema),
});

type CityShape = z.infer<typeof cityShape>;

/** Returns true when the field group of `city` has a value (not null and not an empty list). */
export function hasValue(city: CityShape, field: CityField): boolean {
  if (field === "names") {
    return true;
  }
  const value = city[field];
  return value !== null && !(Array.isArray(value) && value.length === 0);
}

/**
 * Checks the rules inside one city: every field group with a value has a source, and every
 * field group with no value has exactly one pending entry (and no other pending entry exists).
 */
function checkCity(city: CityShape, ctx: z.RefinementCtx): void {
  const sourced = new Set(city.sources.flatMap((source) => source.fields));
  const pending = city.pending.map((entry) => entry.field);
  for (const field of CITY_FIELDS) {
    const filled = hasValue(city, field);
    if (filled && !sourced.has(field)) {
      ctx.addIssue({ code: "custom", path: ["sources"], message: `${field} has a value but no source.` });
    }
    const count = pending.filter((entry) => entry === field).length;
    if (filled ? count !== 0 : count !== 1) {
      ctx.addIssue({
        code: "custom",
        path: ["pending"],
        message: filled ? `${field} has a value, so it must not be pending.` : `${field} has no value, so it needs one pending entry.`,
      });
    }
  }
}

/** The `CityConfig` schema with its rules inside one city. */
export const cityConfigSchema = cityShape.superRefine(checkCity);

/** One city of a region (TIP-216, ADR-003 §1). */
export type CityConfig = z.infer<typeof cityConfigSchema>;

/** The lookup names of a city: its display name and its aliases. */
export function cityNames(city: Pick<CityConfig, "name" | "aliases">): string[] {
  return [city.name, ...city.aliases];
}

/** Checks the rules across the cities of one region: unique ids and unique folded names. */
function checkCityList(cities: CityConfig[], ctx: z.RefinementCtx): void {
  const ids = new Set<string>();
  const names = new Map<string, string>();
  cities.forEach((city, index) => {
    if (ids.has(city.id)) {
      ctx.addIssue({ code: "custom", path: [index, "id"], message: `Duplicate city id ${city.id}.` });
    }
    ids.add(city.id);
    for (const name of cityNames(city)) {
      const key = foldName(name);
      const owner = names.get(key);
      if (owner !== undefined) {
        ctx.addIssue({
          code: "custom",
          path: [index, "aliases"],
          message: `The name "${name}" of ${city.id} is already a name of ${owner}.`,
        });
      }
      names.set(key, city.id);
    }
  });
}

/** The cities of one region, with the rules across cities. */
export const cityListSchema = z.array(cityConfigSchema).superRefine(checkCityList);

/**
 * Parses the cities of the region `regionId` and checks that each city names that region.
 * Throws when the data is not valid: region data ships with the code, so an error is a bug.
 */
export function parseCityList(raw: unknown, regionId: string): readonly CityConfig[] {
  const cities = cityListSchema.parse(raw);
  const stray = cities.find((city) => city.region !== regionId);
  if (stray !== undefined) {
    throw new Error(`City ${stray.id} has region ${stray.region}, not ${regionId}.`);
  }
  return Object.freeze(cities);
}

/** A name index over the cities of one region. */
export interface CityIndex {
  readonly cities: readonly CityConfig[];
  /** Finds a city by display name or alias, after {@link foldName}. */
  find(name: string): CityConfig | undefined;
  /** Finds a city by id. */
  byId(id: string): CityConfig | undefined;
}

/** Builds a {@link CityIndex}. The cities must come from {@link parseCityList}. */
export function buildCityIndex(cities: readonly CityConfig[]): CityIndex {
  const byName = new Map<string, CityConfig>();
  const byId = new Map<string, CityConfig>();
  for (const city of cities) {
    byId.set(city.id, city);
    for (const name of cityNames(city)) {
      byName.set(foldName(name), city);
    }
  }
  return {
    cities,
    find: (name) => byName.get(foldName(name)),
    byId: (id) => byId.get(id),
  };
}
