import { z } from "zod";
import { text120Schema } from "../contracts/index.js";

/**
 * A region's table of airline codes and names (M2-CEO-9 M5). A price source shows the table
 * name for a known code instead of the provider text. This file holds no region value. Each
 * region keeps its table in `core/src/regions/<id>/`.
 */
export const carrierTableSchema = z.record(z.string().regex(/^[A-Z0-9]{2}$/), text120Schema);

/**
 * Parses a carrier table into a frozen map from IATA airline code to display name. Throws when
 * the data is not valid: region data ships with the code, so an error is a bug.
 */
export function parseCarrierTable(raw: unknown): ReadonlyMap<string, string> {
  return new Map(Object.entries(carrierTableSchema.parse(raw)));
}
