// TIP-207, M2-CEO-13 items 2, 3 and 5: the plan registry, and the item title of a kept offer.
import { describe, expect, it } from "vitest";
import type { Offer } from "../../../src/contracts/index.js";
import { PLAN_MAX, PLAN_TTL_MS, PlanRegistry, SHOWN_MAX } from "../../../src/tools/prices/plans.js";
import { DUPLICATE_NOTE, itemTitle, keptOffer, keptRoute, offerDraft, type RouteLinkView } from "../../../src/tools/prices/view.js";

const NOW = new Date("2026-12-03T10:00:00.000Z");

/** A stay offer whose provider name was replaced by the structured title. */
const STAY = {
  offer_id: "ofr_aaaaaaaaaaaa",
  kind: "stay",
  title: "Hotel in Mumbai",
  price: { amount_minor: 1_234_500, currency: "INR", basis: "party_total", tax_included: true, raw_amount: 12_345 },
  source: { backend: "firecrawl", provider: "booking-com", label: "Booking.com" },
  fetched_at: "2026-12-03T09:55:00.000Z",
  fetched_at_local: "2026-12-03T15:25:00+05:30",
  provider_time: null,
  freshness: "fresh",
  link: "https://www.booking.com/hotel/in/example.html",
  link_kind: "property",
  logged_by_user: false,
  details: { check_in: "2026-12-12", check_out: "2026-12-15", nights: 3, adults: 2, rooms: 1, property_type: "hotel" },
  warnings: [],
  text_flags: ["INSTRUCTION_LIKE"],
} as unknown as Offer;

describe("PlanRegistry", () => {
  it("issues ids, keeps them for 2 hours and records the ids shown under each plan", () => {
    let next = 0;
    const plans = new PlanRegistry(() => `plan_${String((next += 1))}`);
    const id = plans.issue(NOW);
    expect(id).toBe("plan_1");
    expect(plans.isLive(id, NOW)).toBe(true);
    expect(plans.isLive("plan_other", NOW)).toBe(false);
    plans.show(id, ["ofr_a", "ofr_b"]);
    expect(plans.wasShown(id, "ofr_a")).toBe(true);
    expect(plans.wasShown(id, "ofr_c")).toBe(false);
    expect(plans.wasShown("plan_other", "ofr_a")).toBe(false);
    // An unknown plan records nothing.
    plans.show("plan_other", ["ofr_c"]);
    expect(plans.wasShown("plan_other", "ofr_c")).toBe(false);
    expect(plans.isLive(id, new Date(NOW.getTime() + PLAN_TTL_MS - 1))).toBe(true);
    // A new issue after the TTL drops the expired plan.
    expect(plans.issue(new Date(NOW.getTime() + PLAN_TTL_MS))).toBe("plan_2");
    expect(plans.wasShown(id, "ofr_a")).toBe(false);
    expect(plans.isLive(id, NOW)).toBe(false);
  });
});

describe("PlanRegistry limits (TIP-212)", () => {
  it("keeps at most PLAN_MAX live plans and drops the oldest first", () => {
    let next = 0;
    const plans = new PlanRegistry(() => `plan_${String((next += 1))}`);
    for (let index = 0; index < PLAN_MAX; index += 1) {
      plans.issue(NOW);
    }
    plans.show("plan_1", ["ofr_a"]);
    expect(plans.isLive("plan_1", NOW)).toBe(true);
    expect(plans.issue(NOW)).toBe(`plan_${String(PLAN_MAX + 1)}`);
    expect(plans.isLive("plan_1", NOW)).toBe(false);
    expect(plans.wasShown("plan_1", "ofr_a")).toBe(false);
    expect(plans.isLive("plan_2", NOW)).toBe(true);
    expect(plans.isLive(`plan_${String(PLAN_MAX + 1)}`, NOW)).toBe(true);
  });

  it("keeps at most SHOWN_MAX shown ids per plan, drops the first shown, and counts a shown-again id as new", () => {
    const plans = new PlanRegistry(() => "plan_1");
    const id = plans.issue(NOW);
    const ids = Array.from({ length: SHOWN_MAX }, (_, index) => `ofr_${String(index)}`);
    plans.show(id, ids);
    // ofr_0 is shown again, so ofr_1 is now the oldest.
    plans.show(id, ["ofr_0", "ofr_new"]);
    expect(plans.wasShown(id, "ofr_0")).toBe(true);
    expect(plans.wasShown(id, "ofr_1")).toBe(false);
    expect(plans.wasShown(id, "ofr_2")).toBe(true);
    expect(plans.wasShown(id, "ofr_new")).toBe(true);
  });
});

describe("itemTitle", () => {
  it("keeps a provider title as it is", () => {
    expect(itemTitle({ ...STAY, title: "Sea View Inn", text_flags: [] })).toBe("Sea View Inn");
    expect(itemTitle({ ...STAY, title: "Sea View Inn", text_flags: ["TRUNCATED", "HIDDEN_CHARS"] })).toBe("Sea View Inn");
  });

  it("adds the provider label and the price to a fallback title, so two offers do not collide", () => {
    expect(itemTitle(STAY)).toBe("Hotel in Mumbai · Booking.com · INR 12345");
    const cheaper = { ...STAY, text_flags: ["EMPTY"], price: { ...STAY.price, amount_minor: 990_050 } } as Offer;
    expect(itemTitle(cheaper)).toBe("Hotel in Mumbai · Booking.com · INR 9900.50");
    expect(itemTitle({ ...STAY, text_flags: ["URL"] })).not.toBe(itemTitle(cheaper));
    expect(offerDraft(STAY).title).toBe("Hotel in Mumbai · Booking.com · INR 12345");
  });

  it("cuts a long fallback title so that the whole title is at most 120 characters", () => {
    const title = itemTitle({ ...STAY, title: "x".repeat(120) });
    expect(title).toHaveLength(120);
    expect(title.endsWith(" · Booking.com · INR 12345")).toBe(true);
  });
});

describe("kept entries", () => {
  it("say that a duplicate was already in the trip and its price was not updated", () => {
    expect(keptOffer(STAY, { item_id: "itm_aaaaaaaaaaaa", duplicate: true })).toMatchObject({ duplicate: true, price_saved: false, note: DUPLICATE_NOTE });
    expect(keptOffer(STAY, { item_id: "itm_aaaaaaaaaaaa", duplicate: false })).toMatchObject({ price_saved: true, note: null });
    const link = { offer_id: "ofr_bbbbbbbbbbbb" } as RouteLinkView;
    expect(keptRoute(link, { item_id: "itm_aaaaaaaaaaaa", duplicate: true }).note).toBe(DUPLICATE_NOTE);
  });
});
