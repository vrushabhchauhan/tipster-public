// Shared harness for the ledger tests on the BUILT bundle, plugin/dist/tipster-core.mjs
// (TIP-110 E2E scenarios, TIP-111 privacy review). test/global-setup.ts builds the bundle first.
//
// startBundle() spawns `node <bundle>` with stdio pipes, the way Claude Code starts the server,
// with no provider key, a temp TIPSTER_DATA_DIR and two preloads:
// - test/support/socket-guard.ts makes every socket and DNS call fail (LIVE_CALL_BLOCKED).
// - test/support/network-audit.ts counts every network attempt, also one whose error was caught.
// close() asserts a clean exit and zero network attempts (TIP-111 point 2).
//
// TIP-503 adds, in this one place: extra env and a fixture-mode switch for the bundle
// (BundleOptions), a second server process on one data folder (call startBundle twice), a restart
// (close one, start another), and the in-process fixture server (startFixtureServer) for every
// scenario that needs a provider answer. The built bundle cannot replay a fixture: nothing in
// core/src reads a fixtures folder, so the bundle in fixture mode answers LIVE_CALL_BLOCKED for
// every provider call. Fixtures reach the tool handlers only through createServer options.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PassThrough } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { afterEach, expect, vi, type MockInstance } from "vitest";
import { z } from "zod";
import { STATUSES, envelopeSchema } from "../../src/contracts/index.js";
import { createServer } from "../../src/index.js";
import { BudgetGuard, limitsFromSettings } from "../../src/net/budget/guard.js";
import { UsageLog } from "../../src/net/budget/usage-log.js";
import type { FixtureReplay } from "../../src/prices/source.js";
import { createFixtureReplay } from "../../src/providers/firecrawl/replay.js";
import { createPlacesFixtureReplay } from "../../src/providers/google-places/index.js";
import { createSerpApiFixtureReplay } from "../../src/providers/serpapi/replay.js";
import { SETTING_VARS, readSettings } from "../../src/settings.js";
import { KEY_VARS } from "../../src/tools/health.js";
import { cityById } from "../../src/regions/index.js";
import { loadFixture } from "../support/fixtures.js";
import { JsonRpcClient } from "../support/json-rpc.js";
import { installTestNetGuard } from "../support/net.js";
import { plain } from "../support/untrusted.js";

export const BUNDLE = fileURLToPath(new URL("../../../plugin/dist/tipster-core.mjs", import.meta.url));
export const FIXTURE = fileURLToPath(new URL("../../fixtures/ledger/goa-4-friends.json", import.meta.url));
export const SOCKET_GUARD = pathToFileURL(fileURLToPath(new URL("../support/socket-guard.ts", import.meta.url))).href;
export const NETWORK_AUDIT = pathToFileURL(fileURLToPath(new URL("../support/network-audit.ts", import.meta.url))).href;

/** The node arguments that load both preloads before `script`. */
export function guardedNodeArgs(script: string): string[] {
  return ["--disable-warning=ExperimentalWarning", "--import", SOCKET_GUARD, "--import", NETWORK_AUDIT, script];
}

/** The minus sign that the views use for a debt (M1-CEO-16). */
export const MINUS = "−";

/** The fixture's trip and member ids (synthetic, fictional names). */
export const GOA = "trp_goa4friends1";
export const ASHA = "mem_asha0001";
export const ROHAN = "mem_rohan001";
export const MEERA = "mem_meera001";
export const KABIR = "mem_kabir001";

/** The envelope as these tests read it (ADR-002 §8). */
export interface Env {
  ok: boolean;
  partial: boolean;
  data: Record<string, unknown> | null;
  errors: { code: string; source: string; message: string; retryable: boolean }[];
  meta: { credits_used: number; cache_hit: boolean; sources_ok: string[]; sources_failed: string[] };
}

export interface MemberRow {
  member_id: string;
  display_name: string;
  paid: number;
  owed: number;
  balance: number;
  balance_display: string;
}

export interface Payment {
  from: { member_id: string; display_name: string };
  to: { member_id: string; display_name: string };
  amount: { amount_minor: number; display: string };
}

export interface ItemView {
  item_id: string;
  title: string;
  status: string;
  status_label: string;
  next_action?: string | null;
  payment_issues: string[];
}

export interface TripData {
  id: string;
  version: number;
  members: { id: string; display_name: string }[];
  items: { id: string; title: string; status: string; price?: { amount_minor: number; currency: string; source: string } }[];
  history: { version: number; summary: string }[];
}

export const anyEnvelope = envelopeSchema(z.unknown());

