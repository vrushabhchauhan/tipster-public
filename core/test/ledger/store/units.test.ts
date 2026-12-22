import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ContractError } from "../../../src/contracts/errors.js";
import {
  CONCURRENT_CHANGE,
  DATA_DIR_NOT_CONFIGURED,
  bodyOf,
  clipSummary,
  concurrentChangeError,
  errnoOf,
  isAbsolutePath,
  isDrivePath,
  isInside,
  isUnsafeWindowsName,
  openTripStore,
  parseTripText,
  resolveDataDir,
  serializeTrip,
  toStoreError,
  tripPaths,
} from "../../../src/ledger/store/index.js";
import { TRIP_ID, errnoError, makeTrip } from "./helpers.js";

describe("resolveDataDir", () => {
  const canary = "/canary-folder-4242";

  it.each([[undefined], [""], ["   "], ["relative/dir"], ["./x"]])("refuses %j with the fixed message", (value) => {
    let caught: unknown;
    try {
      resolveDataDir({ TIPSTER_DATA_DIR: value }, "linux");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ContractError);
    expect((caught as ContractError).code).toBe("INVALID_INPUT");
    expect((caught as ContractError).message).toBe(DATA_DIR_NOT_CONFIGURED);
  });

  it("never puts the value in the message (SEC-2)", () => {
    expect(() => resolveDataDir({ TIPSTER_DATA_DIR: `rel${canary}` }, "linux")).toThrow(DATA_DIR_NOT_CONFIGURED);
    try {
      resolveDataDir({ TIPSTER_DATA_DIR: `rel${canary}` }, "linux");
    } catch (error) {
      expect((error as Error).message).not.toContain("canary");
    }
  });

  it("accepts an absolute path for the host platform", () => {
    const absolute = path.resolve("some-data");
    expect(resolveDataDir({ TIPSTER_DATA_DIR: absolute })).toBe(absolute);
  });

  it("refuses drive-relative Windows paths", () => {
    expect(() => resolveDataDir({ TIPSTER_DATA_DIR: "\\data" }, "win32")).toThrow(DATA_DIR_NOT_CONFIGURED);
    expect(() => resolveDataDir({ TIPSTER_DATA_DIR: "C:data" }, "win32")).toThrow(DATA_DIR_NOT_CONFIGURED);
  });

  it("openTripStore refuses an unset data folder", () => {
    expect(() => openTripStore({})).toThrow(DATA_DIR_NOT_CONFIGURED);
    expect(() => openTripStore({ TIPSTER_DATA_DIR: "x" }, { platform: "linux" })).toThrow(DATA_DIR_NOT_CONFIGURED);
    expect(openTripStore({ TIPSTER_DATA_DIR: path.resolve("d") })).toBeDefined();
  });
});

describe("isAbsolutePath", () => {
  it.each([
    ["C:\\Users\\x", "win32", true],
    ["c:/Users/x", "win32", true],
    ["\\\\server\\share\\x", "win32", true],
    ["\\\\", "win32", false],
    ["\\x", "win32", false],
    ["C:x", "win32", false],
    ["/home/x", "linux", true],
    ["home/x", "linux", false],
    ["/home/x\0y", "linux", false],
  ] as const)("%j on %s is %s", (value, platform, expected) => {
    expect(isAbsolutePath(value, platform)).toBe(expected);
  });
});

describe("Windows export name rules", () => {
  it.each([
    ["a:b.json", true],
    ["x.json:stream", true],
    ["CON.json", true],
    ["con.json", true],
    ["Nul.tmp.json", true],
    ["CON .json", true],
    ["PRN.json", true],
    ["AUX.json", true],
    ["COM1.json", true],
    ["COM9.json", true],
    ["LPT1.json", true],
    ["lpt9.json", true],
    ["COM¹.json", true],
    ["COM0.json", false],
    ["CONSOLE.json", false],
    ["icon.json", false],
    ["trip.json", false],
    ["nul-trip.json", false],
  ])("%j is unsafe on win32: %s", (name, expected) => {
    expect(isUnsafeWindowsName(name, "win32")).toBe(expected);
    expect(isUnsafeWindowsName(name, "linux")).toBe(false);
  });

  it("accepts only drive paths on win32", () => {
    expect(isDrivePath("C:\\Users\\x", "win32")).toBe(true);
    expect(isDrivePath("z:/share", "win32")).toBe(true);
    expect(isDrivePath("\\\\localhost\\C$\\Users", "win32")).toBe(false);
    expect(isDrivePath("\\\\?\\UNC\\server\\share", "win32")).toBe(false);
    expect(isDrivePath("\\\\localhost\\C$\\Users", "linux")).toBe(true);
    expect(isDrivePath("/tmp/x", "linux")).toBe(true);
  });
});

describe("isInside", () => {
  const root = path.resolve("root");
  it("is true for the folder itself and children", () => {
    expect(isInside(root, root)).toBe(true);
    expect(isInside(path.join(root, "a", "b"), root)).toBe(true);
  });
  it("is false for siblings, parents and look-alike names", () => {
    expect(isInside(path.resolve("other"), root)).toBe(false);
    expect(isInside(path.dirname(root), root)).toBe(false);
    expect(isInside(`${root}..x`, root)).toBe(false);
    expect(isInside(path.join(root, "..x"), root)).toBe(true);
  });
});

describe("tripPaths", () => {
  it("builds every file name from the checked id", () => {
    const paths = tripPaths("base", TRIP_ID);
    expect(path.basename(paths.main)).toBe(`${TRIP_ID}.json`);
    expect(path.basename(paths.corrupt)).toBe(`${TRIP_ID}.corrupt.json`);
    expect(path.basename(paths.backup(3))).toBe(`${TRIP_ID}.3.bak`);
    expect(path.basename(paths.versionBackup(0))).toBe(`${TRIP_ID}.v0.bak`);
    expect(paths.prefix).toBe(`${TRIP_ID}.`);
  });
});

