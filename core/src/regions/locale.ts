import { z } from "zod";
import { currencySchema } from "../contracts/index.js";
import { isTimeZone } from "./city-config.js";

/**
 * `RegionLocale` (ADR-003 §1): the region values that price sources need. This file holds no
 * region value. Each region keeps its locale in `core/src/regions/<id>/`.
 */
export const regionLocaleSchema = z.strictObject({
  /** The region currency. Price sources ask for it when no trip currency is given. */
  currency: currencySchema,
  /** IANA time zone. `fetched_at_local` uses it. */
  timeZone: z.string().refine(isTimeZone, { message: "Must be an IANA time zone." }),
  /** ISO 3166-1 alpha-2 market country, in capitals (Google Flights `market`, SerpApi `gl`). */
  marketCountry: z.string().regex(/^[A-Z]{2}$/),
  /** Language code (SerpApi `hl`), for example "en". */
  language: z.string().regex(/^[a-z]{2}(?:-[a-z]{2})?$/),
  /**
   * Words and signs that the region writes before a price, besides the currency code (TIP-307
   * item 39). A numeric day-month after one of them is a price, not a date. Default none.
   */
  currencyWords: z.array(z.string().min(1).max(10)).max(10).default([]),
});

/** The locale of one region (ADR-003 §1). */
export type RegionLocale = z.infer<typeof regionLocaleSchema>;

/**
 * Parses the locale of a region. Throws when the data is not valid: region data ships with
 * the code, so an error is a bug.
 */
export function parseRegionLocale(raw: unknown): Readonly<RegionLocale> {
  return Object.freeze(regionLocaleSchema.parse(raw));
}
