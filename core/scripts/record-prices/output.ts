// Files of the recording: the spend so far, the raw exchanges, the scrubbed fixtures, the manifest
// and the committed spend total.
//
// Raw exchanges go only to the git-ignored recordings folder. Fixtures go to core/fixtures with
// kind "recorded", after the TIP-004 scrubber and the high-entropy check. The spend total
// (`recorded-spend.json`) is committed next to them, so deleting the git-ignored folder does not
// reset the caps (M2-CEO-19). Every file is written through writeChecked(), which refuses a text
// that holds a key. A fixture is never overwritten.
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync, writeSync, type Dirent } from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { UsageLog, type UsageRecord } from "../../src/net/budget/usage-log.js";
import { findSuspectTokens, formatFixture, replaceSuspectTokens, scrubFixtureReport } from "../scrub-fixture.js";
import type { Exchange } from "./capture.js";
import type { Used } from "./plan.js";

/** Mode of a folder that the recorder creates. Windows keeps only the read-only bit. */
const DIR_MODE = 0o700;

/** Mode of a file that the recorder writes. */
const FILE_MODE = 0o600;

/** The manifest of the recorded fixtures, one JSON object per line, in core/fixtures. */
export const MANIFEST_NAME = "recorded-manifest.jsonl";

/** The committed spend total of every recording run, in core/fixtures. */
export const SPEND_NAME = "recorded-spend.json";

/** Most names that writeFixture() tries for one fixture before it gives up. */
const NAME_TRIES = 20;

const USAGE_FILE = /^usage-(\d{4}-\d{2})\.jsonl$/u;

/** A text that holds a key was about to be written. The message never holds the key. */
export class KeyLeakError extends Error {
  constructor(file: string) {
    super(`Refused to write ${path.basename(file)}: the text holds an API key.`);
    this.name = "KeyLeakError";
  }
}

/** Writes `text` to `file` unless `holdsKey(text)`. Creates the folder. */
export function writeChecked(file: string, text: string, holdsKey: (text: string) => boolean): void {
  if (holdsKey(text)) {
    throw new KeyLeakError(file);
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  writeFileSync(file, text, { mode: FILE_MODE });
}

/**
 * Writes `text` to a new file and never replaces one: `file`, else `<name>-2.json` and so on.
 *
 * @returns The path written, or undefined when every name exists.
 */
export function writeNew(file: string, text: string, holdsKey: (text: string) => boolean): string | undefined {
  if (holdsKey(text)) {
    throw new KeyLeakError(file);
  }
  mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
  const ext = path.extname(file);
  const stem = file.slice(0, file.length - ext.length);
  for (let index = 1; index <= NAME_TRIES; index++) {
    const name = index === 1 ? file : `${stem}-${String(index)}${ext}`;
    let fd: number;
    try {
      fd = openSync(name, "wx", FILE_MODE);
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw error;
    }
    try {
      writeSync(fd, text);
    } finally {
      closeSync(fd);
    }
    return name;
  }
  return undefined;
}

/** The spend in the usage logs of the recordings folder. */
export interface SpendSoFar {
  readonly all: Used;
  /** The spend in the current UTC month only. The budget guard counts this part itself. */
  readonly thisMonth: Used;
  /** Usage lines that cannot be read. The recorder refuses to spend while there are any. */
  readonly unreadable: number;
  /** True when the folder holds at least one usage log. */
  readonly found: boolean;
  /** True when the folder or a log could not be read: the spend is unknown, not zero. */
  readonly unknown: boolean;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === "ENOENT";
}

/** Sums the credits and searches of every usage log (`usage-YYYY-MM.jsonl`) in `dir`. */
export async function spendSoFar(dir: string, now: Date): Promise<SpendSoFar> {
  const none: Used = { credits: 0, searches: 0 };
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error: unknown) {
    return { all: none, thisMonth: none, unreadable: 0, found: false, unknown: !isMissing(error) };
  }
  const log = new UsageLog(dir);
  const month = now.toISOString().slice(0, 7);
  let credits = 0;
  let searches = 0;
  let monthCredits = 0;
  let monthSearches = 0;
  let unreadable = 0;
  let found = false;
  for (const name of names) {
    const match = USAGE_FILE.exec(name);
    if (match === null) {
      continue;
    }
    found = true;
    const fileMonth = match[1] ?? "";
    let read: Awaited<ReturnType<UsageLog["read"]>>;
    try {
      read = await log.read(fileMonth);
    } catch {
      return { all: none, thisMonth: none, unreadable, found, unknown: true };
    }
    unreadable += read.skipped;
    for (const record of read.records) {
      credits += record.credits;
      searches += record.searches;
      if (fileMonth === month) {
        monthCredits += record.credits;
        monthSearches += record.searches;
      }
    }
  }
  return { all: { credits, searches }, thisMonth: { credits: monthCredits, searches: monthSearches }, unreadable, found, unknown: false };
}

