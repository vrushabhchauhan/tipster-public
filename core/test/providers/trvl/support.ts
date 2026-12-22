// Test helpers of the trvl price sources (TIP-211). The runner here starts no process: it
// records each call and answers with the next outcome.
import os from "node:os";
import { expect } from "vitest";
import type { Env } from "../../../src/env.js";
import { BudgetGuard } from "../../../src/net/budget/guard.js";
import { UsageLog } from "../../../src/net/budget/usage-log.js";
import type { SourceContext } from "../../../src/prices/source.js";
import { TrvlError, type TrvlDeps, type TrvlReason } from "../../../src/providers/trvl/common.js";
import type { TrvlCall, TrvlOutcome } from "../../../src/providers/trvl/process.js";
import { liveEnv } from "../../net/support.js";
import { loadTrvlFixture } from "../../support/fixtures.js";

export const NOW = new Date("2026-12-04T10:00:00.000Z");

/** A live env with the trvl setting on, a home folder and a PATH. It also holds the fictional test keys. */
export function trvlEnv(extra: Env = {}): Env {
  return liveEnv({ TIPSTER_TRVL_ENABLED: "true", PATH: "/usr/local/bin", HOME: "/home/tester", ...extra });
}

/** A context whose guard and cache the trvl sources never use. */
export function context(env: Env = trvlEnv()): SourceContext {
  const guard = new BudgetGuard({ usage: new UsageLog(os.tmpdir()), now: () => NOW });
  return { env, now: () => NOW, guard, run: guard.openRun(), cache: null, planId: "plan_j5" };
}

/** A runner that answers each call with the next outcome and records the calls. */
export function fakeRunner(outcomes: readonly TrvlOutcome[]): TrvlDeps & { calls: TrvlCall[] } {
  const calls: TrvlCall[] = [];
  const queue = [...outcomes];
  return {
    calls,
    timeoutMs: 30_000,
    run: (call) => {
      calls.push(call);
      const next = queue.shift();
      if (next === undefined) {
        throw new Error("No outcome left for a trvl call.");
      }
      return Promise.resolve(next);
    },
  };
}

/** The outcome of a fixture: its exit code and its stdout as JSON text. */
export function outcomeOf(capability: "flights" | "hotels", name: string): TrvlOutcome {
  const { response } = loadTrvlFixture(capability, name);
  return { kind: "exit", code: response.exit_code, stdout: JSON.stringify(response.stdout) };
}

/** The stdout of a fixture, as a fresh copy. */
export function stdoutOf(capability: "flights" | "hotels", name: string): Record<string, unknown> {
  return structuredClone(loadTrvlFixture(capability, name).response.stdout) as Record<string, unknown>;
}

/** An exit-0 outcome with `stdout` as JSON. */
export function exitWith(stdout: unknown): TrvlOutcome {
  return { kind: "exit", code: 0, stdout: JSON.stringify(stdout) };
}

/** The TrvlError of a failed promise, checked for its code and reason. */
export async function trvlFailure(promise: Promise<unknown>, code: string, reason: TrvlReason): Promise<TrvlError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(TrvlError);
  const failure = error as TrvlError;
  expect(failure.code).toBe(code);
  expect(failure.reason).toBe(reason);
  return failure;
}

export function at<T>(list: readonly T[], index: number): T {
  const value = list[index];
  if (value === undefined) {
    throw new Error(`No item at index ${String(index)}.`);
  }
  return value;
}
