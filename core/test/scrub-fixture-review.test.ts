// Scrubber cases from the TIP-004 Code Reviewer and Red Team reviews.
// Every secret here is fake and built at run time, so a secret scanner does not flag it.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  EMAIL,
  PHONE,
  REDACTED,
  findSuspectTokens,
  scrubFixture,
  scrubFixtureReport,
  scrubString,
} from "../scripts/scrub-fixture.js";

const SCRIPT = fileURLToPath(new URL("../scripts/scrub-fixture.ts", import.meta.url));
// A SerpApi key is 64 hex characters with no prefix.
const HEX64 = "9f3b7c2e1a4d6f80".repeat(4);
const JWT = ["eyJ", "hbGciOiJIUzI1NiJ9", ".eyJ", "zdWIiOiJ0ZXN0In0", ".c2lnbmF0dXJl"].join("");
const SK = `sk-${"Ab3dE5".repeat(5)}`;
const GHP = `ghp_${"Ab3dE5".repeat(6)}`;
const AKIA = `AKIA${"ABCD2345".repeat(2)}`;
const AIZA30 = `AIza${"Q".repeat(30)}`;
const FC_UNDERSCORE = "fc-test_KEY-123abc";

const tmpRoot = mkdtempSync(join(tmpdir(), "tipster-scrub-review-"));

afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

function runCli(content: unknown, args: string[]): { status: number | null; out: string; file: string } {
  const file = join(tmpRoot, `f${String(Math.random()).slice(2)}.json`);
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  const run = spawnSync(process.execPath, [SCRIPT, ...args, file], { encoding: "utf8" });
  return { status: run.status, out: run.stdout + run.stderr, file };
}

describe("1. bare key= and api_key= anywhere", () => {
  it.each([
    [`key=${HEX64}`, `key=${REDACTED}`],
    [`curl https://serpapi.example.test/search.json -d api_key=${HEX64}`, `curl https://serpapi.example.test/search.json -d api_key=${REDACTED}`],
    [`"api_key=${HEX64}"`, `"api_key=${REDACTED}"`],
    [`q=goa,key=${HEX64}`, `q=goa,key=${REDACTED}`],
  ])("scrubs %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
  });
});

describe("2. secret names match by substring, in any case", () => {
  it("redacts JSON properties", () => {
    const clean = scrubFixture({
      "x-firecrawl-api-key": "a1",
      googleApiKey: "b2",
      auth_token: "c3",
      sessionid: "d4",
      csrfToken: "e5",
      credentials: { user: "f6" },
      PASSWORD: "g7",
      page: 2,
      query: "beach",
    });
    expect(clean).toEqual({
      "x-firecrawl-api-key": REDACTED,
      googleApiKey: REDACTED,
      auth_token: REDACTED,
      sessionid: REDACTED,
      csrfToken: REDACTED,
      credentials: REDACTED,
      PASSWORD: REDACTED,
      page: 2,
      query: "beach",
    });
  });

  it("redacts query values", () => {
    expect(scrubString("/s?auth_token=abc&sessionid=xyz&GoogleApiKey=k1&page=2")).toBe(
      `/s?auth_token=${REDACTED}&sessionid=${REDACTED}&GoogleApiKey=${REDACTED}&page=2`,
    );
  });

  it("redacts header lines and JSON text in a string", () => {
    expect(scrubString("x-firecrawl-api-key: abc123")).toBe(`x-firecrawl-api-key: ${REDACTED}`);
    expect(scrubString('{"auth_token": "abc123", "page": 2}')).toBe(`{"auth_token": "${REDACTED}", "page": 2}`);
    expect(scrubString("Cookie: sid=abc; theme=dark")).toBe(`Cookie: ${REDACTED}`);
  });
});

describe("3. generic secret formats", () => {
  it.each([
    ["JWT", JWT, REDACTED],
    ["sk-", SK, REDACTED],
    ["ghp_", GHP, REDACTED],
    ["AKIA", AKIA, REDACTED],
    ["AIza with 30 characters", AIZA30, REDACTED],
    ["fc- with _ and -", FC_UNDERSCORE, `fc-${REDACTED}`],
    ["Bearer", "Bearer abc.def", `Bearer ${REDACTED}`],
  ])("scrubs a %s token", (_label, token, output) => {
    expect(scrubString(`x ${token} y`)).toBe(`x ${output} y`);
  });
});

