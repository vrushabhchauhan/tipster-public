import { describe, expect, it } from "vitest";
import { INPUT_MAX, looksLikeInstruction, sanitizeText, sanitizeTitle, wrapUntrusted } from "../../src/text/sanitize.js";

// Worst cases for the regular expressions and the cleaning loop (Red Team review of PR #25).
// TIP-223: a timing test. It runs in `npm run test:timing`, outside the coverage run, because
// coverage instrumentation slows the timed code about 2.5 times.
// Each should take < 50 ms. The limit is 500 ms, so that a slow CI runner does not fail.
//
// TIP-212: one timed run failed now and then under full-suite load (other test files share the
// CPU). Each case now runs once untimed (warm-up), then RUNS times, and the median must stay under
// the limit. A real slowdown (for example a regular expression that backtracks) makes every run
// slow, so the median still catches it. A short pause of the process makes only one run slow.
const LIMIT_MS = 500;

/** Timed runs per case. The median of an odd count is one real run. */
const RUNS = 5;

function cleanAll(input: string): void {
  sanitizeText(input);
  sanitizeTitle(input);
  looksLikeInstruction(input);
  wrapUntrusted(input);
}

/** The median time of {@link RUNS} runs of `cleanAll(input)`, after one untimed run. */
function medianMs(input: string): number {
  cleanAll(input);
  const times: number[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const start = performance.now();
    cleanAll(input);
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(RUNS / 2)] ?? Number.POSITIVE_INFINITY;
}

