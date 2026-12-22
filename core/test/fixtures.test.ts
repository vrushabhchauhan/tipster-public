import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { fetch } from "undici";
import { afterAll, describe, expect, it } from "vitest";
import { findSuspectTokens, scrubFixtureReport } from "../scripts/scrub-fixture.js";
import { isLiveCallBlocked } from "../src/net/live-gate.js";
import {
  FIXTURES_DIR,
  FixtureError,
  fixtureSchema,
  loadFixture,
  replayFixture,
  trvlFixtureSchema,
  type Fixture,
  type Provider,
} from "./support/fixtures.js";
import { LEDGER_FIXTURES_DIR, ledgerFixtureSchema } from "./ledger/views/support.js";

const VALID: Fixture = {
  header: { provider: "serpapi", capability: "search", date: "2026-12-01", kind: "synthetic" },
  request: { method: "GET", url: "https://serpapi.example.test/search.json?q=goa" },
  response: { status: 200, body: { ok: true } },
};

const SPEND_FILE = join(FIXTURES_DIR, "recorded-spend.json");
/** The TIP-309 trend recorder spend total. The first TIP-311 recording creates it. */
const TREND_SPEND_FILE = join(FIXTURES_DIR, "trend-spend.json");
const SPEND_FILES = [SPEND_FILE, TREND_SPEND_FILE];

const tmpRoot = mkdtempSync(join(tmpdir(), "tipster-fixtures-"));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function writeTmp(provider: string, capability: string, name: string, content: unknown): void {
  mkdirSync(join(tmpRoot, provider, capability), { recursive: true });
  const text = typeof content === "string" ? content : JSON.stringify(content);
  writeFileSync(join(tmpRoot, provider, capability, `${name}.json`), text);
}

function allFixtureFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      return allFixtureFiles(path);
    }
    return path.endsWith(".json") ? [path] : [];
  });
}

describe("loadFixture", () => {
  it("loads and validates the synthetic example fixture", () => {
    const fixture = loadFixture("firecrawl", "scrape", "synthetic-cafe-page");
    expect(fixture.header).toEqual({
      provider: "firecrawl",
      capability: "scrape",
      date: "2026-12-01",
      kind: "synthetic",
      note: expect.any(String) as unknown,
    });
    expect(fixture.request.method).toBe("POST");
  });

  it("loads from another root", () => {
    writeTmp("serpapi", "search", "ok", VALID);
    expect(loadFixture("serpapi", "search", "ok", tmpRoot)).toEqual(VALID);
  });

  it.each([
    ["an unknown provider", "acme", "search", "ok", /Unknown fixture provider/],
    ["a capability with a path", "serpapi", "../search", "ok", /Bad fixture capability/],
    ["a name with a path", "serpapi", "search", "../../package", /Bad fixture name/],
    ["an upper-case name", "serpapi", "search", "OK", /Bad fixture name/],
  ])("rejects %s", (_label, provider, capability, name, message) => {
    // A caller in plain JavaScript can pass any string, so the check runs at run time too.
    expect(() => loadFixture(provider as Provider, capability, name, tmpRoot)).toThrow(message);
  });

  it("reports a missing file", () => {
    expect(() => loadFixture("serpapi", "search", "missing", tmpRoot)).toThrow(FixtureError);
  });

  it("reports a file that is not JSON", () => {
    writeTmp("serpapi", "search", "not-json", "{bad");
    expect(() => loadFixture("serpapi", "search", "not-json", tmpRoot)).toThrow(/Cannot read fixture/);
  });

  it.each([
    ["no header", { request: VALID.request, response: VALID.response }],
    ["a bad provider", { ...VALID, header: { ...VALID.header, provider: "google" } }],
    ["a bad kind", { ...VALID, header: { ...VALID.header, kind: "live" } }],
    ["a bad date", { ...VALID, header: { ...VALID.header, date: "01/12/2026" } }],
    ["an extra header field", { ...VALID, header: { ...VALID.header, key: "x" } }],
    ["a bad status", { ...VALID, response: { status: 42, body: null } }],
    ["a non-http URL", { ...VALID, request: { method: "GET", url: "file:///etc/passwd" } }],
  ])("rejects a fixture with %s", (_label, content) => {
    writeTmp("serpapi", "search", "bad", content);
    expect(() => loadFixture("serpapi", "search", "bad", tmpRoot)).toThrow(/is not valid/);
  });

  it("rejects a header that names another provider or capability than the folder", () => {
    writeTmp("serpapi", "other", "moved", VALID);
    expect(() => loadFixture("serpapi", "other", "moved", tmpRoot)).toThrow(/has header serpapi\/search/);
  });
});

