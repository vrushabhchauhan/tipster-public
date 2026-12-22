/**
 * Region `in` (India): the cities (TIP-216) and the locale (TIP-204). Sources and unverified
 * values: docs/notes/tip-216.md and docs/notes/tip-204.md.
 */
import { parseCarrierTable } from "../carriers.js";
import { parseCityList, type CityConfig } from "../city-config.js";
import { parseRegionLocale, type RegionLocale } from "../locale.js";
import type { RegionPrices } from "../prices.js";
import raw from "./cities.json" with { type: "json" };

/** The region id of India: lower-case ISO 3166-1 alpha-2. */
export const IN_REGION_ID = "in";

/** The cities of region `in`, checked at load time. */
export const IN_CITIES: readonly CityConfig[] = parseCityList(raw, IN_REGION_ID);

/**
 * The locale of region `in` (ADR-003 §1): Indian rupees, India Standard Time, market `IN`,
 * English, and "Rs" or "₹" before a price (TIP-307 item 39). Whether Google Flights accepts `INR` and market `IN` is (unverified) until TIP-209.
 */
export const IN_LOCALE: Readonly<RegionLocale> = parseRegionLocale({
  currency: "INR",
  timeZone: "Asia/Kolkata",
  marketCountry: "IN",
  language: "en",
  currencyWords: ["Rs", "₹"],
});

/**
 * Scheduled Indian airlines and their IATA codes (M2-CEO-9 M5). Source: "List of airlines of
 * India", Wikipedia, read on 2026-12-03 (docs/notes/tip-204.md). The codes are (unverified)
 * against an IATA registry. A price source shows these names for these codes.
 */
export const IN_CARRIERS: ReadonlyMap<string, string> = parseCarrierTable({
  AI: "Air India",
  "6E": "IndiGo",
  SG: "SpiceJet",
  QP: "Akasa Air",
  IX: "Air India Express",
  "9I": "Alliance Air",
  S5: "Star Air",
});

/**
 * The price sources of region `in` (ADR-003 §2 table): Firecrawl first, then SerpApi, then trvl.
 * Stays have two primary sources, and both run. The trvl sources (`opt_in`, TIP-211) run only
 * when the user turns on the trvl setting, and only through the TIP-218 fallback chain.
 */
export const IN_PRICES: RegionPrices = Object.freeze({
  flight: Object.freeze([
    { source: "firecrawl:flights-google-com", tier: "primary" },
    { source: "serpapi:google_flights", tier: "fallback" },
    { source: "trvl:flights", tier: "opt_in" },
  ] as const),
  stay: Object.freeze([
    { source: "firecrawl:booking-com", tier: "primary" },
    { source: "firecrawl:agoda-com", tier: "primary" },
    { source: "serpapi:google_hotels", tier: "fallback" },
    { source: "trvl:hotels", tier: "opt_in" },
  ] as const),
});

export { IN_AGENT_PRIORITY, IN_AGENT_PROVIDERS } from "./agent-providers.js";
