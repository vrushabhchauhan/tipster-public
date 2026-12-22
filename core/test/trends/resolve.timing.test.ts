// TIP-307 item 26: the name and date rules run in linear time on a 400-unit excerpt.
// TIP-223: a timing test. It runs in `npm run test:timing`, outside the coverage run, because
// coverage instrumentation slows the timed code about 2.5 times.
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { cleanName, extractDates, normalizeKey, sentenceFacts, sentencesOf } from "../../src/trends/index.js";
import { NOW } from "./resolve-support.js";

describe("linear time on a 400-unit excerpt (item 26)", () => {
  const ANCHOR = { postedAt: NOW, timeZone: "Asia/Kolkata" };
  const WORST = [
    "1-".repeat(200),
    "13 ".repeat(133),
    "1st to ".repeat(57),
    "next ".repeat(80),
    "15/12/".repeat(66),
    "December ".repeat(44),
    "1".repeat(400),
    `${" ".repeat(398)}1-`,
    "A ".repeat(200),
    "Cafe ".repeat(80),
    "& ".repeat(200),
    "Aa&".repeat(133),
    ".!? ".repeat(100),
    "'s".repeat(200),
    "#@[".repeat(133),
  ];

  function runAll(): void {
    for (const text of WORST) {
      extractDates(text, ANCHOR);
      for (const sentence of sentencesOf(text)) {
        sentenceFacts(sentence);
      }
      normalizeKey(text);
      cleanName(text);
    }
  }

  it("runs the worst cases under 50 ms in total", () => {
    for (const text of WORST) {
      expect(text.length).toBeLessThanOrEqual(400);
    }
    runAll();
    const start = performance.now();
    runAll();
    expect(performance.now() - start).toBeLessThan(50);
  });
});
