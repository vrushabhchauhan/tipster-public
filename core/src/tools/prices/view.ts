// The `price_search` output shapes (ADR-003 §8 and §9, TIP-207): offers with their provider
// text wrapped as untrusted, plain notes for the warnings that matter to the user, route links,
// and the result of a keep step. Only Tipster text and sanitized, wrapped provider text go out.
import type { Freshness, Offer, OfferPrice, Url } from "../../contracts/index.js";
import type { ShortlistDraft, ShortlistEntry } from "../../ledger/ops/index.js";
import type { SourceWarning } from "../../prices/source.js";
import type { RouteLink, RouteMode } from "../../regions/index.js";
import { wrapUntrusted } from "../../text/sanitize.js";

/**
 * A warning of a `price_search` result: a source warning, or:
 * - `NO_ROUTE_LINKS`: no link source of the region serves this train or bus route (M2-CEO-13 item 10).
 * - `KEEP_UNAVAILABLE`: a shown offer could not be saved to the price cache, so a keep of it
 *   finds nothing (M2-CEO-18).
 * - `COST_ABOVE_ESTIMATE`: a paid Firecrawl call cost more credits than Tipster held for it (M2-CEO-21).
 * - `ALL_STALE`: every offer of a source was too old to show. No fallback ran, because the
 *   provider answered (M2-CEO-18).
 */
export type PriceWarning = SourceWarning | "NO_ROUTE_LINKS" | "KEEP_UNAVAILABLE" | "ALL_STALE" | "COST_ABOVE_ESTIMATE";

/**
 * A short, plain note for each warning code, for the skill to show (TIP-207). Codes stay in
 * `warnings`. Every code has a note, so a new code fails the type check until it gets one.
 */
export const WARNING_NOTES: Readonly<Record<PriceWarning, string>> = Object.freeze({
  TAX_EXCLUDED: "Taxes and fees are not included in this price.",
  COST_MAY_BE_INCOMPLETE: "A source ran out of time during a paid call. The cost shown can be lower than the final cost.",
  TAX_UNVERIFIED: "Taxes are taken to be included. The site did not confirm it.",
  PRICE_FROM: "Starting price. The final fare can be higher.",
  PRICE_BASIS_UNKNOWN: "It is not known if this price covers the whole group and the whole stay. Keeping it saves no price.",
  PRICE_COVERS_ROUND_TRIP: "This price covers the outbound and the return flight together.",
  CABIN_MISMATCH: "The cabin class is not the one asked for.",
  CABIN_UNVERIFIED: "The site did not confirm the cabin class.",
  SPONSORED: "Sponsored listing.",
  PARTIAL_COVERAGE: "The site showed only part of its results.",
  NAME_MISMATCH: "The airline name on the site does not match the airline code.",
  PROVIDER_TIME_INVALID: "The site gave no usable time for this price. Check the price again before booking.",
  STAY_TYPE_UNVERIFIED: "The site did not confirm the property type.",
  LINK_NO_DATES: "The link opens without your dates and guests. Enter them on the site.",
  CURRENCY_ASSUMED: "The site did not state the currency. The price is taken to be in the currency asked for.",
  RETURNS_NOT_SEARCHED: "Return flights were not searched. Search again with outbound_offer_id to see returns.",
  NO_RESULTS: "The site found nothing for this search.",
  LINK_WITHHELD: "Some results were left out because their link was not safe to show.",
  NO_ROUTE_LINKS: "No link source covers this route and mode. Search on the operator's own site.",
  KEEP_UNAVAILABLE: "Some offers could not be stored for a keep. To keep one of them, search again first.",
  ALL_STALE: "All prices from one source were too old to show. Search again with refresh to get new prices.",
  COST_ABOVE_ESTIMATE: "A paid search cost more credits than Tipster planned for it. The credits used show the real cost.",
});

/** The note of a route link in place of a price (S1-1, ADR-003 §9 rule 7). */
export const ROUTE_PRICE_NOTE = "No price. Log the real price after you book.";

/** One warning code with its note. */
export interface WarningView {
  readonly code: PriceWarning;
  readonly note: string;
}

/** The warnings of a list of codes, with their notes. */
export function warningViews(codes: readonly PriceWarning[]): WarningView[] {
  return codes.map((code) => ({ code, note: WARNING_NOTES[code] }));
}

/**
 * One offer in the output. `title` holds provider text, so it is wrapped:
 * `<untrusted source="…">…</untrusted>` (ADR-003 §8 rule 3). `freshness` is computed when the
 * response is built (ADR-003 §4). `keep_saves_price` says whether a keep writes the price
 * (only a `party_total` price, ADR-003 §9 rule 4).
 */
export type OfferView = Omit<Offer, "title" | "freshness"> & {
  readonly title: string;
  readonly freshness: Freshness;
  readonly notes: readonly string[];
  readonly keep_saves_price: boolean;
};

