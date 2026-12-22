// TIP-202: the monthly usage logs, usage-YYYY-MM.jsonl (ADR-003 §5 rule 6, L-4, M2-CEO-8 N3).
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  USAGE_DIR_MODE,
  USAGE_FILE_MODE,
  UsageLog,
  usageFileName,
  type UsageFs,
  type UsageRecord,
} from "../../src/net/budget/usage-log.js";

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), "tipster-usage-"));
}

/** The month of RECORD.ts. */
const MONTH = "2026-12";
const FILE = usageFileName(MONTH);

const RECORD: UsageRecord = {
  v: 1,
  ts: "2026-12-02T10:00:00.000Z",
  backend: "firecrawl",
  provider: "booking-com",
  capability: "hotels/search",
  outcome: "OK",
  sent: true,
  attempts: 1,
  cache_hit: false,
  credits: 10,
  searches: 0,
  google_sku: null,
  google_calls: 0,
  duration_ms: 120,
};

describe("UsageLog", () => {
  it("appends one JSON line per record and reads them back", async () => {
    const dir = tempDir();
    const log = new UsageLog(dir);
    expect(log.fileFor(MONTH)).toBe(path.join(dir, "usage-2026-12.jsonl"));
    await expect(log.read(MONTH)).resolves.toEqual({ records: [], skipped: 0 });
    await log.append(RECORD);
    await log.append({ ...RECORD, backend: "serpapi", provider: "google_flights", capability: "search", credits: 0, searches: 1 });
    const text = readFileSync(log.fileFor(MONTH), "utf8");
    expect(text.split("\n")).toHaveLength(3);
    expect(JSON.parse(text.split("\n")[0] ?? "")).toEqual(RECORD);
    await expect(log.read(MONTH)).resolves.toEqual({ records: [RECORD, expect.objectContaining({ searches: 1 })], skipped: 0 });
  });

  it("skips broken and off-schema lines when it reads, and counts them; blank lines are not counted", async () => {
    const dir = tempDir();
    writeFileSync(
      path.join(dir, FILE),
      ["", "   ", "{broken", JSON.stringify({ ...RECORD, extra: "x" }), JSON.stringify(RECORD), JSON.stringify({ ...RECORD, credits: -1 }), ""].join("\r\n"),
    );
    await expect(new UsageLog(dir).read(MONTH)).resolves.toEqual({ records: [RECORD], skipped: 3 });
  });

  it("counts a half-written last line and a garbage line as skipped (Red Team 1)", async () => {
    const dir = tempDir();
    const whole = JSON.stringify(RECORD);
    writeFileSync(path.join(dir, FILE), `${whole}\n\u0000\u0000garbage\n${whole}\n${whole.slice(0, 40)}`);
    await expect(new UsageLog(dir).read(MONTH)).resolves.toEqual({ records: [RECORD, RECORD], skipped: 2 });
  });

  it.each([
    ["free text in provider", { provider: "Example Town" }],
    ["a path in capability", { capability: "../x" }],
    ["an extra field", { query: "x" }],
    ["a bad outcome", { outcome: "boom" }],
    ["a fractional credit", { credits: 1.5 }],
    ["a bad SKU", { google_sku: "maps_free" }],
  ])("refuses a record with %s and writes nothing", async (_label, patch) => {
    const dir = tempDir();
    const log = new UsageLog(dir);
    await expect(log.append({ ...RECORD, ...patch } as UsageRecord)).rejects.toThrow();
    await expect(log.read(MONTH)).resolves.toEqual({ records: [], skipped: 0 });
  });

  it("starts a new line when the file does not end with a line feed", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, FILE), JSON.stringify(RECORD));
    const log = new UsageLog(dir);
    await log.append(RECORD);
    await log.append(RECORD);
    await expect(log.read(MONTH)).resolves.toEqual({ records: [RECORD, RECORD, RECORD], skipped: 0 });
    expect(readFileSync(log.fileFor(MONTH), "utf8").endsWith("}\n")).toBe(true);
  });

  it("creates a missing data folder", async () => {
    const dir = path.join(tempDir(), "a", "b");
    await new UsageLog(dir).append(RECORD);
    expect(statSync(dir).isDirectory()).toBe(true);
  });

  it.skipIf(process.platform === "win32")("POSIX: file mode 0600, new folder mode 0700, also over a looser file", async () => {
    const root = tempDir();
    const dir = path.join(root, "data");
    const log = new UsageLog(dir);
    await log.append(RECORD);
    expect(statSync(log.fileFor(MONTH)).mode & 0o777).toBe(USAGE_FILE_MODE);
    expect(statSync(dir).mode & 0o777).toBe(USAGE_DIR_MODE);
    const other = path.join(root, "loose");
    mkdirSync(other);
    writeFileSync(path.join(other, FILE), "", { mode: 0o644 });
    await new UsageLog(other).append(RECORD);
    expect(statSync(path.join(other, FILE)).mode & 0o777).toBe(0o600);
  });

  it.runIf(process.platform === "win32")("Windows: chmod keeps only the read-only bit, so the mode reads 0666 (recorded)", async () => {
    const log = new UsageLog(path.join(tempDir(), "data"));
    await log.append(RECORD);
    // Windows has no owner, group and other bits. Access comes from the folder's ACL.
    expect(statSync(log.fileFor(MONTH)).mode & 0o777).toBe(0o666);
  });

  it("passes a read error other than ENOENT through", async () => {
    const failing = (error: unknown): UsageFs => ({
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.resolve(),
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- one case rejects with a non-Error on purpose
      readFile: () => Promise.reject(error),
    });
    const eacces = Object.assign(new Error("denied"), { code: "EACCES" });
    await expect(new UsageLog("/x", failing(eacces)).read(MONTH)).rejects.toBe(eacces);
    await expect(new UsageLog("/x", failing("not an error")).read(MONTH)).rejects.toBe("not an error");
  });

  it("fromEnv uses TIPSTER_DATA_DIR and refuses a missing value without echoing it", () => {
    const dir = tempDir();
    expect(UsageLog.fromEnv({ TIPSTER_DATA_DIR: dir }).fileFor(MONTH)).toBe(path.join(path.resolve(dir), FILE));
    expect(() => UsageLog.fromEnv({ TIPSTER_DATA_DIR: "relative/secret-dir" })).toThrow(
      expect.objectContaining({ code: "INVALID_INPUT", message: expect.not.stringContaining("secret-dir") as unknown }),
    );
  });
});