/** Keys and switches that must not reach the spawned bundle. */
export const STRIPPED_VARS = [
  ...Object.values(KEY_VARS),
  "TIPSTER_DATA_DIR",
  "TIPSTER_FIXTURE_MODE",
  "TIPSTER_ALLOW_LIVE",
  ...Object.values(SETTING_VARS),
  "TIPSTER_NET_AUDIT_FILE",
];

const children: ChildProcessWithoutNullStreams[] = [];
const folders: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill();
  }
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** A new temp folder, deleted after the test. */
export function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "tipster-e2e-"));
  folders.push(root);
  return root;
}

/** Options of {@link startBundle}. {@link checkBundleEnv} refuses a live switch, a NODE_ENV and a key. */
export interface BundleOptions {
  /** Extra env, applied after the keys and the switches are stripped. An undefined value removes the name. */
  env?: Record<string, string | undefined>;
  /** True sets TIPSTER_FIXTURE_MODE=1. The bundle has no fixture loader, so every provider call is blocked. */
  fixtureMode?: boolean;
  /**
   * Default true: every result has credits_used 0 and every error has source "ledger" (TIP-110, the
   * ledger tools only). False for scenarios that call price, trend, place and plan tools.
   */
  ledgerOnly?: boolean;
  /** True lets stdout hold the code LIVE_CALL_BLOCKED, for the scenarios that expect that error. */
  expectBlocked?: boolean;
}

export interface Bundle {
  /** Calls a tool through tools/call and returns its checked envelope. */
  call(name: string, args?: Record<string, unknown>): Promise<Env>;
  /** Calls a tool that does not use the envelope (`health`, M1-CEO-1) and returns its result. */
  callRaw(name: string, args: Record<string, unknown>): Promise<unknown>;
  /** Calls a tool that must succeed with no partial result, and returns `data`. */
  ok(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  /**
   * Closes stdin and checks a clean exit: code 0, no stderr, no blocked network call and
   * zero network attempts in the audit (TIP-111 point 2).
   */
  close(): Promise<void>;
  /** The tools that tools/list returns, with their input schemas. */
  listTools(): Promise<{ name: string; inputSchema: unknown }[]>;
  /** Every line that the server wrote to stdout, in order. */
  lines(): readonly string[];
  /** Everything that the server wrote to stderr so far. */
  stderr(): string;
}

/** Reads the attempts that network-audit.ts wrote at exit. A missing file is a test failure. */
export function readNetworkAudit(file: string): string[] {
  expect(existsSync(file)).toBe(true);
  return JSON.parse(readFileSync(file, "utf8")) as string[];
}

/** A clean env for a spawned bundle: no keys, NODE_ENV=test, the data folder and the audit file. */
export function bundleEnv(dataDir: string, auditFile: string): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of STRIPPED_VARS) {
    env[name] = undefined;
  }
  env.NODE_ENV = "test";
  env.TIPSTER_DATA_DIR = dataDir;
  env.TIPSTER_NET_AUDIT_FILE = auditFile;
  return env;
}

/**
 * Refuses (throws an error that starts with "refused") an `env` for the spawned bundle that could
 * open the live gate or pass a key: TIPSTER_LIVE_PRICES, TIPSTER_ALLOW_LIVE, a NODE_ENV other than
 * "test", and every provider key variable. A key value that starts with "canary-" is allowed only
 * when `fixtureMode` is true (the J8 scenario that shows the bundle has no fixture loader). A name
 * is compared in upper case, as Windows does, and an undefined value is ignored.
 */
export function checkBundleEnv(env: Record<string, string | undefined> | undefined, fixtureMode: boolean): void {
  const keyNames: string[] = Object.values(KEY_VARS);
  for (const [name, value] of Object.entries(env ?? {})) {
    const upper = name.toUpperCase();
    if (value === undefined) {
      continue;
    }
    if (upper === "TIPSTER_LIVE_PRICES" || upper === "TIPSTER_ALLOW_LIVE") {
      throw new Error(`refused: a bundle scenario must not set ${upper}`);
    }
    if (upper === "NODE_ENV" && value !== "test") {
      throw new Error("refused: a bundle scenario must keep NODE_ENV=test");
    }
    if (keyNames.includes(upper) && !(fixtureMode && value.startsWith("canary-"))) {
      throw new Error(`refused: ${upper} is allowed on the bundle only as a canary- value with fixtureMode`);
    }
  }
}

/**
 * Spawns the built bundle with no keys and `dataDir` as TIPSTER_DATA_DIR. Call it twice with one
 * folder for two server processes, or after `close()` for a restart.
 */
