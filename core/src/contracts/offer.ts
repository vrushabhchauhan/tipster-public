import { createHash } from "node:crypto";
import { z } from "zod";
import { dateSchema, isCalendarDate, text120Schema, timestampSchema, urlSchema } from "./formats.js";
import { AMOUNT_MINOR_MAX, amountMinorSchema, currencySchema } from "./money.js";

/**
 * The `Offer` contract (ADR-003 §3, TIP-204): one priced search result from a price source. An
 * offer lives in tool output and in the price cache, never in the trip file. When the user
 * keeps an offer, TIP-207 turns it into a ledger item with a `Price` (ADR-002 §1). The ledger
 * `Price` contract does not change.
 *
 * This file covers the priced kinds, `flight` and `stay`. Trains and buses are links only, with
 * no price (S1-1): `price_search` returns them as `route_links`, never as offers (TIP-207,
 * ADR-003 §9).
 */

/** `OfferId` format: `ofr_` and 12 hex characters (ADR-003 §3). */
export const OFFER_ID_PATTERN = /^ofr_[a-f0-9]{12}$/;

/** `OfferId` schema. */
export const offerIdSchema = z.string().regex(OFFER_ID_PATTERN, { message: "Must be an offer id." });

/** An `OfferId` value. */
export type OfferId = z.infer<typeof offerIdSchema>;

/**
 * Returns the offer id of `parts`: `ofr_` and the first 12 hex characters of SHA-256 over the
 * parts, joined by line feeds. Pass the source id, the provider ids and the query dates, so
 * that the same offer from the same search gets the same id (ADR-003 §3).
 */
export function offerId(parts: readonly string[]): OfferId {
  return `ofr_${createHash("sha256").update(parts.join("\n"), "utf8").digest("hex").slice(0, 12)}`;
}

/** The priced offer kinds. */
export const OFFER_KINDS = ["flight", "stay"] as const;

/** One of the {@link OFFER_KINDS}. */
export type OfferKind = (typeof OFFER_KINDS)[number];

/** The backends that fetch prices (ADR-003 §2). */
export const OFFER_BACKENDS = ["firecrawl", "serpapi", "trvl"] as const;

/** Freshness labels (ADR-003 §4). `core/src/prices/freshness.ts` computes them. */
export const FRESHNESS_LABELS = ["fresh", "aging", "stale"] as const;

/** Schema for one freshness label. */
export const freshnessSchema = z.enum(FRESHNESS_LABELS);

/** A freshness label. */
export type Freshness = z.infer<typeof freshnessSchema>;

/**
 * Offer warnings (ADR-003 §3). Codes only, no free text. M2-CEO-9 adds:
 * - `TAX_UNVERIFIED`: `tax_included` is assumed, not stated by the provider.
 * - `PRICE_COVERS_ROUND_TRIP`: the price is for the outbound and return pair.
 * - `PROVIDER_TIME_INVALID`: the provider time could not be used, so `fetched_at` is the
 *   response time and the offer is never `fresh`.
 * - `CABIN_UNVERIFIED`: the provider did not report the cabin. The value is the requested cabin.
 *
 * M2-CEO-10 adds `STAY_TYPE_UNVERIFIED`: a stay search asked for one property type, and the
 * provider did not report a type that Tipster knows for this property.
 *
 * M2-CEO-11 adds:
 * - `LINK_NO_DATES`: the link opens a search without the dates or the guests of the query.
 * - `CURRENCY_ASSUMED`: the provider row states no currency. The price is taken to be in the
 *   requested currency.
 */
export const OFFER_WARNINGS = [
  "TAX_EXCLUDED",
  "TAX_UNVERIFIED",
  "PRICE_FROM",
  "PRICE_BASIS_UNKNOWN",
  "PRICE_COVERS_ROUND_TRIP",
  "CABIN_MISMATCH",
  "CABIN_UNVERIFIED",
  "SPONSORED",
  "PARTIAL_COVERAGE",
  "NAME_MISMATCH",
  "PROVIDER_TIME_INVALID",
  "STAY_TYPE_UNVERIFIED",
  "LINK_NO_DATES",
  "CURRENCY_ASSUMED",
] as const;

/** Schema for one offer warning. */
export const offerWarningSchema = z.enum(OFFER_WARNINGS);

/** An offer warning code. */
export type OfferWarning = z.infer<typeof offerWarningSchema>;

/**
 * What the sanitizer found in the provider text of an offer (ADR-003 §8, TIP-215). Codes only.
 * `INSTRUCTION_LIKE` or `URL` means that the title is the structured title, not the provider text.
 */
export const TEXT_FLAGS = ["INSTRUCTION_LIKE", "URL", "MARKUP", "HIDDEN_CHARS", "TRUNCATED", "EMPTY"] as const;

