// What the trend recorder keeps of one Firecrawl exchange (TIP-309 items 33 and 34).
//
// A fixture keeps only the fields that the readers read: a post row that the reader drops is not
// kept, and the post texts pass the social masks. An error answer keeps its status and its error
// code only, because a provider message can repeat the query.
//
// A Maps row is Google Maps data, so no file keeps its name, its coordinates or its review count
// (M3-CEO-14 ruling 1, item 36). The name is the row's Google place id, and the coordinates are the
// centre of the city box. A row with no Google place id is left out. A replay pairs by place id.
//
// The raw copy of a social call is the response as it came. A Maps response holds Google Maps data
// (address, phone, rating, opening hours), so its raw copy keeps the same parts as its fixture.
//
// A Maps name search sends Google's name of a place. No file may hold that query, so it is replaced
// by the Google place id of that place, in the fixture and in the raw copy.
import type { Exchange } from "../record-prices/capture.js";
import { jsonOrText } from "../record-prices/output.js";
import { instagramPostOf } from "../../src/providers/firecrawl/anyapi-instagram.js";
import { redditPostOf } from "../../src/providers/firecrawl/anyapi-reddit.js";
import { MAPS_NAME_LIMIT, MAPS_PROVIDER, mapsPlaceOf, mapsTrendEnvelopeSchema, searchArea } from "../../src/providers/firecrawl/firecrawl-maps.js";
import {
  ANYAPI_PROVIDER,
  cleanSocialText,
  dateRegionOf,
  SOCIAL_CAPABILITIES,
  textPartsOf,
  type DateRegion,
  type SocialPost,
} from "../../src/providers/firecrawl/social.js";
import type { CityConfig } from "../../src/regions/index.js";

/** The only origin whose exchanges the recorder writes. No Google exchange is ever written. */
export const FIRECRAWL_ORIGIN = "https://api.firecrawl.dev/";

/** The longest post text that a fixture keeps: what the social cleaning reads. */
const TEXT_MAX = 2_000;

/** The request of one Alexandria call. */
export interface AlexandriaRequest {
  readonly provider: string;
  readonly capability: string;
  readonly options: Record<string, unknown>;
}

/** The call of a Firecrawl exchange, or undefined when its request body is not one. */
export function requestOf(exchange: Exchange): AlexandriaRequest | undefined {
  const call = (jsonOrText(exchange.requestBody) as { alexandria?: AlexandriaRequest } | undefined)?.alexandria;
  return typeof call?.provider === "string" && typeof call.capability === "string" ? call : undefined;
}

