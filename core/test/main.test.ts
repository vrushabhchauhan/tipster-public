// In-process tests for the entry stub (src/main.ts). The bundle tests cover the same
// paths in a child process, but coverage cannot see a child process.
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

const startServer = vi.fn(() => Promise.resolve());
vi.mock("../src/index.js", () => ({ startServer }));

const realVersions = process.versions;

function fakeNodeVersion(node: string): void {
  Object.defineProperty(process, "versions", { value: { ...realVersions, node }, configurable: true });
}

async function runMain(): Promise<void> {
  vi.resetModules();
  await import("../src/main.js");
  // Let the start() promise chain settle.
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("entry stub", () => {
  let stderr: MockInstance<typeof process.stderr.write>;

  beforeEach(() => {
    startServer.mockClear();
    stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(() => {
    Object.defineProperty(process, "versions", { value: realVersions, configurable: true });
    stderr.mockRestore();
    process.exitCode = undefined;
  });

  it("does not load the server on an old Node.js and sets exit code 1", async () => {
    fakeNodeVersion("22.18.0");
    await runMain();
    expect(startServer).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
    expect(stderr).toHaveBeenCalledOnce();
    expect(String(stderr.mock.calls[0]?.[0])).toContain("needs Node.js 22.19.0 or later");
  });

  it("loads the server on a supported Node.js and leaves the exit code unset", async () => {
    fakeNodeVersion("22.19.0");
    await runMain();
    expect(startServer).toHaveBeenCalledOnce();
    expect(process.exitCode).toBeUndefined();
    expect(stderr).not.toHaveBeenCalled();
  });
});
