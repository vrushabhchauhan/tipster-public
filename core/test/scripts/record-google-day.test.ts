// TIP-319 item 5: what the two recorders share about the Google day. Mocked file system and temporary
// folders only. No test reads the real plugin data folder of the user: every call names `home` or the data folder.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RoutedUsage, capRefusal, googleTodayLines, pluginDataDir, readGoogleToday, runsByGoogle, type GoogleToday } from "../../scripts/record-prices/google-day.js";
import { SharedUsageLog } from "../../src/net/budget/shared-usage.js";
import { UsageLog, usageFileName, type UsageFs, type UsageRecord } from "../../src/net/budget/usage-log.js";

const NOW = new Date("2026-12-17T10:00:00.000Z");
const folders: string[] = [];

afterEach(() => {
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
  }
});

function temp(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "tipster-gday-script-"));
  folders.push(dir);
  return dir;
}

function record(patch: Partial<UsageRecord> = {}): UsageRecord {
  return {
    v: 1,
    ts: "2026-12-17T09:00:00.000Z",
    backend: "google_places",
    provider: "places",
    capability: "text_search",
    outcome: "OK",
    sent: true,
    attempts: 1,
    cache_hit: false,
    credits: 0,
    searches: 0,
    google_sku: "text_search_pro",
    google_calls: 1,
    duration_ms: 1,
    ...patch,
  };
}

const firecrawl = (): UsageRecord => record({ backend: "firecrawl", provider: "booking-com", capability: "hotels/search", credits: 5, google_sku: null, google_calls: 0 });

function writeLog(dir: string, month: string, records: UsageRecord[], extra: string[] = []): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, usageFileName(month)), [...records.map((item) => JSON.stringify(item)), ...extra, ""].join("\n"));
}

describe("pluginDataDir", () => {
  it("uses TIPSTER_DATA_DIR, as the server does", () => {
    const dir = temp();
    expect(pluginDataDir({ TIPSTER_DATA_DIR: dir }, "/unused")).toBe(path.resolve(dir));
  });

  it.each([[undefined], [""], ["   "]])("uses the default plugin data folder of the user when TIPSTER_DATA_DIR is %j", (value) => {
    const home = temp();
    expect(pluginDataDir({ TIPSTER_DATA_DIR: value }, home)).toBe(path.join(home, ".claude", "plugins", "data", "tipster-tipster"));
  });

  it("uses the Claude config folder from CLAUDE_CONFIG_DIR for the default", () => {
    const config = temp();
    expect(pluginDataDir({ CLAUDE_CONFIG_DIR: config }, "/unused")).toBe(path.join(path.resolve(config), "plugins", "data", "tipster-tipster"));
    expect(pluginDataDir({ CLAUDE_CONFIG_DIR: "  " }, "/home/x")).toBe(path.join("/home/x", ".claude", "plugins", "data", "tipster-tipster"));
  });

  it("refuses a TIPSTER_DATA_DIR or CLAUDE_CONFIG_DIR that is not an absolute path, with a message that holds no value", () => {
    for (const env of [{ TIPSTER_DATA_DIR: "relative/dir-CANARY" }, { CLAUDE_CONFIG_DIR: "relative/dir-CANARY" }]) {
      try {
        pluginDataDir(env, "/home/x");
        expect.unreachable();
      } catch (error) {
        expect((error as Error).message).not.toContain("CANARY");
      }
    }
  });
});

