import { z } from "zod";
import { googlePlaceIdSchema } from "../../contracts/index.js";
import { CITY_ID_PATTERN } from "../../regions/index.js";
import { PLAN_ID_PATTERN } from "../prices/schemas.js";

/**
 * The `place_lookup` input (TIP-402). Strict: an unknown field is `INVALID_INPUT`, as in the
 * other tools. The handler checks the name again after cleaning, and the city against the
 * region's `CityConfig` list.
 */

/** Most characters of `name` as given, before cleaning. The cleaned name has at most 120. */
export const NAME_INPUT_MAX = 1_000;

/** The fixed text of the rules that the schema cannot check. It holds no input value. */
export const PLACE_RULES = {
  name: "Not valid at name: must be 1 to 120 characters after cleaning.",
  city: "Not valid at city: must be a city id of the region.",
} as const;

/** `place_lookup` input. */
export const placeLookupInputSchema = z.strictObject({
  name: z.string().min(1).max(NAME_INPUT_MAX).describe("The place name as the user gave it. 1 to 120 characters after cleaning."),
  city: z.string().regex(CITY_ID_PATTERN).describe("A city id of the region."),
  google_place_id: googlePlaceIdSchema
    .optional()
    .describe("The Google place id of a candidate from an earlier result. With it, no search runs."),
  plan_id: z
    .string()
    .regex(PLAN_ID_PATTERN)
    .optional()
    .describe("The plan_id of an earlier result of this server, at most 2 hours old. Leave it out to get a new one."),
});

/** A checked `place_lookup` input. */
export type PlaceLookupInput = z.output<typeof placeLookupInputSchema>;
