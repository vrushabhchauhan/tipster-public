// The keep step of `trend_scout` (TIP-230, plan §4.3 "trends and events as `idea`", M2-CEO-13).
//
// With `trip_id`, `plan_id` and `keep`, no search runs, no provider is called and no cache is read.
// Each kept id must be a place or an event that this server showed under that plan in the last 2
// hours. The server stores what it showed in memory (`TrendShown`), as `price_search` stores its
// shown ids: a caller cannot name an id that no search showed, and what is written is what the
// search showed, not text from the call.
//
// A kept place or event becomes an `idea` item of type `activity` (CEO ruling 1). The title is the
// sanitized name from the posts, never a Google name (L1-5). The first evidence link is the item
// link (CEO ruling 2). An item has no price. All new items go into one change, so one `trip_undo`
// removes all of them.
//
// The tool never books or pays (SEC-1). The summary of the change holds no title, because a title
// is provider text (M2-CEO-13). The titles of the result are wrapped as untrusted.
import { ContractError, envelopeError, fail, type Envelope, type FailEnvelope, type Item, type RandomIndex, type Trip, type TripId } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { upsertItem } from "../../ledger/ops/items.js";
import { bodyOf, commit, pick, type OpSuccess } from "../../ledger/ops/result.js";
import { openTripStore, type TripStoreOptions } from "../../ledger/store/index.js";
import { sanitizeTitle, wrapUntrusted } from "../../text/sanitize.js";
import type { ScoredTrend } from "../../trends/contracts.js";
import { errorFrom, LEDGER_SOURCE, success } from "../ledger/envelope.js";
import { SHOWN_MAX, type PlanRegistry } from "../prices/plans.js";

/** The `source` of the wrapped titles and of the errors of the keep step. */
const KEEP_SOURCE = "trend_scout";

/** The note that tells the user how to revert a keep. */
export const UNDO_NOTE = "Say 'undo' to revert.";

/** The note of a kept id that was already in the trip. */
export const DUPLICATE_NOTE = "Already in the trip, so nothing was added.";

/**
 * The message of a kept id that this server did not show under the plan, or that it cannot keep.
 * It holds no input value (SEC-2).
 */
export const NOT_SHOWN_TEXT =
  "A kept id was not shown under this plan_id in the last 2 hours, or it cannot be kept. Nothing was written. Search again, then keep.";

/** One shown place or event, as the keep step needs it. */
export interface KeepCandidate {
  readonly id: string;
  readonly kind: "place" | "event";
  /** The sanitized name from the posts. Never a Google name (L1-5). */
  readonly title: string;
  /** The Google place id of a place. Null for an event. */
  readonly google_place_id: string | null;
  /** The first evidence link: the proof that the user saw. */
  readonly link: string;
  /** The event dates inside the search window. Empty for a place. */
  readonly dates: readonly string[];
}

/**
 * The keep candidate of a scored place or event, or undefined when its name cannot be a title: an
 * empty name or a name that looks like an instruction is never written (TIP-215, T1).
 */
export function candidateOf(entry: ScoredTrend): KeepCandidate | undefined {
  const { title, used_fallback: unusable } = sanitizeTitle(entry.name, "");
  if (unusable) {
    return undefined;
  }
  return {
    id: entry.id,
    kind: entry.kind,
    title,
    google_place_id: entry.google_place_id,
    // A scored place or event has at least 1 evidence link.
    link: pick(entry.evidence, 0).url,
    dates: entry.event_dates,
  };
}

/**
 * What this server showed under each plan, in memory (M2-CEO-13 item 3). A plan lives as long as
 * its plan id in the registry: 2 hours. Past {@link SHOWN_MAX} entries of one plan, the entry that
 * was shown first goes first.
 */
export class TrendShown {
  private readonly byPlan = new Map<string, Map<string, KeepCandidate>>();

  constructor(private readonly plans: PlanRegistry) {}

