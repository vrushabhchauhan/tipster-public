import { z } from "zod";

/**
 * Largest amount in minor units: ₹10 crore in paise (ADR-002 §1 and C11). With at most
 * 500 items, every sum stays below 2^53, so balance sums can use `number`.
 */
export const AMOUNT_MINOR_MAX = 10_000_000_000;

/** The default trip currency (ADR-002 §1). */
export const DEFAULT_CURRENCY = "INR";

/**
 * Currencies that use 2 minor-unit digits in both ISO 4217 and Node's ICU currency data.
 * v1 accepts only these (ADR-002 §2, M1-CEO-4). Currencies with 0 digits (for example JPY) or
 * 3 digits (for example KWD), funds and metals are not in the list. The 15 codes where ISO 4217
 * and ICU disagree (AFN ALL COP HUF IDR IRR KPW LAK LBP MGA MMK PKR SOS SYP YER) are dropped,
 * because views format amounts with ICU data. RSD is dropped too: the ICU data in Node
 * 22.19.0 (the ADR-001 floor) gives it 0 digits. A test checks the list against ICU on every
 * Node version in CI.
 */
export const TWO_DECIMAL_CURRENCIES = [
  "AED", "AMD", "AOA", "ARS", "AUD", "AWG", "AZN", "BAM", "BBD", "BDT", "BGN", "BMD", "BND",
  "BOB", "BRL", "BSD", "BTN", "BWP", "BYN", "BZD", "CAD", "CDF", "CHF", "CNY", "CRC", "CUP",
  "CVE", "CZK", "DKK", "DOP", "DZD", "EGP", "ERN", "ETB", "EUR", "FJD", "FKP", "GBP", "GEL",
  "GHS", "GIP", "GMD", "GTQ", "GYD", "HKD", "HNL", "HTG", "ILS", "INR", "JMD", "KES", "KGS",
  "KHR", "KYD", "KZT", "LKR", "LRD", "LSL", "MAD", "MDL", "MKD", "MNT", "MOP", "MRU", "MUR",
  "MVR", "MWK", "MXN", "MYR", "MZN", "NAD", "NGN", "NIO", "NOK", "NPR", "NZD", "PAB", "PEN",
  "PGK", "PHP", "PLN", "QAR", "RON", "RUB", "SAR", "SBD", "SCR", "SDG", "SEK", "SGD",
  "SHP", "SLE", "SRD", "SSP", "STN", "SVC", "SZL", "THB", "TJS", "TMT", "TOP", "TRY", "TTD",
  "TWD", "TZS", "UAH", "USD", "UYU", "UZS", "VED", "VES", "WST", "XCD", "XCG", "ZAR", "ZMW",
  "ZWG",
] as const;

const TWO_DECIMAL_SET: ReadonlySet<string> = new Set(TWO_DECIMAL_CURRENCIES);

/** Returns true when `code` is in {@link TWO_DECIMAL_CURRENCIES}. */
export function isTwoDecimalCurrency(code: string): boolean {
  return TWO_DECIMAL_SET.has(code);
}

/**
 * `Currency` (ADR-002 §1): `^[A-Z]{3}$`, an ISO 4217 code with 2 minor-unit digits.
 * Any other code is `INVALID_INPUT` (ADR-002 §2).
 */
export const currencySchema = z
  .string()
  .regex(/^[A-Z]{3}$/, { message: "Must be a 3-letter ISO 4217 code in capitals." })
  .refine(isTwoDecimalCurrency, { message: "Must be a currency with 2 minor-unit digits." });

/** A `Currency` value (ADR-002 §1). */
export type Currency = z.infer<typeof currencySchema>;

/**
 * `AmountMinor` (ADR-002 §1): an integer in minor units (paise for INR), 1 to
 * {@link AMOUNT_MINOR_MAX}. Never a float, never 0, never negative.
 */
export const amountMinorSchema = z.number().int().min(1).max(AMOUNT_MINOR_MAX);

/** An `AmountMinor` value (ADR-002 §1). */
export type AmountMinor = z.infer<typeof amountMinorSchema>;

/**
 * A refunded amount in minor units: an integer, 0 to {@link AMOUNT_MINOR_MAX} (ADR-002 §1, L1-7).
 * The item schema also checks that it is at most the price amount.
 */
export const refundedAmountSchema = z.number().int().min(0).max(AMOUNT_MINOR_MAX);

/** A refunded amount in minor units. */
export type RefundedAmount = z.infer<typeof refundedAmountSchema>;

/** `Money` (plan TIP-102): an amount in minor units and its currency. */
export const moneySchema = z.strictObject({
  amount_minor: amountMinorSchema,
  currency: currencySchema,
});

/** A `Money` value. */
export type Money = z.infer<typeof moneySchema>;

/** Result of {@link parseAmount}. A failure message never holds the input text. */
export type ParseAmountResult =
  | { ok: true; money: Money }
  | { ok: false; code: "INVALID_INPUT"; message: string };

/** Longest amount text that {@link parseAmount} reads. Longer text fails before parsing. */
export const AMOUNT_TEXT_MAX = 64;

