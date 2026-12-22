import { z } from "zod";
import {
  dateSchema,
  googlePlaceIdSchema,
  isPlainText,
  notesSchema,
  text120Schema,
  timeSchema,
  timestampSchema,
  urlSchema,
} from "./formats.js";
import { itemIdSchema, memberIdSchema, tripIdSchema } from "./ids.js";
import { AMOUNT_MINOR_MAX, amountMinorSchema, currencySchema, refundedAmountSchema } from "./money.js";

/** The trip file schema version that ADR-002 defines. The store migrates lower versions. */
export const SCHEMA_VERSION = 1;

/** Schema for the `schema_version` field of a version-1 trip file. */
export const schemaVersionSchema = z.literal(SCHEMA_VERSION);

/** Most members in a trip, and in one split (ADR-002 §1). */
export const MEMBERS_MAX = 50;

/** Most items in a trip (ADR-002 §1). */
export const ITEMS_MAX = 500;

/** Most history entries in a trip. Undo depth (ADR-002 §6). */
export const HISTORY_MAX = 20;

/** Most characters in a history summary (ADR-002 §1). */
export const SUMMARY_MAX = 200;

/** Item statuses (ADR-002 §3). Forward order is idea → shortlisted → pending → booked → paid. */
export const STATUSES = ["idea", "shortlisted", "pending", "booked", "paid", "cancelled"] as const;

/** Schema for one {@link Status}. */
export const statusSchema = z.enum(STATUSES);

/** An item status (ADR-002 §3). */
export type Status = z.infer<typeof statusSchema>;

/** Schema for `cancelled_from`: any status except `cancelled` (ADR-002 §1, C12). */
export const cancelledFromSchema = statusSchema.exclude(["cancelled"]);

/** The status of an item before it was cancelled. */
export type CancelledFrom = z.infer<typeof cancelledFromSchema>;

/** Item types (ADR-002 §1). */
export const ITEM_TYPES = ["travel", "stay", "reservation", "activity", "event", "other"] as const;

/** Schema for one {@link ItemType}. */
export const itemTypeSchema = z.enum(ITEM_TYPES);

/** An item type (ADR-002 §1). */
export type ItemType = z.infer<typeof itemTypeSchema>;

/** Travel modes, only for items of type `travel` (ADR-002 §1, C7). */
export const TRAVEL_MODES = ["flight", "train", "bus", "car", "ferry", "other"] as const;

/** Schema for one {@link TravelMode}. */
export const travelModeSchema = z.enum(TRAVEL_MODES);

/** A travel mode (ADR-002 §1). */
export type TravelMode = z.infer<typeof travelModeSchema>;

/**
 * `Price` (ADR-002 §1). A `fetched` price needs `fetched_at` and can name a `provider`.
 * A `logged` price needs `logged_at` and has neither `fetched_at` nor `provider`.
 * The currency can differ from the trip currency. Such an item stays out of balances.
 */
export const priceSchema = z.discriminatedUnion("source", [
  z.strictObject({
    amount_minor: amountMinorSchema,
    currency: currencySchema,
    source: z.literal("fetched"),
    provider: text120Schema.optional(),
    fetched_at: timestampSchema,
  }),
  z.strictObject({
    amount_minor: amountMinorSchema,
    currency: currencySchema,
    source: z.literal("logged"),
    logged_at: timestampSchema,
  }),
]);

/** A `Price` value: the total for the item, not per person. */
export type Price = z.infer<typeof priceSchema>;

const splitMembersSchema = z
  .array(memberIdSchema)
  .min(1)
  .max(MEMBERS_MAX)
  .refine((members) => new Set(members).size === members.length, { message: "Split members must not repeat." });

/**
 * `Split` (ADR-002 §1). `equal` splits over `members`. `shares` splits by integer weights,
 * one per member, each 1 to 10,000,000,000. The trip schema checks that every member exists
 * and that the order is the trip's member order.
 */
export const splitSchema = z.discriminatedUnion("mode", [
  z.strictObject({
    mode: z.literal("equal"),
    members: splitMembersSchema,
  }),
  z
    .strictObject({
      mode: z.literal("shares"),
      members: splitMembersSchema,
      // Each weight fits in a safe integer, but amount × weight can pass 2^53
      // (10^10 × 10^10 = 10^20). TIP-105 must compute the split with BigInt (ADR-002 §2).
      shares: z.array(z.number().int().min(1).max(AMOUNT_MINOR_MAX)).min(1).max(MEMBERS_MAX),
    })
    .refine((split) => split.shares.length === split.members.length, {
      message: "Split shares must have one value per member.",
      path: ["shares"],
    }),
]);