/** True for a Maps search by place name: its query holds Google's name. */
export function isNameSearch(call: AlexandriaRequest): boolean {
  return call.provider === MAPS_PROVIDER && call.options.limit === MAPS_NAME_LIMIT;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

/** A post text through the social masks. */
function masked(value: unknown): string {
  return typeof value === "string" ? cleanSocialText(value, TEXT_MAX).text : "";
}

/**
 * The masked text, with the dates of the original text added when the masks hid one. The dates are
 * parsed before the masks (TIP-225), so a replay of the fixture gives the same dates. An added date
 * has the day-first form that the date rules read.
 */
function datedText(text: string, post: SocialPost, region: DateRegion): string {
  const kept = textPartsOf(text, { ...region, postedAt: post.posted_at }).event_dates;
  const lost = post.event_dates.filter((date) => !kept.includes(date));
  return lost.length === 0 ? text : [text, ...lost.map((date) => `On ${date.split("-").reverse().join("/")}.`)].join("\n");
}

/** The row of one Instagram post, with the fields that the reader reads. */
function instagramRow(raw: unknown, region: DateRegion): unknown {
  const post = instagramPostOf(raw, region);
  if (post === undefined) {
    return undefined;
  }
  const caption = record(raw).caption;
  return {
    ...(post.link === null ? { id: post.post_id } : { shortcode: post.post_id }),
    ...(post.posted_at === null ? {} : { taken_at: post.posted_at }),
    caption: datedText(masked(typeof caption === "string" ? caption : record(caption).text), post, region),
    ...(post.location === null ? {} : { location: { id: post.location.id, ...(post.location.name === null ? {} : { name: post.location.name }) } }),
  };
}

/** The row of one Reddit post, with the fields that the reader reads. */
function redditRow(raw: unknown, subreddit: string, region: DateRegion): unknown {
  const post = redditPostOf(raw, subreddit, region);
  if (post === undefined) {
    return undefined;
  }
  const title = masked(record(raw).title);
  const selftext = datedText(masked(record(raw).selftext), post, region);
  return {
    id: post.post_id,
    ...(post.link === null ? {} : { subreddit }),
    ...(post.posted_at === null ? {} : { created_utc: post.posted_at }),
    title,
    selftext,
    over_18: false,
  };
}

/** The kept provider data of one answered call, or undefined when its shape is not known. */
function keptData(call: AlexandriaRequest, data: unknown, city: CityConfig): unknown {
  if (call.provider === ANYAPI_PROVIDER) {
    const output = record(record(data).output);
    const rows = Array.isArray(output.data) ? output.data : null;
    const region = dateRegionOf(city.region);
    const subreddit = String(call.options.subreddit);
    const row = (raw: unknown): unknown => (call.capability === SOCIAL_CAPABILITIES.subreddit ? redditRow(raw, subreddit, region) : instagramRow(raw, region));
    if (rows === null && output.data !== null) {
      return undefined;
    }
    const kept = rows === null ? null : rows.map(row).filter((entry) => entry !== undefined);
    return { output: { data: kept, ...(typeof output.found === "boolean" ? { found: output.found } : {}) } };
  }
  const results = record(data).results;
  if (Array.isArray(results)) {
    const { latitude, longitude } = searchArea(city.bbox);
    return {
      // Ids only (items 34 and 36): pairing by place id reads neither the name nor the coordinates.
      results: results.flatMap((raw) => {
        const place = mapsPlaceOf(raw, city.bbox);
        return typeof place === "string" || place.place_id === null ? [] : [{ ...place, name: place.place_id, latitude, longitude, review_count: null }];
      }),
    };
  }
  const trend = mapsTrendEnvelopeSchema.safeParse(data);
  return trend.success ? trend.data : undefined;
}

/** The kept response body of an exchange, or undefined when nothing safe can be kept. */
function keptBody(call: AlexandriaRequest, exchange: Exchange, city: CityConfig): unknown {
  const body = record(jsonOrText(exchange.bodyText));
  const list = record(body.data).alexandria;
  const result = record(Array.isArray(list) ? list[0] : undefined);
  const code = typeof result.code === "string" && /^[A-Za-z0-9_]{1,64}$/u.test(result.code) ? result.code : undefined;
  const answered = exchange.status !== null && exchange.status >= 200 && exchange.status <= 299;
  if (!answered || body.success !== true || result.success === false || result.error !== undefined) {
    return { success: answered && body.success === true, data: { alexandria: [{ success: false, ...(code === undefined ? {} : { code }) }] } };
  }
  const data = keptData(call, result.data, city);
  if (data === undefined) {
    return undefined;
  }
  const cost = typeof result.creditsCost === "number" ? { creditsCost: result.creditsCost } : {};
  return { success: true, data: { alexandria: [{ success: true, data, ...cost }] } };
}

/**
 * `exchange` as the fixture keeps it. `standIn` is the text that replaces the query of a Maps name
 * search. Undefined when the response cannot be kept safely.
 */
export function fixtureExchange(exchange: Exchange, call: AlexandriaRequest, city: CityConfig, standIn: string | undefined): Exchange | undefined {
  const body = keptBody(call, exchange, city);
  if (body === undefined || (isNameSearch(call) && standIn === undefined)) {
    return undefined;
  }
  const options = isNameSearch(call) ? { ...call.options, query: standIn } : call.options;
  return {
    ...exchange,
    requestBody: JSON.stringify({ alexandria: { provider: call.provider, capability: call.capability, options } }),
    bodyText: JSON.stringify(body),
  };
}

/**
 * `exchange` as the raw copy keeps it: a social call unchanged, a Maps call as its fixture. A Maps
 * response that gets no fixture keeps no body, and a name search with no known place id keeps no
 * query.
 */
export function rawExchange(exchange: Exchange, call: AlexandriaRequest, city: CityConfig, standIn: string | undefined): Exchange {
  if (call.provider !== MAPS_PROVIDER) {
    return exchange;
  }
  return fixtureExchange(exchange, call, city, standIn) ?? { ...exchange, requestBody: isNameSearch(call) ? null : exchange.requestBody, bodyText: "" };
}