export async function startBundle(dataDir: string, options: BundleOptions = {}): Promise<Bundle> {
  checkBundleEnv(options.env, options.fixtureMode === true);
  // The audit file is outside the data folder, so it never shows in a data folder check.
  const auditFile = path.join(tempRoot(), "net-audit.json");
  const env = bundleEnv(dataDir, auditFile);
  if (options.fixtureMode === true) {
    env.TIPSTER_FIXTURE_MODE = "1";
  }
  Object.assign(env, options.env);
  const child = spawn(process.execPath, guardedNodeArgs(BUNDLE), { env, stdio: "pipe" });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
  const client = new JsonRpcClient(child.stdin, child.stdout);
  const init = await client.initialize();
  expect(init.error).toBeUndefined();

  /** Calls a tool. Checks that the text content equals structuredContent. */
  const callTool = async (name: string, args: Record<string, unknown>): Promise<{ parsed: unknown; isError: boolean }> => {
    const response = await client.request("tools/call", { name, arguments: args });
    expect(response.error).toBeUndefined();
    const result = response.result as { content: { type: string; text: string }[]; structuredContent: unknown; isError?: boolean };
    const [content] = result.content;
    expect(content?.type).toBe("text");
    const parsed = JSON.parse(content?.text ?? "null") as unknown;
    expect(parsed).toEqual(result.structuredContent);
    return { parsed, isError: result.isError === true };
  };

  const callRaw = async (name: string, args: Record<string, unknown>): Promise<unknown> => (await callTool(name, args)).parsed;

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Env> => {
    const { parsed, isError } = await callTool(name, args);
    expect(anyEnvelope.safeParse(parsed).success).toBe(true);
    const envelope = parsed as Env;
    expect(isError).toBe(!envelope.ok);
    if (options.ledgerOnly !== false) {
      expect(envelope.meta.credits_used).toBe(0);
      for (const error of envelope.errors) {
        expect(error.source).toBe("ledger");
      }
    }
    return envelope;
  };

  return {
    call,
    callRaw,
    async ok(name, args = {}) {
      const envelope = await call(name, args);
      expect(envelope.errors).toEqual([]);
      expect(envelope).toMatchObject({ ok: true, partial: false });
      return envelope.data ?? {};
    },
    async close() {
      child.stdin.end();
      expect(await exit).toBe(0);
      expect(stderr).toBe("");
      if (options.expectBlocked !== true) {
        expect(stdout).not.toContain("LIVE_CALL_BLOCKED");
      }
      expect(readNetworkAudit(auditFile)).toEqual([]);
    },
    async listTools() {
      const response = await client.request("tools/list");
      expect(response.error).toBeUndefined();
      return (response.result as { tools: { name: string; inputSchema: unknown }[] }).tools;
    },
    lines: () => client.lines,
    stderr: () => stderr,
  };
}

/** Asserts a failure with exactly one error of `code`, and returns its message. */
export function expectFailure(envelope: Env, code: string): string {
  expect(envelope).toMatchObject({ ok: false, partial: false, data: null });
  expect(envelope.errors).toHaveLength(1);
  expect(envelope.errors[0]?.code).toBe(code);
  return envelope.errors[0]?.message ?? "";
}

/** Copies the synthetic J2 trip into `dataDir/trips/` as a store trip file. Returns its id. */
export function seedFixture(dataDir: string): string {
  const fixture = JSON.parse(readFileSync(FIXTURE, "utf8")) as { header: { kind: string }; trip: { id: string } };
  expect(fixture.header.kind).toBe("synthetic");
  const trips = path.join(dataDir, "trips");
  mkdirSync(trips, { recursive: true });
  writeFileSync(path.join(trips, `${fixture.trip.id}.json`), `${JSON.stringify(fixture.trip, null, 2)}\n`);
  return fixture.trip.id;
}

/** The file names in `dataDir/trips/`, sorted. */
export function tripFiles(dataDir: string): string[] {
  const trips = path.join(dataDir, "trips");
  return existsSync(trips) ? readdirSync(trips).sort() : [];
}

/** Every file name and content under `dir`, for a "nothing changed" check. */
export function snapshotDir(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (current: string) => {
    for (const name of readdirSync(current)) {
      const file = path.join(current, name);
      if (statSync(file).isDirectory()) {
        walk(file);
      } else {
        out[path.relative(dir, file)] = readFileSync(file, "utf8");
      }
    }
  };
  if (existsSync(dir)) {
    walk(dir);
  }
  return out;
}

