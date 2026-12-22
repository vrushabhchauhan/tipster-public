// TIP-211: the shared trvl run (common.ts): the gate, the child env and the error reasons that
// TIP-218 reads. The runner is injected, so no test starts a process.
import { describe, expect, it } from "vitest";
import {
  DEFAULT_TRVL_DEPS,
  TRVL_FIXED_ENV,
  TRVL_REASON_CODES,
  TrvlError,
  envValue,
  runTrvl,
  trvlEnv as childEnv,
  type TrvlReason,
} from "../../../src/providers/trvl/common.js";
import { spawnTrvl, type TrvlOutcome } from "../../../src/providers/trvl/process.js";
import { at, fakeRunner, trvlEnv, trvlFailure } from "./support.js";

const SOURCE = "trvl:flights" as const;

describe("runTrvl", () => {
  it.each([
    ["no trvl on PATH", { kind: "not_installed" }, "AUTH_MISSING", "NOT_INSTALLED"],
    ["a failed start", { kind: "spawn_failed" }, "UPSTREAM_ERROR", "SPAWN_FAILED"],
    ["the time limit", { kind: "timeout" }, "TIMEOUT", "TIMEOUT"],
    ["too much output", { kind: "too_large" }, "SCHEMA_DRIFT", "OUTPUT_TOO_LARGE"],
    ["a failed stdout read", { kind: "read_failed" }, "UPSTREAM_ERROR", "READ_FAILED"],
    ["exit code 1", { kind: "exit", code: 1, stdout: "{}" }, "UPSTREAM_ERROR", "EXIT_CODE"],
    ["a signal", { kind: "exit", code: null, stdout: "" }, "UPSTREAM_ERROR", "EXIT_CODE"],
    ["text that is not JSON", { kind: "exit", code: 0, stdout: "Found 3 flights" }, "SCHEMA_DRIFT", "BAD_OUTPUT"],
  ] as const)("maps %s", async (_label, outcome: TrvlOutcome, code, reason: TrvlReason) => {
    const error = await trvlFailure(runTrvl(SOURCE, ["flights"], trvlEnv(), fakeRunner([outcome])), code, reason);
    expect(error.message).toBe(`trvl:flights: ${code} (${reason})`);
    expect(error.source).toBe(SOURCE);
  });

  it("returns the parsed stdout of exit code 0", async () => {
    const deps = fakeRunner([{ kind: "exit", code: 0, stdout: '{"success":true}' }]);
    expect(await runTrvl(SOURCE, ["flights", "BOM"], trvlEnv(), deps)).toEqual({ success: true });
    expect(at(deps.calls, 0).args).toEqual(["flights", "BOM"]);
  });

  it("marks the reasons of a run that started as sent, and the others as not sent", () => {
    expect(new TrvlError("TIMEOUT", SOURCE).sent).toBe(true);
    expect(new TrvlError("NOT_INSTALLED", SOURCE).sent).toBe(false);
    expect(new TrvlError("TIMEOUT", SOURCE).retryable).toBe(true);
    expect(new TrvlError("DISABLED", SOURCE).retryable).toBe(false);
    expect(Object.keys(TRVL_REASON_CODES)).toHaveLength(10);
  });

  it("uses the real runner and a 30 s limit by default", () => {
    expect(DEFAULT_TRVL_DEPS).toEqual({ run: spawnTrvl, timeoutMs: 30_000 });
  });
});

describe("trvlEnv (the child env)", () => {
  it("keeps only the passed names that are set, then sets telemetry off and browser access off", () => {
    const env = childEnv({
      PATH: "C:\\bin",
      USERPROFILE: "D:\\profiles\\one",
      TEMP: "",
      SERPAPI_API_KEY: "test-serpapi-key-not-real",
      TRVL_NO_TELEMETRY: "0",
      TRVL_TELEMETRY_ENDPOINT: "https://example.test/collect",
      TIPSTER_TRVL_ENABLED: "true",
    });
    expect(env).toEqual({ PATH: "C:\\bin", USERPROFILE: "D:\\profiles\\one", ...TRVL_FIXED_ENV });
    expect(env.TRVL_NO_TELEMETRY).toBe("1");
  });

  it("finds env names without case, and the exact name wins (M2-CEO-16)", () => {
    expect(childEnv({ Path: "tools-folder", SystemRoot: "windows-folder", userprofile: "profile-folder" })).toEqual({
      PATH: "tools-folder",
      SYSTEMROOT: "windows-folder",
      USERPROFILE: "profile-folder",
      ...TRVL_FIXED_ENV,
    });
    expect(envValue({ Path: "lower", PATH: "exact" }, "PATH")).toBe("exact");
    expect(envValue({ Other: "x" }, "PATH")).toBeUndefined();
  });

  it("names the three telemetry switches of the trvl README", () => {
    expect(TRVL_FIXED_ENV).toMatchObject({ TRVL_NO_TELEMETRY: "1", NO_TELEMETRY: "1", DO_NOT_TRACK: "1" });
    expect(Object.isFrozen(TRVL_FIXED_ENV)).toBe(true);
  });
});
