import { randomInt } from "node:crypto";
import { z } from "zod";
import { ContractError } from "./errors.js";

/** The 36 characters that a generated id uses after its prefix. */
export const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

/** `TripId` format (ADR-002 §1, L1-4). */
export const TRIP_ID_PATTERN = /^trp_[a-z0-9]{12}$/;

/** `MemberId` format (ADR-002 §1). */
export const MEMBER_ID_PATTERN = /^mem_[a-z0-9]{8}$/;

/** `ItemId` format (ADR-002 §1). */
export const ITEM_ID_PATTERN = /^itm_[a-z0-9]{12}$/;

/**
 * `TripId` schema. The output is branded, so code that builds a file path can require a
 * value that passed this check (ADR-002 §6).
 */
export const tripIdSchema = z.string().regex(TRIP_ID_PATTERN, { message: "Must be a trip id." }).brand<"TripId">();

/** A checked trip id. Only {@link tripIdSchema}, {@link assertTripId} and {@link newTripId} make one. */
export type TripId = z.infer<typeof tripIdSchema>;

/** `MemberId` schema (ADR-002 §1). */
export const memberIdSchema = z.string().regex(MEMBER_ID_PATTERN, { message: "Must be a member id." });

/** A `MemberId` value. */
export type MemberId = z.infer<typeof memberIdSchema>;

/** `ItemId` schema (ADR-002 §1). */
export const itemIdSchema = z.string().regex(ITEM_ID_PATTERN, { message: "Must be an item id." });

/** An `ItemId` value. */
export type ItemId = z.infer<typeof itemIdSchema>;

/**
 * Returns a random integer from 0 to `size - 1`. The default is `crypto.randomInt`, which is
 * uniform. Tests can pass their own source.
 */
export type RandomIndex = (size: number) => number;

const cryptoIndex: RandomIndex = (size) => randomInt(size);

function randomSuffix(length: number, random: RandomIndex): string {
  let suffix = "";
  for (let position = 0; position < length; position += 1) {
    const index = random(ID_ALPHABET.length);
    if (!Number.isInteger(index) || index < 0 || index >= ID_ALPHABET.length) {
      throw new RangeError("The random source gave an index outside the id alphabet.");
    }
    suffix += ID_ALPHABET.charAt(index);
  }
  return suffix;
}

/**
 * Makes a new trip id: `trp_` and 12 random characters from {@link ID_ALPHABET}.
 * The result always matches {@link TRIP_ID_PATTERN}.
 *
 * @param random - The random source. Defaults to `crypto.randomInt`.
 * @throws RangeError when `random` gives an index outside the alphabet.
 */
export function newTripId(random: RandomIndex = cryptoIndex): TripId {
  return tripIdSchema.parse(`trp_${randomSuffix(12, random)}`);
}

/**
 * Makes a new member id: `mem_` and 8 random characters. The caller checks that it is
 * unique in the trip.
 *
 * @param random - The random source. Defaults to `crypto.randomInt`.
 */
export function newMemberId(random: RandomIndex = cryptoIndex): MemberId {
  return `mem_${randomSuffix(8, random)}`;
}

/**
 * Makes a new item id: `itm_` and 12 random characters. The caller checks that it is
 * unique in the trip.
 *
 * @param random - The random source. Defaults to `crypto.randomInt`.
 */
export function newItemId(random: RandomIndex = cryptoIndex): ItemId {
  return `itm_${randomSuffix(12, random)}`;
}

/** Returns true when `value` is a string that matches {@link TRIP_ID_PATTERN}. */
export function isTripId(value: unknown): value is TripId {
  return typeof value === "string" && TRIP_ID_PATTERN.test(value);
}

/**
 * Checks a trip id before any file path is built from it (ADR-002 §6). Call it on every id
 * that comes from a user, a tool input or a file name.
 *
 * @returns The id as a {@link TripId}.
 * @throws ContractError with `INVALID_INPUT` and a fixed message that does not echo the value.
 */
export function assertTripId(value: unknown): TripId {
  if (!isTripId(value)) {
    throw new ContractError("INVALID_INPUT", "The trip id is not valid.");
  }
  return value;
}
