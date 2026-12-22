import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { REDACTED, scrubFixture, scrubString } from "../scripts/scrub-fixture.js";

const SCRIPT = fileURLToPath(new URL("../scripts/scrub-fixture.ts", import.meta.url));

// Fake secrets only. A Google-style key is built at run time, so a secret scanner
// does not flag this file.
const FC_KEY = "fc-TESTKEY123";
const GOOG_KEY = "TEST-GOOG-KEY-123";
const SERP_KEY = "TESTSERPKEY456";
const BEARER = "TESTBEARERTOKEN789";
const AIZA = `AIza${"X".repeat(35)}`;

const SECRETS = [FC_KEY, "TESTKEY123", GOOG_KEY, SERP_KEY, BEARER, AIZA];

function dirty(): unknown {
  return {
    header: { provider: "serpapi", capability: "search", date: "2026-12-01", kind: "synthetic" },
    request: {
      method: "GET",
      url: `https://serpapi.example.test/search.json?q=goa&api_key=${SERP_KEY}&hl=en`,
      headers: {
        Authorization: `Bearer ${FC_KEY}`,
        "X-Goog-Api-Key": GOOG_KEY,
        "content-type": "application/json",
      },
      body: { api_key: SERP_KEY, query: "beach shacks", note: `token ${FC_KEY} in text` },
    },
    response: {
      status: 200,
      headers: { "set-cookie": "session=abc123" },
      body: {
        next: `https://places.example.test/v1/places?key=${AIZA}&pageToken=xyz`,
        echo: `authorization: Bearer ${BEARER}`,
        // A fake address. ".zz" is not a real top-level domain, and it is not on the
        // reserved list (example.com, .test and others), so the scrubber must redact it.
        contact: "Write to priya.sharma@mailbox.zz or call +91 98765 43210.",
        office: "Front desk (555) 123-4567, mobile 9876543210, landline 080-2345 6789.",
        public: "Docs at help@example.com. Rating 4.5 from 1234 reviews on 2026-12-01.",
        place_id: "ChIJ8765432109abcdef",
        location: { latitude: 12.9716, longitude: 77.5946 },
      },
    },
  };
}