describe("readGoogleToday", () => {
  it("reads the Google day, the cap and the reset from the data folder", async () => {
    const dir = temp();
    writeLog(dir, "2026-12", [record(), record({ google_calls: 2, attempts: 2 }), record({ capability: "place_details", google_sku: "place_details_enterprise" }), record({ ts: "2026-12-16T09:00:00.000Z" }), firecrawl()]);
    const result = await readGoogleToday({ TIPSTER_DATA_DIR: dir, TIPSTER_GOOGLE_DAILY_CAP: "15" }, NOW, "/unused");
    expect(result).toMatchObject({ ok: true, today: { day: "2026-12-17", counts: { search: 3, details: 1 }, cap: 15, resetsAtLocal: "2026-12-18 13:30 IST" } });
  });

  it("says where the cap comes from: set, unset or invalid (round 2, ruling 6)", async () => {
    const dir = temp();
    const state = async (value: string | undefined): Promise<unknown> => {
      const result = await readGoogleToday({ TIPSTER_DATA_DIR: dir, TIPSTER_GOOGLE_DAILY_CAP: value }, NOW, "/unused");
      return result.ok ? [result.today.capState, result.today.cap] : "not ok";
    };
    for (const value of [undefined, "", "   "]) {
      expect(await state(value)).toEqual(["unset", 30]);
    }
    // 0, a negative number, text, a fraction, a number with spaces, an exponent, and one past the largest cap.
    for (const value of ["0", "-5", "abc", "15.5", "15.0", " 15 ", "1e3", "100001", "${user_config.google_daily_cap}"]) {
      expect(await state(value)).toEqual(["invalid", 30]);
    }
    expect(await state("15")).toEqual(["set", 15]);
    expect(await state("1")).toEqual(["set", 1]);
    expect(await state("100000")).toEqual(["set", 100000]);
  });

  it("counts a folder with no usage file as 0, in the default folder of a temporary home", async () => {
    const home = temp();
    mkdirSync(path.join(home, ".claude", "plugins", "data", "tipster-tipster"), { recursive: true });
    await expect(readGoogleToday({}, NOW, home)).resolves.toMatchObject({ ok: true, today: { counts: { search: 0, details: 0 }, folders: ["tipster-tipster"] } });
  });

  it("does not count a data folder that does not exist as 0: it is not ok (round 2, ruling 5)", async () => {
    const home = temp();
    for (const env of [{}, { TIPSTER_DATA_DIR: path.join(home, "does-not-exist") }]) {
      const result = await readGoogleToday(env, NOW, home);
      expect(result).toEqual({ ok: false, message: expect.stringContaining("could not be read") as unknown });
      expect(JSON.stringify(result)).not.toContain(home);
    }
  });

  it("adds up the Google lines of every tipster-* data folder next to the data folder, and names them (red team R1)", async () => {
    const home = temp();
    const data = path.join(home, ".claude", "plugins", "data");
    mkdirSync(path.join(data, "tipster-tipster"), { recursive: true });
    writeLog(path.join(data, "tipster-inline"), "2026-12", [record({ google_calls: 30, attempts: 30 })]);
    writeLog(path.join(data, "tipster-tipster"), "2026-12", [record()]);
    const result = await readGoogleToday({}, NOW, home);
    expect(result).toMatchObject({ ok: true, today: { counts: { search: 31, details: 0 }, folders: ["tipster-tipster", "tipster-inline"] } });
    // The same with TIPSTER_DATA_DIR set to the folder of the installed plugin.
    const named = await readGoogleToday({ TIPSTER_DATA_DIR: path.join(data, "tipster-tipster") }, NOW, "/unused");
    expect(named).toMatchObject({ ok: true, today: { counts: { search: 31 } } });
  });

  it("reads the default plugin data root too when TIPSTER_DATA_DIR names a folder elsewhere, and counts a real folder once (round 3, ruling 12)", async () => {
    const home = temp();
    const data = path.join(home, ".claude", "plugins", "data");
    writeLog(path.join(data, "tipster-tipster"), "2026-12", [record({ google_calls: 30, attempts: 30 })]);
    const custom = path.join(home, "custom");
    writeLog(custom, "2026-12", [record()]);
    const result = await readGoogleToday({ TIPSTER_DATA_DIR: custom }, NOW, home);
    expect(result).toMatchObject({ ok: true, today: { counts: { search: 31, details: 0 }, folders: ["custom", "tipster-tipster"] } });
    // The default folder named by TIPSTER_DATA_DIR is counted once.
    const same = await readGoogleToday({ TIPSTER_DATA_DIR: path.join(data, "tipster-tipster") }, NOW, home);
    expect(same).toMatchObject({ ok: true, today: { counts: { search: 30 }, folders: ["tipster-tipster"] } });
    // A folder name with other letters is the same folder on Windows and a different one elsewhere: the path decides.
    const config = temp();
    writeLog(path.join(config, "plugins", "data", "tipster-inline"), "2026-12", [record({ google_calls: 4, attempts: 4 })]);
    const viaConfig = await readGoogleToday({ TIPSTER_DATA_DIR: custom, CLAUDE_CONFIG_DIR: config }, NOW, home);
    expect(viaConfig).toMatchObject({ ok: true, today: { counts: { search: 5 }, folders: ["custom", "tipster-inline"] } });
  });

  it("names the entry (the folder name only) when a tipster-* entry is not a folder (round 3, ruling 13)", async () => {
    const home = temp();
    const data = path.join(home, ".claude", "plugins", "data");
    mkdirSync(path.join(data, "tipster-tipster"), { recursive: true });
    writeFileSync(path.join(data, "tipster-notes.txt"), "x");
    const result = await readGoogleToday({}, NOW, home);
    expect(result).toEqual({ ok: false, message: 'The entry "tipster-notes.txt" in the plugin data folder is not a folder. Remove or move it. Today\'s Google count is not known.' });
    expect(JSON.stringify(result)).not.toContain(home);
  });

  it("is not ok when another data folder is not a folder", async () => {
    const home = temp();
    const data = path.join(home, ".claude", "plugins", "data");
    mkdirSync(path.join(data, "tipster-tipster"), { recursive: true });
    writeFileSync(path.join(data, "tipster-inline"), "x");
    await expect(readGoogleToday({}, NOW, home)).resolves.toMatchObject({ ok: false });
  });

  it("counts a damaged Google line of today in both classes", async () => {
    const dir = temp();
    writeLog(dir, "2026-12", [record()], [JSON.stringify(record()).slice(0, 100)]);
    await expect(readGoogleToday({ TIPSTER_DATA_DIR: dir }, NOW, "/unused")).resolves.toMatchObject({ ok: true, today: { counts: { search: 2, details: 1 } } });
  });

  it("counts a Pacific day that crosses a UTC month from both files", async () => {
    const dir = temp();
    writeLog(dir, "2026-12", [record({ ts: "2026-12-31T20:00:00.000Z" })]);
    writeLog(dir, "2027-01", [record({ ts: "2027-01-01T01:00:00.000Z" })]);
    const result = await readGoogleToday({ TIPSTER_DATA_DIR: dir }, new Date("2027-01-01T03:00:00.000Z"), "/unused");
    expect(result).toMatchObject({ ok: true, today: { day: "2026-12-31", counts: { search: 2, details: 0 } } });
  });

  it("says that the data folder cannot be read, with no path and no error text, for a read error", async () => {
    const dir = temp();
    const fs: UsageFs = {
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.resolve(),
      readFile: () => Promise.reject(Object.assign(new Error(`EACCES ${dir}`), { code: "EACCES" })),
    };
    const result = await readGoogleToday({ TIPSTER_DATA_DIR: dir }, NOW, "/unused", fs);
    expect(result).toEqual({ ok: false, message: expect.stringContaining("could not be read") as unknown });
    expect(JSON.stringify(result)).not.toContain(dir);
    expect(JSON.stringify(result)).not.toContain("EACCES");
  });

  it("says that the data folder cannot be read for a TIPSTER_DATA_DIR that is not absolute", async () => {
    const result = await readGoogleToday({ TIPSTER_DATA_DIR: "relative-CANARY" }, NOW, "/unused");
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).not.toContain("CANARY");
  });
});

