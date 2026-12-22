// TIP-319 round 2 (ruling 5, red team R1): the daily count adds up every tipster-* data folder of this PC.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { BudgetGuard, type MeteredRequest } from "../../src/net/budget/guard.js";
import { GoogleDailyCapError } from "../../src/net/budget/google-day.js";
import { DataFolderEntryError, SharedUsageLog, pluginDataRoot, type DirLister } from "../../src/net/budget/shared-usage.js";
import { UsageLog, usageFileName, type UsageRecord } from "../../src/net/budget/usage-log.js";

const NOW = new Date("2026-12-17T10:00:00.000Z");
const TS = "2026-12-17T09:00:00.000Z";

function record(patch: Partial<UsageRecord> = {}): UsageRecord {
  return {
    v: 1,
    ts: TS,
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

const many = (count: number, patch: Partial<UsageRecord> = {}): string[] => Array.from({ length: count }, () => JSON.stringify(record(patch)));

/** A plugin data root `<temp>/.claude/plugins/data` with the named folders. Each folder gets its lines of 2026-12. */
function root(folders: Record<string, string[]>): string {
  const home = mkdtempSync(path.join(tmpdir(), "tipster-shared-"));
  const data = path.join(home, ".claude", "plugins", "data");
  mkdirSync(data, { recursive: true });
  for (const [name, lines] of Object.entries(folders)) {
    mkdirSync(path.join(data, name));
    writeFileSync(path.join(data, name, usageFileName("2026-12")), `${lines.join("\n")}\n`);
  }
  return data;
}

let planCount = 0;
function search(): MeteredRequest {
  planCount += 1;
  return { provider: "places", capability: "text_search", charge: { backend: "google_places", sku: "text_search_pro", kind: "text_search" }, planId: `pln_shared_${String(planCount)}` };
}

describe("pluginDataRoot", () => {
  it("is the parent of a tipster-* folder in plugins/data, and nothing else", () => {
    const data = path.join("home", ".claude", "plugins", "data");
    expect(pluginDataRoot(path.join(data, "tipster-tipster"))).toBe(data);
    expect(pluginDataRoot(path.join(data, "tipster-inline"))).toBe(data);
    expect(pluginDataRoot(path.join(data, "TIPSTER-Tipster"))).toBe(data);
    expect(pluginDataRoot(path.join(data, "other-plugin"))).toBeUndefined();
    expect(pluginDataRoot(path.join("home", "data", "tipster-tipster"))).toBeUndefined();
    expect(pluginDataRoot(path.join(tmpdir(), "tipster-guard-abc"))).toBeUndefined();
  });
});

describe("SharedUsageLog", () => {
  it("adds the Google lines of the other tipster-* folders to `others`, and not their other lines", async () => {
    const data = root({
      "tipster-tipster": many(2),
      "tipster-inline": [...many(3), JSON.stringify(record({ backend: "firecrawl", provider: "booking-com", capability: "hotels/search", credits: 9, google_sku: null, google_calls: 0 }))],
      "other-plugin": many(50),
    });
    const shared = new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")));
    const read = await shared.read("2026-12");
    expect(read.records).toHaveLength(2);
    expect(read.others).toHaveLength(3);
    expect(read.others?.every((item) => item.backend === "google_places")).toBe(true);
    expect(await shared.folderNames()).toEqual(["tipster-tipster", "tipster-inline"]);
  });

  it("gives no `others` for a folder with no neighbours, and keeps the own damaged lines", async () => {
    const dir = path.join(mkdtempSync(path.join(tmpdir(), "tipster-shared-")), "tipster-alone");
    mkdirSync(dir);
    const own = JSON.stringify(record());
    writeFileSync(path.join(dir, usageFileName("2026-12")), `${own.slice(0, 100)}\n`);
    const read = await new SharedUsageLog(new UsageLog(dir)).read("2026-12");
    expect(read).toMatchObject({ skipped: 1, damaged: ["2026-12-17"] });
    expect(read).not.toHaveProperty("others");
  });

  it("adds the damaged Google lines of the other folders", async () => {
    const data = root({ "tipster-tipster": many(1), "tipster-inline": [JSON.stringify(record()).slice(0, 100)] });
    const read = await new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster"))).read("2026-12");
    expect(read.damaged).toEqual(["2026-12-17"]);
  });

  it("counts a missing log file of another folder as no lines, and a missing plugin data root as no folders", async () => {
    const data = root({ "tipster-tipster": many(1) });
    mkdirSync(path.join(data, "tipster-empty"));
    const shared = new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")));
    await expect(shared.readOthers("2026-12")).resolves.toEqual({ records: [], damaged: [] });
    const lister: DirLister = { readdir: () => Promise.reject(Object.assign(new Error("gone"), { code: "ENOENT" })) };
    await expect(new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")), lister).readOthers("2026-12")).resolves.toEqual({ records: [], damaged: [] });
  });

  it("fails when a tipster-* entry is a file or a junction, or the root cannot be listed", async () => {
    const data = root({ "tipster-tipster": many(1) });
    writeFileSync(path.join(data, "tipster-notes"), "x");
    const shared = new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")));
    await expect(shared.read("2026-12")).rejects.toThrow("is not a folder");
    const lister: DirLister = { readdir: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })) };
    await expect(new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")), lister).read("2026-12")).rejects.toThrow("EACCES");
  });

  it("reads the extra plugin data roots too, and counts a folder that two roots reach once (round 3, ruling 12)", async () => {
    const data = root({ "tipster-tipster": many(1), "tipster-inline": many(2) });
    const other = root({ "tipster-extra": many(4) });
    const custom = path.join(mkdtempSync(path.join(tmpdir(), "tipster-shared-")), "custom");
    mkdirSync(custom);
    const shared = new SharedUsageLog(new UsageLog(custom), undefined, undefined, [data, other, data]);
    const read = await shared.readOthers("2026-12");
    expect(read.records).toHaveLength(7);
    expect(await shared.folderNames()).toEqual(["custom", "tipster-extra", "tipster-inline", "tipster-tipster"]);
    // The own folder in a plugin root is not read twice.
    const own = new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")), undefined, undefined, [data]);
    expect((await own.readOthers("2026-12")).records).toHaveLength(2);
    expect(await own.folderNames()).toEqual(["tipster-tipster", "tipster-inline"]);
  });

  it("names the entry when it is not a folder, with the folder name only (round 3, ruling 13)", async () => {
    const data = root({ "tipster-tipster": many(1) });
    writeFileSync(path.join(data, "tipster-notes.txt"), "x");
    const shared = new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")));
    const error = await shared.read("2026-12").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DataFolderEntryError);
    expect(error).toMatchObject({ entry: "tipster-notes.txt", message: 'The entry "tipster-notes.txt" in the plugin data folder is not a folder. Remove or move it.' });
    expect((error as Error).message).not.toContain(data);
  });

  it("does not show an entry name with odd characters", () => {
    expect(new DataFolderEntryError("tipster-<script>\u0000.txt").message).toBe('The entry "(name not shown)" in the plugin data folder is not a folder. Remove or move it.');
    expect(new DataFolderEntryError("x".repeat(65)).entry).toBe("(name not shown)");
  });

  it("fails when the log of another folder cannot be read", async () => {
    const data = root({ "tipster-tipster": many(1), "tipster-inline": many(1) });
    const fs = {
      mkdir: () => Promise.resolve(undefined),
      chmod: () => Promise.resolve(),
      appendFile: () => Promise.resolve(),
      readFile: () => Promise.reject(Object.assign(new Error("EACCES"), { code: "EACCES" })),
    };
    await expect(new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")), undefined, fs).readOthers("2026-12")).rejects.toThrow("EACCES");
  });

  it("names a missing own folder as an error, and writes only to the own folder", async () => {
    const data = root({ "tipster-inline": many(1) });
    const shared = new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster")));
    await expect(shared.folderNames()).rejects.toThrow();
    await shared.append(record());
    await expect(new UsageLog(path.join(data, "tipster-inline")).read("2026-12")).resolves.toMatchObject({ records: [expect.anything()] });
    await expect(new UsageLog(path.join(data, "tipster-tipster")).read("2026-12")).resolves.toMatchObject({ records: [expect.anything()] });
  });

  it("reads the data folder of TIPSTER_DATA_DIR", async () => {
    const data = root({ "tipster-tipster": many(1) });
    const shared = SharedUsageLog.fromEnv({ TIPSTER_DATA_DIR: path.join(data, "tipster-tipster") });
    expect((await shared.read("2026-12")).records).toHaveLength(1);
  });
});

describe("the guard with the shared log (red team R1)", () => {
  it("refuses a Google call when a --plugin-dir session (tipster-inline) used the whole cap", async () => {
    const data = root({ "tipster-tipster": [], "tipster-inline": many(30) });
    const guard = new BudgetGuard({ usage: new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster"))), now: () => NOW });
    let sent = false;
    const error = await guard
      .run(search(), () => {
        sent = true;
        return Promise.resolve({ value: 1 });
      })
      .catch((caught: unknown) => caught);
    expect(sent).toBe(false);
    expect(error).toBeInstanceOf(GoogleDailyCapError);
    await expect(guard.googleToday()).resolves.toMatchObject({ counts: { search: 30 } });
  });

  it("adds up both folders, and the own call goes to the own folder", async () => {
    const data = root({ "tipster-tipster": many(10), "tipster-inline": many(19) });
    const guard = new BudgetGuard({ usage: new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster"))), now: () => NOW });
    await expect(guard.run(search(), () => Promise.resolve({ value: 1 }))).resolves.toMatchObject({ warnings: ["GOOGLE_DAILY_WARN"] });
    await expect(guard.run(search(), () => Promise.resolve({ value: 1 }))).rejects.toBeInstanceOf(GoogleDailyCapError);
  });

  it("does not take the monthly counters of the other folders", async () => {
    const data = root({ "tipster-tipster": [], "tipster-inline": many(5) });
    const guard = new BudgetGuard({ usage: new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster"))), now: () => NOW });
    await expect(guard.googleThisMonth("text_search_pro")).resolves.toBe(0);
  });

  it("fails with STORAGE_ERROR and sends nothing when another folder is damaged", async () => {
    const data = root({ "tipster-tipster": [] });
    writeFileSync(path.join(data, "tipster-inline"), "not a folder");
    const guard = new BudgetGuard({ usage: new SharedUsageLog(new UsageLog(path.join(data, "tipster-tipster"))), now: () => NOW });
    await expect(guard.run(search(), () => Promise.resolve({ value: 1 }))).rejects.toMatchObject({ code: "STORAGE_ERROR", sent: false });
  });
});
