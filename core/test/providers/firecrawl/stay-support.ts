// TIP-205: shared helpers of the stay source tests. Offline: every request goes to the test
// MockAgent with a fictional key, or to fixture replay.
import * as nodeFs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "vitest";
import type { Env } from "../../../src/env.js";
import { BudgetGuard } from "../../../src/net/budget/guard.js";
import { UsageLog, usageFileName } from "../../../src/net/budget/usage-log.js";
import { PriceCache } from "../../../src/net/cache/index.js";
import type { SourceContext } from "../../../src/prices/source.js";
import { createFixtureReplay } from "../../../src/providers/firecrawl/replay.js";
import { liveEnv, replySequence, type Captured } from "../../net/support.js";
import { loadFixture, type Fixture } from "../../support/fixtures.js";
import { testNetGuard } from "../../support/net.js";

export const ORIGIN = "https://api.firecrawl.dev";

/** The test clock: 5 minutes after the synthetic observed_at_ms (09:55Z). */
export const NOW = new Date("2026-12-03T10:00:00.000Z");
export const OBSERVED = "2026-12-03T09:55:00.000Z";
export const OBSERVED_LOCAL = "2026-12-03T15:25:00+05:30";

/** The fixtures and data folder of one test file. */
export interface StayTestKit {
  fixture(name: string): Fixture;
  /** The provider data inside a fixture's Firecrawl wrapper, as a copy. */
  dataOf(name: string): Record<string, unknown>;
  /** Replies with the responses of the named fixtures, in order, and records the requests. */
  reply(...names: string[]): Captured[];
  /** Replies with provider data in the Firecrawl wrapper. */
  replyData(...data: unknown[]): Captured[];
  context(options?: ContextOptions): SourceContext;
  fixtureContext(names: string[], now?: Date): SourceContext;
  usageLines(): Promise<Record<string, unknown>[]>;
  dataDir(): string;
}

export interface ContextOptions {
  env?: Env;
  now?: Date;
  runCap?: number;
  cache?: PriceCache | null;
  guard?: BudgetGuard;
  extra?: Partial<SourceContext>;
}

/** The Firecrawl wrapper around provider data (TIP-202 notes). */
export function wrapped(data: unknown, extra: Record<string, unknown> = {}): unknown {
  return { success: true, data: { alexandria: [{ success: true, data, ...extra }] } };
}

/** The parsed JSON body of a captured request. */
export function requestBody(captured: Captured): unknown {
  return JSON.parse(captured.body) as unknown;
}

/** The item at `index`. Throws when the list is shorter, so a test fails with a clear message. */
export function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) {
    throw new Error(`No item at index ${String(index)}.`);
  }
  return value;
}

/** Sets up a temporary data folder per test and returns the helpers for one fixture folder. */
export function stayTestKit(capability: string): StayTestKit {
  let dataDir = "";

  beforeEach(async () => {
    dataDir = await nodeFs.mkdtemp(path.join(os.tmpdir(), "tipster-stays-"));
  });

  afterEach(async () => {
    testNetGuard().assertNoPendingInterceptors();
    await nodeFs.rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
  });

  const fixture = (name: string): Fixture => loadFixture("firecrawl", capability, name);

  const context = (options: ContextOptions = {}): SourceContext => {
    const now = options.now ?? NOW;
    const guard = options.guard ?? new BudgetGuard({ usage: new UsageLog(dataDir), now: () => now });
    return {
      env: options.env ?? liveEnv({ TIPSTER_DATA_DIR: dataDir }),
      now: () => now,
      guard,
      run: guard.openRun(options.runCap),
      cache: options.cache === undefined ? new PriceCache({ dataDir }) : options.cache,
      planId: "plan_j5",
      http: { sleep: () => Promise.resolve(), timeoutMs: 2_000 },
      ...options.extra,
    };
  };

  return {
    fixture,
    dataOf(name) {
      const body = fixture(name).response.body as { data: { alexandria: [{ data: Record<string, unknown> }] } };
      return structuredClone(body.data.alexandria[0].data);
    },
    reply(...names) {
      return replySequence(
        ORIGIN,
        names.map((name) => {
          const { status, body } = fixture(name).response;
          return [status, body] as const;
        }),
      );
    },
    replyData(...data) {
      return replySequence(
        ORIGIN,
        data.map((item) => [200, wrapped(item)] as const),
      );
    },
    context,
    fixtureContext(names, now = NOW) {
      return context({
        env: { TIPSTER_FIXTURE_MODE: "1", TIPSTER_DATA_DIR: dataDir },
        now,
        extra: { fixtures: createFixtureReplay(names.map((name) => fixture(name))) },
      });
    },
    async usageLines() {
      const text = await nodeFs.readFile(path.join(dataDir, usageFileName("2026-12")), "utf8");
      return text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    dataDir: () => dataDir,
  };
}