describe("monthly files (M2-CEO-8 N3)", () => {
  it("writes each record to the file of the UTC month of its ts, and reads one month only", async () => {
    const dir = tempDir();
    const log = new UsageLog(dir);
    await log.append(RECORD);
    await log.append({ ...RECORD, ts: "2027-01-01T00:00:00.000Z" });
    await log.append({ ...RECORD, ts: "2026-12-31T23:59:59.999Z" });
    expect(readdirSync(dir).sort()).toEqual(["usage-2026-12.jsonl", "usage-2027-01.jsonl"]);
    expect((await log.read("2026-12")).records).toHaveLength(2);
    expect((await log.read("2027-01")).records).toHaveLength(1);
    await expect(log.read("2026-11")).resolves.toEqual({ records: [], skipped: 0 });
  });

  it("checks the file tail once per month", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, usageFileName("2027-01")), JSON.stringify({ ...RECORD, ts: "2027-01-01T00:00:00.000Z" }));
    const log = new UsageLog(dir);
    await log.append(RECORD);
    await log.append({ ...RECORD, ts: "2027-01-02T00:00:00.000Z" });
    await expect(log.read("2027-01")).resolves.toMatchObject({ skipped: 0 });
    expect((await log.read("2027-01")).records).toHaveLength(2);
  });

  it.each([["2026-13"], ["2026-1"], ["../x"], [""]])("refuses the month %j", (month) => {
    expect(() => usageFileName(month)).toThrow("usage month must be YYYY-MM");
    expect(() => new UsageLog(tempDir()).fileFor(month)).toThrow();
  });
});

// TIP-319 round 2 (ruling 8): a damaged line of a Google call is not lost. The reader gives the day of its `ts`,
// and the guard counts it as one request of each class when the day is within one UTC day of today.
describe("damaged Google lines", () => {
  const google = JSON.stringify({ ...RECORD, backend: "google_places", provider: "places", capability: "text_search", credits: 0, google_sku: "text_search_pro", google_calls: 1 });

  it("gives the day of a Google line that is cut short, and of one with a byte order mark", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, FILE), [google.slice(0, 120), `\uFEFF${google}`, google].join("\n"));
    const read = await new UsageLog(dir).read(MONTH);
    expect(read).toMatchObject({ skipped: 2, damaged: ["2026-12-02", "2026-12-02"] });
    expect(read.records).toHaveLength(1);
  });

  it("gives the day of a line that is cut in the middle of the word google_places (red team replay)", async () => {
    const dir = tempDir();
    const cut = google.slice(0, google.indexOf("google_places") + 9);
    writeFileSync(path.join(dir, FILE), `${cut}\n`);
    expect(await new UsageLog(dir).read(MONTH)).toMatchObject({ skipped: 1, damaged: ["2026-12-02"] });
    // A line cut inside a value that cannot be google_places is not a Google line.
    writeFileSync(path.join(dir, FILE), `${google.slice(0, google.indexOf("google_places") - 3)}fire\n`);
    expect((await new UsageLog(dir).read(MONTH)).damaged).toBeUndefined();
  });

  it("ignores a damaged line that is not a Google line, or that has no readable day", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, FILE), ["{broken google_places", JSON.stringify(RECORD).slice(0, 80), `{"v":1,"ts":"soon","backend":"google_places"`].join("\n"));
    const read = await new UsageLog(dir).read(MONTH);
    expect(read.skipped).toBe(3);
    expect(read.damaged).toBeUndefined();
  });

  it("gives no damaged field for a clean log", async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, FILE), `${google}\n`);
    expect(await new UsageLog(dir).read(MONTH)).not.toHaveProperty("damaged");
  });
});
