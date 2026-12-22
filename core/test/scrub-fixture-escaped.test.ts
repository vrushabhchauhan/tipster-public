// TIP-515: links whose separators are escaped, as in JSON text inside a string.
// Every number and id here is made up.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { scrubFixture, scrubString } from "../scripts/scrub-fixture.js";

const SCRIPT = fileURLToPath(new URL("../scripts/scrub-fixture.ts", import.meta.url));
const raw = String.raw;
const dir = mkdtempSync(join(tmpdir(), "tipster-scrub-escaped-"));

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function cli(file: string, ...args: string[]): number | null {
  return spawnSync(process.execPath, [SCRIPT, ...args, file], { encoding: "utf8" }).status;
}

// The five inputs of acceptance item 1. PHONE_QUERY already covered the fourth one before TIP-515.
const ACCEPTANCE: [string, string][] = [
  [raw`https:\/\/wa.me\/919000000000`, raw`https:\/\/wa.me\/[PHONE]`],
  [raw`https:\\/\\/wa.me\\/919000000000`, raw`https:\\/\\/wa.me\\/[PHONE]`],
  [raw`wa.me\u002f919000000000`, raw`wa.me\u002f[PHONE]`],
  [raw`https:\/\/api.whatsapp.com\/send?phone=919000000000`, raw`https:\/\/api.whatsapp.com\/send?phone=[PHONE]`],
  [raw`api.whatsapp.com/send?text=hi\u0026phone=919000000000`, raw`api.whatsapp.com/send?text=hi\u0026phone=[PHONE]`],
];