export async function getTrip(bundle: Pick<Bundle, "ok">, tripId: string): Promise<TripData> {
  return (await bundle.ok("trip_get", { trip_id: tripId })).trip as TripData;
}

export function balanceRows(view: Record<string, unknown>): [string, number, number, number][] {
  return (view.members as MemberRow[]).map((row) => [row.member_id, row.paid, row.owed, row.balance]);
}

export function paymentRows(view: Record<string, unknown>): [string, string, number][] {
  return (view.payments as Payment[]).map((p) => [p.from.member_id, p.to.member_id, p.amount.amount_minor]);
}

export function titles(groups: Record<string, ItemView[]>, group: string): string[] {
  // Tool output wraps each title as untrusted trip text (M2-CEO-13). plain() checks the wrapper.
  return (groups[group] ?? []).map((entry) => plain(entry.title));
}

/** The exact J4 rows of docs/journeys.md: [member, paid, owed, balance]. */
export function j4Rows(asha: string, rohan: string, meera: string, kabir: string): [string, number, number, number][] {
  return [
    [asha, 960000, 345000, 615000],
    [rohan, 420000, 345000, 75000],
    [meera, 0, 345000, -345000],
    [kabir, 0, 345000, -345000],
  ];
}

/** The exact J4 settle-up of docs/journeys.md. */
export function j4Payments(asha: string, rohan: string, meera: string, kabir: string): [string, string, number][] {
  return [
    [meera, asha, 345000],
    [kabir, asha, 270000],
    [kabir, rohan, 75000],
  ];
}

/** Checks that the itinerary and the checklist each show every item once, with a status. */
export async function expectEveryItemHasStatus(bundle: Pick<Bundle, "ok">, tripId: string): Promise<void> {
  const trip = await getTrip(bundle, tripId);
  const ids = trip.items.map((item) => item.id).sort();

  const itinerary = await bundle.ok("trip_view", { trip_id: tripId, view: "itinerary" });
  const days = itinerary.days as { date: string; items: ItemView[] }[];
  const shown = [
    ...days.flatMap((day) => day.items),
    ...(itinerary.unscheduled as ItemView[]),
    ...(itinerary.cancelled as ItemView[]),
  ];
  expect(shown.map((item) => item.item_id).sort()).toEqual(ids);
  for (const item of shown) {
    expect(STATUSES).toContain(item.status);
    expect(item.status_label.length).toBeGreaterThan(0);
  }
  expect((itinerary.counts as { total: number }).total).toBe(ids.length);

  const checklist = await bundle.ok("trip_view", { trip_id: tripId, view: "checklist" });
  const groups = checklist.groups as Record<string, ItemView[]>;
  const listed = Object.values(groups).flat();
  expect(listed.map((item) => item.item_id).sort()).toEqual(ids);
  for (const item of listed) {
    expect(STATUSES).toContain(item.status);
  }
}

// ---------------------------------------------------------------------------------------------
// The fixture server (TIP-503). It runs the real tool handlers of `createServer` in this process,
// over the same newline-delimited JSON-RPC stdio framing as the bundle, with provider fixtures
// replayed in fixture mode. The fixtures come from a folder: the committed core/fixtures, or a
// temp copy with a changed file (copyFixtures, editFixture) for the fault scenarios. The test
// network guard blocks every request, and close() asserts that none was tried.
// ---------------------------------------------------------------------------------------------

/** The timeout of one e2e scenario in the TIP-503 files: each scenario starts one or two processes at most. The whole e2e suite must stay under 120 seconds. */
export const E2E_TIMEOUT_MS = 30_000;

/** The committed fixtures folder. A scenario never writes to it. */
export const FIXTURES_ROOT = fileURLToPath(new URL("../../fixtures/", import.meta.url));

/** Fictional keys for the fixture server. They have no provider form, and no call uses them. */
export const E2E_KEYS = {
  FIRECRAWL_API_KEY: "canary-firecrawl-503-not-a-key",
  SERPAPI_API_KEY: "canary-serpapi-503-not-a-key",
  GOOGLE_PLACES_API_KEY: "canary-google-503-not-a-key",
} as const;

/** The test clock of the fixture server: the day of the synthetic Goa trend fixtures, 15:30 in India. */
export const E2E_NOW = new Date("2026-12-07T10:00:00.000Z");

/** A fixture of the folder: `[capability folder, file name without .json]`. */
export type FixtureRef = readonly [capability: string, name: string];

