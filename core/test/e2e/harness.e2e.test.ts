// TIP-503 round 2: tests of the e2e harness itself (support.ts). The harness must refuse the
// inputs that could write to the committed fixtures, open the live gate on the spawned bundle, or
// hide a network attempt of a second fixture server. Every edit callback below throws, so a
// harness that does not refuse stops at the callback and never writes a file.
import { cpSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { request } from "undici";
import { describe, expect, it } from "vitest";
import {
  E2E_KEYS,
  E2E_TIMEOUT_MS,
  FIXTURES_ROOT,
  copyFixtures,
  editFixture,
  fixtureNetworkAudit,
  readFixture,
  startBundle,
  startFixtureServer,
  tempRoot,
} from "./support.js";

const AGODA = ["agoda-com-hotels-search", "synthetic-j5-goa"] as const;
const MUST_NOT_RUN = (): never => {
  throw new Error("the edit callback must not run");
};
const REFUSED = /refus/iu;

describe("harness: editFixture and readFixture refuse a path outside the temp copy", { timeout: E2E_TIMEOUT_MS }, () => {
  it("refuses the committed folder, its sub-folders, its parent and an upper-case spelling of it", () => {
    const upper = FIXTURES_ROOT.toUpperCase();
    for (const root of [FIXTURES_ROOT, path.join(FIXTURES_ROOT, "firecrawl"), path.dirname(path.resolve(FIXTURES_ROOT)), upper, path.join(upper, "firecrawl")]) {
      expect(() => { editFixture(root, "firecrawl", AGODA, MUST_NOT_RUN); }, root).toThrow(REFUSED);
      expect(() => readFixture(root, "firecrawl", AGODA), root).toThrow(REFUSED);
    }
  });

  it('refuses the provider "." (a root that is already inside the committed folder)', () => {
    expect(() => { editFixture(path.join(FIXTURES_ROOT, "firecrawl"), ".", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
    expect(() => { editFixture(copyFixtures(), ".", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
    expect(() => readFixture(copyFixtures(), "..", AGODA)).toThrow(REFUSED);
  });

  it("refuses a .. segment, an absolute path, a drive letter and a separator in a ref or a provider name", () => {
    const root = copyFixtures();
    const bad = ["..", "../firecrawl", "a/../b", "a..b", "/etc", "C:", "C:\\x", "\\\\host\\share", "a\\b", "a/b", "", ".hidden", "x\0y"];
    for (const part of bad) {
      expect(() => { editFixture(root, "firecrawl", [AGODA[0], part], MUST_NOT_RUN); }, `name ${part}`).toThrow(REFUSED);
      expect(() => { editFixture(root, "firecrawl", [part, AGODA[1]], MUST_NOT_RUN); }, `capability ${part}`).toThrow(REFUSED);
      expect(() => readFixture(root, part, AGODA), `provider ${part}`).toThrow(REFUSED);
    }
    // A .. reach to any existing JSON file, as the review found.
    expect(() => { editFixture(root, "firecrawl", ["x", "../../../../../../../../../../../../tmp/victim"], MUST_NOT_RUN); }).toThrow(REFUSED);
  });

  it("refuses a link inside the temp copy that leads to the committed folder", () => {
    const root = copyFixtures();
    const linked = path.join(root, "firecrawl", AGODA[0]);
    rmSync(linked, { recursive: true, force: true });
    // A junction needs no privilege on Windows. On other systems it is a plain directory link.
    symlinkSync(path.join(FIXTURES_ROOT, "firecrawl", AGODA[0]), linked, "junction");
    expect(() => { editFixture(root, "firecrawl", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
    expect(() => readFixture(root, "firecrawl", AGODA)).toThrow(REFUSED);
  });

  it("refuses a temp copy that does not exist, and allows a real temp copy", () => {
    const missing = path.join(tempRoot(), "none");
    expect(() => { editFixture(missing, "firecrawl", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
    const folder = mkdtempSync(path.join(tmpdir(), "tipster-e2e-harness-"));
    try {
      mkdirSync(path.join(folder, "firecrawl"), { recursive: true });
      expect(() => readFixture(folder, "firecrawl", AGODA)).toThrow(/ENOENT/u);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
    const root = copyFixtures();
    let seen = "";
    editFixture(root, "firecrawl", AGODA, (fixture) => {
      seen = JSON.stringify(fixture.header);
    });
    expect(seen).toContain("agoda-com");
    expect(readFixture(root, "firecrawl", AGODA).header).toMatchObject({ provider: "firecrawl" });
  });
});

describe("harness round 3: a root outside the temp folder and a hard link are refused", { timeout: E2E_TIMEOUT_MS }, () => {
  const committedFile = path.join(FIXTURES_ROOT, "firecrawl", AGODA[0], `${AGODA[1]}.json`);

  // The admin-share form of a Windows path: \\localhost\C$\Users\... The real path keeps the UNC form.
  const uncForm = (host: string, local: string): string => {
    const resolved = path.resolve(local);
    return `\\\\${host}\\${resolved.slice(0, 1)}$${resolved.slice(2)}`;
  };

  it.skipIf(process.platform !== "win32").each(["localhost", "127.0.0.1"])("refuses the committed folder written as a UNC path on %s", (host) => {
    const before = readFileSync(committedFile);
    expect(() => { editFixture(uncForm(host, FIXTURES_ROOT), "firecrawl", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
    expect(() => readFixture(uncForm(host, FIXTURES_ROOT), "firecrawl", AGODA)).toThrow(REFUSED);
    expect(readFileSync(committedFile).equals(before)).toBe(true);
  });

  it.skipIf(process.platform !== "win32").each(["localhost", "127.0.0.1"])("refuses a temp copy written as a UNC path on %s, because it is not inside the temp folder", (host) => {
    const root = copyFixtures();
    expect(() => { editFixture(uncForm(host, root), "firecrawl", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
  });

  it("refuses a copy that is outside the temp folder, even when it is a plain copy of the fixtures", () => {
    const sibling = mkdtempSync(path.join(path.dirname(path.resolve(FIXTURES_ROOT)), "tmp-e2e-outside-"));
    try {
      cpSync(path.join(FIXTURES_ROOT, "firecrawl"), path.join(sibling, "firecrawl"), { recursive: true });
      expect(() => { editFixture(sibling, "firecrawl", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
      expect(() => readFixture(sibling, "firecrawl", AGODA)).toThrow(REFUSED);
    } finally {
      rmSync(sibling, { recursive: true, force: true });
    }
  });

  it("refuses a hard link in a temp copy that leads to a committed file, and leaves the committed file as it was", () => {
    const before = readFileSync(committedFile);
    const root = copyFixtures();
    const target = path.join(root, "firecrawl", AGODA[0], `${AGODA[1]}.json`);
    rmSync(target);
    linkSync(committedFile, target);
    expect(statSync(target).nlink).toBeGreaterThan(1);
    expect(() => { editFixture(root, "firecrawl", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
    expect(() => readFixture(root, "firecrawl", AGODA)).toThrow(REFUSED);
    expect(readFileSync(committedFile).equals(before)).toBe(true);
  });

  it("refuses any file with more than one link, and writes a normal edit as a new file with one link", () => {
    const root = copyFixtures();
    const target = path.join(root, "firecrawl", AGODA[0], `${AGODA[1]}.json`);
    const other = path.join(tempRoot(), "other.json");
    linkSync(target, other);
    expect(() => { editFixture(root, "firecrawl", AGODA, MUST_NOT_RUN); }).toThrow(REFUSED);
    rmSync(other);
    // With one link again, an edit works. It does not write through the old file: it makes a new
    // file and renames it over the target, so the file has a new id.
    const idBefore = statSync(target, { bigint: true }).ino;
    editFixture(root, "firecrawl", AGODA, (fixture) => {
      (fixture.header as Record<string, unknown>).note = "round 3";
    });
    expect(statSync(target).nlink).toBe(1);
    expect(statSync(target, { bigint: true }).ino).not.toBe(idBefore);
    expect(readFixture(root, "firecrawl", AGODA).header).toMatchObject({ note: "round 3" });
    expect(readdirSync(path.dirname(target)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("harness: startBundle refuses a live switch, a NODE_ENV and a key in options.env", { timeout: E2E_TIMEOUT_MS }, () => {
  const dataDir = (): string => path.join(tempRoot(), "data");

  it.each([
    ["TIPSTER_LIVE_PRICES", "true"],
    ["TIPSTER_ALLOW_LIVE", "1"],
    ["tipster_allow_live", "1"],
    ["NODE_ENV", "production"],
    ["NODE_ENV", ""],
    ["FIRECRAWL_API_KEY", "canary-firecrawl-503-not-a-key"],
    ["SERPAPI_API_KEY", "canary-serpapi-503-not-a-key"],
    ["GOOGLE_PLACES_API_KEY", "canary-google-503-not-a-key"],
    ["firecrawl_api_key", "canary-firecrawl-503-not-a-key"],
  ])("refuses %s=%s when fixture mode is off", async (name, value) => {
    await expect(startBundle(dataDir(), { env: { [name]: value } })).rejects.toThrow(REFUSED);
  });

  it.each([
    ["TIPSTER_LIVE_PRICES", "true"],
    ["TIPSTER_ALLOW_LIVE", "1"],
    ["NODE_ENV", "production"],
  ])("refuses %s=%s also when fixture mode is on", async (name, value) => {
    await expect(startBundle(dataDir(), { env: { [name]: value }, fixtureMode: true })).rejects.toThrow(REFUSED);
  });

  it("refuses a key that does not start with canary-, also with fixture mode on", async () => {
    for (const value of ["fc-not-a-canary", "", "Canary-x", "xcanary-"]) {
      await expect(startBundle(dataDir(), { env: { FIRECRAWL_API_KEY: value }, fixtureMode: true })).rejects.toThrow(REFUSED);
    }
  });

  it("allows canary keys with fixture mode on (the one J8 scenario), and NODE_ENV=test, and an undefined value", async () => {
    const bundle = await startBundle(dataDir(), { env: { ...E2E_KEYS, NODE_ENV: "test", TIPSTER_ALLOW_LIVE: undefined }, fixtureMode: true, ledgerOnly: false, expectBlocked: true });
    expect(await bundle.callRaw("health", {})).toMatchObject({ data: { fixture_mode: true, live_calls: false } });
    await bundle.close();
  });
});

describe("harness: one network audit covers every fixture server of a test", { timeout: E2E_TIMEOUT_MS }, () => {
  it("counts a request that happens while two servers are open, and shows it when the first one closes", async () => {
    const first = await startFixtureServer({ fixtures: {} });
    const second = await startFixtureServer({ fixtures: {} });
    expect(fixtureNetworkAudit.count()).toBe(0);
    // The test network guard blocks this request. The audit still counts the attempt.
    await request("https://example.invalid/", { method: "GET" }).catch(() => undefined);
    expect(fixtureNetworkAudit.count()).toBeGreaterThan(0);
    await expect(first.close()).rejects.toThrow();
    await expect(second.close()).rejects.toThrow();
    fixtureNetworkAudit.clear();
    expect(fixtureNetworkAudit.count()).toBe(0);
  });

  it("starts a clean audit for the next test", async () => {
    const server = await startFixtureServer({ fixtures: {} });
    expect(fixtureNetworkAudit.count()).toBe(0);
    await server.close();
  });
});