describe("4. URL-encoded secrets", () => {
  const encoded = `https://app.example.test/cb?next=${encodeURIComponent(`https://api.example.test/s?api_key=${HEX64}`)}`;

  it("scrubs the decoded form", () => {
    const out = scrubString(encoded);
    expect(out).not.toContain(HEX64);
    expect(out).toContain(`api_key=${REDACTED}`);
  });

  it("keeps an encoded string that holds no secret", () => {
    const plain = `https://app.example.test/s?q=${encodeURIComponent("filter coffee")}`;
    expect(scrubString(plain)).toBe(plain);
  });

  it("does not fail on a bad escape", () => {
    expect(scrubString("100% sure %E0%A4%A")).toBe("100% sure %E0%A4%A");
  });

  it("--check fails when only the decoded form holds a secret", () => {
    const run = runCli({ url: encoded }, ["--check"]);
    expect(run.status).toBe(1);
    expect(run.out).toContain("needs scrubbing");
    expect(run.out).not.toContain(HEX64);
  });
});

describe("5. property names and numbers", () => {
  it("scrubs property names", () => {
    expect(scrubFixture({ "priya.sharma@mailbox.zz": 1, "call +91 98765 43210": 2 })).toEqual({
      [EMAIL]: 1,
      [`call ${PHONE}`]: 2,
    });
  });

  it("redacts a number under a phone, tel, mobile or contact name", () => {
    expect(
      scrubFixture({ phone: 9876543210, contactNumber: 919876543210, mobile_no: 98765, tel: 123, homeTel: 42 }),
    ).toEqual({ phone: PHONE, contactNumber: PHONE, mobile_no: PHONE, tel: PHONE, homeTel: PHONE });
  });

  it("keeps prices, counts and ids that are not phone fields", () => {
    const data = { price: 9876543210, priceLevel: 2, hotel_id: 9876543210, userRatingCount: 1234, latitude: 12.9 };
    expect(scrubFixture(data)).toEqual(data);
  });
});

describe("6. phone numbers (over-redaction is acceptable)", () => {
  it.each(["0091 98765 43210", "00 44 20 7946 0958", "9876543210", "+91 98765 43210"])("redacts %j", (phone) => {
    expect(scrubString(`call ${phone} now`)).toBe(`call ${PHONE} now`);
  });
});

describe("7. input that does not settle", () => {
  let deep = `key=${HEX64}`;
  for (let level = 0; level < 12; level++) {
    deep = encodeURIComponent(deep);
  }

  it("returns the last pass and reports that it did not settle", () => {
    expect(typeof scrubString(deep)).toBe("string");
    expect(scrubFixtureReport({ v: deep }).settled).toBe(false);
    expect(scrubFixtureReport({ v: "plain" }).settled).toBe(true);
  });

  it("makes the CLI exit 1 in write mode and in --check mode, without a stack trace", () => {
    for (const args of [[], ["--check"]]) {
      const run = runCli({ v: deep }, args);
      expect(run.status).toBe(1);
      expect(run.out).toContain("did not settle");
      expect(run.out).not.toContain("    at ");
    }
  });
});

describe("8. --check high-entropy heuristic", () => {
  it("finds a long random token that no rule removed, and names its path only", () => {
    expect(findSuspectTokens({ response: { body: { note: `id ${HEX64}` } } })).toEqual(["$.response.body.note"]);
    const run = runCli({ note: `id ${HEX64}` }, ["--check"]);
    expect(run.status).toBe(1);
    expect(run.out).toContain("high-entropy");
    expect(run.out).toContain("$.note");
    expect(run.out).not.toContain(HEX64);
  });

  it("finds a mixed-case token and a long secret in a property name", () => {
    const token = "Zx81Qw72Er63Ty54Ui45Op36As27Df18Gh09";
    expect(findSuspectTokens({ a: token })).toEqual(["$.a"]);
    expect(findSuspectTokens({ [token]: 1 })).toEqual(["$ (property name)"]);
  });

  it.each([
    ["a Google place id", "ChIJN1t_tDeuEmsRUsoyG83frY4ChIJN1t_tDeuEmsRUsoyG83frY4"],
    ["a lower-case slug", "best-filter-coffee-places-in-bengaluru-2026"],
    ["a placeholder", `${REDACTED}${REDACTED}${REDACTED}${REDACTED}`],
    ["a short token", "Zx81Qw72Er63Ty54"],
    ["a long word", "Supercalifragilisticexpialidocious"],
  ])("allows %s", (_label, value) => {
    expect(findSuspectTokens({ a: value })).toEqual([]);
  });

  it("warns in write mode but does not fail", () => {
    const run = runCli({ note: `id ${HEX64}` }, []);
    expect(run.status).toBe(0);
    expect(run.out).toContain("high-entropy");
    expect(readFileSync(run.file, "utf8")).toContain(HEX64);
  });
});
