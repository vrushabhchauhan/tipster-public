// TIP-223: timing tests stay out of the coverage run. Coverage instrumentation slows the timed
// code about 2.5 times, so a wall-clock limit belongs in a `*.timing.test.ts` file, which only
// `npm run test:timing` (vitest.timing.config.ts) runs.
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import mainConfig from "../vitest.config.js";
import timingConfig from "../vitest.timing.config.js";

const CORE = join(import.meta.dirname, "..");
const TIMING = "test/**/*.timing.test.ts";

/**
 * Files that name `performance.now` but check no speed: a busy wait that makes a time limit pass
 * (it checks a timer), and this guard, which searches for the name.
 */
const NOT_SPEED_CHECKS = new Set(["test/prices/runner.test.ts", "test/timing-split.test.ts"]);

function testFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) {
      return testFiles(path);
    }
    return entry.name.endsWith(".test.ts") ? [relative(CORE, path).replaceAll("\\", "/")] : [];
  });
}

describe("timing tests run outside the coverage run (TIP-223)", () => {
  it("the main config excludes the timing files, and the timing config runs only them with coverage off", () => {
    expect(mainConfig.test?.exclude).toContain(TIMING);
    expect(timingConfig.test?.include).toEqual([TIMING]);
    expect(timingConfig.test?.coverage?.enabled).toBe(false);
    expect(timingConfig.test?.fileParallelism).toBe(false);
  });

  it("every test file that reads performance.now is a timing file", () => {
    const offenders = testFiles(join(CORE, "test")).filter(
      (file) => !file.endsWith(".timing.test.ts") && !NOT_SPEED_CHECKS.has(file) && readFileSync(join(CORE, file), "utf8").includes("performance.now"),
    );
    expect(offenders).toEqual([]);
  });
});
