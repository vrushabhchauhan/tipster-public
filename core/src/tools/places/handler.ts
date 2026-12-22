// The `place_lookup` handler (TIP-402, plan §4.3 and §4.6 reservations flow).
//
// - With `google_place_id`: one Place Details call with the phone mask (Enterprise). No search.
// - Without it: one Text Search inside the city box (Pro), then the TIP-307 name match rule
//   (`nameMatch` through `bestTarget`) picks the place: the best score, then Google's order. One
//   pick gets one Place Details call. No pick gets no details call: the result lists up to 5
//   candidates and `match: "none"`, so the skill can ask the user.
// - Phones come only from Google's `nationalPhoneNumber` and `internationalPhoneNumber` (plan §9
//   T8). Nothing reads a phone from a name, an address or any other text.
// - Nothing from Google is cached or logged (plan §4.7). The adapter writes only the usage record
//   of the budget guard, which holds no content. Each call fetches fresh.
// - Plan ids come from the server `PlanRegistry`, and spending from the server `BudgetGuard`, that
//   `price_search` also uses (M2-CEO-13, M4-CEO-1 item 14). The guard enforces the per-plan caps
//   (8 phone lookups, 13 searches) and the monthly caps. A name lookup on a plan with no phone
//   lookup left stops before the search (M4-CEO-1 item 21). A running lookup holds one phone
//   lookup of its plan, so parallel lookups cannot all pass this check (M5-CEO-3 item 3).
//   Only a live call checks it: a closed gate or a missing key keeps its own error (TIP-226 RT-9).
// - A Place Details answer for another place id is `SCHEMA_DRIFT` (M4-CEO-1 item 18).
// - A call stops after 90 seconds or at the MCP cancel signal: no retry starts after it, and the
//   result is `TIMEOUT` (M4-CEO-1 item 19).
//
// The tool writes nothing to the ledger and books nothing. Errors hold source ids, codes and
// fixed text only (SEC-2). Nothing throws out of {@link runPlaceLookup}.
import { ContractError, envelopeError, fail, isContractError, ok, type Envelope, type ErrorCode, type FailEnvelope } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { describeIssue } from "../../ledger/ops/result.js";
import type { BudgetGuard } from "../../net/budget/guard.js";
import { ClientError, isClientError } from "../../net/clients/errors.js";
import { googlePlacesConfigured } from "../../net/clients/google-places.js";
import { isFixtureMode, isLiveAllowed } from "../../net/live-gate.js";
import {
  GOOGLE_MAPS_ATTRIBUTION,
  PLACES_SKUS,
  details,
  search,
  type OpeningHours,
  type PlaceSummary,
  type PlacesContext,
  type PlacesReplay,
} from "../../providers/google-places/index.js";
import { cityById } from "../../regions/index.js";
import { sanitizeText } from "../../text/sanitize.js";
import { bestTarget, matchTokens, targetOf } from "../../trends/resolve.js";
import { UNEXPECTED_ERROR } from "../ledger/envelope.js";
import { PLAN_TEXT } from "../prices/handler.js";
import type { PlanRegistry } from "../prices/plans.js";
import { PLACE_RULES, placeLookupInputSchema } from "./schemas.js";

/** The `source` of an error of this tool that no Google call gave. */
export const PLACE_LOOKUP_SOURCE = "place_lookup";

/** Most characters of the cleaned name (the TIP-305 `search` limit). */
export const PLACE_NAME_MAX = 120;

/** Most candidates of a result with no match. */
export const CANDIDATES_MAX = 5;

/** The time limit of one `place_lookup` call: 90 seconds, as `price_search` (M4-CEO-1 item 19). */
export const PLACE_LOOKUP_TIMEOUT_MS = 90_000;

/** An E.164 phone number: "+", a country code that does not start with 0, 7 to 15 digits in all. */
export const E164_PATTERN = /^\+[1-9]\d{6,14}$/;

/** The source id of each Google call, as the TIP-202 client names it. */
export const PLACES_SOURCES = {
  search: "google_places:text_search",
  details: "google_places:place_details",
} as const;

/**
 * The setup step of a missing Google key. The `health` tool reports `keys_present.google_places`.
 * The key goes in the plugin settings, never in the chat (SEC-2).
 */
export const GOOGLE_KEY_SETUP =
  "Add your Google Places API key in the Tipster plugin settings (Google Places API key), then restart Claude Code. The health tool shows whether the key is set. Never paste a key into the chat.";