describe("googleTodayLines and runsByGoogle", () => {
  const today = (search: number, details: number, cap = 30, capState: GoogleToday["capState"] = "set"): GoogleToday => ({
    usage: new SharedUsageLog(new UsageLog("x")),
    day: "2026-12-17",
    counts: { search, details },
    cap,
    capState,
    folders: ["tipster-inline", "tipster-tipster"],
    resetsAtLocal: "2026-12-18 13:30 IST",
  });

  it('shows the cap and where it comes from, the folders by name, and "Google today: n of cap" for each class', () => {
    expect(googleTodayLines(today(3, 2, 15))).toEqual([
      "Google daily cap: 15 (from the terminal variable TIPSTER_GOOGLE_DAILY_CAP).",
      "Google data folders read: tipster-inline, tipster-tipster.",
      "Google today: search 3 of 15, details 2 of 15 (Pacific day 2026-12-17, resets 2026-12-18 13:30 IST).",
    ]);
  });

  it('says "not set: --spend needs it" for an unset cap and names an invalid one, and refuses --spend for both (round 2, ruling 6)', () => {
    expect(googleTodayLines(today(0, 0, 30, "unset"))[0]).toBe(
      "Google daily cap: not set: --spend needs TIPSTER_GOOGLE_DAILY_CAP, the daily cap of your Google Cloud quotas (the same number as the plugin setting Google daily request cap). The plan below uses 30.",
    );
    expect(googleTodayLines(today(0, 0, 30, "invalid"))[0]).toBe(
      "Google daily cap: TIPSTER_GOOGLE_DAILY_CAP is not a whole number from 1 to 100000: --spend needs a valid one. The plan below uses 30.",
    );
    expect(capRefusal(today(0, 0, 15))).toBeUndefined();
    expect(capRefusal(today(0, 0, 30, "unset"))).toContain("--spend needs TIPSTER_GOOGLE_DAILY_CAP");
    expect(capRefusal(today(0, 0, 30, "invalid"))).toContain("is not a whole number from 1 to 100000");
    expect(capRefusal(today(0, 0, 30, "unset"))).toContain("Nothing was sent.");
  });

  it("counts how many runs fit under the cap in both classes: two of 13 search and 10 details at 30", () => {
    const perRun = { search: 13, details: 10 };
    expect(runsByGoogle(today(0, 0), perRun)).toBe(2);
    expect(runsByGoogle(today(5, 0), perRun)).toBe(1);
    expect(runsByGoogle(today(0, 11), perRun)).toBe(1);
    expect(runsByGoogle(today(18, 0), perRun)).toBe(0);
    expect(runsByGoogle(today(0, 21), perRun)).toBe(0);
    expect(runsByGoogle(today(40, 40), perRun)).toBe(0);
    expect(runsByGoogle(today(0, 0, 15), perRun)).toBe(1);
    // A class that a run does not use does not limit it.
    expect(runsByGoogle(today(29, 0), { search: 1, details: 0 })).toBe(1);
    expect(runsByGoogle(today(30, 0), { search: 1, details: 0 })).toBe(0);
    expect(runsByGoogle(today(0, 29), { search: 0, details: 1 })).toBe(1);
  });
});

