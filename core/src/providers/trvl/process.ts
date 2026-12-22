// The process runner of the trvl price sources (TIP-211, ADR-003 §2 and §6, M2-CEO-16).
//
// trvl is a local binary that the user installs (G1-3). Tipster does not bundle it. This file is
// the only place in src/ that may start a process (eslint.config.mjs). The rules:
// 1. The command is the absolute path that locate.ts finds on PATH, once per server start. The
//    current folder, relative PATH entries and folders that other users can write to are never
//    searched. No setting, tool input or model text can change the command or its path.
// 2. The arguments are a fixed list that the trvl sources build from checked query values. No
//    shell runs, so no argument is parsed as shell text.
// 3. The child gets only the env that the caller gives (common.ts builds it). It gets no
//    Tipster key.
// 4. stdin is closed, stderr is ignored, and stdout is read up to a size limit. At the time limit
//    or the size limit, the runner destroys stdout and sends SIGTERM, then SIGKILL after a grace
//    time on POSIX. On Windows a kill stops only the trvl process: a process that trvl started
//    itself can stay alive (docs/notes/tip-211.md).
import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";

import { locateTrvl } from "./locate.js";

/** One trvl run. */
export interface TrvlCall {
  /** The arguments after the command, for example `["flights", "HEL", "BCN", "2027-07-01", ...]`. */
  readonly args: readonly string[];
  /** The whole env of the child process. */
  readonly env: Readonly<Record<string, string>>;
  /** Milliseconds before the child is stopped. */
  readonly timeoutMs: number;
  /** Most bytes of stdout. More stops the child. */
  readonly maxBytes: number;
}

/**
 * What a trvl run gave:
 * - `exit`: the process ended. `code` is null when a signal stopped it.
 * - `not_installed`: no safe PATH folder holds the binary, or it is gone at start (ENOENT).
 * - `spawn_failed`: the process did not start for another reason.
 * - `timeout`: the time limit passed. The child was stopped.
 * - `too_large`: stdout passed the size limit. The child was stopped.
 * - `read_failed`: reading stdout failed. The child was stopped.
 */
export type TrvlOutcome =
  | { readonly kind: "exit"; readonly code: number | null; readonly stdout: string }
  | { readonly kind: "not_installed" }
  | { readonly kind: "spawn_failed" }
  | { readonly kind: "timeout" }
  | { readonly kind: "too_large" }
  | { readonly kind: "read_failed" };

/** Runs trvl once. Tests give their own runner, so no test starts a process. */
export type TrvlRunner = (call: TrvlCall) => Promise<TrvlOutcome>;

/** Milliseconds from SIGTERM to SIGKILL on POSIX. */
export const KILL_GRACE_MS = 2_000;

/** What the runner needs besides `spawn`. Tests give their own. */
export interface RunnerDeps {
  /** Finds the absolute path of the binary from the PATH value, or undefined. */
  readonly locate: (pathValue: string | undefined) => string | undefined;
  readonly platform: NodeJS.Platform;
  readonly killGraceMs: number;
}

/** Builds a runner. The promise of a run never rejects. */
export function createTrvlRunner(deps: RunnerDeps): TrvlRunner {
  return (call) =>
    new Promise<TrvlOutcome>((resolve) => {
      const command = deps.locate(call.env.PATH);
      if (command === undefined) {
        resolve({ kind: "not_installed" });
        return;
      }
      const child = startChild(command, call);
      if (child === undefined) {
        resolve({ kind: "spawn_failed" });
        return;
      }
      let done = false;
      // The time limit and the SIGKILL grace timer. The close event clears both.
      const timers: { limit?: ReturnType<typeof setTimeout>; kill?: ReturnType<typeof setTimeout> } = {};
      const finish = (outcome: TrvlOutcome): void => {
        if (!done) {
          done = true;
          clearTimeout(timers.limit);
          resolve(outcome);
        }
      };
      /** Ends the call, destroys stdout and stops the child: SIGTERM, then SIGKILL on POSIX. */
      const stop = (outcome: TrvlOutcome): void => {
        finish(outcome);
        child.stdout.destroy();
        child.kill("SIGTERM");
        if (deps.platform !== "win32" && timers.kill === undefined) {
          timers.kill = setTimeout(() => {
            child.kill("SIGKILL");
          }, deps.killGraceMs);
          timers.kill.unref();
        }
      };
      timers.limit = setTimeout(() => {
        stop({ kind: "timeout" });
      }, call.timeoutMs);
      const chunks: Buffer[] = [];
      let size = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > call.maxBytes) {
          stop({ kind: "too_large" });
          return;
        }
        chunks.push(chunk);
      });
      child.stdout.on("error", () => {
        stop({ kind: "read_failed" });
      });
      child.on("error", (error: NodeJS.ErrnoException) => {
        finish(error.code === "ENOENT" ? { kind: "not_installed" } : { kind: "spawn_failed" });
      });
      child.on("close", (code: number | null) => {
        clearTimeout(timers.kill);
        finish({ kind: "exit", code, stdout: Buffer.concat(chunks).toString("utf8") });
      });
    });
}

/** The default runner: the binary that locate.ts finds once per server start, no shell. */
export const spawnTrvl: TrvlRunner = createTrvlRunner({ locate: locateTrvl, platform: process.platform, killGraceMs: KILL_GRACE_MS });

/**
 * Starts the child: the absolute path, the given arguments and env, no shell, no stdin, no
 * stderr. Undefined when spawn() throws at once, for example for a NUL character in an argument.
 */
function startChild(command: string, call: TrvlCall): ChildProcessByStdio<null, Readable, null> | undefined {
  try {
    return spawn(command, [...call.args], {
      shell: false,
      env: { ...call.env },
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
  } catch {
    return undefined;
  }
}