describe("replayFixture", () => {
  it("replays the synthetic fixture offline, once", async () => {
    const fixture = loadFixture("firecrawl", "scrape", "synthetic-cafe-page");
    replayFixture(fixture);
    const response = await fetch(fixture.request.url, {
      method: "POST",
      body: JSON.stringify(fixture.request.body),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual(fixture.response.body);

    // The interceptor is used up. A second call is a live call, so the guard blocks it.
    const second = await fetch(fixture.request.url, { method: "POST" }).catch((error: unknown) => error);
    expect(isLiveCallBlocked(second)).toBe(true);
  });

  it("replays a text body, without response headers, and matches the query string", async () => {
    replayFixture({
      ...VALID,
      response: { status: 404, body: "not found" },
    });
    const response = await fetch(VALID.request.url);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe("not found");
  });
});

/** True when `file` sits in core/fixtures/ledger/, by path.relative and not by string prefix. */
function isLedgerFixture(file: string): boolean {
  const path = relative(LEDGER_FIXTURES_DIR, file);
  return path !== "" && !path.startsWith("..") && !isAbsolute(path);
}

describe("committed fixtures", () => {
  // core/fixtures/ledger/ holds trip files, not provider responses. They are checked below.
  // The spend totals are not provider responses. They are checked below.
  const files = allFixtureFiles(FIXTURES_DIR).filter((file) => !isLedgerFixture(file) && !SPEND_FILES.includes(file));

  it("include at least the synthetic example", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((file) => [relative(FIXTURES_DIR, file).replaceAll("\\", "/"), file]))(
    "%s is valid, sits in its header's folder, and passes the scrubber check",
    (path, file) => {
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
      // trvl fixtures hold a process call, not an HTTP call (TIP-211).
      const fixture = path.startsWith("trvl/") ? trvlFixtureSchema.parse(raw) : fixtureSchema.parse(raw);
      expect(path.startsWith(`${fixture.header.provider}/${fixture.header.capability}/`)).toBe(true);
      const report = scrubFixtureReport(raw);
      expect(report.settled).toBe(true);
      expect(report.value).toEqual(raw);
      expect(findSuspectTokens(raw)).toEqual([]);
    },
  );
});

describe("committed recording spend totals (TIP-209, TIP-309)", () => {
  const present = SPEND_FILES.filter((file) => existsSync(file));

  it.each(present.map((file) => [relative(FIXTURES_DIR, file), file]))("%s passes the scrubber check", (_path, file) => {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    const report = scrubFixtureReport(raw);
    expect(report.value).toEqual(raw);
    expect(findSuspectTokens(raw)).toEqual([]);
  });
});

describe("committed ledger fixtures", () => {
  const files = allFixtureFiles(LEDGER_FIXTURES_DIR);

  it("include the J2 trip", () => {
    expect(files.map((file) => relative(LEDGER_FIXTURES_DIR, file))).toContain("goa-4-friends.json");
  });

  it.each(files.map((file) => [relative(LEDGER_FIXTURES_DIR, file), file]))(
    "%s is a synthetic trip that passes the trip schema and the scrubber check",
    (_path, file) => {
      const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
      expect(() => ledgerFixtureSchema.parse(raw)).not.toThrow();
      const report = scrubFixtureReport(raw);
      expect(report.settled).toBe(true);
      expect(report.value).toEqual(raw);
      expect(findSuspectTokens(raw)).toEqual([]);
    },
  );
});

/** Every file under core/fixtures/ (JSON, the manifest and the README), as relative path and text. */
function allFixtureTexts(dir: string, base = dir): [string, string][] {
  return readdirSync(dir).flatMap((entry): [string, string][] => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? allFixtureTexts(path, base) : [[relative(base, path), readFileSync(path, "utf8")]];
  });
}

/** A `feedbackRef` property with a value that is not a placeholder. Also matches the escaped form `\"feedbackRef\":\"...`. */
const RAW_FEEDBACK_REF = /\\?"feedbackRef\\?"\s*:\s*\\?"(?!\[REDACTED\]|OPAQUE-REMOVED-\d+)/;

/** Digit runs in URL paths that look like a phone number: a 10-digit mobile number (6 to 9 first), or 11 to 15 digits that are not a Unix time in milliseconds. */
function phoneShapedPathRuns(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>]+/g)].flatMap((url) =>
    [...url[0].matchAll(/(?<=\/)\d{10,15}(?!\w|[.-]\d)/g)]
      .map((run) => run[0])
      .filter((run) => (run.length === 10 ? /^[6-9]/.test(run) : !(run.length === 13 && run.startsWith("1")))),
  );
}