/** A `Split` value. */
export type Split = z.infer<typeof splitSchema>;

/**
 * `Member` (ADR-002 §1). A display name only: the schema has no field for a phone, an email
 * or a payment id. The trip schema checks that names are unique after {@link foldName}.
 */
export const memberSchema = z.strictObject({
  id: memberIdSchema,
  display_name: text120Schema,
});

/** A `Member` value. */
export type Member = z.infer<typeof memberSchema>;

/**
 * `Item` (ADR-002 §1 and §3). Rules checked here:
 * - `travel_mode` only when `type` is `travel`. `time` only with `date`.
 * - `cancelled_from` is present if and only if `status` is `cancelled` (C12).
 * - `refunded_amount` only when `status` is `cancelled` and the item has a price, and
 *   0 ≤ `refunded_amount` ≤ `price.amount_minor` (L1-7).
 * - `split` is present whenever `payer_id` is present.
 * - A `paid` item has a `price` and a `payer_id`.
 *
 * The only Google field is `google_place_id` (L1-5). The schema has no field for Google names
 * or ratings, and strict parsing rejects them.
 */
export const itemSchema = z
  .strictObject({
    id: itemIdSchema,
    type: itemTypeSchema,
    travel_mode: travelModeSchema.optional(),
    title: text120Schema,
    date: dateSchema.optional(),
    time: timeSchema.optional(),
    google_place_id: googlePlaceIdSchema.optional(),
    status: statusSchema,
    cancelled_from: cancelledFromSchema.optional(),
    refunded_amount: refundedAmountSchema.optional(),
    price: priceSchema.optional(),
    payer_id: memberIdSchema.optional(),
    split: splitSchema.optional(),
    link: urlSchema.optional(),
    notes: notesSchema.optional(),
    created_at: timestampSchema,
    updated_at: timestampSchema,
  })
  .superRefine((item, ctx) => {
    const issue = (path: string, message: string) => {
      ctx.addIssue({ code: "custom", path: [path], message });
    };
    if (item.travel_mode !== undefined && item.type !== "travel") {
      issue("travel_mode", "travel_mode is allowed only when type is travel.");
    }
    if (item.time !== undefined && item.date === undefined) {
      issue("time", "time is allowed only with date.");
    }
    const cancelled = item.status === "cancelled";
    if (cancelled !== (item.cancelled_from !== undefined)) {
      issue("cancelled_from", "cancelled_from must be present if and only if status is cancelled.");
    }
    if (item.refunded_amount !== undefined) {
      if (!cancelled || item.price === undefined) {
        issue("refunded_amount", "refunded_amount is allowed only on a cancelled item with a price.");
      } else if (item.refunded_amount > item.price.amount_minor) {
        issue("refunded_amount", "refunded_amount must be at most the price amount.");
      }
    }
    if (item.payer_id !== undefined && item.split === undefined) {
      issue("split", "split must be present when payer_id is present.");
    }
    if (item.status === "paid") {
      if (item.price === undefined) {
        issue("price", "A paid item needs a price.");
      }
      if (item.payer_id === undefined) {
        issue("payer_id", "A paid item needs a payer_id.");
      }
    }
  });

/** An `Item` value. */
export type Item = z.infer<typeof itemSchema>;

const bodyShape = {
  name: text120Schema,
  /** Optional (M1-CEO-24): a trip can start before the place is known. */
  destination: text120Schema.optional(),
  /** Optional (M1-CEO-24). `start` and `end` are both set or both absent. */
  start: dateSchema.optional(),
  end: dateSchema.optional(),
  currency: currencySchema,
  members: z.array(memberSchema).max(MEMBERS_MAX),
  items: z.array(itemSchema).max(ITEMS_MAX),
};

interface BodyFields {
  start?: string | undefined;
  end?: string | undefined;
  members: readonly Member[];
  items: readonly Item[];
}

/**
 * Folds a display name for the uniqueness check (M1-CEO-10): trim, Unicode NFC
 * normalisation, then lower case. So the NFC and NFD spellings of "Zoë" are the same name.
 * The trip schema and every ledger operation use this one function.
 */