describe("errors", () => {
  it("reads errno codes", () => {
    expect(errnoOf(errnoError("EBUSY"))).toBe("EBUSY");
    expect(errnoOf({ code: 5 })).toBeUndefined();
    expect(errnoOf(null)).toBeUndefined();
    expect(errnoOf("EBUSY")).toBeUndefined();
  });

  it("maps file errors to STORAGE_ERROR with the errno only", () => {
    const busy = toStoreError(errnoError("EBUSY", "EBUSY: open '/secret/path/trp_x.json'"));
    expect(busy).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
    expect(busy.message).toBe("A trip file operation failed (EBUSY).");
    expect(toStoreError(errnoError("ENOSPC"))).toMatchObject({ retryable: false });
    expect(toStoreError(errnoError("EPERM")).retryable).toBe(true);
    expect(toStoreError(errnoError("EACCES")).retryable).toBe(true);
    expect(toStoreError(new Error("plain")).message).toContain("EUNKNOWN");
    expect(toStoreError(errnoError("ERR_INVALID_ARG_TYPE /x")).message).toContain("EUNKNOWN");
  });

  it("passes a ContractError through", () => {
    const error = new ContractError("NOT_FOUND", "x");
    expect(toStoreError(error)).toBe(error);
  });

  it("makes a retryable concurrent change error", () => {
    const error = concurrentChangeError();
    expect(error).toMatchObject({ code: "STORAGE_ERROR", retryable: true });
    expect(error.message).toContain(CONCURRENT_CHANGE);
  });
});

describe("parseTripText", () => {
  const good = serializeTrip(makeTrip());

  it("parses a valid file", () => {
    expect(parseTripText(good, TRIP_ID)).toMatchObject({ kind: "ok", migratedFrom: null });
  });

  it.each([
    ["bad JSON", "{"],
    ["an array", "[]"],
    ["null", "null"],
    ["no schema version", JSON.stringify({ ...makeTrip(), schema_version: undefined })],
    ["a string schema version", JSON.stringify({ ...makeTrip(), schema_version: "1" })],
    ["a fractional schema version", JSON.stringify({ ...makeTrip(), schema_version: 0.5 })],
    ["a failed schema check", JSON.stringify({ ...makeTrip(), name: "" })],
    ["an unknown key", JSON.stringify({ ...makeTrip(), extra: 1 })],
  ])("treats %s as corrupt", (_label, text) => {
    expect(parseTripText(text, TRIP_ID)).toEqual({ kind: "corrupt" });
  });

  it("treats an id that is not the file name stem as corrupt", () => {
    expect(parseTripText(serializeTrip(makeTrip("trp_000000000000" as typeof TRIP_ID)), TRIP_ID)).toEqual({
      kind: "corrupt",
    });
  });

  it("reports a newer schema", () => {
    expect(parseTripText(JSON.stringify({ ...makeTrip(), schema_version: 2 }), TRIP_ID)).toEqual({ kind: "newer" });
  });

  it("migrates an older schema with the steps", () => {
    const old = JSON.stringify({ ...makeTrip(), schema_version: 0, title: "Test trip", name: undefined });
    const result = parseTripText(old, TRIP_ID, {
      0: (file) => {
        const { title, ...rest } = file;
        return { ...rest, name: title, schema_version: 1 };
      },
    });
    expect(result).toMatchObject({ kind: "ok", migratedFrom: 0, trip: { name: "Test trip" } });
  });

  it.each([
    ["a missing step", {}],
    ["a step that throws", { 0: () => { throw new Error("cannot keep data"); } }],
    ["a step that gives no object", { 0: () => 7 }],
    ["a step that gives an invalid trip", { 0: (file: Readonly<Record<string, unknown>>) => ({ ...file, schema_version: 1, name: "" }) }],
  ])("reports a failed migration for %s", (_label, migrations) => {
    const old = JSON.stringify({ ...makeTrip(), schema_version: 0 });
    expect(parseTripText(old, TRIP_ID, migrations)).toEqual({ kind: "migration-failed" });
  });
});

describe("codec helpers", () => {
  it("serializes with a final line feed and picks only body fields", () => {
    const trip = makeTrip();
    expect(serializeTrip(trip).endsWith("}\n")).toBe(true);
    expect(Object.keys(bodyOf(trip))).toEqual(["name", "destination", "start", "end", "currency", "members", "items"]);
  });

  it("clips a long summary to 200 units on a code point boundary", () => {
    expect(clipSummary("short")).toBe("short");
    const exact = "x".repeat(200);
    expect(clipSummary(exact)).toBe(exact);
    const long = `${"x".repeat(198)}😀😀`;
    const clipped = clipSummary(long);
    expect(clipped.length).toBeLessThanOrEqual(200);
    expect(clipped.endsWith("…")).toBe(true);
    expect(clipped).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});

describe("privacy (ADR-002 §6 and §9, SEC-2)", () => {
  const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../src/ledger/store");

  it.each(["codec.ts", "errors.ts", "index.ts", "paths.ts", "store.ts"])("%s writes nothing to the console or std streams", async (name) => {
    const source = await readFile(path.join(dir, name), "utf8");
    expect(source).not.toMatch(/\bconsole\./);
    expect(source).not.toMatch(/process\.(stdout|stderr)/);
    expect(source).not.toMatch(/from "(node:)?(http|https|net|tls|dgram|http2)"|from "undici"/);
  });
});