describe("scrubFixture", () => {
  const clean = scrubFixture(dirty());
  const text = JSON.stringify(clean);

  it('removes "fc-TESTKEY123"', () => {
    expect(text).not.toContain(FC_KEY);
    expect(text).not.toContain("TESTKEY123");
  });

  it("removes an X-Goog-Api-Key header", () => {
    expect(text).not.toContain(GOOG_KEY);
    expect(clean).toMatchObject({ request: { headers: { "X-Goog-Api-Key": REDACTED } } });
  });

  it("removes an api_key= query value", () => {
    expect(text).not.toContain(SERP_KEY);
    expect(clean).toMatchObject({
      request: { url: `https://serpapi.example.test/search.json?q=goa&api_key=${REDACTED}&hl=en` },
    });
  });

  it("removes an Authorization header", () => {
    expect(clean).toMatchObject({ request: { headers: { Authorization: REDACTED } } });
  });

  it("removes every fake secret, a key= query value and a Google-style key", () => {
    for (const secret of SECRETS) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain(`key=${REDACTED}&pageToken=${REDACTED}`);
    expect(text).not.toContain("session=abc123");
  });

  it("removes private emails and phone numbers", () => {
    expect(text).not.toContain("priya.sharma");
    expect(text).not.toContain("98765 43210");
    expect(text).toContain("mobile [PHONE], landline [PHONE].");
    expect(text).not.toContain("123-4567");
    expect(text).not.toContain("2345 6789");
    expect(text).toContain("[EMAIL]");
    expect(text).toContain("[PHONE]");
  });

  it("keeps reserved example emails, dates, ratings, ids and coordinates", () => {
    expect(text).toContain("help@example.com");
    expect(text).toContain("Rating 4.5 from 1234 reviews on 2026-12-01.");
    expect(text).toContain("ChIJ8765432109abcdef");
    expect(clean).toMatchObject({ response: { body: { location: { latitude: 12.9716, longitude: 77.5946 } } } });
    expect(clean).toMatchObject({ request: { headers: { "content-type": "application/json" } } });
  });

  it("is idempotent", () => {
    expect(scrubFixture(clean)).toEqual(clean);
  });

  it("does not change the input object", () => {
    const input = dirty();
    const before = JSON.stringify(input);
    scrubFixture(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  it("keeps non-string values and nulls", () => {
    expect(scrubFixture({ a: 1, b: true, c: null, d: [1, "x"] })).toEqual({ a: 1, b: true, c: null, d: [1, "x"] });
  });

  // TIP-209 review (M2-CEO-19): recorded data is committed, so it must hold no search id,
  // no IP address and no person name.
  it("removes SerpApi search ids and serpapi.com/searches URLs, and keeps other ids", () => {
    const input = {
      search_metadata: {
        id: "69736c8da3f4832050cecd7b",
        json_endpoint: "https://serpapi.com/searches/cce1ada17cdb1/69736c8d.json",
        raw_html_file: "https://serpapi.com/searches/cce1ada17cdb1/69736c8d.html",
        status: "Success",
      },
      search_id: "abc",
      results: [{ id: "keep-1", hotel_id: 42 }],
    };
    expect(scrubFixture(input)).toEqual({
      search_metadata: {
        id: REDACTED,
        json_endpoint: `https://serpapi.com/searches/${REDACTED}`,
        raw_html_file: `https://serpapi.com/searches/${REDACTED}`,
        status: "Success",
      },
      search_id: REDACTED,
      results: [{ id: "keep-1", hotel_id: 42 }],
    });
  });

  it.each([
    ["client 192.168.1.10 sent it", "client [IP] sent it"],
    ["ip=10.0.0.1&x=1", "ip=[IP]&x=1"],
    ["from 2001:db8::1 now", "from [IP] now"],
    ["fe80::1ff:fe23:4567:890a", "[IP]"],
    ["2001:0db8:85a3:0000:0000:8a2e:0370:7334", "[IP]"],
  ])("removes the IP address in %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
  });

  it.each(["06:10:00", "2026-12-12T07:25:00", "std::vector", "v1.2.3.4.5", "12.9716", "999.1.1.1", "::"])("keeps %j", (text) => {
    expect(scrubString(text)).toBe(text);
  });

  it("removes the text of reviewer, author, user and host name fields, and keeps their numbers", () => {
    const input = {
      reviewer_name: "Asha K",
      reviews: [{ authorName: "Rohan", userName: "meera_92", text: "Clean" }],
      hostName: "Kabir",
      host: { name: "Kabir", superhost: true },
      users: ["a", "b"],
      user_ratings_total: 812,
      userRatingCount: 40,
      is_hostel: true,
      hostel_type: "dorm",
    };
    expect(scrubFixture(input)).toEqual({
      reviewer_name: REDACTED,
      reviews: [{ authorName: REDACTED, userName: REDACTED, text: "Clean" }],
      hostName: REDACTED,
      host: REDACTED,
      users: REDACTED,
      user_ratings_total: 812,
      userRatingCount: 40,
      is_hostel: true,
      hostel_type: "dorm",
    });
  });
});

describe("scrubString", () => {
  it.each([
    ["X-Goog-Api-Key: abc123", `X-Goog-Api-Key: ${REDACTED}`],
    ["x-api-key=abc", `x-api-key=${REDACTED}`],
    ["/v1?access_token=abc#frag", `/v1?access_token=${REDACTED}#frag`],
    ["Bearer abc.def-ghi", `Bearer ${REDACTED}`],
    [FC_KEY, `fc-${REDACTED}`],
    ["call +1 (415) 555-0134 now", "call [PHONE] now"],
  ])("scrubs %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
    expect(scrubString(output)).toBe(output);
  });
});

describe("scrubString idempotence (property)", () => {
  const pieces = fc.constantFrom(
    " ",
    ".",
    "-",
    "?key=",
    "&api_key=",
    "Bearer ",
    "Authorization: ",
    "fc-",
    "AIza",
    "@gmail.com",
    "@example.com",
    "+91 ",
    "(555) ",
    "080-",
    "[REDACTED]",
    "[PHONE]",
    "%3D",
    "%26",
    "%25",
    '"',
    ": ",
    "00",
    "eyJ",
    "sk-",
    "session",
    "Token ",
  );
  const text = fc
    .array(fc.oneof(pieces, fc.string({ maxLength: 6 }), fc.stringMatching(/^\d{1,11}$/)), { maxLength: 12 })
    .map((parts) => parts.join(""));

  it("gives the same result when run twice", () => {
    fc.assert(
      fc.property(text, (input) => scrubString(scrubString(input)) === scrubString(input)),
      { numRuns: 2000 },
    );
  });
});

describe("scrub-fixture CLI", () => {
  it("scrubs a file in place, then reports no change on a second run, and --check passes", () => {
    const dir = mkdtempSync(join(tmpdir(), "tipster-scrub-"));
    try {
      const file = join(dir, "fixture.json");
      writeFileSync(file, JSON.stringify(dirty()));
      const first = spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8" });
      expect(first.status).toBe(0);
      expect(first.stdout).toContain("scrubbed");
      const once = readFileSync(file, "utf8");
      for (const secret of SECRETS) {
        expect(once).not.toContain(secret);
      }
      expect(once.endsWith("}\n")).toBe(true);

      const second = spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8" });
      expect(second.status).toBe(0);
      expect(second.stdout).toContain("unchanged");
      expect(readFileSync(file, "utf8")).toBe(once);

      const check = spawnSync(process.execPath, [SCRIPT, "--check", file], { encoding: "utf8" });
      expect(check.status).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--check fails on a dirty file and does not change it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tipster-scrub-"));
    try {
      const file = join(dir, "fixture.json");
      const original = JSON.stringify(dirty());
      writeFileSync(file, original);
      const check = spawnSync(process.execPath, [SCRIPT, "--check", file], { encoding: "utf8" });
      expect(check.status).toBe(1);
      expect(check.stderr).toContain("needs scrubbing");
      // The report names the file only, never a secret.
      for (const secret of SECRETS) {
        expect(check.stdout + check.stderr).not.toContain(secret);
      }
      expect(readFileSync(file, "utf8")).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints usage and exits 2 without a file", () => {
    const run = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("Usage");
  });
});

// TIP-510: canary values only. These are not real ids and not real phone numbers.
const CANARY_TEAM = "00000000-0000-4000-8000-000000000000";
const CANARY_RUN = "11111111-1111-4111-8111-111111111111";
const CANARY_PHONE = "919000000000";
const CANARY_HEX = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

describe("TIP-510 A2: UUIDs, team paths and feedbackRef", () => {
  const OPAQUE_UUID = /^OPAQUE-REMOVED-\d{10}$/;

  it("turns a UUID into an opaque token, and the same UUID into the same token", () => {
    const out = scrubString(`a ${CANARY_TEAM} b ${CANARY_RUN} c ${CANARY_TEAM}`);
    const [first, second, third] = out.match(/OPAQUE-REMOVED-\d+/g) ?? [];
    expect(out).toBe(`a ${String(first)} b ${String(second)} c ${String(third)}`);
    expect(first).toMatch(OPAQUE_UUID);
    expect(second).not.toBe(first);
    expect(third).toBe(first);
    expect(out).not.toContain(CANARY_TEAM);
    expect(scrubString(out)).toBe(out);
  });

  it("gives the same token in another string and another fixture, and never a small recorder number", () => {
    expect(scrubString(CANARY_TEAM)).toBe(scrubString(`id=${CANARY_TEAM}`).replace("id=", ""));
    expect(scrubString(CANARY_TEAM)).toMatch(OPAQUE_UUID);
    const [a, b] = [{ x: CANARY_RUN }, { y: { z: CANARY_RUN.toUpperCase() } }].map((value) => JSON.stringify(scrubFixture(value)));
    expect(a?.match(/OPAQUE-REMOVED-\d+/)?.[0]).toBe(b?.match(/OPAQUE-REMOVED-\d+/)?.[0]);
    expect(Number(/\d+$/.exec(scrubString(CANARY_RUN))?.[0])).toBeGreaterThan(1_000_000);
  });

  it("matches an upper-case UUID and leaves UUID-like text with a wrong shape", () => {
    // Hex letters make the upper-case form differ from the lower-case form.
    expect(scrubString(CANARY_HEX.toUpperCase())).toBe(scrubString(CANARY_HEX));
    expect(scrubString(CANARY_HEX.toUpperCase())).toMatch(OPAQUE_UUID);
    expect(scrubString("1111111-1111-4111-8111-111111111111")).toBe("1111111-1111-4111-8111-111111111111");
    expect(scrubString("g1111111-1111-4111-8111-111111111111")).toBe("g1111111-1111-4111-8111-111111111111");
    expect(scrubString("x11111111-1111-4111-8111-111111111111")).toBe("x11111111-1111-4111-8111-111111111111");
  });

  it("scrubs a UUID in a property value and keeps the placeholders that are already there", () => {
    const out = scrubFixture({ a: "OPAQUE-REMOVED-7", b: CANARY_RUN, c: { d: CANARY_RUN } }) as { a: string; b: string; c: { d: string } };
    expect(out.a).toBe("OPAQUE-REMOVED-7");
    expect(out.b).toMatch(OPAQUE_UUID);
    expect(out.c.d).toBe(out.b);
    expect(scrubFixture(out)).toEqual(out);
  });

  it("removes the segment after /app/t/ and keeps the rest of the link", () => {
    const text = `Upgrade at https://www.firecrawl.dev/app/t/${CANARY_TEAM}/settings?tab=billing for more`;
    const out = scrubString(text);
    expect(out).toBe("Upgrade at https://www.firecrawl.dev/app/t/[REDACTED]/settings?tab=billing for more");
    expect(scrubString(out)).toBe(out);
    expect(scrubString("https://app.example.test/app/t/team-canary")).toBe("https://app.example.test/app/t/[REDACTED]");
    expect(scrubString("https://app.example.test/app/tools/x")).toBe("https://app.example.test/app/tools/x");
  });

  it("replaces the value of a feedbackRef property and keeps other properties", () => {
    const out = scrubFixture({ feedbackRef: "canaryRef01", feedbackNote: "keep", nested: [{ feedbackRef: "canaryRef02" }, { feedbackRef: null }] });
    expect(out).toEqual({ feedbackRef: REDACTED, feedbackNote: "keep", nested: [{ feedbackRef: REDACTED }, { feedbackRef: null }] });
  });

  it("--check fails on a UUID, a team path and a feedbackRef, and passes after the scrub", () => {
    const dir = mkdtempSync(join(tmpdir(), "tipster-scrub-"));
    try {
      for (const body of [{ id: CANARY_TEAM }, { url: "https://x.example.test/app/t/abc/settings" }, { feedbackRef: "canaryRef01" }]) {
        const file = join(dir, "fixture.json");
        writeFileSync(file, JSON.stringify(body));
        expect(spawnSync(process.execPath, [SCRIPT, "--check", file], { encoding: "utf8" }).status).toBe(1);
        expect(spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8" }).status).toBe(0);
        expect(spawnSync(process.execPath, [SCRIPT, "--check", file], { encoding: "utf8" }).status).toBe(0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("TIP-510 A3: WhatsApp links, tel links and phone-shaped URL path runs", () => {
  it.each([
    [`https://www.wa.me/${CANARY_PHONE}`, "https://www.wa.me/[PHONE]"],
    [`https://wa.me/${CANARY_PHONE}?text=hi`, "https://wa.me/[PHONE]?text=hi"],
    [`https://wa.me/+${CANARY_PHONE}`, "https://wa.me/[PHONE]"],
    [`https://api.whatsapp.com/send?phone=${CANARY_PHONE}`, "https://api.whatsapp.com/send?phone=[PHONE]"],
    [`https://api.whatsapp.com/send/?text=hi&phone=${CANARY_PHONE}&x=1`, "https://api.whatsapp.com/send/?text=hi&phone=[PHONE]&x=1"],
    [`https://web.whatsapp.com/send?phone=%2B${CANARY_PHONE}`, "https://web.whatsapp.com/send?phone=[PHONE]"],
    [`whatsapp://send?phone=${CANARY_PHONE}`, "whatsapp://send?phone=[PHONE]"],
    [`tel:${CANARY_PHONE}`, "tel:[PHONE]"],
    ["call tel:+44 20 7946 0958 now", "call tel:[PHONE] now"],
    ["tel:08023456789", "tel:[PHONE]"],
    [`https://example.test/contact/${CANARY_PHONE}/page`, "https://example.test/contact/[PHONE]/page"],
    ["https://example.test/c/19000000000?x=1", "https://example.test/c/[PHONE]?x=1"],
    ["https://example.test/c/442071234567", "https://example.test/c/[PHONE]"],
    ["https://example.test/c/123456789012345", "https://example.test/c/[PHONE]"],
  ])("scrubs %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
    expect(scrubString(output)).toBe(output);
  });

  it.each([
    "https://example.test/ts/1733400000000/x",
    "https://example.test/ts/1733400000",
    "https://example.test/ts/1733400000000",
    "https://www.google.com/maps/place/?q=place_id:ChIJ8765432109abcdef",
    "https://example.test/hotel?price=1299000&rooms=2",
    "https://example.test/price/129900/night",
    "https://example.test/h/12345678",
    "https://example.test/x/1234567890123456",
    "https://example.test/a/9000000000b",
    "0x3bf5c41c1d9a2f4f:0x1234567890abcdef",
    "Checked in 2026/12/05 and paid 1299000 in 1733400000000 ms",
    "Hotel: Grand, hotel:5 stars, Pastel: 1",
    "https://example.test/wa.me/",
    "https://wa.me/message/AbCdEf",
    "https://api.whatsapp.com/send?text=hello",
  ])("leaves %j unchanged", (input) => {
    expect(scrubString(input)).toBe(input);
  });
});

// TIP-510 round 2. Each case has its own rule: a case must fail when only that rule is off.
describe("TIP-510 round 2: one canary for each rule", () => {
  it.each([
    // TEAM_PATH: any letter case, doubled slashes, escaped slashes.
    ["https://x.example.test/APP/T/team-canary/settings", "https://x.example.test/APP/T/[REDACTED]/settings"],
    ["https://x.example.test/app/t//team-canary/settings", "https://x.example.test/app/t//[REDACTED]/settings"],
    ["see https:\\/\\/x.example.test\\/app\\/t\\/team-canary\\/settings", "see https:\\/\\/x.example.test\\/app\\/t\\/[REDACTED]\\/settings"],
    // FEEDBACK_REF_TEXT: the key inside JSON text in a string, plain and escaped.
    ['{"feedbackRef":"canaryRef01","x":1}', '{"feedbackRef":"[REDACTED]","x":1}'],
    ['{\\"feedbackRef\\": \\"canaryRef01\\"}', '{\\"feedbackRef\\": \\"[REDACTED]\\"}'],
    // WHATSAPP_ME: only this rule matches 8 digits with no scheme.
    ["wa.me/12345678", "wa.me/[PHONE]"],
    ["write to WA.ME/+12345678 now", "write to WA.ME/[PHONE] now"],
    // WHATSAPP_SEND: only this rule matches 5 digits. Also the "send/?" form.
    ["https://api.whatsapp.com/send?phone=12345", "https://api.whatsapp.com/send?phone=[PHONE]"],
    ["whatsapp://send/?phone=12345", "whatsapp://send/?phone=[PHONE]"],
    ["whatsapp://send?text=hi&phone=12345", "whatsapp://send?text=hi&phone=[PHONE]"],
    // PHONE_QUERY: any host, 10 to 15 digits, with or without "+".
    [`https://example.test/contact?phone=${CANARY_PHONE}`, "https://example.test/contact?phone=[PHONE]"],
    ["https://example.test/contact?a=1&phone=+919000000000&b=2", "https://example.test/contact?a=1&phone=[PHONE]&b=2"],
    ["https://example.test/contact?a=1;PHONE=449000000000", "https://example.test/contact?a=1;PHONE=[PHONE]"],
    // TEL_LINK: tel, callto, sms, smsto. Only the number goes.
    [`tel:${CANARY_PHONE}`, "tel:[PHONE]"],
    [`callto:${CANARY_PHONE}`, "callto:[PHONE]"],
    [`sms:${CANARY_PHONE}?body=hi`, "sms:[PHONE]?body=hi"],
    ["SMSTO:12345678 hello", "SMSTO:[PHONE] hello"],
    ["tel:9000000000 2 adults 3 nights", "tel:[PHONE] 2 adults 3 nights"],
    ["tel:+91 90000 00000 2 adults", "tel:[PHONE] 2 adults"],
    ["tel:+44 20 7946 0958, 3 rooms", "tel:[PHONE], 3 rooms"],
    ["tel:123456789012345678 end", "tel:[PHONE]678 end"],
    // PATH_DIGITS: only this rule matches 11 digits that start with 1 (the Indian rule needs a 6 to 9).
    ["https://example.test/c/19000000000", "https://example.test/c/[PHONE]"],
    ["https://example.test/c/449000000000/x", "https://example.test/c/[PHONE]/x"],
    // The Indian mobile rule keeps the 10-digit run in a path.
    ["https://example.test/c/9000000000", "https://example.test/c/[PHONE]"],
  ])("scrubs %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
    expect(scrubString(output)).toBe(output);
  });

  it.each([
    "https://example.test/c/1733400000000/x",
    "https://example.test/c/1733400000",
    "https://example.test/c/1234567890",
    "https://example.test/c/1234567890123456",
    "https://example.test/hotel?phone=12345&room=9000000000999",
    "https://example.test/hotel?phones=919000000000x",
    "hotel:12345 stars",
    "Photos: tel 5, sms: none, callto: later",
    "price 1299000, id ChIJ8765432109abcdef, time 1733400000000",
    "https://example.test/app/tools/team-canary",
  ])("leaves %j unchanged", (input) => {
    expect(scrubString(input)).toBe(input);
  });

  it("scrubs a feedbackRef string inside a fixture value, and a numeric feedbackRef stays", () => {
    const out = scrubFixture({ raw: '{"feedbackRef":"canaryRef01"}', feedbackRef: 5 });
    expect(out).toEqual({ raw: '{"feedbackRef":"[REDACTED]"}', feedbackRef: 5 });
  });
});
