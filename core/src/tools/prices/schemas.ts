import { z } from "zod";
import { dateSchema, offerIdSchema, tripIdSchema } from "../../contracts/index.js";
import { SHORTLIST_MAX } from "../../ledger/ops/index.js";
import { MAX_GUESTS, STAY_TYPES } from "../../prices/source.js";
import { REGION_ID_PATTERN } from "../../regions/index.js";

/**
 * The `price_search` input (ADR-003 §9, TIP-207). Strict: an unknown field is `INVALID_INPUT`,
 * as in the ledger tools. The handler checks the dates, the party and the places again with the
 * flight and stay query schemas of the sources.
 */

/** The kinds that `price_search` takes. Trains and buses give links only (S1-1). */
export const PRICE_SEARCH_KINDS = ["flight", "stay", "train", "bus"] as const;

/** A plan id: the per-plan budget key of the budget guard (ADR-003 §5). The server issues it (M2-CEO-13). */
export const PLAN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

const place = z
  .string()
  .min(2)
  .max(40)
  .describe("A city id of the region (for example from an earlier result) or an IATA airport code in capitals.");

/** The text of each rule across fields. Fixed text: it holds no input value. */
export const RULES = {
  origin: "origin is required for flight, train and bus, and not allowed for stay.",
  dateTo: "date_to is required for stay, optional for flight, and not allowed for train and bus.",
  stayOnly: "rooms and stay_type are allowed only for stay.",
  children: "children_ages is not allowed for train and bus.",
  outbound: "outbound_offer_id is allowed only for flight.",
  keepTrip: "Not valid at trip_id: keep needs trip_id.",
  keepPlan: "Not valid at plan_id: keep needs the plan_id of the search that showed the offers.",
  keepUnique: "keep must not repeat an offer id.",
} as const;

/** `price_search` input. */
export const priceSearchInputSchema = z
  .strictObject({
    kind: z.enum(PRICE_SEARCH_KINDS),
    origin: place.optional(),
    destination: place,
    date_from: dateSchema.describe("Departure, check-in or travel date, YYYY-MM-DD."),
    date_to: dateSchema.optional().describe("Flight return date or stay check-out date, YYYY-MM-DD."),
    adults: z.number().int().min(1).max(MAX_GUESTS),
    children_ages: z.array(z.number().int().min(0).max(17)).max(MAX_GUESTS - 1).optional(),
    rooms: z.number().int().min(1).max(MAX_GUESTS).optional(),
    stay_type: z.enum(STAY_TYPES).optional(),
    region: z.string().regex(REGION_ID_PATTERN).optional().describe("Region id. Defaults to the default region."),
    trip_id: tripIdSchema.optional().describe("Trip id. Prices are asked for in the trip currency. Needed for keep."),
    plan_id: z
      .string()
      .regex(PLAN_ID_PATTERN)
      .optional()
      .describe("The plan_id of an earlier result of this server, at most 2 hours old. Leave it out to get a new one. Needed for keep."),
    outbound_offer_id: offerIdSchema.optional().describe("Round trip only: the outbound offer whose returns to search."),
    keep: z
      .array(offerIdSchema)
      .min(1)
      .max(SHORTLIST_MAX)
      .optional()
      .describe(
        "Offer ids that a search showed under plan_id and that the user chose to keep. Repeat the search input with trip_id and plan_id: no search runs, and the offers are written to the trip as shortlisted.",
      ),
    refresh: z.boolean().optional().describe("Skip the 15-minute cache and fetch again."),
  })
  .superRefine((input, ctx) => {
    const issue = (path: string, message: string): void => {
      ctx.addIssue({ code: "custom", path: [path], message });
    };
    const stay = input.kind === "stay";
    const route = input.kind === "train" || input.kind === "bus";
    if (stay === (input.origin !== undefined)) {
      issue("origin", RULES.origin);
    }
    if ((stay && input.date_to === undefined) || (route && input.date_to !== undefined)) {
      issue("date_to", RULES.dateTo);
    }
    if (!stay && (input.rooms !== undefined || input.stay_type !== undefined)) {
      issue("rooms", RULES.stayOnly);
    }
    if (route && input.children_ages !== undefined) {
      issue("children_ages", RULES.children);
    }
    if (input.kind !== "flight" && input.outbound_offer_id !== undefined) {
      issue("outbound_offer_id", RULES.outbound);
    }
    if (input.keep !== undefined && new Set(input.keep).size !== input.keep.length) {
      issue("keep", RULES.keepUnique);
    }
  });

/** A checked `price_search` input. */
export type PriceSearchInput = z.output<typeof priceSearchInputSchema>;

// The same input split by kind, for the handler's types. The handler parses a checked input
// with it, so the parse cannot fail: the rules above already hold. The keep rules (keep needs
// trip_id and plan_id) are checked by the handler.
const common = {
  destination: z.string(),
  date_from: z.string(),
  adults: z.number(),
  region: z.string().optional(),
  trip_id: tripIdSchema.optional(),
  plan_id: z.string().optional(),
  keep: z.array(z.string()).optional(),
  refresh: z.boolean().optional(),
};

/** A checked input, narrowed by kind. */
export const kindInputSchema = z.discriminatedUnion("kind", [
  z.object({
    ...common,
    kind: z.literal("flight"),
    origin: z.string(),
    date_to: z.string().optional(),
    children_ages: z.array(z.number()).optional(),
    outbound_offer_id: z.string().optional(),
  }),
  z.object({
    ...common,
    kind: z.literal("stay"),
    date_to: z.string(),
    children_ages: z.array(z.number()).optional(),
    rooms: z.number().optional(),
    stay_type: z.enum(STAY_TYPES).optional(),
  }),
  z.object({ ...common, kind: z.literal("train"), origin: z.string() }),
  z.object({ ...common, kind: z.literal("bus"), origin: z.string() }),
]);

/** A checked input, narrowed by kind. */
export type KindInput = z.output<typeof kindInputSchema>;
