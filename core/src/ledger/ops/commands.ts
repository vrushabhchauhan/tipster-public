import { z } from "zod";
import {
  MEMBERS_MAX,
  amountMinorSchema,
  currencySchema,
  dateSchema,
  googlePlaceIdSchema,
  itemIdSchema,
  itemTypeSchema,
  memberIdSchema,
  notesSchema,
  refundedAmountSchema,
  splitSchema,
  statusSchema,
  text120Schema,
  timeSchema,
  timestampSchema,
  travelModeSchema,
  urlSchema,
} from "../../contracts/index.js";

/**
 * Command schemas for the pure ledger operations (ADR-002 §7). Each operation validates its
 * command with one of these, so it is safe to call with unchecked input. TIP-108 can reuse
 * them for the tool input schemas.
 *
 * In an update command, an absent field keeps its value and `null` removes an optional field.
 */

/** `trip_upsert` without a trip id: create a trip (ADR-002 §7 tool 1). */
export const createTripCommandSchema = z.strictObject({
  name: text120Schema,
  /** Optional (M1-CEO-24). */
  destination: text120Schema.optional(),
  /** Optional (M1-CEO-24). `start` and `end` are both given or both left out. */
  start: dateSchema.optional(),
  end: dateSchema.optional(),
  /** Defaults to `INR`. */
  currency: currencySchema.optional(),
  /** Display names of the first members, in member order. */
  members: z.array(text120Schema).max(MEMBERS_MAX).optional(),
});

/** A create-trip command. */
export type CreateTripCommand = z.input<typeof createTripCommandSchema>;

/** `trip_upsert` with a trip id: update the trip header (ADR-002 §7 tool 1, L1-9). */
export const updateTripCommandSchema = z.strictObject({
  name: text120Schema.optional(),
  destination: text120Schema.optional(),
  start: dateSchema.optional(),
  end: dateSchema.optional(),
  /** Can change only while no item has a price (L1-9). */
  currency: currencySchema.optional(),
});

/** An update-trip command. */
export type UpdateTripCommand = z.input<typeof updateTripCommandSchema>;

/** `member_upsert`: add a member (no `member_id`) or rename one (ADR-002 §7 tool 3). */
export const memberUpsertCommandSchema = z.strictObject({
  member_id: memberIdSchema.optional(),
  display_name: text120Schema,
});

/** A member-upsert command. */
export type MemberUpsertCommand = z.input<typeof memberUpsertCommandSchema>;

/** `member_remove` (ADR-002 §7 tool 4). */
export const memberRemoveCommandSchema = z.strictObject({
  member_id: memberIdSchema,
});

/** A member-remove command. */
export type MemberRemoveCommand = z.input<typeof memberRemoveCommandSchema>;

/**
 * A price in a command. The currency defaults to the trip currency. A `logged` price gets
 * `logged_at` from the operation clock. A `fetched` price keeps the `fetched_at` it brings.
 */
export const priceInputSchema = z.discriminatedUnion("source", [
  z.strictObject({
    source: z.literal("logged"),
    amount_minor: amountMinorSchema,
    currency: currencySchema.optional(),
  }),
  z.strictObject({
    source: z.literal("fetched"),
    amount_minor: amountMinorSchema,
    currency: currencySchema.optional(),
    provider: text120Schema.optional(),
    fetched_at: timestampSchema,
  }),
]);

/** A price in a command. */
export type PriceInput = z.output<typeof priceInputSchema>;

/** An amount in a command: minor units, and a currency that defaults to the trip currency. */
export const amountInputSchema = z.strictObject({
  amount_minor: amountMinorSchema,
  currency: currencySchema.optional(),
});

/** An amount in a command. */
export type AmountInput = z.output<typeof amountInputSchema>;

/**
 * `item_upsert` (ADR-002 §7 tool 5). No `id`: create an item (`type` and `title` are then
 * required, `status` defaults to `idea`). With `id`: update the non-status fields of that item.
 */
export const itemUpsertCommandSchema = z.strictObject({
  id: itemIdSchema.optional(),
  status: statusSchema.optional(),
  type: itemTypeSchema.optional(),
  title: text120Schema.optional(),
  travel_mode: travelModeSchema.nullable().optional(),
  date: dateSchema.nullable().optional(),
  time: timeSchema.nullable().optional(),
  google_place_id: googlePlaceIdSchema.nullable().optional(),
  price: priceInputSchema.nullable().optional(),
  payer_id: memberIdSchema.nullable().optional(),
  split: splitSchema.nullable().optional(),
  refunded_amount: refundedAmountSchema.nullable().optional(),
  link: urlSchema.nullable().optional(),
  notes: notesSchema.nullable().optional(),
});

/** An item-upsert command. */
export type ItemUpsertCommand = z.input<typeof itemUpsertCommandSchema>;

/** `item_status` (ADR-002 §7 tool 6). */
export const itemStatusCommandSchema = z.strictObject({
  item_id: itemIdSchema,
  status: statusSchema,
  /** Becomes a `logged` price. */
  amount: amountInputSchema.optional(),
  payer_id: memberIdSchema.optional(),
  split: splitSchema.optional(),
  /** Only when `status` is `cancelled` (L1-7). */
  refunded_amount: refundedAmountSchema.optional(),
});

/** An item-status command. */
export type ItemStatusCommand = z.input<typeof itemStatusCommandSchema>;
