import { describe, expect, it, vi } from "vitest";
import {
  MIN_NODE_VERSION,
  isSupportedNode,
  start,
  unsupportedNodeMessage,
} from "../src/node-check.js";

describe("isSupportedNode", () => {
  it("uses 22.19.0 as the floor", () => {
    expect(MIN_NODE_VERSION).toBe("22.19.0");
  });

  it.each(["22.19.0", "22.19.1", "22.20.0", "23.0.0", "24.22.3", "26.13.0", "v26.13.0"])(
    "accepts %s",
    (version) => {
      expect(isSupportedNode(version)).toBe(true);
    },
  );

  it.each(["22.18.9", "22.12.0", "21.99.99", "20.19.0", "18.20.4", "", "abc", "22", "22.x.0"])(
    "rejects %j",
    (version) => {
      expect(isSupportedNode(version)).toBe(false);
    },
  );
});

describe("unsupportedNodeMessage", () => {
  it("is one line that names the floor and the running version", () => {
    const message = unsupportedNodeMessage("20.11.1");
    expect(message).not.toContain("\n");
    expect(message).toContain("22.19.0");
    expect(message).toContain("20.11.1");
  });
});

describe("start", () => {
  it("does not load the server on an old Node and returns exit code 1", async () => {
    const load = vi.fn(() => Promise.resolve());
    const lines: string[] = [];
    const code = await start("22.18.0", load, (line) => lines.push(line));
    expect(code).toBe(1);
    expect(load).not.toHaveBeenCalled();
    expect(lines).toEqual([unsupportedNodeMessage("22.18.0")]);
  });

  it("loads the server on a supported Node and returns exit code 0", async () => {
    const load = vi.fn(() => Promise.resolve());
    const lines: string[] = [];
    const code = await start("22.19.0", load, (line) => lines.push(line));
    expect(code).toBe(0);
    expect(load).toHaveBeenCalledOnce();
    expect(lines).toEqual([]);
  });

  it("reports a load failure with a fixed line and the error name only, never the message (SEC-2)", async () => {
    const error = new TypeError("bad key CANARY-KEY-7f3a");
    const load = vi.fn(() => Promise.reject(error));
    const lines: string[] = [];
    const code = await start("26.13.0", load, (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines).toEqual(["tipster-core could not start (TypeError)."]);
  });

  it("does not print an error name that is not a plain identifier", async () => {
    const error = new Error("x");
    error.name = "CANARY-KEY-7f3a";
    const load = vi.fn(() => Promise.reject(error));
    const lines: string[] = [];
    const code = await start("26.13.0", load, (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines).toEqual(["tipster-core could not start (Error)."]);
  });

  it("reports a non-Error load failure", async () => {
    // A dependency can reject with a non-Error value. The rule below forbids that in our code.
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    const load = vi.fn(() => Promise.reject("text"));
    const lines: string[] = [];
    const code = await start("26.13.0", load, (line) => lines.push(line));
    expect(code).toBe(1);
    expect(lines).toEqual(["tipster-core could not start (unknown error)."]);
  });
});