/** A usage log that also keeps each record that this process appends, in order. */
export class TapUsageLog extends UsageLog {
  readonly appended: UsageRecord[] = [];

  override async append(record: UsageRecord): Promise<void> {
    await super.append(record);
    this.appended.push(record);
  }
}

/** Parses JSON text, or returns the text when it is not JSON. */
export function jsonOrText(text: string | null): unknown {
  if (text === null || text === "") {
    return text ?? undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** The raw copy of one exchange in the recordings folder. Keys are already replaced. */
export function writeRawExchange(runDir: string, exchange: Exchange, holdsKey: (text: string) => boolean): string {
  const name = `${String(exchange.seq).padStart(3, "0")}-${exchange.step ?? "none"}.json`;
  const file = path.join(runDir, "raw", name);
  const value = {
    step: exchange.step,
    seq: exchange.seq,
    at: exchange.at,
    request: { method: exchange.method, url: exchange.url, headers: exchange.requestHeaders, body: jsonOrText(exchange.requestBody) },
    response: {
      status: exchange.status,
      headers: exchange.responseHeaders,
      bytes: exchange.bodyBytes,
      problem: exchange.problem,
      body: jsonOrText(exchange.bodyText),
    },
  };
  writeChecked(file, `${JSON.stringify(value, null, 2)}\n`, holdsKey);
  return file;
}

/** The fixture folder of a call: `firecrawl/<provider>-<capability>` or `serpapi/<engine>`, with `-` for `/` and `_`. */
export function fixtureFolder(backend: "firecrawl" | "serpapi", provider: string, capability: string): string {
  const name = backend === "firecrawl" ? `${provider}-${capability}` : provider;
  return name.replace(/[/_]/gu, "-");
}

/** Placeholders for suspect tokens, shared by every fixture of a run, so a token gets the same placeholder in each file. */
export class TokenPlaceholders {
  private readonly map = new Map<string, string>();

  placeholder(token: string): string {
    let found = this.map.get(token);
    if (found === undefined) {
      found = `OPAQUE-REMOVED-${String(this.map.size + 1)}`;
      this.map.set(token, found);
    }
    return found;
  }
}

/** What writeFixture() did. */
export type FixtureOutcome =
  | { readonly ok: true; readonly file: string; readonly relative: string; readonly tokensReplaced: number }
  | { readonly ok: false; readonly problem: "SCRUB_NOT_SETTLED" | "SCRUB_CHECK_FAILED" | "NO_RESPONSE" | "NAME_TAKEN" };

/** What the header of a recorded fixture needs. */
export interface FixtureMeta {
  readonly backend: "firecrawl" | "serpapi";
  readonly provider: string;
  readonly capability: string;
  /** `YYYY-MM-DD`, the UTC day of the recording. */
  readonly date: string;
  /** File name without `.json`: lower-case letters, digits, `.`, `_` and `-`. */
  readonly name: string;
  /** The header note, given the number of replaced tokens. */
  readonly note: (tokensReplaced: number) => string;
}

/**
 * Writes one exchange as a new fixture of kind "recorded": scrubbed, suspect tokens replaced, and
 * checked as the committed-fixture test checks it (the scrubber changes nothing, no suspect token).
 * An existing fixture is never replaced: the name gets `-2`, `-3` and so on.
 */
export function writeFixture(
  root: string,
  meta: FixtureMeta,
  exchange: Exchange,
  tokens: TokenPlaceholders,
  holdsKey: (text: string) => boolean,
): FixtureOutcome {
  if (exchange.status === null) {
    return { ok: false, problem: "NO_RESPONSE" };
  }
  const contentType = exchange.responseHeaders["content-type"];
  const fixture = {
    header: { provider: meta.backend, capability: fixtureFolder(meta.backend, meta.provider, meta.capability), date: meta.date, kind: "recorded", note: meta.note(0) },
    request: {
      method: exchange.method,
      url: exchange.url,
      headers: exchange.requestHeaders,
      ...(exchange.requestBody === null ? {} : { body: jsonOrText(exchange.requestBody) }),
    },
    response: {
      status: exchange.status,
      ...(contentType === undefined ? {} : { headers: { "content-type": contentType } }),
      body: jsonOrText(exchange.bodyText) ?? "",
    },
  };
  const scrubbed = scrubFixtureReport(fixture);
  if (!scrubbed.settled) {
    return { ok: false, problem: "SCRUB_NOT_SETTLED" };
  }
  let replaced = 0;
  const value = replaceSuspectTokens(scrubbed.value, (token) => {
    replaced += 1;
    return tokens.placeholder(token);
  }) as { header: { note: string } };
  value.header.note = meta.note(replaced);
  const again = scrubFixtureReport(value);
  if (!again.settled || !isDeepStrictEqual(again.value, value) || findSuspectTokens(value).length > 0) {
    return { ok: false, problem: "SCRUB_CHECK_FAILED" };
  }
  const folder = path.join(root, meta.backend, fixture.header.capability);
  const written = writeNew(path.join(folder, `${meta.name}.json`), formatFixture(value), holdsKey);
  if (written === undefined) {
    return { ok: false, problem: "NAME_TAKEN" };
  }
  const relative = `${meta.backend}/${fixture.header.capability}/${path.basename(written)}`;
  return { ok: true, file: written, relative, tokensReplaced: replaced };
}

/** One line of the manifest. */
export interface ManifestEntry {
  readonly file: string;
  readonly date: string;
  readonly phase: string;
  readonly route: string;
  readonly step: string;
  /** How the step ended: `ok`, `partial` or `error`. A second run skips a step that ended `ok`. */
  readonly step_status: string;
  readonly source: string;
  readonly provider: string;
  readonly capability: string;
  readonly http_status: number | null;
  readonly attempts: number;
  /** Credits that the budget guard settled for this call, or null when the call is not known. */
  readonly settled_credits: number | null;
  readonly settled_searches: number | null;
  /** Credits that the Firecrawl response states, or null. */
  readonly credits_stated: number | null;
  readonly catalogue_version: string | null;
  readonly catalogue_version_from: string | null;
  readonly tokens_replaced: number;
}

/** The manifest lines that parse as objects, and the count of other lines. */
export interface ManifestRead {
  readonly entries: readonly Record<string, unknown>[];
  /** The text of each line that does not parse. writeManifest() keeps them as they are. */
  readonly unreadable: readonly string[];
  readonly exists: boolean;
}

/** Reads the manifest. A missing file has no entries. */
export function readManifest(root: string): ManifestRead {
  let text: string;
  try {
    text = readFileSync(path.join(root, MANIFEST_NAME), "utf8");
  } catch {
    return { entries: [], unreadable: [], exists: false };
  }
  const entries: Record<string, unknown>[] = [];
  const unreadable: string[] = [];
  for (const line of text.split("\n").filter((item) => item.trim() !== "")) {
    try {
      const value = JSON.parse(line) as unknown;
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("not an object");
      }
      entries.push(value as Record<string, unknown>);
    } catch {
      unreadable.push(line);
    }
  }
  return { entries, unreadable, exists: true };
}

/** The ids of the steps that a manifest line marks as recorded with status `ok`. */
export function recordedSteps(manifest: ManifestRead): Set<string> {
  return new Set(manifest.entries.filter((entry) => entry.step_status === "ok" && typeof entry.step === "string").map((entry) => String(entry.step)));
}

/**
 * Appends `entries` to the manifest. Earlier lines stay as they are, also lines that do not
 * parse: the caller warns about those.
 *
 * @returns The number of earlier lines that do not parse.
 */
export function writeManifest(root: string, entries: readonly ManifestEntry[], holdsKey: (text: string) => boolean): number {
  const earlier = readManifest(root);
  const lines = [
    ...earlier.entries.map((entry) => JSON.stringify(entry)),
    ...earlier.unreadable,
    ...entries.map((entry) => JSON.stringify(entry)),
  ];
  writeChecked(path.join(root, MANIFEST_NAME), `${lines.join("\n")}\n`, holdsKey);
  return earlier.unreadable.length;
}

/** One step in the committed spend total. Step ids and numbers only: no key, no query value. */
export interface SpendStep {
  readonly step: string;
  readonly started_at: string;
  /** `started`: the worst case of a step that has not settled. `settled`: the cost that the guard settled. */
  readonly state: "started" | "settled";
  readonly status: string;
  readonly credits: number;
  readonly searches: number;
}

/** The committed spend total (`recorded-spend.json`). */
export interface SpendFile {
  readonly note: string;
  readonly cap_credits: number;
  readonly cap_searches: number;
  readonly total: Used;
  readonly steps: readonly SpendStep[];
}

const SPEND_NOTE = "TIP-209 recorder spend total for every run. Written by scripts/record-prices.ts. Step ids and numbers only. Do not edit.";

/** Reads the spend total. `missing` when the file is not there, `unreadable` when it does not parse. */
export function readSpendFile(root: string): { readonly file: SpendFile | null; readonly problem: "missing" | "unreadable" | null } {
  const file = path.join(root, SPEND_NAME);
  if (!existsSync(file)) {
    return { file: null, problem: "missing" };
  }
  try {
    const value = JSON.parse(readFileSync(file, "utf8")) as SpendFile;
    const steps: unknown[] = Array.isArray(value.steps) ? (value.steps as unknown[]) : [];
    const valid = steps.every((step) => {
      const entry = step as Partial<SpendStep> | null;
      return typeof entry?.step === "string" && Number.isSafeInteger(entry.credits) && Number.isSafeInteger(entry.searches);
    });
    if (!valid || !Number.isSafeInteger(value.total.credits) || !Number.isSafeInteger(value.total.searches)) {
      return { file: null, problem: "unreadable" };
    }
    return { file: value, problem: null };
  } catch {
    return { file: null, problem: "unreadable" };
  }
}

/** Writes the spend total: the steps and their sum. */
export function writeSpendFile(root: string, caps: Used, steps: readonly SpendStep[], holdsKey: (text: string) => boolean): void {
  const total = steps.reduce<Used>((sum, step) => ({ credits: sum.credits + step.credits, searches: sum.searches + step.searches }), { credits: 0, searches: 0 });
  const value: SpendFile = { note: SPEND_NOTE, cap_credits: caps.credits, cap_searches: caps.searches, total, steps };
  writeChecked(path.join(root, SPEND_NAME), `${JSON.stringify(value, null, 2)}\n`, holdsKey);
}

/**
 * True when the fixtures folder holds a recorded fixture or the manifest.
 *
 * @throws Error when a folder exists but cannot be read: the answer is unknown, not false.
 */
export function hasRecordings(root: string): boolean {
  if (existsSync(path.join(root, MANIFEST_NAME))) {
    return true;
  }
  const walk = (dir: string): boolean => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error: unknown) {
      if (isMissing(error)) {
        return false;
      }
      throw error;
    }
    return entries.some((entry) =>
      entry.isDirectory() ? walk(path.join(dir, entry.name)) : entry.name.startsWith("recorded-") && entry.name.endsWith(".json") && entry.name !== SPEND_NAME,
    );
  };
  return walk(root);
}