/** The fixed text of each error code. It holds no Google text and no input (SEC-2). */
export const PLACE_ERROR_TEXT: Readonly<Record<ErrorCode, string>> = Object.freeze({
  AUTH_MISSING: `No Google Places API key is set. ${GOOGLE_KEY_SETUP}`,
  AUTH_FAILED: "Google did not accept the API key. Check the Google Places API key in the Tipster plugin settings.",
  BUDGET_EXCEEDED:
    "A budget limit stopped this call: each plan allows at most 8 phone lookups and 13 searches, and Google's free monthly limit applies. Nothing more was spent.",
  RATE_LIMITED: "Google asked for fewer requests. Try again later.",
  UPSTREAM_ERROR: "Google failed or could not be reached.",
  TIMEOUT: "Google did not answer in time.",
  STORAGE_ERROR: "A local file could not be read or written.",
  NOT_FOUND: "Google has no place with this id.",
  INVALID_INPUT: "Google did not accept the lookup input.",
  SCHEMA_DRIFT: "Google answered in an unexpected form. Its data was not used.",
  LIVE_CALL_BLOCKED: "Live calls are off, so Google was not called. The Live prices setting turns them on.",
  ILLEGAL_TRANSITION: "The lookup could not be completed.",
  LEDGER_CORRUPT: "The lookup could not be completed.",
});

/** What the handler reads besides its input. Tests inject each part. */
export interface PlaceDeps {
  readonly env: Env;
  readonly now: () => Date;
  /** The budget guard of the server process (ADR-003 §5). Called only when a Google call runs. */
  readonly guard: () => BudgetGuard;
  /** The plan ids that this server issued, shared with `price_search` (M2-CEO-13). */
  readonly plans: PlanRegistry;
  /** Fixture mode replays these responses (ADR-003 §2). Without them, fixture mode blocks every call. */
  readonly fixtures?: PlacesReplay;
  /** HTTP timing values. Tests replace them. */
  readonly http?: PlacesContext["http"];
  /** The time limit of one call, in milliseconds. */
  readonly timeoutMs: number;
}

/** The place that a lookup found. Text fields are sanitized and wrapped as untrusted. */
export interface PlaceView {
  readonly place_id: string;
  readonly name: string | null;
  /**
   * The address of the picked Text Search row, from the same call and not cached (M4-CEO-1 item
   * 22). Null with `google_place_id`, because the phone mask has no address.
   */
  readonly address: string | null;
  /** Google's international number in E.164 form, or null. */
  readonly phone_e164: string | null;
  /** Google's national number, cleaned, or null. */
  readonly phone_national: string | null;
  readonly opening_hours: OpeningHours | null;
  readonly google_maps_uri: string | null;
  /** True when a Google text of this place looks like an instruction or held a URL. */
  readonly text_flagged: boolean;
}

/** One candidate of a lookup with no match. Text fields are sanitized and wrapped as untrusted. */
export interface CandidateView {
  readonly place_id: string;
  readonly name: string | null;
  readonly address: string | null;
  readonly google_maps_uri: string | null;
  /** True when a Google text of this place looks like an instruction or held a URL (M4-CEO-1 item 17). */
  readonly text_flagged: boolean;
}

/** The data of a `place_lookup` result. */
export interface PlaceLookupData {
  readonly plan_id: string;
  readonly city: string;
  /** `place_id`: the given id. `name`: the name match rule picked the place. `none`: no place matched. */
  readonly match: "place_id" | "name" | "none";
  /** The Jaccard index of the name match, or null. */
  readonly match_score: number | null;
  readonly place: PlaceView | null;
  /** Up to {@link CANDIDATES_MAX} places, only when `match` is `none`. */
  readonly candidates: CandidateView[];
  /** Output that shows this result must show this text, the `attributions` and the `google_maps_uri`. */
  readonly attribution: typeof GOOGLE_MAPS_ATTRIBUTION;
  /** The data providers that Google names, each wrapped as untrusted (M3-CEO-2 rule 3). */
  readonly attributions: string[];
  /** Budget guard warnings, for example `GOOGLE_MONTHLY_WARN`. */
  readonly budget_warnings: string[];
  /** Google calls that this lookup billed, per SKU. Fixture mode bills none. */
  readonly google_calls: Record<(typeof PLACES_SKUS)[keyof typeof PLACES_SKUS], number>;
}

/**
 * The international number in E.164 form: every character but a leading "+" and the digits is
 * removed. Null when the result does not match {@link E164_PATTERN}.
 */