  /** Records what a search showed under the plan `planId`. */
  show(planId: string, shown: readonly ScoredTrend[], now: Date): void {
    for (const id of this.byPlan.keys()) {
      if (!this.plans.isLive(id, now)) {
        this.byPlan.delete(id);
      }
    }
    const plan = this.byPlan.get(planId) ?? new Map<string, KeepCandidate>();
    for (const entry of shown) {
      const candidate = candidateOf(entry);
      plan.delete(entry.id);
      if (candidate !== undefined) {
        plan.set(entry.id, candidate);
      }
    }
    // A Map keeps the order of its keys, so the first key was shown first.
    for (const oldest of plan.keys()) {
      if (plan.size <= SHOWN_MAX) {
        break;
      }
      plan.delete(oldest);
    }
    this.byPlan.set(planId, plan);
  }

  /** The candidate that a search showed under the plan, or undefined. The caller checked that the plan is live. */
  get(planId: string, id: string): KeepCandidate | undefined {
    return this.byPlan.get(planId)?.get(id);
  }
}

const registries = new WeakMap<PlanRegistry, TrendShown>();

/** The shown store of a plan registry: one per server, because the server has one registry. */
export function shownFor(plans: PlanRegistry): TrendShown {
  let shown = registries.get(plans);
  if (shown === undefined) {
    shown = new TrendShown(plans);
    registries.set(plans, shown);
  }
  return shown;
}

/** One kept result in the output. `title` is wrapped as untrusted. */
export interface KeptTrendView {
  readonly result_id: string;
  readonly item_id: string;
  readonly title: string;
  /** True when an equal item was already in the trip, so nothing was added. */
  readonly duplicate: boolean;
  readonly note: string | null;
}

/** The data of a keep result. */
export interface TrendKeepData {
  readonly plan_id: string;
  readonly kept: KeptTrendView[];
  readonly saved_item_ids: string[];
  readonly change: { readonly trip_id: string; readonly version: number; readonly summary: string; readonly changed: boolean };
  /** "Say 'undo' to revert." Null when nothing changed. */
  readonly undo: string | null;
}

/** What the keep step reads besides its input. */
export interface KeepDeps {
  readonly env: Env;
  readonly now: () => Date;
  readonly random: RandomIndex;
  readonly store: Omit<TripStoreOptions, "dataDir" | "now">;
  readonly shown: TrendShown;
}

/** The first date that is inside the trip. A trip with no dates has no limit. */
function dateInTrip(dates: readonly string[], trip: Trip): string | undefined {
  return dates.find((date) => (trip.start === undefined || date >= trip.start) && (trip.end === undefined || date <= trip.end));
}

/**
 * The item that the trip already holds for this draft (round 2, review R1). A place is the same
 * place when the Google place id is equal, whatever its post name is: the name from the posts
 * changes from run to run. An event has no place id, so it is the same event when the sanitized
 * title and the date are equal. A cancelled item and an item of another type never count.
 */
function duplicateOf(items: readonly Item[], draft: { title: string; date: string | undefined; google_place_id: string | undefined }): Item | undefined {
  return items.find(
    (item) =>
      item.status !== "cancelled" &&
      item.type === "activity" &&
      (draft.google_place_id === undefined ? item.google_place_id === undefined && item.title === draft.title && item.date === draft.date : item.google_place_id === draft.google_place_id),
  );
}

/** One entry per kept candidate, in order. */
interface Entry {
  readonly item_id: string;
  readonly duplicate: boolean;
}

/**
 * Adds each candidate as an `idea` item of type `activity`, unless an equal item is already in the
 * trip (also an item that an earlier candidate of the same call added). All new items go into one
 * change with one history entry. When every candidate is a duplicate, nothing changes.
 *
 * @returns The operation and one entry per candidate, or the first failure (for example a full
 *   trip). On a failure nothing is added.
 */