/** The fixtures of one fixture server. Each list is read in order and the first matching fixture wins. */
export interface FixtureSet {
  firecrawl?: readonly FixtureRef[];
  serpapi?: readonly FixtureRef[];
  googlePlaces?: readonly FixtureRef[];
  /** Fixture objects that the scenario built itself. They are read after the named ones. */
  extra?: { firecrawl?: readonly unknown[]; serpapi?: readonly unknown[]; googlePlaces?: readonly unknown[] };
}

/** The `synthetic-trend-*` fixtures of one provider in `root`: the made-up Goa run (TIP-309). */
export function trendFixtureRefs(provider: "firecrawl" | "google-places", root = FIXTURES_ROOT): FixtureRef[] {
  const refs: FixtureRef[] = [];
  for (const capability of readdirSync(path.join(root, provider)).sort()) {
    for (const file of readdirSync(path.join(root, provider, capability)).sort()) {
      if (file.startsWith("synthetic-trend-")) {
        refs.push([capability, file.slice(0, -".json".length)]);
      }
    }
  }
  return refs;
}

/** A copy of the provider fixture folders in a temp folder, for a scenario that changes one file. */
export function copyFixtures(): string {
  const root = path.join(tempRoot(), "fixtures");
  for (const provider of ["firecrawl", "serpapi", "google-places"]) {
    cpSync(path.join(FIXTURES_ROOT, provider), path.join(root, provider), { recursive: true });
  }
  return root;
}

/** A JSON object whose fields the scenario reads or changes. */
export type Json = Record<string, unknown>;

/** The object at `path` in `root`. It fails the test when the path does not end in an object. */
export function obj(root: unknown, ...path: (string | number)[]): Json {
  let current = root;
  for (const key of path) {
    expect(typeof current === "object" && current !== null, `no object before "${String(key)}"`).toBe(true);
    current = (current as Record<string | number, unknown>)[key];
  }
  expect(typeof current === "object" && current !== null && !Array.isArray(current), `no object at ${path.join(".")}`).toBe(true);
  return current as Json;
}

/** The list at `path` in `root`, each entry an object. It fails the test when the path does not end in a list. */
export function list(root: unknown, ...path: (string | number)[]): Json[] {
  const parent = obj(root, ...path.slice(0, -1));
  const entries = parent[path[path.length - 1] as string];
  expect(Array.isArray(entries), `no list at ${path.join(".")}`).toBe(true);
  return entries as Json[];
}

/** A part of a fixture path: a provider folder, a capability folder or a file name. No separator, no drive letter, no dot at the start. */
const PATH_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

/** A path in the form that two spellings of one folder share: lower case on Windows, where paths ignore case. */
function sameSpelling(file: string): string {
  return process.platform === "win32" ? file.toLowerCase() : file;
}