export function e164Of(international: string | null): string | null {
  if (international === null) {
    return null;
  }
  const kept = (international.startsWith("+") ? "+" : "") + international.replace(/[^0-9]/g, "");
  return E164_PATTERN.test(kept) ? kept : null;
}

/** The national number with its white space collapsed, or null. */
export function nationalOf(national: string | null): string | null {
  return national === null ? null : national.replace(/\s+/g, " ");
}

function inputError(message: string, now: Date): FailEnvelope {
  return fail(envelopeError("INVALID_INPUT", message, { source: PLACE_LOOKUP_SOURCE }), { now, sources_failed: [PLACE_LOOKUP_SOURCE] });
}

/** What a lookup has done so far: the sources that answered and the guard warnings. */
interface Progress {
  readonly sourcesOk: string[];
  readonly warnings: Set<string>;
  /** Frees the phone lookup that a name lookup holds. {@link runPlaceLookup} calls it at the end. */
  release?: () => void;
}

/**
 * The phone lookups that running lookups hold, per server guard and plan id (M5-CEO-3 item 3).
 * The guard counts a Details call only when it reserves it, after the search.
 */
const phoneHolds = new WeakMap<BudgetGuard, Map<string, number>>();

/**
 * Holds one phone lookup of `planId`, or refuses with `BUDGET_EXCEEDED` when the plan has none
 * left (M4-CEO-1 item 21). The check and the hold have no `await` between them. While a Details
 * call runs, the guard and the hold both count it, so the check can refuse early. That refusal
 * spends nothing (M5-CEO-3 item 3). A place-id lookup has no search to save: it checks only when
 * other lookups hold, so that it does not take their phone lookup (TIP-226 RT226-1). Otherwise the
 * guard refuses it and logs the refusal.
 *
 * @returns the function that frees the hold.
 */
function holdPhoneLookup(guard: BudgetGuard, planId: string, byName: boolean): () => void {
  const holds = phoneHolds.get(guard) ?? new Map<string, number>();
  phoneHolds.set(guard, holds);
  const held = holds.get(planId) ?? 0;
  if ((byName || held > 0) && guard.googlePlanCalls(planId).details_phone + held >= guard.limits.googlePerPlan.details_phone) {
    throw new ClientError("BUDGET_EXCEEDED", PLACES_SOURCES.details, { sent: false });
  }
  holds.set(planId, held + 1);
  return () => {
    const left = Number(holds.get(planId)) - 1;
    if (left > 0) {
      holds.set(planId, left);
    } else {
      holds.delete(planId);
    }
  };
}

/** The failure envelope of a thrown value. A `ContractError` keeps its code and source (SEC-2). */
function thrownEnvelope(error: unknown, now: Date, progress: Progress): FailEnvelope {
  const known = isContractError(error) ? error : new ContractError("INVALID_INPUT", UNEXPECTED_ERROR);
  const source = isClientError(error) ? error.source : PLACE_LOOKUP_SOURCE;
  const message = known === error ? PLACE_ERROR_TEXT[known.code] : known.message;
  return fail(envelopeError(known.code, message, { source, retryable: known.retryable }), {
    now,
    sources_ok: progress.sourcesOk,
    sources_failed: [source],
    warnings: [...progress.warnings],
  });
}

function candidateOf(place: PlaceSummary): CandidateView {
  return { place_id: place.place_id, name: place.name, address: place.address, google_maps_uri: place.google_maps_uri, text_flagged: place.text_flagged };
}

/** The abort signal and the time left of one call. */
interface CallLimit {
  readonly signal: AbortSignal;
  readonly timeLeftMs: () => number;
}