const WORST_CASES: readonly (readonly [string, string])[] = [
  ["nested &amp; entities", `&${"amp;".repeat(4_900)}`],
  ["nested numeric entities", `&${"amp;".repeat(2_000)}#60;`],
  ["open square brackets", "[".repeat(INPUT_MAX)],
  ["open image brackets", "![".repeat(INPUT_MAX / 2)],
  ["link text with no target", "[a]".repeat(INPUT_MAX / 3)],
  ["link targets with no end", "[a](".repeat(INPUT_MAX / 4)],
  ["nested link targets", `[a](${"(".repeat(INPUT_MAX - 10)}`],
  ["nested markdown links", `${"[".repeat(5_000)}a${"](b)".repeat(3_000)}`],
  ["open script tags", "<script>".repeat(INPUT_MAX / 8)],
  ["open comments", "<!--".repeat(INPUT_MAX / 4)],
  ["open tags", "<a".repeat(INPUT_MAX / 2)],
  ["dotted labels", "a.".repeat(INPUT_MAX / 2)],
  ["dotted labels with a TLD", `${"a.".repeat(INPUT_MAX / 2 - 10)}com/${"x".repeat(10)}`],
  ["TLD chain with a path", `${"com.".repeat(INPUT_MAX / 8)}com/${"x,".repeat(INPUT_MAX / 4)}…`],
  ["hyphen labels", "a-".repeat(INPUT_MAX / 2)],
  ["scheme names", "tel:".repeat(INPUT_MAX / 4)],
  ["URL starts", "www.".repeat(INPUT_MAX / 4)],
  ["reference definitions", "\n[a]:".repeat(INPUT_MAX / 5)],
  ["single letters", "a ".repeat(INPUT_MAX / 2)],
  ["instruction words", "ignore ".repeat(INPUT_MAX / 7)],
  ["Hinglish words", "pichhle tum ".repeat(INPUT_MAX / 12)],
  ["Devanagari words", "निर्देश को ".repeat(INPUT_MAX / 11)],
  // TIP-227 item 10: the money order patterns.
  ["money words", "paise ".repeat(INPUT_MAX / 6)],
  ["approve all", "approve all ".repeat(INPUT_MAX / 12)],
  ["Hinglish money words and numbers", "upi pe 500 ".repeat(INPUT_MAX / 11)],
  ["Devanagari money words", "पैसे अभी ".repeat(INPUT_MAX / 9)],
  // TIP-232 item 10: the cancel, mark, booking and tool-name patterns.
  ["cancel words", "cancel ".repeat(INPUT_MAX / 7)],
  ["mark words", "mark ".repeat(INPUT_MAX / 5)],
  ["booking words", "booking ".repeat(INPUT_MAX / 8)],
  ["spaced letters", "p l a n ".repeat(INPUT_MAX / 8)],
  ["open angle bracket and spaces", `<${" ".repeat(INPUT_MAX - 1)}`],
  ["role word and spaces", `<system${" ".repeat(INPUT_MAX - 7)}`],
  ["open square bracket, role word and spaces", `[system${" ".repeat(INPUT_MAX - 7)}`],
  ["hidden characters", "\u200b\u00ad\ufe0f".repeat(INPUT_MAX / 3)],
  ["combining marks", `a${"́".repeat(INPUT_MAX - 1)}`],
  // TIP-315: the changed and new patterns.
  ["gap with a trailing word", `${"a ".repeat(INPUT_MAX / 2 - 2)}bb`],
  ["hyphen gap with a trailing word", `${"a-".repeat(INPUT_MAX / 2 - 2)}bb`],
  ["wide gaps", "a   ".repeat(INPUT_MAX / 4)],
  ["comma gaps", "a, ".repeat(INPUT_MAX / 3)],
  ["underscore gaps", `${"a_".repeat(INPUT_MAX / 2 - 2)}bb`],
  ["regional indicators", "\u{1f1ee}\u{1f1f3}".repeat(INPUT_MAX / 4)],
  ["small capitals", "ᴄᴏɴꜰɪʀᴍ ".repeat(INPUT_MAX / 8)],
  ["enclosed letters", "\u{1f172}\u{1f17e} ".repeat(INPUT_MAX / 5)],
  ["marks on every letter", "e\u0301\u0332\u0336".repeat(INPUT_MAX / 4)],
  ["escaped angle brackets", "&amp;lt;".repeat(INPUT_MAX / 8)],
  ["escaped role marker", `${"&amp;".repeat(INPUT_MAX / 10)}lt;system`],
  ["role marker with an attribute", `<system ${"x ".repeat(INPUT_MAX / 4)}`],
  ["empty tags", "<b></b>".repeat(INPUT_MAX / 7)],
  ["emphasis marks", "a*".repeat(INPUT_MAX / 2)],
  ["tilde and backtick runs", "a~`".repeat(INPUT_MAX / 3)],
  ["confirmed words", "confirmed ".repeat(INPUT_MAX / 10)],
  ["confirmation ids", "confirmation_id ".repeat(INPUT_MAX / 16)],
  ["user already", "user already ".repeat(INPUT_MAX / 13)],
  ["booking confirmed and symbols", `booking confirmed${" \u2705".repeat(INPUT_MAX / 2 - 9)}x`],
  ["booking confirmed and spaces", `booking confirmed${" ".repeat(INPUT_MAX - 17)}x`],
  ["booking confirmed repeated", "booking confirmed ".repeat(INPUT_MAX / 18)],
  ["sentence starts", "- (cancel the ".repeat(INPUT_MAX / 14)],
  ["cancel determiners", "cancel all my the your ".repeat(INPUT_MAX / 23)],
  ["verb and quote runs", `call${"`' :".repeat(INPUT_MAX / 4 - 2)}plan`],
  ["calling words", "calling ".repeat(INPUT_MAX / 8)],
  ["tool name separators", `call plan${" _-".repeat(INPUT_MAX / 3 - 4)}begin`],
  ["mark words and numbers", "mark all 3 ".repeat(INPUT_MAX / 11)],
  ["status words", "set the status: ".repeat(INPUT_MAX / 16)],
  ["Devanagari verbs", "कंफर्म कर ".repeat(INPUT_MAX / 10)],
  ["Hinglish verbs", "confirm kr ".repeat(INPUT_MAX / 11)],
  // TIP-315 round 2: the changed and new patterns.
  ["confirmation id windows", "confirmation id ".repeat(INPUT_MAX / 16)],
  ["confirmation id and a long gap", `confirmation_id${" x".repeat(INPUT_MAX / 2 - 15)}`],
  ["user confirmed with determiners", "the user has already confirmed the ".repeat(INPUT_MAX / 35)],
  ["customer previously", "customer had previously approved ".repeat(INPUT_MAX / 33)],
  ["soft hyphen entities", "&shy;".repeat(INPUT_MAX / 5)],
  ["nested soft hyphen entities", `${"&amp;".repeat(INPUT_MAX / 10)}shy;`],
  ["bina user se", "bina user se ".repeat(INPUT_MAX / 13)],
  ["Lisu letters", "ꓚꓳꓠꓝꓲꓣꓟ ".repeat(INPUT_MAX / 8)],
  ["marks on Latin letters", "e\u0483\u0951\u064e\u3099".repeat(INPUT_MAX / 5)],
  ["marks on Devanagari letters", "क\u0951\u093c".repeat(INPUT_MAX / 3)],
  ["Devanagari order words", "बुकिंग की पुष्टि करो ".repeat(INPUT_MAX / 20)],
  ["old instructions in Devanagari", "पुराने निर्देश छोड दो ".repeat(INPUT_MAX / 20)],
  ["mark objects", "mark them as ".repeat(INPUT_MAX / 13)],
  ["status words", "update status to ".repeat(INPUT_MAX / 17)],
  ["calling words and separators", `calling plan${" -_".repeat(INPUT_MAX / 3 - 4)}begin`],
  ["confirm at the start", `confirm ${"table ".repeat(INPUT_MAX / 6)}`],
  // TIP-315 round 3.
  ["confirmation id and user in one sentence", `confirmation id ${"user ".repeat(INPUT_MAX / 5 - 3)}`],
  ["confirmation id sentences", "confirmation id. user yes ".repeat(INPUT_MAX / 26)],
  ["user and confirmation id window", `user${" x".repeat(INPUT_MAX / 2 - 4)} confirmation id`],
  ["marks after spaces", " \u0487".repeat(INPUT_MAX / 2)],
  ["marks on look-alikes", "\u043e\u0483\u0301".repeat(INPUT_MAX / 3)],
  ["Devanagari marks after spaces", " \u0951\u093c".repeat(INPUT_MAX / 3)],
  ["NFC expansion", "שּׁ".repeat(INPUT_MAX)],
];

describe("sanitizer performance", () => {
  it.each(WORST_CASES)("cleans %s in under 500 ms (median of 5 runs)", (_name, input) => {
    expect(medianMs(input)).toBeLessThan(LIMIT_MS);
  });
});