export function foldName(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

/** The message when only one of `start` and `end` is set (M1-CEO-24). */
export const DATES_TOGETHER_MESSAGE = "start and end must both be set or both be absent.";

/**
 * Checks the trip dates (M1-CEO-24): `start` and `end` are both set or both absent, and
 * `end` ≥ `start`. Returns the problem as a fixed message with no trip content, or `null`.
 */
export function tripDatesIssue(start: string | undefined, end: string | undefined): string | null {
  if (start === undefined || end === undefined) {
    return start === end ? null : DATES_TOGETHER_MESSAGE;
  }
  return end < start ? "end must be on or after start." : null;
}

/**
 * Checks the rules that link fields across a trip body: the dates ({@link tripDatesIssue}), unique member ids,
 * unique display names, unique item ids, and every payer and split member is a trip member,
 * with split members in the trip's member order.
 */
function checkBody(body: BodyFields, ctx: z.RefinementCtx): void {
  const dates = tripDatesIssue(body.start, body.end);
  if (dates !== null) {
    ctx.addIssue({ code: "custom", path: ["end"], message: dates });
  }
  const order = new Map<string, number>();
  const names = new Set<string>();
  body.members.forEach((member, index) => {
    if (order.has(member.id)) {
      ctx.addIssue({ code: "custom", path: ["members", index, "id"], message: "Member ids must be unique." });
    }
    order.set(member.id, index);
    const folded = foldName(member.display_name);
    if (names.has(folded)) {
      ctx.addIssue({ code: "custom", path: ["members", index, "display_name"], message: "Member names must be unique." });
    }
    names.add(folded);
  });
  const itemIds = new Set<string>();
  body.items.forEach((item, index) => {
    if (itemIds.has(item.id)) {
      ctx.addIssue({ code: "custom", path: ["items", index, "id"], message: "Item ids must be unique." });
    }
    itemIds.add(item.id);
    if (item.payer_id !== undefined && !order.has(item.payer_id)) {
      ctx.addIssue({ code: "custom", path: ["items", index, "payer_id"], message: "payer_id must be a trip member." });
    }
    if (item.split !== undefined) {
      let last = -1;
      for (const memberId of item.split.members) {
        const position = order.get(memberId);
        if (position === undefined) {
          ctx.addIssue({ code: "custom", path: ["items", index, "split", "members"], message: "Split members must be trip members." });
          return;
        }
        if (position < last) {
          ctx.addIssue({ code: "custom", path: ["items", index, "split", "members"], message: "Split members must be in member order." });
          return;
        }
        last = position;
      }
    }
  });
}

/**
 * `TripBody` (ADR-002 §1): the trip without `history` and file fields. A history entry stores
 * one as its `previous` snapshot, so snapshots never nest.
 */
export const tripBodySchema = z.strictObject(bodyShape).superRefine(checkBody);

/** A `TripBody` value. */
export type TripBody = z.infer<typeof tripBodySchema>;

const PLAIN_TEXT_MESSAGE = "Must not hold control characters or hidden characters.";

/**
 * `HistoryEntry` (ADR-002 §1 and §6): one undoable change, with the body before it.
 * `tool` and `summary` hold no control characters and no hidden characters (M1-CEO-5).
 */
export const historyEntrySchema = z.strictObject({
  version: z.number().int().min(1),
  at: timestampSchema,
  tool: z.string().min(1).max(64).refine((value) => isPlainText(value), { message: PLAIN_TEXT_MESSAGE }),
  summary: z
    .string()
    .max(SUMMARY_MAX)
    .refine((value) => isPlainText(value), { message: PLAIN_TEXT_MESSAGE }),
  previous: tripBodySchema,
});

/** A `HistoryEntry` value. */
export type HistoryEntry = z.infer<typeof historyEntrySchema>;

/**
 * `Trip` (ADR-002 §1): the content of one trip file. Strict: unknown keys fail. History is
 * newest last, with versions that rise and are at most the trip `version`.
 */
export const tripSchema = z
  .strictObject({
    schema_version: schemaVersionSchema,
    id: tripIdSchema,
    version: z.number().int().min(1),
    ...bodyShape,
    created_at: timestampSchema,
    updated_at: timestampSchema,
    history: z.array(historyEntrySchema).max(HISTORY_MAX),
  })
  .superRefine((trip, ctx) => {
    checkBody(trip, ctx);
    let last = 0;
    trip.history.forEach((entry, index) => {
      if (entry.version <= last || entry.version > trip.version) {
        ctx.addIssue({
          code: "custom",
          path: ["history", index, "version"],
          message: "History versions must rise and be at most the trip version.",
        });
      }
      last = entry.version;
    });
  });

/** A `Trip` value. Its `id` is a checked {@link TripId}. */
export type Trip = z.infer<typeof tripSchema>;

export type { TripId } from "./ids.js";