export function addIdeas(
  trip: Trip,
  candidates: readonly KeepCandidate[],
  ctx: { now: () => Date; random: RandomIndex },
): { op: OpSuccess; entries: Entry[] } | FailEnvelope {
  let current = trip;
  const entries: Entry[] = [];
  let added = 0;
  for (const candidate of candidates) {
    const date = dateInTrip(candidate.dates, current);
    const place = candidate.google_place_id ?? undefined;
    const duplicate = duplicateOf(current.items, { title: candidate.title, date, google_place_id: place });
    if (duplicate !== undefined) {
      entries.push({ item_id: duplicate.id, duplicate: true });
      continue;
    }
    const result = upsertItem(
      current,
      {
        type: "activity",
        status: "idea",
        title: candidate.title,
        link: candidate.link,
        ...(date === undefined ? {} : { date }),
        ...(place === undefined ? {} : { google_place_id: place }),
      },
      ctx,
    );
    if (!result.ok) {
      return result;
    }
    current = result.trip;
    entries.push({ item_id: result.subject_id, duplicate: false });
    added += 1;
  }
  const subject = pick(entries, 0).item_id;
  if (added === 0) {
    return {
      op: { ok: true, changed: false, trip, entry: null, summary: "Nothing added: every kept place and event is already in the trip.", subject_id: subject },
      entries,
    };
  }
  // The summary holds no title: a title is provider text (M2-CEO-13). The item ids are in the result.
  const summary = added === 1 ? "Added 1 idea from trends." : `Added ${String(added)} ideas from trends.`;
  // `current` passed the trip schema in each upsert, so the commit check passes too.
  return { op: commit(trip, bodyOf(current), "item_upsert", summary, ctx.now(), subject) as OpSuccess, entries };
}

/** A failure of the ledger operation, thrown inside the store update so that nothing is saved. */
class KeepFailure extends ContractError {
  constructor(readonly envelope: FailEnvelope) {
    // A `ContractError` passes through the store unchanged, as in `price_search`.
    super("INVALID_INPUT", "The keep step failed.");
  }
}

/**
 * The keep step: every id must be a place or event that this server showed under `planId`. One bad
 * id writes nothing. The caller checked that the plan is live.
 */
export async function keepTrends(
  deps: KeepDeps,
  tripId: TripId,
  planId: string,
  ids: readonly string[],
): Promise<Envelope<TrendKeepData>> {
  const candidates: KeepCandidate[] = [];
  for (const id of ids) {
    const candidate = deps.shown.get(planId, id);
    if (candidate === undefined) {
      return fail(envelopeError("NOT_FOUND", NOT_SHOWN_TEXT, { source: KEEP_SOURCE }), { now: deps.now(), sources_failed: [KEEP_SOURCE] });
    }
    candidates.push(candidate);
  }
  let entries: Entry[] = [];
  let summary = "";
  try {
    const save = await openTripStore(deps.env, { ...deps.store, now: deps.now }).update(tripId, (current) => {
      const result = addIdeas(current, candidates, deps);
      if (!("op" in result)) {
        throw new KeepFailure(result);
      }
      entries = result.entries;
      summary = result.op.summary;
      return result.op;
    });
    const kept = candidates.map((candidate, index) => {
      const entry = pick(entries, index);
      return {
        result_id: candidate.id,
        item_id: entry.item_id,
        title: wrapUntrusted(candidate.title, KEEP_SOURCE),
        duplicate: entry.duplicate,
        note: entry.duplicate ? DUPLICATE_NOTE : null,
      };
    });
    const data: TrendKeepData = {
      plan_id: planId,
      kept,
      saved_item_ids: [...new Set(entries.map((entry) => entry.item_id))],
      change: { trip_id: save.trip.id, version: save.trip.version, summary, changed: save.changed },
      undo: save.changed ? UNDO_NOTE : null,
    };
    return success(data, save.restoredFrom, deps.now());
  } catch (error: unknown) {
    if (error instanceof KeepFailure) {
      return error.envelope;
    }
    return fail(errorFrom(error), { now: deps.now(), sources_failed: [LEDGER_SOURCE] });
  }
}
