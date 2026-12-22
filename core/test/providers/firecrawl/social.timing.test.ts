// TIP-224: worst cases for the social text masks. A timing test: it runs in `npm run test:timing`,
// outside the coverage run. Each case runs once untimed, then 5 times, and the median must stay
// under the limit. A pattern that backtracks, or a clean-and-mask loop that runs once per
// character, makes every run slow.
import { describe, expect, it } from "vitest";
import { cleanSocialText, dateRegionOf, textPartsOf } from "../../../src/providers/firecrawl/social.js";

const LIMIT_MS = 500;
const RUNS = 5;

/** The two cleanings of the mask cases, with no cut before the masks end. */
function cleanTwice(input: string): void {
  cleanSocialText(input);
  cleanSocialText(input, 2_000);
}

/** The median time of {@link RUNS} calls of `work` on `input`. */
function medianMs(input: string, work: (input: string) => void = cleanTwice): number {
  const clean = (): void => {
    work(input);
  };
  clean();
  const times: number[] = [];
  for (let run = 0; run < RUNS; run += 1) {
    const start = performance.now();
    clean();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(RUNS / 2)] ?? Number.POSITIVE_INFINITY;
}

const fill = (unit: string): string => unit.repeat(Math.ceil(20_000 / unit.length));

const WORST_CASES: readonly (readonly [string, string])[] = [
  ["single digits", fill("1 ")],
  ["one long digit group", fill("1234567890")],
  ["joins of 5 characters", fill("1-----")],
  ["digits and long separators", fill("1....")],
  ["dates", fill("12/12 ")],
  ["glued pairs", fill("06.12.34.")],
  ["times before pm", `${fill("11.00 - ")}7pm`],
  ["prefix characters", fill("+(")],
  ["one long word", "a".repeat(20_000)],
  ["a@ pairs", fill("a@")],
  ["@ only", "@".repeat(20_000)],
  ["a handle of dots", `@${".".repeat(20_000)}`],
  ["dots after a name", `@a${".".repeat(20_000)}b`],
  ["handles joined by +", fill("@a+")],
  ["a user prefix", fill("u/")],
  ["short user names", fill("u/abc ")],
  ["markup after a user name", `u/abc${fill("(x)")}`],
  ["markup after a handle", fill("@a(x)")],
  ["fullwidth markup", fill("［］（）")],
  ["characters that NFKC makes longer", "ﷺ".repeat(20_000)],
  ["nested fullwidth entities", `&${fill("#65286;")}#64;x`],
  ["digits and letters that join", fill("1\u30FC")],
  ["a long e-mail local part", `${fill("a.")}@`],
  ["entities that social text decodes", fill("&commat;")],
  ["profile links", fill("linktr.ee/ ")],
  ["a profile domain inside a word", fill("alinktr.ee/")],
  ["user paths", fill("user/")],
  // TIP-227 items 11, 12, 14, 15 and 23.
  ["digit groups joined by long separators", fill(`98765 ${"-".repeat(60)} `)],
  ["digit groups joined by long separators with no space", fill(`9${".".repeat(60)}`)],
  ["a digit and a long separator run with no digit after it", fill(`1${"-".repeat(60)}a`)],
  ["a digit and a long run of spaces and dashes", fill(`1${" -".repeat(60)}a`)],
  ["bracketed at", fill("[at]")],
  ["bracketed at and dot with spaces", fill(" ( at ) x { dot } ")],
  ["brackets with long space runs", fill(`[${" ".repeat(60)}`)],
  ["other entities", fill("&figdash;")],
  ["bracketed at with tabs and zero-width spaces", fill("a\t\u200b[\u200bat\t]\u200b\t")],
  ["brackets with long tab and zero-width runs", fill(`[${"\t\u200b".repeat(30)}`)],
  ["bracket entities", fill("&lsqb;at&rsqb;")],
  ["times and day-months", fill("9.45 8.12 ")],
  ["user paths with names", fill("user/abc/")],
];

describe("social text masks speed", () => {
  it.each(WORST_CASES)("cleans %s in time", (_label, input) => {
    expect(medianMs(input)).toBeLessThan(LIMIT_MS);
  });
});

// TIP-225: the text parts of a post also parse the event dates.
describe("social text parts speed", () => {
  const anchor = { ...dateRegionOf("in"), postedAt: "2026-12-06T08:00:00.000Z" };
  const parts = (input: string): void => {
    textPartsOf(input, anchor);
  };

  it.each([...WORST_CASES, ["long date ranges", fill("13-26 Dec ")] as const])("reads %s in time", (_label, input) => {
    expect(medianMs(input, parts)).toBeLessThan(LIMIT_MS);
  });
});