describe("RoutedUsage", () => {
  it("writes a Google line to the recorder log and to the plugin log, and any other line to the recorder log only", async () => {
    const own = temp();
    const plugin = temp();
    const routed = new RoutedUsage(new UsageLog(own), new UsageLog(plugin));
    await routed.append(record());
    await routed.append(firecrawl());
    const lines = (dir: string): UsageRecord[] =>
      readFileSync(path.join(dir, usageFileName("2026-12")), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as UsageRecord);
    expect(lines(own).map((item) => item.backend)).toEqual(["google_places", "firecrawl"]);
    expect(lines(plugin).map((item) => item.backend)).toEqual(["google_places"]);
  });

  it("reads the Google lines of the plugin log and every other line of the recorder log, so one count is shared", async () => {
    const own = temp();
    const plugin = temp();
    // The plugin log holds a Google line of the plugin session and a Firecrawl line that is not the recorder's.
    writeLog(plugin, "2026-12", [record({ google_calls: 4, attempts: 4 }), firecrawl()], ["not json"]);
    writeLog(own, "2026-12", [firecrawl(), record({ google_calls: 9, attempts: 9 })], ["also not json"]);
    const routed = new RoutedUsage(new UsageLog(own), new UsageLog(plugin));
    const read = await routed.read("2026-12");
    // The recorder's own Firecrawl line, the plugin's Google line. The Google line in the recorder log is its copy and is not read twice.
    expect(read.records.map((item) => [item.backend, item.google_calls])).toEqual([
      ["firecrawl", 0],
      ["google_places", 4],
    ]);
    // Only the recorder log's unreadable lines count: they belong to the recorder's own accounting.
    expect(read.skipped).toBe(1);
  });

  it("passes a read error of either log", async () => {
    const bad: UsageFs = {
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.resolve(),
      readFile: () => Promise.reject(new Error("EACCES")),
    };
    await expect(new RoutedUsage(new UsageLog(temp(), bad), new UsageLog(temp())).read("2026-12")).rejects.toThrow("EACCES");
    await expect(new RoutedUsage(new UsageLog(temp()), new UsageLog(temp(), bad)).read("2026-12")).rejects.toThrow("EACCES");
  });

  it("writes the recorder's own line even when the plugin log cannot be written, and then throws (red team R3)", async () => {
    const own = temp();
    const denied: UsageFs = {
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })),
      readFile: () => Promise.reject(Object.assign(new Error("missing"), { code: "ENOENT" })),
    };
    const routed = new RoutedUsage(new UsageLog(own), new UsageLog(temp(), denied));
    await expect(routed.append(record())).rejects.toThrow("EACCES");
    expect(readFileSync(path.join(own, usageFileName("2026-12")), "utf8")).toContain('"google_places"');
    // The own log failing is passed too, and the plugin line is still written.
    const plugin = temp();
    const deniedOwn = new RoutedUsage(new UsageLog(temp(), denied), new UsageLog(plugin));
    await expect(deniedOwn.append(record())).rejects.toThrow("EACCES");
    expect(readFileSync(path.join(plugin, usageFileName("2026-12")), "utf8")).toContain('"google_places"');
  });

  it("passes the Google lines and the damaged lines of the other data folders", async () => {
    const home = temp();
    const data = path.join(home, ".claude", "plugins", "data");
    writeLog(path.join(data, "tipster-tipster"), "2026-12", [record()], [JSON.stringify(record()).slice(0, 100)]);
    writeLog(path.join(data, "tipster-inline"), "2026-12", [record({ google_calls: 5, attempts: 5 })], [JSON.stringify(record()).slice(0, 100)]);
    const routed = new RoutedUsage(new UsageLog(temp()), new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster"))));
    const read = await routed.read("2026-12");
    expect(read.records.map((item) => item.google_calls)).toEqual([1]);
    expect(read.others?.map((item) => item.google_calls)).toEqual([5]);
    expect(read.damaged).toEqual(["2026-12-17", "2026-12-17"]);
  });
});