/** True when `child` is `parent` or lies inside it. Both paths must be real paths. */
function isInside(parent: string, child: string): boolean {
  const relative = path.relative(sameSpelling(parent), sameSpelling(child));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

/**
 * The real path of one fixture file of a temp copy. It refuses (throws an error that starts with
 * "refused") when: a provider, capability or file name part is not a plain name (so no "..", no
 * "." , no absolute path, no drive letter, no separator); `root` does not exist; the real path
 * of `root` is not inside the real path of the temp folder (this refuses a UNC path such as
 * \\localhost\C$\..., which keeps its UNC form); `root` is the committed fixtures folder, lies
 * inside it or is a parent of it (real paths, lower case on Windows); the file, after links are
 * resolved, is outside `root` or inside the committed folder; or the file has more than one
 * hard link (a link may lead to a committed file). A missing file is the error of the file
 * system (ENOENT).
 */
export function fixtureFilePath(root: string, provider: string, [capability, name]: FixtureRef): string {
  for (const part of [provider, capability, name]) {
    if (!PATH_PART.test(part) || part.includes("..")) {
      throw new Error(`refused: "${JSON.stringify(part.slice(0, 40))}" is not a plain fixture name`);
    }
  }
  let realRoot: string;
  try {
    realRoot = realpathSync.native(root);
  } catch {
    throw new Error("refused: the fixtures root does not exist");
  }
  if (!isInside(realpathSync.native(tmpdir()), realRoot)) {
    throw new Error("refused: the fixtures root is not inside the temp folder");
  }
  const committed = realpathSync.native(FIXTURES_ROOT);
  if (isInside(committed, realRoot) || isInside(realRoot, committed)) {
    throw new Error("refused: the fixtures root is the committed fixtures folder, lies inside it, or is a parent of it");
  }
  const file = realpathSync.native(path.join(realRoot, provider, capability, `${name}.json`));
  if (!isInside(realRoot, file) || isInside(committed, file)) {
    throw new Error("refused: the fixture file is outside the temp copy");
  }
  if (statSync(file).nlink > 1) {
    throw new Error("refused: the fixture file has more than one hard link");
  }
  return file;
}

/** Reads one fixture file of the temp copy `root` as a JSON object. It refuses what {@link fixtureFilePath} refuses. */
export function readFixture(root: string, provider: string, ref: FixtureRef): Json {
  return JSON.parse(readFileSync(fixtureFilePath(root, provider, ref), "utf8")) as Json;
}

/**
 * Changes one fixture file of the temp copy `root`. It refuses what {@link fixtureFilePath} refuses,
 * before it calls `edit`. It never writes through the existing file: it writes a new file in the
 * same folder and renames it over the target.
 */
export function editFixture(root: string, provider: string, ref: FixtureRef, edit: (fixture: Json) => void): void {
  const file = fixtureFilePath(root, provider, ref);
  const fixture = JSON.parse(readFileSync(file, "utf8")) as Json;
  edit(fixture);
  const next = `${file}.${randomUUID()}.tmp`;
  writeFileSync(next, `${JSON.stringify(fixture, null, 2)}\n`, { flag: "wx" });
  renameSync(next, file);
}

/**
 * Moves the time of a price fixture by `deltaMs`: `observed_at_ms` (Firecrawl) and `processed_at`
 * (SerpApi). It lets a fixture that was written for one day be fresh on the clock of another.
 */
export function retimeFixture(fixture: Json, deltaMs: number): void {
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      for (const [key, entry] of Object.entries(record)) {
        if (key === "observed_at_ms" && typeof entry === "number") {
          record[key] = entry + deltaMs;
        } else if ((key === "processed_at" || key === "created_at") && typeof entry === "string" && entry.endsWith(" UTC")) {
          record[key] = `${new Date(Date.parse(`${entry.slice(0, -4).replace(" ", "T")}Z`) + deltaMs).toISOString().slice(0, 19).replace("T", " ")} UTC`;
        } else {
          walk(entry);
        }
      }
    }
  };
  walk(fixture.response);
}

/** The text of every string in `value`, for an "is this text anywhere in the output" check. */
export function allText(value: unknown): string {
  return JSON.stringify(value);
}

export interface FixtureServerOptions {
  fixtures: FixtureSet;
  /** The fixtures folder. Default: the committed core/fixtures. */
  root?: string;
  /**
   * Env on top of fixture mode, the fictional keys and the data folder. An undefined value removes the
   * name. A scenario that must reach the budget guard sets `TIPSTER_FIXTURE_MODE: undefined` and a live
   * switch here: the gate is then open only inside this injected object, behind the test network guard.
   */
  env?: Record<string, string | undefined>;
  dataDir?: string;
  now?: Date;
  /** Adds the `synthetic-trend-*` fixtures of `root` to the Firecrawl and Google Places lists. */
  trends?: boolean;
}

/** One envelope as the fixture server returns it. The fields depend on the tool. */
export interface ToolEnv {
  ok: boolean;
  partial: boolean;
  data: Record<string, unknown> | null;
  errors: { code: string; source: string; message: string; retryable: boolean }[];
  meta: {
    fetched_at: string;
    credits_used: number;
    cache_hit: boolean;
    sources_ok: string[];
    sources_failed: string[];
    sources_skipped?: { source: string; code: string }[];
    serpapi_searches?: number;
    warnings?: string[];
  };
}

