// M2-CEO-13: tool output wraps every item title, note and history summary in the TIP-215
// untrusted marker with source "trip". These helpers build and read that form in tests.
import { expect } from "vitest";

const OPEN = '<untrusted source="trip">';
const CLOSE = "</untrusted>";

/** The wrapped form of a trip text with no `&`, `<` or `>` in it. */
export function w(text: string): string {
  return `${OPEN}${text}${CLOSE}`;
}

/** The text inside the wrapper. Fails the test when the wrapper is missing. */
export function plain(text: string): string {
  expect(text.startsWith(OPEN) && text.endsWith(CLOSE), `not wrapped: ${text}`).toBe(true);
  return text.slice(OPEN.length, -CLOSE.length);
}

/** A text with every wrapper tag removed. */
export function unwrapAll(text: string): string {
  return text.replaceAll(OPEN, "").replaceAll(CLOSE, "");
}
