/** U+2212 MINUS SIGN, as in the J4 journey ("Meera −₹3,450"). */
export const MINUS = "−";

/** India Standard Time is UTC+05:30 with no daylight saving time. */
const IST_OFFSET_MINUTES = 330;
const MINUTES_PER_DAY = 1440;

const formatters = new Map<string, Intl.NumberFormat>();

/**
 * One cached en-IN currency formatter per currency. `stripIfInteger` drops ".00" from whole
 * amounts, so ₹6,150.00 shows as ₹6,150 (the J4 journey text), and ₹1,23,456.78 keeps its paise.
 */
function formatter(currency: string): Intl.NumberFormat {
  let found = formatters.get(currency);
  if (found === undefined) {
    found = new Intl.NumberFormat("en-IN", { style: "currency", currency, trailingZeroDisplay: "stripIfInteger" });
    formatters.set(currency, found);
  }
  return found;
}

/**
 * Formats an amount in minor units (paise for INR) with `Intl.NumberFormat("en-IN")` in the given
 * currency. The amount becomes an exact decimal string with `BigInt` arithmetic before
 * formatting, so no floating-point value holds money at any step. A negative amount gets U+2212.
 * v1 currencies all have 2 minor-unit digits (M1-CEO-4).
 *
 * @throws RangeError when `amountMinor` is not a safe integer.
 */
export function formatMoney(amountMinor: number, currency: string): string {
  if (!Number.isSafeInteger(amountMinor)) {
    throw new RangeError("An amount must be a safe integer in minor units.");
  }
  const negative = amountMinor < 0;
  const units = BigInt(Math.abs(amountMinor));
  const decimal = `${(units / 100n).toString()}.${(units % 100n).toString().padStart(2, "0")}` as `${number}`;
  const text = formatter(currency).format(decimal);
  return negative ? `${MINUS}${text}` : text;
}

/** Like {@link formatMoney}, with "+" before a credit. 0 has no sign. */
export function formatSignedMoney(amountMinor: number, currency: string): string {
  const text = formatMoney(amountMinor, currency);
  return amountMinor > 0 ? `+${text}` : text;
}

/**
 * Shows a UTC timestamp as "HH:MM IST" (ADR-002 §1: views show timestamps in the region time
 * zone, IST for `in`). Integer arithmetic on the fixed +05:30 offset, so the result does not
 * depend on the ICU data of the Node version.
 *
 * @throws RangeError when `timestamp` does not parse.
 */
export function formatFetchedTime(timestamp: string): string {
  const ms = Date.parse(timestamp);
  if (Number.isNaN(ms)) {
    throw new RangeError("A timestamp must be an ISO 8601 date and time.");
  }
  const minutes = (Math.floor(ms / 60_000) + IST_OFFSET_MINUTES) % MINUTES_PER_DAY;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)} IST`;
}