export interface FixtureServer {
  readonly dataDir: string;
  /** The one budget guard of the server: it counts the credits and the Google calls of each plan. */
  readonly guard: BudgetGuard;
  setNow(date: Date): void;
  call(name: string, args?: Record<string, unknown>): Promise<ToolEnv>;
  /** Calls a tool that must succeed with no partial result, and returns `data`. */
  ok(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  tools(): Promise<{ name: string; description?: string; inputSchema: unknown }[]>;
  /** Every JSON-RPC line the server wrote. */
  output(): string;
  /** Closes the server and asserts that no network request was tried. */
  close(): Promise<void>;
}

const fixtureServers: { close: () => Promise<void> }[] = [];

/** The one network guard agent of the fixture servers of the running test, and the spy on its dispatch. */
let sharedAudit: { dispatched: MockInstance } | undefined;

/**
 * The network audit of the fixture servers (TIP-503 round 2). All the fixture servers of one test
 * share one guard agent and one count, so a request made while a second server is open is seen by
 * the close() of every server. The count is of undici dispatches only: there is no socket or DNS
 * guard in this process, as the bundle has one. `clear` is for the harness test.
 */
export const fixtureNetworkAudit = {
  count: (): number => sharedAudit?.dispatched.mock.calls.length ?? 0,
  clear: (): void => {
    sharedAudit?.dispatched.mockClear();
  },
};

afterEach(async () => {
  try {
    await Promise.all(fixtureServers.splice(0).map((server) => server.close()));
  } finally {
    sharedAudit = undefined;
  }
});

/** Starts the real tool handlers in this process in fixture mode and initializes them. */
export async function startFixtureServer(options: FixtureServerOptions): Promise<FixtureServer> {
  const root = options.root ?? FIXTURES_ROOT;
  const dataDir = options.dataDir ?? path.join(tempRoot(), "data");
  const set = options.fixtures;
  const trendFirecrawl = options.trends === true ? trendFixtureRefs("firecrawl", root) : [];
  const trendGoogle = options.trends === true ? trendFixtureRefs("google-places", root) : [];
  const read = (provider: "firecrawl" | "serpapi" | "google-places", refs: readonly FixtureRef[] = [], extra: readonly unknown[] = []): unknown[] => [
    ...refs.map((ref) => loadFixture(provider, ref[0], ref[1], root)),
    ...extra,
  ];
  const firecrawl = createFixtureReplay(read("firecrawl", [...(set.firecrawl ?? []), ...trendFirecrawl], set.extra?.firecrawl));
  const serpapi = createSerpApiFixtureReplay(read("serpapi", set.serpapi, set.extra?.serpapi));
  const places = createPlacesFixtureReplay(read("google-places", [...(set.googlePlaces ?? []), ...trendGoogle], set.extra?.googlePlaces));
  const prices: FixtureReplay = (request) => firecrawl(request) ?? serpapi(request);

  const env: Record<string, string | undefined> = { TIPSTER_FIXTURE_MODE: "1", ...E2E_KEYS, TIPSTER_DATA_DIR: dataDir, ...options.env };
  let now = options.now ?? E2E_NOW;
  const clock = (): Date => now;
  const guard = new BudgetGuard({ usage: new UsageLog(dataDir), now: clock, limits: limitsFromSettings(readSettings(env).settings) });
  const http = { sleep: () => Promise.resolve(), timeoutMs: 2_000, retryDelaysMs: [] };
  // One guard agent with no interceptor for the whole test: a request would fail, and the spy would show it.
  sharedAudit ??= { dispatched: vi.spyOn(installTestNetGuard(), "dispatch") };

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server: McpServer = createServer(
    env,
    { now: clock },
    { now: clock, fixtures: prices, guard },
    {},
    { now: clock, fixtures: places, http },
    { now: clock, fixtures: prices, placeFixtures: places, http },
  );
  await server.connect(new StdioServerTransport(stdin, stdout));
  const client = new JsonRpcClient(stdin, stdout);
  expect((await client.initialize()).error).toBeUndefined();

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolEnv> => {
    const response = await client.request("tools/call", { name, arguments: args }, 20_000);
    expect(response.error).toBeUndefined();
    const result = response.result as { content: { type: string; text: string }[]; structuredContent: unknown; isError?: boolean };
    const [content] = result.content;
    expect(content?.type).toBe("text");
    const parsed = JSON.parse(content?.text ?? "null") as unknown;
    expect(parsed).toEqual(result.structuredContent);
    expect(anyEnvelope.safeParse(parsed).success).toBe(true);
    const envelope = parsed as ToolEnv;
    expect(result.isError === true).toBe(!envelope.ok);
    return envelope;
  };

  let closed = false;
  const fixtureServer: FixtureServer = {
    dataDir,
    guard,
    setNow(date) {
      now = date;
    },
    call,
    async ok(name, args = {}) {
      const envelope = await call(name, args);
      expect(envelope.errors).toEqual([]);
      expect(envelope).toMatchObject({ ok: true, partial: false });
      return envelope.data ?? {};
    },
    async tools() {
      const response = await client.request("tools/list");
      expect(response.error).toBeUndefined();
      return (response.result as { tools: { name: string; description?: string; inputSchema: unknown }[] }).tools;
    },
    output: () => client.lines.join("\n"),
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await server.close();
      expect(fixtureNetworkAudit.count()).toBe(0);
    },
  };
  fixtureServers.push(fixtureServer);
  return fixtureServer;
}


/** The price fixtures of the J5 and J1 scenarios: a Mumbai to Goa flight and a 3-night Goa stay for 2. */
export const J5_FIXTURES = {
  firecrawl: [
    ["flights-google-com-flights-search-flights", "synthetic-j5-one-way"],
    ["booking-com-hotels-search", "synthetic-j5-mumbai"],
    ["agoda-com-hotels-search", "synthetic-j5-goa"],
  ],
  serpapi: [
    ["google-flights", "synthetic-j5-one-way"],
    ["google-hotels", "synthetic-j5-hostel"],
  ],
} as const satisfies FixtureSet;

