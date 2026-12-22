import type { FailEnvelope, Item, Trip } from "../../contracts/index.js";
import { upsertItem } from "./items.js";
import { bodyOf, commit, unchanged, type OpContext, type OpSuccess } from "./result.js";

/**
 * The `keep` step of `price_search` (ADR-003 §9 rules 2 to 4 and 6, TIP-207): writes the offers
 * that the user chose as `shortlisted` items, in one change, so one `trip_undo` removes all of
 * them. A pure operation like the others in this folder: no I/O, and the store owns `version`,
 * `updated_at` and the history.
 */

/** A fetched price for the ledger: only a `party_total` offer price becomes one (rule 4). */
export interface ShortlistPrice {
  readonly source: "fetched";
  readonly amount_minor: number;
  readonly currency: string;
  /** The source label, for example "Booking.com". Tipster text. */
  readonly provider: string;
  readonly fetched_at: string;
}

/** One item to shortlist, mapped from an offer or a route link (ADR-003 §9 item mapping). */
export interface ShortlistDraft {
  readonly type: "travel" | "stay";
  readonly travel_mode?: "flight" | "train" | "bus";
  /** The sanitized offer title or the Tipster route title. Never raw provider text. */
  readonly title: string;
  readonly date: string;
  readonly time?: string;
  readonly link: string;
  readonly price?: ShortlistPrice;
}

/** What happened to one draft. */
export interface ShortlistEntry {
  readonly item_id: string;
  /** True when an equal non-cancelled item was already in the trip (rule 6). Nothing was added. */
  readonly duplicate: boolean;
}

/** The result of {@link shortlistItems}: the operation result and one entry per draft, in order. */
export type ShortlistResult = { readonly ok: true; readonly op: OpSuccess; readonly entries: ShortlistEntry[] } | FailEnvelope;

/** Most drafts in one keep step. */
export const SHORTLIST_MAX = 20;

/** The item that a draft duplicates: same type, travel mode, date and title, and not cancelled (rule 6). */
function duplicateOf(items: readonly Item[], draft: ShortlistDraft): Item | undefined {
  return items.find(
    (item) =>
      item.status !== "cancelled" &&
      item.type === draft.type &&
      item.travel_mode === draft.travel_mode &&
      item.date === draft.date &&
      item.title === draft.title,
  );
}

/**
 * Adds each draft as a `shortlisted` item, unless an equal item is already in the trip (also an
 * item added by an earlier draft of the same call). All new items go into one change with one
 * history entry (tool `price_search`). When every draft is a duplicate, nothing changes.
 *
 * The items get no payer and no split from this step. ADR-002 §3 still adds the default equal
 * split when an item gets a price, as `item_upsert` does.
 *
 * @returns The result and the item id of each draft, or the first failure (for example a trip
 *   that is full). On a failure nothing is added.
 */
export function shortlistItems(trip: Trip, drafts: readonly ShortlistDraft[], ctx: OpContext): ShortlistResult {
  let current = trip;
  const entries: ShortlistEntry[] = [];
  let added = 0;
  for (const draft of drafts) {
    const duplicate = duplicateOf(current.items, draft);
    if (duplicate !== undefined) {
      entries.push({ item_id: duplicate.id, duplicate: true });
      continue;
    }
    const result = upsertItem(current, { ...draft, status: "shortlisted" }, ctx);
    if (!result.ok) {
      return result;
    }
    current = result.trip;
    entries.push({ item_id: result.subject_id, duplicate: false });
    added += 1;
  }
  const [first] = entries;
  const subject = first?.item_id ?? trip.id;
  if (added === 0) {
    return { ok: true, op: unchanged(trip, "Nothing added: every kept offer is already in the trip.", subject), entries };
  }
  // The summary holds no title: a kept title can be provider text, and the history and the
  // tool output show the summary (M2-CEO-13). The item ids are in the keep result.
  const summary = added === 1 ? "Shortlisted 1 offer." : `Shortlisted ${String(added)} offers.`;
  const op = commit(trip, bodyOf(current), "price_search", summary, ctx.now(), subject);
  // `current` passed the trip schema in each upsert, so the commit check passes too.
  return { ok: true, op: op as OpSuccess, entries };
}