/** `place_lookup` (TIP-402). Throws only what the adapter or the guard throws. */
async function lookup(raw: unknown, deps: PlaceDeps, progress: Progress, limit: CallLimit): Promise<Envelope<PlaceLookupData>> {
  const now = deps.now();
  const checked = placeLookupInputSchema.safeParse(raw);
  if (!checked.success) {
    return inputError(describeIssue(checked.error), now);
  }
  const input = checked.data;
  const name = sanitizeText(input.name, PLACE_NAME_MAX);
  if (name.flags.empty_after_clean || name.flags.truncated) {
    return inputError(PLACE_RULES.name, now);
  }
  const city = cityById(input.city);
  if (city === undefined) {
    return inputError(PLACE_RULES.city, now);
  }
  // The server owns plan ids (M2-CEO-13 item 2).
  if (input.plan_id !== undefined && !deps.plans.isLive(input.plan_id, now)) {
    return inputError(PLAN_TEXT, now);
  }
  const planId = input.plan_id ?? deps.plans.issue(now);
  const guard = deps.guard();
  const ctx: PlacesContext = { env: deps.env, now: deps.now, guard, planId, fixtures: deps.fixtures, http: deps.http, ...limit };
  const billed = !isFixtureMode(deps.env);
  const calls = { text_search_pro: 0, place_details_enterprise: 0 };
  const answered = (source: string, warnings: readonly string[], sku: keyof typeof calls): void => {
    progress.sourcesOk.push(source);
    warnings.forEach((code) => progress.warnings.add(code));
    calls[sku] += billed ? 1 : 0;
  };
  let placeId = input.google_place_id;
  let score: number | null = null;
  let address: string | null = null;
  // A search whose pick can get no Place Details call is not worth its cost (M4-CEO-1 item 21).
  // Only a live call checks it, so a closed gate or a missing key keeps its own error from the
  // adapter (TIP-226 RT-9). Fixture mode is never live.
  if (isLiveAllowed(deps.env) && googlePlacesConfigured(deps.env)) {
    progress.release = holdPhoneLookup(guard, planId, placeId === undefined);
  }
  if (placeId === undefined) {
    const found = await search(name.text, city, ctx);
    answered(PLACES_SOURCES.search, found.budget_warnings, PLACES_SKUS.text_search);
    const best = bestTarget(matchTokens(name.text), found.places.map(targetOf));
    if (best === null) {
      const data: PlaceLookupData = {
        plan_id: planId,
        city: city.id,
        match: "none",
        match_score: null,
        place: null,
        candidates: found.places.slice(0, CANDIDATES_MAX).map(candidateOf),
        attribution: GOOGLE_MAPS_ATTRIBUTION,
        attributions: [...found.attributions],
        budget_warnings: [...progress.warnings],
        google_calls: calls,
      };
      return ok(data, { now: deps.now(), sources_ok: progress.sourcesOk, warnings: [...progress.warnings] });
    }
    placeId = best.id;
    score = best.score;
    // Search rows have unique place ids, so the map holds the picked row.
    address = new Map(found.places.map((entry) => [entry.place_id, entry.address])).get(best.id) ?? null;
  }
  const place = await details(placeId, "phone", ctx, { region: city.region });
  if (place.place_id !== placeId) {
    // Google answered for another place: show no phone of it (M4-CEO-1 item 18).
    place.budget_warnings.forEach((code) => progress.warnings.add(code));
    throw new ClientError("SCHEMA_DRIFT", PLACES_SOURCES.details, { sent: true });
  }
  answered(PLACES_SOURCES.details, place.budget_warnings, PLACES_SKUS.details_phone);
  const data: PlaceLookupData = {
    plan_id: planId,
    city: city.id,
    match: input.google_place_id === undefined ? "name" : "place_id",
    match_score: score,
    place: {
      place_id: place.place_id,
      name: place.name,
      address,
      phone_e164: e164Of(place.international_phone),
      phone_national: nationalOf(place.national_phone),
      opening_hours: place.opening_hours,
      google_maps_uri: place.google_maps_uri,
      text_flagged: place.text_flagged,
    },
    candidates: [],
    attribution: GOOGLE_MAPS_ATTRIBUTION,
    attributions: [...place.attributions],
    budget_warnings: [...progress.warnings],
    google_calls: calls,
  };
  return ok(data, { now: deps.now(), sources_ok: progress.sourcesOk, warnings: [...progress.warnings] });
}

/**
 * Runs `place_lookup`. Any throw becomes a failure envelope, never a raw error (M1-CEO-12): an
 * adapter or guard error keeps its code, source and retryable flag with fixed text, and anything
 * else is `INVALID_INPUT` with fixed text.
 */
export async function runPlaceLookup(raw: unknown, deps: PlaceDeps, cancel?: AbortSignal): Promise<Envelope<PlaceLookupData>> {
  const progress: Progress = { sourcesOk: [], warnings: new Set() };
  const end = performance.now() + deps.timeoutMs;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, deps.timeoutMs);
  const limit: CallLimit = {
    signal: cancel === undefined ? controller.signal : AbortSignal.any([controller.signal, cancel]),
    timeLeftMs: () => Math.max(0, end - performance.now()),
  };
  try {
    return await lookup(raw, deps, progress, limit);
  } catch (error: unknown) {
    return thrownEnvelope(error, deps.now(), progress);
  } finally {
    clearTimeout(timer);
    progress.release?.();
  }
}