/** The days between the day of the J5 fixtures (3 Dec 2026) and {@link E2E_NOW}. */
const J5_SHIFT_MS = 4 * 24 * 60 * 60_000;

/**
 * A temp copy of the fixtures for the price scenarios. The J5 fixtures were written for 3 Dec, so
 * the copy moves their time to {@link E2E_NOW}: their prices are then fresh. The two Goa stay
 * fixtures name made-up city ids, so the copy points them at the real Booking.com and Agoda ids
 * of Goa in the region data. The committed fixtures stay as they are.
 */
export function j5FixtureRoot(): string {
  const root = copyFixtures();
  const goa = cityById("goa");
  expect(goa?.booking_dest).toBeTruthy();
  expect(goa?.agoda_city_id).toBeTruthy();
  for (const [provider, refs] of [
    ["firecrawl", J5_FIXTURES.firecrawl],
    ["serpapi", J5_FIXTURES.serpapi],
  ] as const) {
    for (const ref of refs) {
      editFixture(root, provider, ref, (fixture) => {
        retimeFixture(fixture, J5_SHIFT_MS);
        if (ref[1] === "synthetic-j5-mumbai") {
          const options = obj(fixture, "request", "body", "alexandria", "options");
          options.dest_id = goa?.booking_dest?.dest_id;
          options.dest_type = goa?.booking_dest?.dest_type;
        }
        if (ref[1] === "synthetic-j5-goa") {
          obj(fixture, "request", "body", "alexandria", "options").city_id = goa?.agoda_city_id;
        }
      });
    }
  }
  return root;
}

/** `value` with every `<untrusted ...>...</untrusted>` wrapper and its content removed. */
export function outsideUntrusted(value: unknown): string {
  return allText(value).replace(/<untrusted[^>]*>.*?<\/untrusted>/gu, "");
}

/** A date `days` days from today, as YYYY-MM-DD. For the bundle, which reads the real clock. */
export function daysFromToday(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60_000).toISOString().slice(0, 10);
}


/** The made-up number that {@link goaPlaceFixtures} writes into the phone fields. */
export const FIXTURE_PHONE = { international: "+91 80 4123 4567", national: "080 4123 4567", e164: "+918041234567" } as const;

/** The Google Places fixtures of a lookup of "Example Filter Coffee House". */
export const PLACE_FIXTURES: FixtureSet = {
  googlePlaces: [
    ["text-search", "synthetic-bengaluru-name"],
    ["place-details", "synthetic-phone"],
  ],
};

/**
 * Changes the place lookup fixtures in the temp copy `root`: the search is for Goa, inside the Goa
 * box, and the phone fields hold {@link FIXTURE_PHONE} (the committed fixture is scrubbed). The
 * committed fixtures stay as they are.
 */
export function goaPlaceFixtures(root: string): void {
  const goa = cityById("goa");
  expect(goa).toBeTruthy();
  const { south, west, north, east } = (goa ?? cityById("goa"))?.bbox ?? { south: 0, west: 0, north: 0, east: 0 };
  editFixture(root, "google-places", ["text-search", "synthetic-bengaluru-name"], (fixture) => {
    const body = obj(fixture, "request", "body");
    body.textQuery = "Example Filter Coffee House, Goa";
    obj(body, "locationBias").rectangle = { low: { latitude: south, longitude: west }, high: { latitude: north, longitude: east } };
    const [inside] = list(fixture, "response", "body", "places");
    expect(inside).toBeDefined();
    Object.assign(inside ?? {}, {
      formattedAddress: "1 Example Road, Panaji, Goa, India",
      location: { latitude: (south + north) / 2, longitude: (west + east) / 2 },
    });
  });
  editFixture(root, "google-places", ["place-details", "synthetic-phone"], (fixture) => {
    const body = obj(fixture, "response", "body");
    body.internationalPhoneNumber = FIXTURE_PHONE.international;
    body.nationalPhoneNumber = FIXTURE_PHONE.national;
  });
}


/** The files of the trip store only (`trips/`), for a "no trip was written" check. A search also writes its offer cache. */
export function tripSnapshot(dir: string): Record<string, string> {
  return Object.fromEntries(Object.entries(snapshotDir(dir)).filter(([name]) => name.startsWith(`trips${path.sep}`)));
}
