// The `region_info` handler (TIP-309, plan §4.3 and §4.5, M3-CEO-13 ruling 7). It reads the region
// data that ships with the code: no key, no network, no file.
import { envelopeError, fail, ok, type Envelope } from "../../contracts/index.js";
import { describeIssue } from "../../ledger/ops/result.js";
import {
  DEFAULT_REGION_ID,
  regionAgentPriority,
  regionAgentProviders,
  regionCities,
  regionLocale,
  type AgentPriority,
  type AgentProvider,
} from "../../regions/index.js";
import { regionInfoInputSchema, TREND_RULES } from "./schemas.js";

/** The `source` of this tool. */
export const REGION_INFO_SOURCE = "region_info";

/** One city of a region. */
export interface RegionCityView {
  readonly id: string;
  readonly name: string;
  readonly aliases: readonly string[];
  readonly airports: readonly string[];
  /** The middle of the city's map box, in degrees, rounded to 4 decimals (TIP-310: District needs lat and lng). */
  readonly centre: { readonly lat: number; readonly lng: number };
  /** Whether `trend_scout` has hashtags and subreddits to search for this city. */
  readonly trends: { readonly hashtags: boolean; readonly subreddits: boolean };
}

/** The data of a `region_info` result. */
export interface RegionInfoData {
  readonly region: string;
  readonly currency: string;
  readonly time_zone: string;
  readonly language: string;
  readonly cities: readonly RegionCityView[];
  /** The MCP servers that skills may call (TIP-401), in use order. */
  readonly agent_providers: readonly AgentProvider[];
  /** The order of use per purpose. */
  readonly priority: AgentPriority;
}

/** The middle of two degree values, rounded to 4 decimals (about 10 m). */
function middle(low: number, high: number): number {
  return Math.round(((low + high) / 2) * 10_000) / 10_000;
}

function refused(message: string, now: Date): Envelope<never> {
  return fail(envelopeError("INVALID_INPUT", message, { source: REGION_INFO_SOURCE }), { now, sources_failed: [REGION_INFO_SOURCE] });
}

/** Runs `region_info`. */
export function runRegionInfo(raw: unknown, now: Date): Envelope<RegionInfoData> {
  const checked = regionInfoInputSchema.safeParse(raw);
  if (!checked.success) {
    return refused(describeIssue(checked.error), now);
  }
  const region = checked.data.region ?? DEFAULT_REGION_ID;
  const locale = regionLocale(region);
  const cities = regionCities(region);
  if (locale === undefined || cities === undefined) {
    return refused(TREND_RULES.region, now);
  }
  const data: RegionInfoData = {
    region,
    currency: locale.currency,
    time_zone: locale.timeZone,
    language: locale.language,
    cities: cities.map((city) => ({
      id: city.id,
      name: city.name,
      aliases: city.aliases,
      airports: city.airports,
      centre: { lat: middle(city.bbox.south, city.bbox.north), lng: middle(city.bbox.west, city.bbox.east) },
      trends: { hashtags: city.instagram.places.length + city.instagram.events.length > 0, subreddits: city.subreddits.length > 0 },
    })),
    agent_providers: regionAgentProviders(region),
    priority: regionAgentPriority(region),
  };
  return ok(data, { now, sources_ok: [REGION_INFO_SOURCE] });
}
