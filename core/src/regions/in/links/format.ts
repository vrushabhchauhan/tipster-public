/**
 * Date and name formats for the route link builders (TIP-206). Sources:
 * docs/notes/tip-206.md.
 */
import { TEXT120_MAX, characterCount, isCalendarDate, isPlainText } from "../../../contracts/index.js";
import { RouteLinkError } from "./errors.js";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** Splits a checked `YYYY-MM-DD` date. Throws `INVALID_DATE` for any other value. */
function dateParts(date: string): { year: string; month: number; day: string } {
  if (!isCalendarDate(date)) {
    throw new RouteLinkError("INVALID_DATE", `The date "${date}" is not a real date as YYYY-MM-DD.`);
  }
  return { year: date.slice(0, 4), month: Number(date.slice(5, 7)), day: date.slice(8, 10) };
}

/** The redBus `onward` and `doj` format, for example `12-Dec-2026` (seen on redbus.in). */
export function redbusDate(date: string): string {
  const { year, month, day } = dateParts(date);
  return `${day}-${MONTHS[month - 1] as string}-${year}`;
}

/** The IRCTC search form format, for example `12/12/2026` (the form shows DD/MM/YYYY). */
export function irctcDate(date: string): string {
  const { year, month, day } = dateParts(date);
  return `${day}/${String(month).padStart(2, "0")}/${year}`;
}

/**
 * Checks a place name from the caller and returns it trimmed and in NFC. Throws
 * `INVALID_CITY_NAME` for an empty name, a name over 120 characters, or a name with a control
 * or hidden character (M1-CEO-5).
 */
export function placeName(name: string): string {
  const clean = name.normalize("NFC").trim();
  if (clean === "" || characterCount(clean) > TEXT120_MAX || !isPlainText(clean)) {
    throw new RouteLinkError("INVALID_CITY_NAME", "A place name must be 1 to 120 characters of plain text.");
  }
  return clean;
}

/** The key that decides whether two place names are the same place. */
export function placeKey(name: string): string {
  return placeName(name).toLowerCase();
}
