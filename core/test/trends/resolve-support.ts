/**
 * Synthetic test data for entity resolution (TIP-307). Every post, name and place id is made up.
 * Signals come from the real TIP-303 social flow in fixture mode, so `socialTextOf` holds their
 * plain text exactly as in a run. The Google Places search is a fake: no request leaves the test.
 */
import * as nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BudgetGuard, RunBudget } from "../../src/net/budget/guard.js";
import { PriceCache } from "../../src/net/cache/cache.js";
import { ClientError } from "../../src/net/clients/errors.js";
import type { ErrorCode } from "../../src/contracts/errors.js";
import {
  SOCIAL_CAPABILITIES,
  cleanSocialText,
  dateRegionOf,
  instagramLocationLink,
  instagramPostLink,
  redditPostLink,
  runSocialCall,
  textPartsOf,
  type MentionSource,
  type SocialPost,
  type SocialSignal,
  type SocialTopic,
} from "../../src/providers/firecrawl/social.js";
import { placeText, type PlaceSummary, type PlacesContext } from "../../src/providers/google-places/index.js";
import type { PlaceSearchResult } from "../../src/providers/google-places/index.js";
import { cityById, type CityConfig } from "../../src/regions/index.js";
import type { ResolveDeps, ResolveInput } from "../../src/trends/index.js";

/** The run clock: Sunday 2026-12-06, 10:00 UTC (15:30 in Goa). */
export const NOW = "2026-12-06T10:00:00.000Z";
export const NOW_MS = Date.parse(NOW);
const HOUR_MS = 3_600_000;

/** The trip window of most tests: Friday 11 to Monday 14 December 2026. */
export const WINDOW = { start: "2026-12-11", end: "2026-12-14" } as const;

/** A UTC time `hours` hours before {@link NOW}. */
export function hoursAgo(hours: number): string {
  return new Date(NOW_MS - hours * HOUR_MS).toISOString();
}

/** The city of the tests. */
export function goa(): CityConfig {
  const city = cityById("goa");
  if (city === undefined) {
    throw new Error("No Goa city.");
  }
  return city;
}

/** One synthetic post. */
export interface PostSpec {
  /** 5 to 12 lower-case letters or digits: an Instagram shortcode and a Reddit id at once. */
  readonly id: string;
  readonly text?: string;
  /** Default 2 hours before {@link NOW}. Null for a post with no time. */
  readonly posted_at?: string | null;
  readonly source?: MentionSource;
  readonly topic?: SocialTopic;
  /** An Instagram location tag. */
  readonly location?: { readonly id: string; readonly name: string };
  /** False for a post with no usable link. */
  readonly link?: boolean;
}

function postOf(spec: PostSpec): SocialPost {
  const source = spec.source ?? "instagram";
  let link = null;
  if (spec.link !== false) {
    link = source === "instagram" ? instagramPostLink(spec.id) : redditPostLink("goa", spec.id);
  }
  const location = spec.location === undefined ? null : { id: spec.location.id, name: cleanSocialText(spec.location.name, 120).text, link: instagramLocationLink(spec.location.id) };
  const postedAt = spec.posted_at === undefined ? hoursAgo(2) : spec.posted_at;
  return {
    post_id: spec.id,
    posted_at: postedAt,
    ...textPartsOf(spec.text ?? "", { ...dateRegionOf("in"), postedAt }),
    link,
    location,
  };
}

/** A context of the social flow in fixture mode that replays `rows`. */
function socialContext(rows: readonly SocialPost[]) {
  return {
    env: { TIPSTER_FIXTURE_MODE: "1" },
    now: () => new Date(NOW),
    guard: {} as BudgetGuard,
    run: {} as RunBudget,
    cache: null,
    fixtures: () => ({ status: 200, body: { success: true, data: { alexandria: [{ success: true, data: { output: { data: rows, found: true } } }] } } }),
  };
}