/** The output form of an offer at the response time. */
export function offerView(offer: Offer, freshness: Freshness): OfferView {
  return {
    ...offer,
    title: wrapUntrusted(offer.title, `${offer.source.backend}:${offer.source.provider}`),
    freshness,
    notes: offer.warnings.map((code) => WARNING_NOTES[code]),
    keep_saves_price: offer.price.basis === "party_total",
  };
}

/** One train or bus link in the output, with the id that `keep` takes. All text is Tipster or region text. */
export interface RouteLinkView {
  readonly offer_id: string;
  readonly kind: RouteMode;
  /** Tipster text, for example "Pune → Nagpur train". */
  readonly title: string;
  readonly provider: string;
  readonly label: string;
  readonly url: Url;
  readonly link_kind: "search";
  readonly enter_on_site: RouteLink["enter_on_site"];
  /** City ids and the travel date. */
  readonly from: string;
  readonly to: string;
  readonly date: string;
  readonly price: null;
  readonly price_note: string;
}

/** What a keep step did for one offer or link. */
export interface KeptView {
  readonly offer_id: string;
  readonly item_id: string;
  /** True when an equal item was already in the trip, so nothing was added (rule 6). */
  readonly duplicate: boolean;
  /** True when the item got the fetched price (a `party_total` price, rule 4). */
  readonly price_saved: boolean;
  /** The amount that the search showed, with its basis. Null for a train or bus link. */
  readonly shown_price: Pick<OfferPrice, "amount_minor" | "currency" | "basis"> | null;
  readonly note: string | null;
}

/** The note of a kept offer whose price was not saved. */
export const PRICE_NOT_SAVED_NOTE =
  "Saved without a price: the shown amount may not cover the whole group or stay. Log the real price after booking.";

/** The note of a kept offer or link that was already in the trip (rule 6). */
export const DUPLICATE_NOTE = "Already in the trip, so nothing was added. Its price was not updated.";

/** Text flags that mean the provider title was replaced by a structured fallback title. */
const FALLBACK_FLAGS: ReadonlySet<string> = new Set(["INSTRUCTION_LIKE", "URL", "EMPTY"]);

/** Most characters of an item title (Text120). */
const ITEM_TITLE_MAX = 120;

/**
 * The item title of a kept offer: the sanitized title. When the provider title was replaced by a
 * fallback (for example "Hotel in <city>"), the title also names the provider label and the
 * shown price, so two different offers do not become one duplicate item (M2-CEO-13 item 5).
 */
export function itemTitle(offer: Offer): string {
  if (!offer.text_flags.some((flag) => FALLBACK_FLAGS.has(flag))) {
    return offer.title;
  }
  const major = (offer.price.amount_minor / 100).toFixed(offer.price.amount_minor % 100 === 0 ? 0 : 2);
  const suffix = ` · ${offer.source.label} · ${offer.price.currency} ${major}`;
  return `${offer.title.slice(0, Math.max(0, ITEM_TITLE_MAX - suffix.length)).trimEnd()}${suffix}`;
}

/** The item that a kept offer becomes (ADR-003 §9 item mapping). The title is the sanitized title, not the wrapped one. */
export function offerDraft(offer: Offer): ShortlistDraft {
  const price =
    offer.price.basis === "party_total"
      ? {
          price: {
            source: "fetched" as const,
            amount_minor: offer.price.amount_minor,
            currency: offer.price.currency,
            provider: offer.source.label,
            fetched_at: offer.fetched_at,
          },
        }
      : {};
  if (offer.kind === "flight") {
    const [date, time] = offer.details.depart_local.split("T") as [string, string];
    return { type: "travel", travel_mode: "flight", title: itemTitle(offer), date, time, link: offer.link, ...price };
  }
  return { type: "stay", title: itemTitle(offer), date: offer.details.check_in, link: offer.link, ...price };
}

/** The keep result of a kept offer. */
export function keptOffer(offer: Offer, entry: ShortlistEntry): KeptView {
  const saved = offer.price.basis === "party_total";
  return {
    offer_id: offer.offer_id,
    item_id: entry.item_id,
    duplicate: entry.duplicate,
    price_saved: saved && !entry.duplicate,
    shown_price: { amount_minor: offer.price.amount_minor, currency: offer.price.currency, basis: offer.price.basis },
    note: entry.duplicate ? DUPLICATE_NOTE : saved ? null : PRICE_NOT_SAVED_NOTE,
  };
}

/** The item that a kept route link becomes: no price (ADR-003 §9 item mapping and rule 7). */
export function routeDraft(link: RouteLinkView): ShortlistDraft {
  return { type: "travel", travel_mode: link.kind, title: link.title, date: link.date, link: link.url };
}

/** The keep result of a kept route link. */
export function keptRoute(link: RouteLinkView, entry: ShortlistEntry): KeptView {
  return {
    offer_id: link.offer_id,
    item_id: entry.item_id,
    duplicate: entry.duplicate,
    price_saved: false,
    shown_price: null,
    note: entry.duplicate ? DUPLICATE_NOTE : ROUTE_PRICE_NOTE,
  };
}