/** Schema for one text flag. */
export const textFlagSchema = z.enum(TEXT_FLAGS);

/** A text flag code. */
export type TextFlag = z.infer<typeof textFlagSchema>;

/** What the link opens (ADR-003 §3). */
export const LINK_KINDS = ["offer", "property", "search"] as const;

/** What a price covers (ADR-003 §3). Only `party_total` goes into the ledger without a question. */
export const PRICE_BASES = ["party_total", "per_person", "unknown"] as const;

/** Minor-unit digits of every v1 currency (ADR-002 §2, M1-CEO-4). */
export const MINOR_DIGITS = 2;

/**
 * Converts a provider amount in major units to integer minor units (ADR-003 §3). It takes the
 * shortest decimal string of the number (`String(n)`, exponent forms expanded) and rounds it to
 * {@link MINOR_DIGITS} digits, half away from zero, with `BigInt` on the digits. It never
 * multiplies a float by 100. Example: `82.9432106712386` gives `8294`, `204` gives `20400`.
 *
 * @returns The amount in minor units, or null for a value that is not finite, is 0 or less, or
 *   gives a result below 1 or above {@link AMOUNT_MINOR_MAX}. The caller drops such a row.
 */
export function majorToMinor(amount: number): number | null {
  if (!Number.isFinite(amount) || amount <= 0) {
    return null;
  }
  // "1.5e-7" splits into "1.5" and "-7". The added "e0" gives a plain number such as "204" an
  // exponent part too. A "." is added for the same reason, so every form has a fraction part.
  const [mantissa, exponent] = `${String(amount).toLowerCase()}e0`.split("e") as [string, string];
  const [whole, fraction] = `${mantissa}.`.split(".") as [string, string];
  // The value is 0.<digits> × 10^point. Shift the point by the minor digits.
  let digits = whole + fraction;
  let shift = whole.length + Number(exponent) + MINOR_DIGITS;
  // Pad on the left so that at least one digit stays before the cut, and on the right so that
  // one digit follows the cut.
  const left = Math.max(0, 1 - shift);
  digits = "0".repeat(left) + digits;
  shift += left;
  digits = digits.padEnd(shift + 1, "0");
  const minor = BigInt(digits.slice(0, shift)) + (digits.charAt(shift) >= "5" ? 1n : 0n);
  if (minor < 1n || minor > BigInt(AMOUNT_MINOR_MAX)) {
    return null;
  }
  return Number(minor);
}

/** A local date and time with its UTC offset, for example `2026-12-02T14:20:00+05:45`. */
const LOCAL_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d:[0-5]\d[+-](0\d|1[0-4]):[0-5]\d$/;

/**
 * `LocalTimestamp`: a date and time in a region time zone, with its offset and no fraction of a
 * second (ADR-003 §3 `fetched_at_local`).
 */
export const localTimestampSchema = z
  .string()
  .refine((value) => LOCAL_TIMESTAMP_PATTERN.test(value) && isCalendarDate(value.slice(0, 10)), {
    message: "Must be a local timestamp as YYYY-MM-DDTHH:MM:SS+HH:MM.",
  });

/** A `LocalTimestamp` value. */
export type LocalTimestamp = z.infer<typeof localTimestampSchema>;

const LOCAL_PARTS = ["year", "month", "day", "hour", "minute", "second"] as const;

/**
 * Returns the UTC timestamp `utc` as a {@link LocalTimestamp} in the IANA time zone `timeZone`,
 * to the second. Example: `2026-12-02T08:35:00.000Z` in a +05:45 zone is
 * `2026-12-02T14:20:00+05:45`.
 *
 * @throws RangeError for an unknown time zone or a value that is not a UTC timestamp.
 */
export function toLocalTimestamp(utc: string, timeZone: string): LocalTimestamp {
  if (!timestampSchema.safeParse(utc).success) {
    throw new RangeError("utc must be a UTC timestamp.");
  }
  const seconds = Math.floor(Date.parse(utc) / 1000) * 1000;
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = new Map(format.formatToParts(new Date(seconds)).map((part) => [part.type, part.value]));
  const local = Object.fromEntries(LOCAL_PARTS.map((name) => [name, Number(parts.get(name))])) as Record<
    (typeof LOCAL_PARTS)[number],
    number
  >;
  const localMs = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  const offset = Math.round((localMs - seconds) / 60_000);
  const sign = offset < 0 ? "-" : "+";
  const pad = (value: number, width: number): string => String(value).padStart(width, "0");
  const date = `${pad(local.year, 4)}-${pad(local.month, 2)}-${pad(local.day, 2)}`;
  const time = `${pad(local.hour, 2)}:${pad(local.minute, 2)}:${pad(local.second, 2)}`;
  const size = Math.abs(offset);
  return `${date}T${time}${sign}${pad(Math.trunc(size / 60), 2)}:${pad(size % 60, 2)}`;
}