describe("TIP-515: escaped separators in phone and team links", () => {
  it.each(ACCEPTANCE)("item 1: scrubs %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
    expect(scrubString(output)).toBe(output);
  });

  it.each(ACCEPTANCE)("item 1: --check fails on %j before the scrub and passes after it", (input, output) => {
    const file = join(dir, "fixture.json");
    writeFileSync(file, JSON.stringify({ text: input }));
    expect(cli(file, "--check")).toBe(1);
    expect(cli(file)).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ text: output });
    expect(cli(file, "--check")).toBe(0);
  });

  it.each([
    // WHATSAPP_ME: 8 digits, so no other rule matches. The escape before "wa.me" ends in a word character.
    [raw`https:\u002f\u002fwa.me\u002f12345678`, raw`https:\u002f\u002fwa.me\u002f[PHONE]`],
    [raw`WA.ME\u002F12345678`, raw`WA.ME\u002F[PHONE]`],
    [raw`call\nwa.me\\\/\u002b12345678\n`, raw`call\nwa.me\\\/[PHONE]\n`],
    // WHATSAPP_SEND: 5 digits, so PHONE_QUERY does not match.
    [raw`https:\/\/api.whatsapp.com\/send?phone=12345`, raw`https:\/\/api.whatsapp.com\/send?phone=[PHONE]`],
    [raw`api.whatsapp.com\u002fsend\u002f\u003ftext=hi\u0026phone\u003d12345`, raw`api.whatsapp.com\u002fsend\u002f\u003ftext=hi\u0026phone\u003d[PHONE]`],
    [raw`whatsapp:\/\/send?phone=12345`, raw`whatsapp:\/\/send?phone=[PHONE]`],
    // PHONE_QUERY: any host.
    [raw`https:\/\/example.test\/c?a=1\\u0026phone=919000000000`, raw`https:\/\/example.test\/c?a=1\\u0026phone=[PHONE]`],
    // TEL_LINK. The digits of "\u002b" are not digits of the number.
    [raw`\u0022tel:12345678\u0022`, raw`\u0022tel:[PHONE]\u0022`],
    // The rules of main read the group that starts with "00" as an international prefix and take the "2" with it,
    // so the "2" does not stay here (TIP-515 ruling 12). The case "9000 0011 2 adults" below keeps its "2".
    [raw`tel\u003a\u002b90 0000 0000 2 adults`, raw`tel\u003a[PHONE] adults`],
    [raw`tel:\u002b919000000000 2 adults`, raw`tel:[PHONE] 2 adults`],
    // PATH_DIGITS, also the 10-digit Indian mobile number after "\u002f".
    [raw`https:\/\/example.test\/c\/19000000000\/x`, raw`https:\/\/example.test\/c\/[PHONE]\/x`],
    [raw`https:\u002f\u002fexample.test\u002fc\u002F449000000000\u002fx`, raw`https:\u002f\u002fexample.test\u002fc\u002F[PHONE]\u002fx`],
    [raw`https:\u002f\u002fexample.test\u002fc\u002f9000000000`, raw`https:\u002f\u002fexample.test\u002fc\u002f[PHONE]`],
    // R2: the four parts of the patterns that had no test.
    [raw`whatsapp.com\/send?phone=\u002b12345`, raw`whatsapp.com\/send?phone=[PHONE]`],
    [raw`https:\/\/example.test\/c?phone\u003d919000000000`, raw`https:\/\/example.test\/c?phone\u003d[PHONE]`],
    [raw`https:\/\/example.test\/c?phone=\u002b919000000000`, raw`https:\/\/example.test\/c?phone=[PHONE]`],
    [raw`https\u003a\/\/example.test\/c\/19000000000`, raw`https\u003a\/\/example.test\/c\/[PHONE]`],
  ])("scrubs %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
    expect(scrubString(output)).toBe(output);
  });

  // R1: a number with separators in a WhatsApp link goes in full, for each way to write the link and the number.
  const FORMATTED = [
    "+44 20 7946 0000",
    "+91.90000.11111",
    "+91-90000-11111",
    "+49 30 1234 56 78",
    "+44 (0)20 7946 0000",
    "(555) 123-4567",
    "555-123-4567",
    "44 20 7946 0000",
    "+4420794600 00",
    "+49.30.12.34 5678",
    "+44%2020%207946%200000",
    "+44%252020%25207946%25200000",
    "+44%C2%A020%C2%A07946%C2%A00000",
    "44+20+7946+0000",
    raw`\u002b44 20 7946 0000`,
  ];
  const WHATSAPP_LINKS = [
    "https://wa.me/",
    raw`https:\/\/wa.me\/`,
    raw`https:\\/\\/wa.me\\/`,
    raw`https:\u002f\u002fwa.me\u002f`,
    "https://api.whatsapp.com/send?phone=",
    raw`https:\/\/api.whatsapp.com\/send?phone=`,
    raw`https:\u002f\u002fapi.whatsapp.com\u002fsend\u003ftext=hi\u0026phone\u003d`,
    raw`whatsapp:\/\/send?phone=`,
  ];
  it.each(WHATSAPP_LINKS.flatMap((link) => FORMATTED.map((number) => [link, number])))("R1: scrubs all of %s%s", (link, number) => {
    for (const after of ["", " for 2 adults", raw`\n5 stars`, '"}']) {
      const output = `${link}[PHONE]${after}`;
      expect(scrubString(`${link}${number}${after}`)).toBe(output);
      expect(scrubString(output)).toBe(output);
    }
  });

  // Ruling 7: the scrubber of main removes these numbers in full, so the rules for escaped separators keep nothing of them.
  it.each([
    [raw`tel\u003a+49 30 1234 56 78`, raw`tel\u003a[PHONE]`],
    [raw`\u0026phone=+4420794600 00`, raw`\u0026phone=[PHONE]`],
  ])("ruling 7: scrubs all of %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
  });

  it("R1: keeps the text after a phone value, and the count after a number with no separators", () => {
    expect(scrubString("https://api.whatsapp.com/send?phone=+44 20 7946 0000&text=room 12")).toBe(
      "https://api.whatsapp.com/send?phone=[PHONE]&text=room 12",
    );
    expect(scrubString(raw`https:\/\/wa.me\/919000000000 2 adults`)).toBe(raw`https:\/\/wa.me\/[PHONE] 2 adults`);
    expect(scrubString("https://api.whatsapp.com/send?phone=919000000000 2 adults")).toBe("https://api.whatsapp.com/send?phone=[PHONE] 2 adults");
  });

  // Pass 1 can remove the first part of a number. Pass 2 then reads the placeholder as a part of the number.
  it.each([
    [raw`tel\u003a\u002b91 9000 0011 2 adults`, raw`tel\u003a[PHONE] 2 adults`],
    [raw`tel\u003a44 (555) 123-4567 2 adults`, raw`tel\u003a[PHONE] adults`],
    ["https://wa.me/44 (555) 123-4567", "https://wa.me/[PHONE]"],
    [raw`wa.me\u002f(555) 123-4567`, raw`wa.me\u002f[PHONE]`],
    ["https://wa.me/919000000000 12 adults", "https://wa.me/[PHONE] adults"],
    ["https://wa.me/[IP] 5 stars", "https://wa.me/[IP] 5 stars"],
  ])("round 3: scrubs %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
    expect(scrubString(output)).toBe(output);
  });

  it.each([
    [raw`\u002fapp\u002ft\u002fteam-canary\u002fsettings`, raw`\u002fapp\u002ft\u002f[REDACTED]\u002fsettings`],
    [raw`\\u002Fapp\\u002Ft\\u002Fteam-canary`, raw`\\u002Fapp\\u002Ft\\u002F[REDACTED]`],
    [raw`https:\\/\\/x.example.test\\/app\\/t\\/team-canary\\/settings`, raw`https:\\/\\/x.example.test\\/app\\/t\\/[REDACTED]\\/settings`],
    [raw`\\\/app\\\/t\\\/team-canary\\\/settings`, raw`\\\/app\\\/t\\\/[REDACTED]\\\/settings`],
  ])("item 2: scrubs the team id in %j", (input, output) => {
    expect(scrubString(input)).toBe(output);
    expect(scrubString(output)).toBe(output);
  });

  it.each([
    raw`https:\/\/example.test\/hotel?price=1299000\u0026rooms=2`,
    raw`https:\u002f\u002fexample.test\u002fts\u002f1733400000000\u002fx`,
    raw`https:\\/\\/example.test\\/h\\/12345678`,
    raw`https:\/\/example.test\/x\/1234567890123456`,
    raw`https:\/\/example.test\/a\/9000000000b`,
    raw`https:\/\/wa.me\/message\/AbCdEf`,
    raw`https:\/\/api.whatsapp.com\/send?text=hello`,
    raw`https:\/\/example.test\/app\/tools\/team-canary`,
    raw`C:\\photos\\12345678 and hotel\u003a12345 stars`,
    raw`u002f12345678 and wa.meu002f12345678`,
  ])("item 4: leaves %j unchanged", (input) => {
    expect(scrubString(input)).toBe(input);
  });

  it("item 4: changes only the number when an ordinary escaped URL is in the same string", () => {
    const before = raw`{"a":"https:\/\/example.test\/h\/42?x=1\u0026y=2","b":"https:\/\/wa.me\/`;
    expect(scrubString(`${before}12345678"}`)).toBe(`${before}[PHONE]"}`);
  });

  it("item 5: JSON text inside a string stays valid JSON, nested once and twice", () => {
    const links = {
      a: "https://wa.me/12345678",
      b: "https://api.whatsapp.com/send?text=hi&phone=12345",
      c: "tel:+12345678",
      d: "https://x.example.test/app/t/team-canary/settings",
      e: "https://example.test/c/19000000000",
    };
    const clean = {
      a: "https://wa.me/[PHONE]",
      b: "https://api.whatsapp.com/send?text=hi&phone=[PHONE]",
      c: "tel:[PHONE]",
      d: "https://x.example.test/app/t/[REDACTED]/settings",
      e: "https://example.test/c/[PHONE]",
    };
    const slashes = (value: unknown): string => JSON.stringify(value).replaceAll("/", raw`\/`);
    const unicode = (value: unknown): string =>
      JSON.stringify(value).replace(/[/&?=+]/g, (char) => raw`\u00${char.charCodeAt(0).toString(16)}`);
    for (const encode of [slashes, unicode]) {
      const once = scrubFixture({ body: encode(links) }) as { body: string };
      expect(JSON.parse(once.body)).toEqual(clean);
      const twice = scrubFixture({ body: encode(encode(links)) }) as { body: string };
      expect(JSON.parse(JSON.parse(twice.body) as string)).toEqual(clean);
    }
  });
});
