// TIP-211: finding the trvl binary on PATH (locate.ts, M2-CEO-16 item 1). Each test gives its own
// file-system view, so no test depends on the machine.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { findTrvl, nodeStat, onceOnly, trvlFileName, type FileStat, type LocateInput } from "../../../src/providers/trvl/locate.js";

const DIR = 0o040000;
const FILE = 0o100000;

/** A file-system view from a table: path → kind and mode bits. */
function view(entries: Record<string, { dir?: boolean; mode: number }>): (file: string) => FileStat | undefined {
  return (file) => {
    const entry = entries[file];
    if (entry === undefined) {
      return undefined;
    }
    const dir = entry.dir === true;
    return { mode: (dir ? DIR : FILE) | entry.mode, isFile: () => !dir, isDirectory: () => dir };
  };
}

function posix(pathValue: string | undefined, entries: Record<string, { dir?: boolean; mode: number }>, cwd = "/home/tester/trip"): LocateInput {
  return { platform: "linux", cwd, pathValue, stat: view(entries) };
}

function windows(pathValue: string | undefined, entries: Record<string, { dir?: boolean; mode: number }>, cwd = "D:\\work\\trip"): LocateInput {
  return { platform: "win32", cwd, pathValue, stat: view(entries) };
}

const SAFE_BIN = { "/usr/local/bin": { dir: true, mode: 0o755 }, "/usr/local/bin/trvl": { mode: 0o755 } };

describe("findTrvl on POSIX", () => {
  it("finds trvl in a safe absolute PATH folder", () => {
    expect(trvlFileName("linux")).toBe("trvl");
    expect(findTrvl(posix("/usr/local/bin", SAFE_BIN))).toBe("/usr/local/bin/trvl");
  });

  it("skips an empty entry, '.', a relative entry and the current folder, even when they come first", () => {
    const entries = {
      ...SAFE_BIN,
      "/home/tester/trip": { dir: true, mode: 0o755 },
      "/home/tester/trip/trvl": { mode: 0o755 },
      "bin": { dir: true, mode: 0o755 },
      "bin/trvl": { mode: 0o755 },
    };
    expect(findTrvl(posix("/home/tester/trip/::.:bin:/usr/local/bin", entries))).toBe("/usr/local/bin/trvl");
    expect(findTrvl(posix("/home/tester/trip/", entries))).toBeUndefined();
  });

  it("skips a folder that the group or other users can write to", () => {
    const entries = { ...SAFE_BIN, "/tmp/bin": { dir: true, mode: 0o777 }, "/tmp/bin/trvl": { mode: 0o755 }, "/opt/g": { dir: true, mode: 0o775 }, "/opt/g/trvl": { mode: 0o755 } };
    expect(findTrvl(posix("/tmp/bin:/opt/g:/usr/local/bin", entries))).toBe("/usr/local/bin/trvl");
  });

  it("skips a file that others can write to, that is not executable, or that is a folder", () => {
    const entries = {
      ...SAFE_BIN,
      "/a": { dir: true, mode: 0o755 },
      "/a/trvl": { mode: 0o757 },
      "/b": { dir: true, mode: 0o755 },
      "/b/trvl": { mode: 0o644 },
      "/c": { dir: true, mode: 0o755 },
      "/c/trvl": { dir: true, mode: 0o755 },
    };
    expect(findTrvl(posix("/a:/b:/c:/missing:/usr/local/bin", entries))).toBe("/usr/local/bin/trvl");
  });

  it("skips a PATH entry that is a file, and gives undefined with no PATH", () => {
    expect(findTrvl(posix("/usr/local/bin/trvl", SAFE_BIN))).toBeUndefined();
    expect(findTrvl(posix(undefined, SAFE_BIN))).toBeUndefined();
  });
});

describe("findTrvl on Windows", () => {
  const entries = {
    "C:\\Tools": { dir: true, mode: 0o666 },
    "C:\\Tools\\trvl.exe": { mode: 0o666 },
    "D:\\work\\trip": { dir: true, mode: 0o666 },
    "D:\\work\\trip\\trvl.exe": { mode: 0o666 },
    "\\\\server\\share": { dir: true, mode: 0o666 },
    "\\\\server\\share\\trvl.exe": { mode: 0o666 },
  };

  it("looks for trvl.exe with no mode check", () => {
    expect(trvlFileName("win32")).toBe("trvl.exe");
    expect(findTrvl(windows("C:\\Tools", entries))).toBe("C:\\Tools\\trvl.exe");
    expect(findTrvl(windows("\\\\server\\share", entries))).toBe("\\\\server\\share\\trvl.exe");
  });

  it("never takes the current folder, in any case or with a trailing slash, nor '.', a drive-relative or root-relative entry", () => {
    expect(findTrvl(windows("d:\\WORK\\Trip\\;.;Tools;C:Tools;\\Tools;C:\\Tools", entries))).toBe("C:\\Tools\\trvl.exe");
    expect(findTrvl(windows("D:\\work\\trip", entries))).toBeUndefined();
  });

  it("does not take a trvl without .exe", () => {
    expect(findTrvl(windows("C:\\Bin", { "C:\\Bin": { dir: true, mode: 0o666 }, "C:\\Bin\\trvl": { mode: 0o666 } }))).toBeUndefined();
  });
});

describe("nodeStat and onceOnly", () => {
  it("reads a real folder and file, and gives undefined for a missing path", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "tipster-locate-"));
    try {
      writeFileSync(path.join(dir, "file"), "x");
      expect(nodeStat(dir)?.isDirectory()).toBe(true);
      expect(nodeStat(path.join(dir, "file"))?.isFile()).toBe(true);
      expect(nodeStat(path.join(dir, "missing"))).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds the binary once per server start", () => {
    const find = vi.fn<(pathValue: string | undefined) => string | undefined>(() => "/usr/local/bin/trvl");
    const locate = onceOnly(find);
    expect(locate("/usr/local/bin")).toBe("/usr/local/bin/trvl");
    expect(locate("/other")).toBe("/usr/local/bin/trvl");
    expect(find).toHaveBeenCalledTimes(1);
  });
});