/** The UTC time of a {@link LocalTimestamp}, in milliseconds. */
function localToEpoch(value: string): number {
  return Date.parse(value);
}

/** `OfferPrice` (ADR-003 §3). */
export const offerPriceSchema = z.strictObject({
  amount_minor: amountMinorSchema,
  /** Must equal the currency that Tipster asked for. Tipster does no conversion (ADR-002 §2). */
  currency: currencySchema,
  basis: z.enum(PRICE_BASES),
  tax_included: z.boolean(),
  /** The provider number in major units, kept for audit and contract tests. */
  raw_amount: z.number().positive(),
});

/** An `OfferPrice` value. */
export type OfferPrice = z.infer<typeof offerPriceSchema>;

/** A catalog provider or SerpApi engine id, for example `flights-google-com`. */
const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Where an offer came from (ADR-003 §3). */
export const offerSourceSchema = z.strictObject({
  backend: z.enum(OFFER_BACKENDS),
  provider: z.string().regex(PROVIDER_ID),
  /** The text shown, for example "Google Flights". Tipster text, never provider text. */
  label: text120Schema,
});

/**
 * A raw provider time as text: only digits, `T`, `Z`, colon, dot, minus and space, and an
 * optional ` UTC` at the end (the SerpApi `processed_at` form). No provider text can reach the
 * tool output through it (M2-CEO-13 item 4).
 */
export const PROVIDER_TIME_TEXT = /^[0-9TZ:. -]{1,60}(?: UTC)?$/;

/** The raw provider timestamp as received (ADR-003 §3), for example `observed_at_ms`. */
export const providerTimeSchema = z
  .strictObject({
    field: z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/),
    raw: z.union([z.number(), z.string().regex(PROVIDER_TIME_TEXT)]),
  })
  .nullable();

/** An IATA airport code. */
export const airportCodeSchema = z.string().regex(/^[A-Z]{3}$/, { message: "Must be an IATA airport code." });

/** An IATA airline designator: 2 letters or digits. */
export const carrierCodeSchema = z.string().regex(/^[A-Z0-9]{2}$/, { message: "Must be an IATA airline code." });

/** A flight number with its airline designator, for example `6E5341` or `DL742`. */
export const flightNumberSchema = z.string().regex(/^[A-Z0-9]{2}[0-9]{1,4}[A-Z]?$/, { message: "Must be a flight number." });

/** A local date and time with no offset: `YYYY-MM-DDTHH:MM`, airport local time (ADR-003 §3). */
export const localDateTimeSchema = z
  .string()
  .refine((value) => /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(value) && isCalendarDate(value.slice(0, 10)), {
    message: "Must be a local date and time as YYYY-MM-DDTHH:MM.",
  });

/** Cabin classes. */
export const CABIN_CLASSES = ["economy", "premium_economy", "business", "first"] as const;

/** Flight directions (ADR-003 §3). */
export const FLIGHT_DIRECTIONS = ["one_way", "outbound", "return"] as const;

/**
 * `FlightDetails` (ADR-003 §3). The provider `selection` for a return search is not here: it
 * stays in the price cache with the provider response and is never shown (TIP-204 decision).
 */
export const flightDetailsSchema = z.strictObject({
  direction: z.enum(FLIGHT_DIRECTIONS),
  origin: airportCodeSchema,
  destination: airportCodeSchema,
  depart_local: localDateTimeSchema,
  arrive_local: localDateTimeSchema,
  stops: z.number().int().min(0).max(9),
  duration_min: z.number().int().min(1).max(7 * 24 * 60),
  carriers: z.array(carrierCodeSchema).min(1),
  flight_numbers: z.array(flightNumberSchema).min(1),
  cabin: z.enum(CABIN_CLASSES),
});

/** A `FlightDetails` value. */
export type FlightDetails = z.infer<typeof flightDetailsSchema>;

/** Property types of a stay (ADR-003 §3). */
export const PROPERTY_TYPES = ["hotel", "hostel", "apartment", "guesthouse", "other"] as const;

/** Most nights of one stay (ADR-003 §3, the Booking.com limit). */
export const STAY_NIGHTS_MAX = 90;

/**
 * The price of one night (TIP-205): `amountMinor` divided by `nights`, rounded half away from
 * zero, in integer arithmetic. It has the same basis and tax rule as the offer price. Example:
 * `100000` for 3 nights gives `33333`, `100001` for 2 nights gives `50001`.
 *
 * Give a valid `AmountMinor` and 1 to {@link STAY_NIGHTS_MAX} nights: the offer schema checks
 * both before it calls this function.
 */
