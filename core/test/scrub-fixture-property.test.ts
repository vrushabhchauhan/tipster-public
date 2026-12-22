// TIP-515, ruling 9: the rules that read escapes (pass 2) only remove digits from the output of the
// rules that do not (pass 1). Every string here is random and made up. The seed is fixed.
import { describe, expect, it } from "vitest";
import { scrubPlainString, scrubString } from "../scripts/scrub-fixture.js";

const raw = String.raw;
const CASES = 4_000;

/** A small random generator (mulberry32), so each run reads the same strings. */
function randomizer(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
  };
}

// The links of each rule that has a form for escaped separators.
const LINKS: [string, string[]][] = [
  ["wa.me", ["https://wa.me/", raw`https:\/\/wa.me\/`, raw`https:\\/\\/wa.me\\/`, raw`\nwa.me\u002f`]],
  [
    "WhatsApp send",
    [
      "https://api.whatsapp.com/send?phone=",
      raw`https:\/\/api.whatsapp.com\/send?phone=`,
      raw`whatsapp:\/\/send\u003ftext=hi\u0026phone\u003d`,
    ],
  ],
  ["phone=", ["?phone=", raw`\u0026phone=`, raw`\\u0026phone\u003d`, raw`https:\/\/example.test\/c?phone\u003d`]],
  ["tel:", ["tel:", raw`tel\u003a`, raw`\u0022callto\u003A`, raw`\nsms:`, raw`smsto\u003a`]],
  ["URL path", ["https://example.test/c/", raw`https:\/\/example.test\/c\/`, raw`https\u003a\u002f\u002fexample.test\u002fc\u002f`]],
  ["team", ["/app/t/", raw`\/app\/t\/`, raw`\u002fapp\u002ft\u002f`, raw`\\/app\\/t\\/`]],
];
const STARTS = ["", "+", raw`\u002b`, "%2B", "(", "+(", "00", "0", "9", "919"];
const JOINTS = [" ", " ", "-", ".", "", "", "%20", "%2520", " (", ") ", "  ", "+", "\u00a0", "/", raw`\u0020`, raw`\/`, "a", ":", "@"];
const ENDS = ["", " adults", raw`\n5 stars`, "&text=hi", '"}', " 2 adults", ", 5", "@corp.test 12", raw`\/x`, "a1b2c3d4-1234-4234-8234-123456789012"];
const PLACEHOLDERS = ["[PHONE]", "[IP]", "[REDACTED]", "192.0.2.17", "+4420"];

/** The digits of a text, without those of the opaque token, which come from a hash and not from the input. */
function digitsOf(text: string): string {
  return text.replace(/OPAQUE-REMOVED-\d{10}/g, "").replace(/\D/g, "");
}

function isSubsequence(part: string, whole: string): boolean {
  let found = 0;
  for (const char of whole) {
    if (char === part[found]) {
      found += 1;
    }
  }
  return found === part.length;
}

describe("TIP-515 ruling 9: pass 2 only removes digits from the output of pass 1", () => {
  it.each(LINKS)("%s links", (_name, links) => {
    const below = randomizer(515);
    const pick = (list: readonly string[]): string => list[below(list.length)] ?? "";
    const number = (): string => {
      let text = pick(STARTS);
      if (below(4) === 0) {
        // A whole number of 10 to 15 digits with no separators.
        return `${text}${pick(["6", "9", "44"])}${String(below(10 ** 5)).padStart(5, "0")}${String(10 ** (3 + below(6)))}`;
      }
      for (let group = 1 + below(5); group > 0; group -= 1) {
        text += below(12) === 0 ? pick(PLACEHOLDERS) : String(below(10 ** (1 + below(6))));
        text += group > 1 ? pick(JOINTS) : "";
      }
      return text;
    };
    let changed = 0;
    for (let index = 0; index < CASES; index += 1) {
      const input = `${pick(links)}${number()}${pick(ENDS)}${below(4) === 0 ? ` ${pick(links)}${number()}` : ""}`;
      const plain = scrubPlainString(input);
      const output = scrubString(input);
      expect(isSubsequence(digitsOf(output), digitsOf(plain)), `${input} | pass 1: ${plain} | result: ${output}`).toBe(true);
      expect(scrubString(output), input).toBe(output);
      // No placeholder is cut: without the whole ones, no part of one is left.
      expect(output.replace(/\[(?:PHONE|IP|REDACTED|EMAIL)\]/g, ""), input).not.toMatch(/[[\]]|PHONE|REDACTED|EMAIL/);
      changed += output === plain ? 0 : 1;
    }
    // The strings reach pass 2.
    expect(changed).toBeGreaterThan(CASES / 20);
  });
});