describe("the privacy scan helpers catch canary input", () => {
  it("finds a raw feedbackRef, plain or escaped, and passes a placeholder", () => {
    expect(RAW_FEEDBACK_REF.test('{"feedbackRef": "canaryRef01"}')).toBe(true);
    expect(RAW_FEEDBACK_REF.test('{\\"feedbackRef\\":\\"canaryRef01\\"}')).toBe(true);
    expect(RAW_FEEDBACK_REF.test('{"feedbackRef": "[REDACTED]"}')).toBe(false);
    expect(RAW_FEEDBACK_REF.test('{"feedbackRef": "OPAQUE-REMOVED-5"}')).toBe(false);
  });

  it("finds a 10-digit mobile number and a long run in a path, and passes times, short ids and prices", () => {
    expect(phoneShapedPathRuns("see https://example.test/c/9000000000 now")).toEqual(["9000000000"]);
    expect(phoneShapedPathRuns("https://example.test/c/919000000000/x")).toEqual(["919000000000"]);
    expect(phoneShapedPathRuns("https://example.test/t/1733400000000 https://example.test/t/1733400000 https://example.test/p/129900")).toEqual([]);
  });
});

// TIP-510 (A1, A3, A4): a stranger can read these files in the public export.
describe("committed fixtures hold no provider account id, request id or phone number", () => {
  const texts = allFixtureTexts(FIXTURES_DIR);
  const hits = (pattern: RegExp): string[] => texts.filter(([, text]) => pattern.test(text)).map(([file]) => file);

  it("scans every file, including the recorded ones", () => {
    expect(texts.map(([file]) => file)).toEqual(expect.arrayContaining(["recorded-manifest.jsonl", "README.md"]));
    expect(texts.filter(([file]) => file.includes("recorded-2026-12-05-")).length).toBeGreaterThanOrEqual(22);
  });

  it("has no UUID-shaped string", () => {
    expect(hits(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i)).toEqual([]);
  });

  it("has no /app/t/<segment> path with a real segment", () => {
    expect(hits(/\/app\/t\/(?!\[REDACTED\])[^/\s"'<>?#]/)).toEqual([]);
  });

  it("has no raw feedbackRef value, also in escaped JSON text", () => {
    expect(hits(RAW_FEEDBACK_REF)).toEqual([]);
  });

  it("has no WhatsApp number, tel: number or phone parameter", () => {
    expect(hits(/\bwa\.me\/\+?\d/i)).toEqual([]);
    expect(hits(/whatsapp[^"\s]*[?&]phone=\+?\d/i)).toEqual([]);
    expect(hits(/(?<![A-Za-z0-9])(?:tel|callto|sms|smsto):\+?\d/i)).toEqual([]);
    expect(hits(/[?&;]phone=\+?\d{10,15}/i)).toEqual([]);
  });

  it("has no phone-shaped digit run in a URL path (10-digit mobile number, or 11 to 15 digits except a Unix time in milliseconds)", () => {
    expect(texts.filter(([, text]) => phoneShapedPathRuns(text).length > 0).map(([file]) => file)).toEqual([]);
  });

  it("keeps the manifest token count of the r1 Agoda fixture equal to its note, and its ids opaque", () => {
    const manifest = texts.find(([file]) => file === "recorded-manifest.jsonl")?.[1] ?? "";
    const row = manifest
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as { file: string; tokens_replaced: number })
      .find((line) => line.file.endsWith("r1-stay-agoda-com.json"));
    const text = texts.find(([file]) => file.endsWith("r1-stay-agoda-com.json"))?.[1] ?? "{}";
    const fixture = JSON.parse(text) as { header: { note: string } };
    expect(row?.tokens_replaced).toBe(13);
    expect(fixture.header.note).toContain(`${String(row?.tokens_replaced)} high-entropy tokens replaced`);
    expect(text).toMatch(/"providerRequestId": "OPAQUE-REMOVED-\d+"/);
    expect(text).toMatch(/"workflowRunId": "OPAQUE-REMOVED-\d+"/);
  });
});