export function perNightMinor(amountMinor: number, nights: number): number {
  return Math.floor((amountMinor * 2 + nights) / (nights * 2));
}

/**
 * `StayDetails` (ADR-003 §3). TIP-205 fills it and adds `per_night_minor`: the offer price for
 * one night ({@link perNightMinor}), shown as a detail. It is optional, so a stay source that
 * does not set it (TIP-213) stays valid. When it is set, the offer check requires the exact value.
 */
export const stayDetailsSchema = z
  .strictObject({
    check_in: dateSchema,
    check_out: dateSchema,
    nights: z.number().int().min(1).max(STAY_NIGHTS_MAX),
    adults: z.number().int().min(1).max(9),
    rooms: z.number().int().min(1).max(9),
    property_type: z.enum(PROPERTY_TYPES),
    free_cancellation: z.boolean().nullable(),
    free_cancel_until: dateSchema.nullable(),
    /** The provider's own 0–10 score, never a Google rating. */
    review_score: z.number().min(0).max(10).nullable(),
    /** The price of one night, in minor units: `price.amount_minor` / `nights`, rounded (TIP-205). */
    per_night_minor: z.number().int().min(0).max(AMOUNT_MINOR_MAX).optional(),
  })
  .refine((stay) => Date.parse(stay.check_out) - Date.parse(stay.check_in) === stay.nights * 86_400_000, {
    message: "nights must equal the days from check_in to check_out.",
    path: ["nights"],
  });

/** A `StayDetails` value. */
export type StayDetails = z.infer<typeof stayDetailsSchema>;

function uniqueList<T extends z.ZodType>(item: T) {
  return z.array(item).refine((list) => new Set(list).size === list.length, { message: "Must not repeat a code." });
}

const commonShape = {
  offer_id: offerIdSchema,
  /** Built by Tipster from structured fields (ADR-003 §8). Provider text in it is sanitized. */
  title: text120Schema,
  price: offerPriceSchema,
  source: offerSourceSchema,
  /** When the provider saw the price, in UTC (ADR-003 §4). */
  fetched_at: timestampSchema,
  /** `fetched_at` in the region time zone with its offset. Output only. */
  fetched_at_local: localTimestampSchema,
  provider_time: providerTimeSchema,
  freshness: freshnessSchema,
  /** https only, host on the source allowlist (ADR-003 §8). */
  link: urlSchema,
  link_kind: z.enum(LINK_KINDS),
  /** Always false on an offer. Views derive it from `Price.source` (ADR-003 §12 C4). */
  logged_by_user: z.literal(false),
  warnings: uniqueList(offerWarningSchema),
  text_flags: uniqueList(textFlagSchema),
};

const flightOfferShape = z.strictObject({ ...commonShape, kind: z.literal("flight"), details: flightDetailsSchema });
const stayOfferShape = z.strictObject({ ...commonShape, kind: z.literal("stay"), details: stayDetailsSchema });

/** Checks the rules across fields of one offer. */
function checkOffer(offer: z.infer<typeof flightOfferShape> | z.infer<typeof stayOfferShape>, ctx: z.RefinementCtx): void {
  if (offer.price.tax_included === offer.warnings.includes("TAX_EXCLUDED")) {
    ctx.addIssue({ code: "custom", path: ["warnings"], message: "TAX_EXCLUDED must be set exactly when tax_included is false." });
  }
  if (offer.freshness === "fresh" && offer.warnings.includes("PROVIDER_TIME_INVALID")) {
    ctx.addIssue({ code: "custom", path: ["freshness"], message: "An offer with PROVIDER_TIME_INVALID is never fresh." });
  }
  if (localToEpoch(offer.fetched_at_local) !== Math.floor(Date.parse(offer.fetched_at) / 1000) * 1000) {
    ctx.addIssue({ code: "custom", path: ["fetched_at_local"], message: "fetched_at_local must name the same second as fetched_at." });
  }
  if (offer.kind === "stay") {
    const perNight = offer.details.per_night_minor;
    if (perNight !== undefined && perNight !== perNightMinor(offer.price.amount_minor, offer.details.nights)) {
      ctx.addIssue({ code: "custom", path: ["details", "per_night_minor"], message: "per_night_minor must be the price divided by the nights, rounded." });
    }
  }
}

/** `Offer` (ADR-003 §3): one priced search result. */
export const offerSchema = z.discriminatedUnion("kind", [flightOfferShape, stayOfferShape]).superRefine(checkOffer);

/** An `Offer` value. */
export type Offer = z.infer<typeof offerSchema>;

/** A flight `Offer`. */
export type FlightOffer = Extract<Offer, { kind: "flight" }>;

/** A stay `Offer`. */
export type StayOffer = Extract<Offer, { kind: "stay" }>;