/**
 * Social signals for `specs`, through the real TIP-303 flow (fixture mode), in the order of
 * `specs`. Each post gets its own call, so a test can mix sources and topics freely.
 */
export async function signalsOf(specs: readonly PostSpec[]): Promise<SocialSignal[]> {
  const signals: SocialSignal[] = [];
  for (const spec of specs) {
    const post = postOf(spec);
    const result = await runSocialCall(
      { capability: SOCIAL_CAPABILITIES.hashtag, options: { hashtag: "goa", max_items: 50 }, regionId: "in", read: () => post },
      { source: spec.source ?? "instagram", topic: spec.topic ?? "place", seed: { kind: "hashtag", value: "goa", query: null } },
      socialContext([post]),
    );
    signals.push(...result.signals);
  }
  return signals;
}

/** A Google place inside the Goa box, with its name wrapped as the adapter returns it. */
export function place(id: string, name: string | null): PlaceSummary {
  return {
    place_id: id,
    name: name === null ? null : placeText(name),
    address: placeText("Synthetic Road, Goa"),
    attributions: [],
    location: { latitude: 15.5, longitude: 73.8 },
    types: ["cafe"],
    business_status: "OPERATIONAL",
    google_maps_uri: null,
    text_flagged: false,
  };
}

/** A fake answer of the name search: places, or a client error code to throw. */
export type FakeAnswer = readonly PlaceSummary[] | ErrorCode | Error;

/** A fake Google name search. `answers` maps a searched name to its answer. No answer is no place. */
export class FakePlaces {
  readonly calls: string[] = [];
  constructor(private readonly answers: Readonly<Record<string, FakeAnswer>> = {}) {}

  readonly search = (name: string): Promise<PlaceSearchResult> => {
    this.calls.push(name);
    const answer = this.answers[name] ?? [];
    if (typeof answer === "string") {
      return Promise.reject(new ClientError(answer, "google_places:text_search", { sent: false }));
    }
    if (answer instanceof Error) {
      return Promise.reject(answer);
    }
    return Promise.resolve({
      places: answer,
      dropped: { invalid: 0, closed_permanently: 0, no_location: 0, out_of_bounds: 0 },
      sku: "text_search_pro",
      fetched_at: NOW,
      budget_warnings: [],
      attribution: "Google Maps",
      attributions: [],
    });
  };
}

/** The first signal of a list. */
export function first(signals: readonly SocialSignal[]): SocialSignal {
  const [signal] = signals;
  if (signal === undefined) {
    throw new Error("No signal.");
  }
  return signal;
}

/** A Places context with no fixture mode. The fake search never uses it. */
export function placesContext(extra: Partial<PlacesContext> = {}): PlacesContext {
  return { env: {}, now: () => new Date(NOW), guard: {} as BudgetGuard, ...extra };
}

/** Dependencies with a fake search and no cache. */
export function deps(places: FakePlaces, extra: Partial<ResolveDeps> = {}): ResolveDeps {
  return { places, ctx: placesContext(), cache: null, ...extra };
}

/** A run input for Goa at {@link NOW} and {@link WINDOW}. */
export function runInput(signals: readonly SocialSignal[], extra: Partial<ResolveInput> = {}): ResolveInput {
  return { city: goa(), now: NOW, window: { ...WINDOW }, signals, seeds: [], ...extra };
}

/** A temporary data folder with a price cache, and a function that removes it. */
export async function tempCache(): Promise<{ cache: PriceCache; dataDir: string; remove: () => Promise<void> }> {
  const dataDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "tipster-resolve-"));
  return { cache: new PriceCache({ dataDir }), dataDir, remove: () => nodeFs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 }) };
}

/** Every cache file of `dataDir` as text. */
export async function cacheFiles(dataDir: string): Promise<string[]> {
  const folder = path.join(dataDir, "cache");
  const names = await nodeFs.readdir(folder);
  return Promise.all(names.map((name) => nodeFs.readFile(path.join(folder, name), "utf8")));
}
