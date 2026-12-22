// TIP-211: the trvl runner (process.ts, M2-CEO-16). node:child_process is mocked, so no test
// starts a process: each test drives a fake child through its events.
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeStdout extends EventEmitter {
  readonly destroy = vi.fn();
}

class FakeChild extends EventEmitter {
  readonly stdout = new FakeStdout();
  readonly kill = vi.fn<(signal?: string) => boolean>(() => true);
}

const state: { child: unknown; throws: boolean } = vi.hoisted(() => ({ child: undefined, throws: false }));

const spawn = vi.hoisted(() =>
  vi.fn(() => {
    if (state.throws) {
      throw new TypeError("bad argument");
    }
    return state.child;
  }),
);

vi.mock("node:child_process", () => ({ spawn }));

const { KILL_GRACE_MS, createTrvlRunner, spawnTrvl } = await import("../../../src/providers/trvl/process.js");

const BINARY = "/usr/local/bin/trvl";
const CALL = { args: ["flights", "HEL", "BCN", "2027-07-01"], env: { PATH: "/usr/local/bin", TRVL_NO_TELEMETRY: "1" }, timeoutMs: 1_000, maxBytes: 10 };

const locate = vi.fn<(pathValue: string | undefined) => string | undefined>(() => BINARY);
const posix = createTrvlRunner({ locate, platform: "linux", killGraceMs: 2_000 });
const windows = createTrvlRunner({ locate, platform: "win32", killGraceMs: 2_000 });

let child: FakeChild;

beforeEach(() => {
  child = new FakeChild();
  state.child = child;
  state.throws = false;
  spawn.mockClear();
  locate.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createTrvlRunner", () => {
  it("starts the located absolute path with the arguments and env, no shell, no stdin and no stderr", async () => {
    const pending = posix(CALL);
    child.stdout.emit("data", Buffer.from('{"a":'));
    child.stdout.emit("data", Buffer.from("1}"));
    child.emit("close", 0);
    expect(await pending).toEqual({ kind: "exit", code: 0, stdout: '{"a":1}' });
    expect(locate).toHaveBeenCalledWith("/usr/local/bin");
    expect(spawn).toHaveBeenCalledWith(BINARY, CALL.args, {
      shell: false,
      env: CALL.env,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    expect(KILL_GRACE_MS).toBe(2_000);
  });

  it("gives the exit code, or null after a signal", async () => {
    const pending = posix(CALL);
    child.emit("close", null);
    expect(await pending).toEqual({ kind: "exit", code: null, stdout: "" });
  });

  it("gives not_installed and starts nothing when no safe PATH folder holds trvl", async () => {
    locate.mockReturnValueOnce(undefined);
    expect(await posix(CALL)).toEqual({ kind: "not_installed" });
    expect(spawn).not.toHaveBeenCalled();
  });

  it("reports ENOENT at start as not installed, and other start errors as spawn_failed", async () => {
    const missing = posix(CALL);
    child.emit("error", Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    expect(await missing).toEqual({ kind: "not_installed" });
    child = new FakeChild();
    state.child = child;
    const denied = posix(CALL);
    child.emit("error", Object.assign(new Error("spawn EACCES"), { code: "EACCES" }));
    // A close after the error changes nothing.
    child.emit("close", -2);
    expect(await denied).toEqual({ kind: "spawn_failed" });
  });

  it("gives spawn_failed when spawn() throws at once", async () => {
    state.throws = true;
    expect(await posix(CALL)).toEqual({ kind: "spawn_failed" });
  });

  it("at the time limit destroys stdout, sends SIGTERM, then SIGKILL after the grace time on POSIX", async () => {
    vi.useFakeTimers();
    const pending = posix(CALL);
    vi.advanceTimersByTime(1_000);
    expect(await pending).toEqual({ kind: "timeout" });
    expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
    vi.advanceTimersByTime(2_000);
    expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
  });

  it("sends no SIGKILL when the child closes in the grace time", async () => {
    vi.useFakeTimers();
    const pending = posix(CALL);
    vi.advanceTimersByTime(1_000);
    child.emit("close", null);
    vi.advanceTimersByTime(5_000);
    expect(await pending).toEqual({ kind: "timeout" });
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
  });

  it("on Windows sends only SIGTERM (TerminateProcess)", async () => {
    vi.useFakeTimers();
    const pending = windows(CALL);
    vi.advanceTimersByTime(1_000);
    vi.advanceTimersByTime(5_000);
    expect(await pending).toEqual({ kind: "timeout" });
    expect(child.kill.mock.calls).toEqual([["SIGTERM"]]);
  });

  it("stops the child once when stdout passes the size limit", async () => {
    vi.useFakeTimers();
    const pending = posix(CALL);
    child.stdout.emit("data", Buffer.from("12345"));
    child.stdout.emit("data", Buffer.from("678901"));
    child.stdout.emit("data", Buffer.from("more"));
    expect(await pending).toEqual({ kind: "too_large" });
    expect(child.stdout.destroy).toHaveBeenCalled();
    vi.advanceTimersByTime(2_000);
    expect(child.kill.mock.calls.filter(([signal]) => signal === "SIGKILL")).toHaveLength(1);
    child.emit("close", null);
  });

  it("ends the call and stops the child when reading stdout fails", async () => {
    const pending = posix(CALL);
    child.stdout.emit("error", new Error("read failed"));
    expect(await pending).toEqual({ kind: "read_failed" });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    child.emit("close", null);
  });
});

describe("spawnTrvl (the default runner)", () => {
  it("finds no binary on an empty PATH, so it starts nothing", async () => {
    expect(await spawnTrvl({ ...CALL, env: { PATH: "" } })).toEqual({ kind: "not_installed" });
    expect(spawn).not.toHaveBeenCalled();
  });
});