// "Rs" must be followed by a space or a digit and "INR" by a non-letter, so that a code such
// as "RSD" or "INRX" is not read as rupees.
// The rupee word ("rupee", "rupees", Hinglish "rupaye", "rupay") also means INR (TIP-109,
// M1-CEO-20), before a space or a digit, or at the end after the number.
const PREFIX_INR = /^(?:₹|rs\.?(?=\s|\d)|inr(?![a-z])|rup(?:ees?|aye|ay)(?=\s|\d))\s*/iu;
const SUFFIX_INR = /\s*(?<![a-z])rup(?:ees?|aye|ay)$/iu;
const PREFIX_CODE = /^([a-z]{3})\s+/iu;
const SUFFIX_CODE = /\s*\b([a-z]{3})$/iu;
const NUMBER = /^(\d[\d,]*)(?:\.(\d+))?\s*(k|l|lakhs?|lacs?|cr|crores?)?$/iu;
const PLAIN_DIGITS = /^\d+$/u;
const WESTERN_GROUPS = /^\d{1,3}(?:,\d{3})+$/u;
const INDIAN_GROUPS = /^\d{1,2}(?:,\d{2})*,\d{3}$/u;

const MULTIPLIERS: Readonly<Record<string, bigint>> = {
  k: 1_000n,
  l: 100_000n,
  lakh: 100_000n,
  lakhs: 100_000n,
  lac: 100_000n,
  lacs: 100_000n,
  cr: 10_000_000n,
  crore: 10_000_000n,
  crores: 10_000_000n,
};

function failure(message: string): ParseAmountResult {
  return { ok: false, code: "INVALID_INPUT", message };
}

/** Splits a leading or trailing currency marker from `text`. Returns null for two markers. */
function splitCurrency(text: string): { rest: string; currency: string | undefined } | null {
  let rest = text;
  let currency: string | undefined;
  const inr = PREFIX_INR.exec(rest);
  if (inr !== null) {
    currency = "INR";
    rest = rest.slice(inr[0].length);
  } else {
    const code = PREFIX_CODE.exec(rest);
    if (code !== null) {
      currency = code[0].trim().toUpperCase();
      rest = rest.slice(code[0].length);
    }
  }
  const rupee = SUFFIX_INR.exec(rest);
  if (rupee !== null) {
    return currency === undefined ? { rest: rest.slice(0, rest.length - rupee[0].length), currency: "INR" } : null;
  }
  const suffix = SUFFIX_CODE.exec(rest);
  // "1 lac" ends in a multiplier, not a currency code.
  if (suffix !== null && !(suffix[0].trim().toLowerCase() in MULTIPLIERS)) {
    if (currency !== undefined) {
      return null;
    }
    currency = suffix[0].trim().toUpperCase();
    rest = rest.slice(0, rest.length - suffix[0].length);
  }
  return { rest, currency };
}

function isGrouped(integer: string): boolean {
  return PLAIN_DIGITS.test(integer) || WESTERN_GROUPS.test(integer) || INDIAN_GROUPS.test(integer);
}

/**
 * Parses a user amount such as "₹4,200", "Rs 4200", "4.2k", "1.5 lakh" or "INR 4,200.50" into
 * {@link Money} in minor units (ADR-002 §2).
 *
 * - Currency: `₹`, `Rs`, `Rs.` or `INR` before the number mean INR. The rupee word (`rupee`,
 *   `rupees`, `rupaye`, `rupay`) before or after the number also means INR. A 3-letter ISO code
 *   before or after the number names that currency. With no marker, `defaultCurrency` applies.
 *   Two markers fail.
 * - Number: digits with optional Western (`420,000`) or Indian (`4,20,000`) grouping, an
 *   optional decimal part, and an optional `k`, `L`/`lakh`/`lac` or `cr`/`crore` multiplier.
 *   A trailing `/-` is ignored.
 * - The math is exact (`BigInt`). It never rounds: a result with a fraction of a minor unit
 *   fails, for example "4,200.505".
 * - The result must be a valid `AmountMinor` (1 to ₹10 crore) in a 2-digit currency.
 * - Text longer than {@link AMOUNT_TEXT_MAX} characters fails before parsing.
 *
 * @param text - The user's amount text.
 * @param defaultCurrency - The currency when the text names none, usually the trip currency.
 * @returns The money value, or a failure whose message never holds the input.
 */
export function parseAmount(text: string, defaultCurrency: string = DEFAULT_CURRENCY): ParseAmountResult {
  if (text.length > AMOUNT_TEXT_MAX) {
    return failure("The amount text is too long.");
  }
  const trimmed = text.trim().replace(/\s*\/-$/u, "");
  const split = splitCurrency(trimmed);
  if (split === null) {
    return failure("The amount names more than one currency.");
  }
  const currency = split.currency ?? defaultCurrency;
  if (!currencySchema.safeParse(currency).success) {
    return failure("The currency must be an ISO 4217 currency with 2 minor-unit digits.");
  }
  const match = NUMBER.exec(split.rest.trim());
  if (match === null) {
    return failure("The amount is not a number in a known format.");
  }
  const [, integer = "", fraction = "", unit = ""] = match;
  if (!isGrouped(integer)) {
    return failure("The amount has digit groups in an unknown format.");
  }
  const digits = BigInt(integer.replaceAll(",", "") + fraction);
  const scale = 10n ** BigInt(fraction.length);
  const multiplier = MULTIPLIERS[unit.toLowerCase()] ?? 1n;
  const numerator = digits * 100n * multiplier;
  if (numerator % scale !== 0n) {
    return failure("The amount has a fraction of a minor unit.");
  }
  const minor = numerator / scale;
  if (minor < 1n || minor > BigInt(AMOUNT_MINOR_MAX)) {
    return failure("The amount must be more than 0 and at most 10,000,000,000 minor units.");
  }
  return { ok: true, money: { amount_minor: Number(minor), currency } };
}
