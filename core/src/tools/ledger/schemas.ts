import type { StandardSchemaWithJSON } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AMOUNT_TEXT_MAX, amountMinorSchema, currencySchema, tripIdSchema } from "../../contracts/index.js";
import {
  createTripCommandSchema,
  itemStatusCommandSchema,
  itemUpsertCommandSchema,
  memberRemoveCommandSchema,
  memberUpsertCommandSchema,
  priceInputSchema,
} from "../../ledger/ops/index.js";
import { VIEW_MODES } from "../../ledger/views/index.js";

/**
 * Tool input schemas (ADR-002 §7). They reuse the TIP-104 command schemas. The command schemas
 * are flat and hold no trip id, so each tool schema adds `trip_id`, and `item_upsert` nests the
 * item as in the ADR (`item_upsert(trip_id, item)`). The handlers split the input again before
 * they call an operation (see handlers.ts).
 */

const tripId = tripIdSchema.describe("Trip id, for example trp_abcdefghijkl.");

/** `trip_upsert`: no `trip_id` creates a trip, a `trip_id` updates it (L1-9). */
export const tripUpsertInputSchema = createTripCommandSchema.partial().extend({
  trip_id: tripId.optional(),
});

/** `trip_get`: no `trip_id` reads the active trip. */
export const tripGetInputSchema = z.strictObject({
  trip_id: tripId.optional(),
});

/** `member_upsert`: no `member_id` adds a member, a `member_id` renames that member. */
export const memberUpsertInputSchema = memberUpsertCommandSchema.extend({ trip_id: tripId });

/** `member_remove`. */
export const memberRemoveInputSchema = memberRemoveCommandSchema.extend({ trip_id: tripId });

/**
 * The amount as the user typed it (M1-CEO-20). The handler converts it with `parseAmount`, in
 * the trip currency unless `currency` or the text names another one.
 */
const amountTextSchema = z
  .string()
  .min(1)
  .max(AMOUNT_TEXT_MAX)
  .describe('The amount in the user\'s own words, for example "4.2k", "Rs 950" or "₹1,23,456". The server converts it.');

const amountMinorField = amountMinorSchema.describe("Integer in minor units (paise for INR).");

/** An amount in a tool call: exactly one of `amount_minor` and `amount_text` (the handler checks). */
export const toolAmountSchema = z.strictObject({
  amount_minor: amountMinorField.optional(),
  amount_text: amountTextSchema.optional(),
  currency: currencySchema.optional(),
});

/** A tool amount. */
export type ToolAmount = z.output<typeof toolAmountSchema>;

/** A price in `item_upsert`: a `logged` price takes `amount_text` too. A `fetched` price does not. */
const toolPriceSchema = z.discriminatedUnion("source", [
  toolAmountSchema.extend({ source: z.literal("logged") }),
  priceInputSchema.options[1],
]);

/** `item_upsert(trip_id, item)`: the item without `id` creates it, with `id` updates it. */
export const itemUpsertInputSchema = z.strictObject({
  trip_id: tripId,
  item: itemUpsertCommandSchema.extend({ price: toolPriceSchema.nullable().optional() }),
});

/** `item_status`. */
export const itemStatusInputSchema = itemStatusCommandSchema.extend({
  trip_id: tripId,
  amount: toolAmountSchema.optional(),
  /** The refund in the user's words, in the price currency. Not with `refunded_amount`. */
  refunded_amount_text: amountTextSchema.optional(),
});

/** The `trip_view` output formats. `markdown` is plain text that reads well in Markdown. */
export const VIEW_FORMATS = ["json", "markdown"] as const;

/** `trip_view`. */
export const tripViewInputSchema = z.strictObject({
  trip_id: tripId,
  view: z.enum(VIEW_MODES),
  format: z.enum(VIEW_FORMATS).optional(),
});

/** `trip_undo`. */
export const tripUndoInputSchema = z.strictObject({ trip_id: tripId });

/** Longest export path that the tool accepts. */
export const EXPORT_PATH_MAX = 4096;

/** `trip_export`. `overwrite: true` also needs `confirm: true` (M1-CEO-8). */
export const tripExportInputSchema = z.strictObject({
  trip_id: tripId,
  path: z.string().min(1).max(EXPORT_PATH_MAX).describe("Absolute path of a new .json file outside the Tipster data folder."),
  overwrite: z.boolean().optional().describe("Replace an existing file. Needs confirm: true."),
  confirm: z
    .boolean()
    .optional()
    .describe("Set to true only after the user said yes to replacing the file in their own last message."),
});

/** `trip_delete`. `confirm` must be `true` (M1-CEO-8). */
export const tripDeleteInputSchema = z.strictObject({
  trip_id: tripId,
  confirm: z
    .boolean()
    .optional()
    .describe("Set to true only after the user asked to delete this trip in their own last message."),
});

/**
 * Wraps a zod schema for `registerTool`: `tools/list` shows the zod schema as JSON Schema, but
 * the SDK check accepts any input. The handler parses the input itself, so every input error
 * is an `INVALID_INPUT` envelope with a field path and a fixed message (M1-CEO-1, SEC-2). The
 * SDK's own error text can echo input values.
 */
export function advertised(schema: z.ZodType): StandardSchemaWithJSON<unknown, unknown> {
  return {
    "~standard": {
      version: 1,
      vendor: "tipster",
      validate: (value: unknown) => ({ value }),
      jsonSchema: schema["~standard"].jsonSchema,
    },
  };
}
