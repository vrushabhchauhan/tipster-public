// TIP-510 (R8): a long input must not make the scrubber slow. Each input has 60,000 characters of a
// shape that once made a pattern scan the whole run again from every word start.
import { describe, expect, it } from "vitest";
import { scrubString } from "../scripts/scrub-fixture.js";

// Same method as test/text/sanitize.timing.test.ts: one untimed warm-up run, then the median of 5 runs.
const LIMIT_MS = 500;
const RUNS = 5;

function medianMs(input: string): number {
  scrubString(input);
  const times: number[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const start = performance.now();
    scrubString(input);
    times.push(performance.now() - start);
  }
  return times.sort((a, b) => a - b)[Math.floor(RUNS / 2)] ?? Infinity;
}

const INPUTS: [string, string][] = [
  ["words joined by dashes", "ab-".repeat(20_000)],
  ["words joined by dots", "a.".repeat(30_000)],
  ["one run of digits", "0".repeat(60_000)],
  ["a JWT start repeated", "eyJ.".repeat(15_000)],
  ["scheme starts", "a-b://".repeat(10_000)],
  ["link starts", "http://".repeat(8_500)],
  ["slashes", "/".repeat(60_000)],
  ["team paths", "/app/t/".repeat(8_500)],
  ["phone links", "tel:1 ".repeat(10_000)],
  ["at signs", "a@".repeat(30_000)],
  ["digits and spaces", "1 ".repeat(30_000)],
];

describe("scrubString on a 60,000 character input", () => {
  it.each(INPUTS)("%s finishes well under a second", (_name, input) => {
    expect(input.length).toBeGreaterThanOrEqual(59_000);
    expect(medianMs(input)).toBeLessThan(LIMIT_MS);
  });
});
