import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  characterCount,
  dateSchema,
  googlePlaceIdSchema,
  hasControlCharacter,
  hasHiddenCharacter,
  isCalendarDate,
  isPlainText,
  isUtcTimestamp,
  notesSchema,
  text120Schema,
  timeSchema,
  timestampSchema,
  toTimestamp,
  urlSchema,
} from "../../src/contracts/formats.js";

const valid = (schema: { safeParse: (v: unknown) => { success: boolean } }, value: unknown) =>
  schema.safeParse(value).success;

// Every control character that ADR-002 §1 forbids.
const CONTROL_CODES = [...Array.from({ length: 0x20 }, (_, i) => i), ...Array.from({ length: 0x21 }, (_, i) => 0x7f + i)];
const controlChar = fc.constantFrom(...CONTROL_CODES).map((code) => String.fromCharCode(code));
// Printable text with no control characters (code points from U+0020, skipping DEL and C1).
const safeChar = fc
  .integer({ min: 0x20, max: 0x2fff })
  .filter((code) => (code < 0x7f || code > 0x9f) && !hasHiddenCharacter(String.fromCodePoint(code)))
  .map((code) => String.fromCodePoint(code));

// Every hidden character that M1-CEO-5 forbids, by range.
const HIDDEN_RANGES: [string, number, number][] = [
  ["zero-width U+200B–U+200F", 0x200b, 0x200f],
  ["line and paragraph separators U+2028–U+2029", 0x2028, 0x2029],
  ["bidi embeddings and overrides U+202A–U+202E", 0x202a, 0x202e],
  ["word joiner U+2060", 0x2060, 0x2060],
  ["bidi isolates U+2066–U+2069", 0x2066, 0x2069],
  ["byte order mark U+FEFF", 0xfeff, 0xfeff],
];
const HIDDEN_CODES = HIDDEN_RANGES.flatMap(([, from, to]) => Array.from({ length: to - from + 1 }, (_, i) => from + i));
const hiddenChar = fc.constantFrom(...HIDDEN_CODES).map((code) => String.fromCharCode(code));

describe("hasHiddenCharacter and isPlainText (M1-CEO-5)", () => {
  it.each(HIDDEN_RANGES)("finds %s", (_name, from, to) => {
    for (let code = from; code <= to; code += 1) {
      const char = String.fromCharCode(code);
      expect(hasHiddenCharacter(`a${char}b`)).toBe(true);
      expect(isPlainText(`a${char}b`)).toBe(false);
    }
  });

  it.each([0x200a, 0x2010, 0x2027, 0x202f, 0x205f, 0x2061, 0x2065, 0x206a, 0xfefe, 0xff00])(
    "allows the neighbour U+%s",
    (code) => {
      expect(hasHiddenCharacter(`a${String.fromCharCode(code)}b`)).toBe(false);
    },
  );

  it("isPlainText also rejects control characters, and allows line feed only when asked", () => {
    expect(isPlainText("Goa trip")).toBe(true);
    expect(isPlainText("a\u0007")).toBe(false);
    expect(isPlainText("a\nb")).toBe(false);
    expect(isPlainText("a\nb", true)).toBe(true);
  });
});

describe("hasControlCharacter and characterCount", () => {
  it("finds C0, DEL and C1 characters", () => {
    for (const code of CONTROL_CODES) {
      expect(hasControlCharacter(`a${String.fromCharCode(code)}b`)).toBe(true);
    }
    expect(hasControlCharacter("Goa trip ₹ é 😀")).toBe(false);
    expect(hasControlCharacter(" ")).toBe(false);
  });

  it("allows line feed only when asked", () => {
    expect(hasControlCharacter("a\nb")).toBe(true);
    expect(hasControlCharacter("a\nb", true)).toBe(false);
    expect(hasControlCharacter("a\rb", true)).toBe(true);
  });

  it("counts a surrogate pair as one character", () => {
    expect(characterCount("😀")).toBe(1);
    expect(characterCount("ab")).toBe(2);
  });
});

describe("Text120", () => {
  it.each(["Goa trip", "a", " a ", "x".repeat(120), "😀".repeat(120), "Asha's ₹ hostel"])("accepts %j", (value) => {
    expect(valid(text120Schema, value)).toBe(true);
  });

  it("stores the value as given, not trimmed", () => {
    expect(text120Schema.parse("  Goa  ")).toBe("  Goa  ");
  });

  it.each([
    ["empty", ""],
    ["only spaces", "   "],
    ["121 characters", "x".repeat(121)],
    ["121 characters with trailing spaces", `${"x".repeat(119)}  `],
    ["a tab", "Goa\ttrip"],
    ["a line feed", "Goa\ntrip"],
    ["NUL", "Goa\u0000"],
    ["DEL", "Goa\u007f"],
    ["C1 NEL", "Goa\u0085"],
    ["a number", 5],
  ])("rejects %s", (_name, value) => {
    expect(valid(text120Schema, value)).toBe(false);
  });

  it("property: rejects any title that holds a control character", () => {
    fc.assert(
      fc.property(fc.string({ unit: safeChar, maxLength: 60 }), controlChar, fc.string({ unit: safeChar, maxLength: 59 }), (before, control, after) => {
        expect(valid(text120Schema, `a${before}${control}${after}`)).toBe(false);
      }),
    );
  });

  it.each(HIDDEN_RANGES)("rejects a title with %s", (_name, from, to) => {
    for (let code = from; code <= to; code += 1) {
      expect(valid(text120Schema, `Asha${String.fromCharCode(code)}`)).toBe(false);
    }
  });

  it("property: rejects a title with any hidden character, and one made only of them", () => {
    fc.assert(
      fc.property(fc.string({ unit: safeChar, maxLength: 50 }), hiddenChar, fc.string({ unit: safeChar, maxLength: 50 }), (before, hidden, after) => {
        expect(valid(text120Schema, `a${before}${hidden}${after}`)).toBe(false);
      }),
    );
    fc.assert(
      fc.property(fc.string({ unit: hiddenChar, minLength: 1, maxLength: 120 }), (value) => {
        expect(valid(text120Schema, value)).toBe(false);
        expect(valid(notesSchema, value)).toBe(false);
        expect(valid(urlSchema, value)).toBe(false);
      }),
    );
  });

  it("property: rejects any title longer than 120 characters", () => {
    fc.assert(
      fc.property(fc.string({ unit: safeChar, minLength: 121, maxLength: 400 }), (value) => {
        expect(valid(text120Schema, value)).toBe(false);
      }),
    );
  });

  it("property: accepts 1 to 120 safe characters with one that is not white space", () => {
    fc.assert(
      fc.property(fc.string({ unit: safeChar, maxLength: 119 }), (rest) => {
        expect(valid(text120Schema, `x${rest}`)).toBe(true);
      }),
    );
  });
});

describe("Notes", () => {
  it.each(["", "Line one\nLine two", "n".repeat(500)])("accepts %j", (value) => {
    expect(valid(notesSchema, value)).toBe(true);
  });

  it.each([
    ["501 characters", "n".repeat(501)],
    ["a carriage return", "a\r\nb"],
    ["a tab", "a\tb"],
    ["C1", "a\u0090"],
  ])("rejects %s", (_name, value) => {
    expect(valid(notesSchema, value)).toBe(false);
  });

  it.each(HIDDEN_RANGES)("rejects notes with %s", (_name, from, to) => {
    for (let code = from; code <= to; code += 1) {
      expect(valid(notesSchema, `Line one\nLine ${String.fromCharCode(code)}two`)).toBe(false);
    }
  });
});

describe("Date", () => {
  it.each(["2026-12-19", "2028-02-29", "2000-02-29", "0001-01-01", "2026-01-31", "2026-04-30"])("accepts %s", (value) => {
    expect(isCalendarDate(value)).toBe(true);
    expect(valid(dateSchema, value)).toBe(true);
  });

  it.each(["2026-02-29", "1900-02-29", "2026-04-31", "2026-13-01", "2026-00-10", "2026-01-00", "2026-1-01", "26-01-01", "2026-01-01T00:00", " 2026-01-01", ""])(
    "rejects %j",
    (value) => {
      expect(isCalendarDate(value)).toBe(false);
      expect(valid(dateSchema, value)).toBe(false);
    },
  );
});

describe("Time", () => {
  it.each(["00:00", "09:05", "23:59", "14:30"])("accepts %s", (value) => {
    expect(valid(timeSchema, value)).toBe(true);
  });

  it.each(["24:00", "9:05", "12:60", "12:5", "12:00:00", "noon"])("rejects %s", (value) => {
    expect(valid(timeSchema, value)).toBe(false);
  });
});

describe("Timestamp", () => {
  it.each(["2026-12-01T08:35:00.000Z", "2026-12-01T08:35:00Z", "2026-12-01T23:59:59.123456Z"])("accepts %s", (value) => {
    expect(isUtcTimestamp(value)).toBe(true);
    expect(valid(timestampSchema, value)).toBe(true);
  });

  it.each([
    "2026-12-01T08:35:00.000+05:30",
    "2026-12-01T08:35:00.000",
    "2026-12-01 08:35:00Z",
    "2026-12-01T08:35Z",
    "2026-02-30T08:35:00Z",
    "2026-12-01T24:00:00Z",
    "2026-12-01",
  ])("rejects %s", (value) => {
    expect(isUtcTimestamp(value)).toBe(false);
    expect(valid(timestampSchema, value)).toBe(false);
  });

  it("toTimestamp gives a valid timestamp", () => {
    expect(toTimestamp(new Date(Date.UTC(2026, 11, 1, 8, 35)))).toBe("2026-12-01T08:35:00.000Z");
    fc.assert(
      fc.property(fc.date({ min: new Date("1970-01-01T00:00:00Z"), max: new Date("9999-12-31T23:59:59Z"), noInvalidDate: true }), (date) => {
        expect(isUtcTimestamp(toTimestamp(date))).toBe(true);
      }),
    );
  });
});

describe("Url", () => {
  it.each([
    "https://www.booking.com/hotel/in/x.html",
    "https://example.com",
    "HTTPS://example.com/x",
    "https://example.com:8443/a?b=c#d",
    "https://example.com?x=1",
    "https://example.com#top",
    "https://[::1]/",
    "https://example.com/a@b",
    `https://example.com/${"a".repeat(2028)}`,
  ])(
    "accepts %s",
    (value) => {
      expect(valid(urlSchema, value)).toBe(true);
    },
  );

  it.each([
    ["http", "http://example.com"],
    ["javascript", "javascript:alert(1)"],
    ["file", "file:///etc/passwd"],
    ["relative", "/x"],
    ["not a URL", "https://"],
    ["a space", "https://example.com/a b"],
    ["a line feed", "https://example.com/a\nb"],
    ["a C1 character", "https://example.com/a\u0085b"],
    ["2,049 characters", `https://example.com/${"a".repeat(2029)}`],
    ["a username", "https://user@example.com/"],
    ["a username and password", "https://user:pass@example.com/"],
    ["a password only", "https://:pass@example.com/"],
    ["an empty userinfo", "https://@example.com/"],
    ["no slashes", "https:example.com"],
    ["one slash", "https:/example.com"],
    ["three slashes", "https:///example.com"],
    ["backslashes", "https:\\\\example.com"],
    ["a backslash in the host", "https://example.com\\@evil.com/"],
    ["no host", "https:///"],
    ["a port with no host", "https://:443"],
    ["a host the parser refuses", "https://ex%zzample.com"],
    ["a bad IPv4 host", "https://1.2.3.999/"],
  ])("rejects %s", (_name, value) => {
    expect(valid(urlSchema, value)).toBe(false);
  });

  it.each(HIDDEN_RANGES)("rejects a URL with %s", (_name, from, to) => {
    for (let code = from; code <= to; code += 1) {
      expect(valid(urlSchema, `https://example.com/a${String.fromCharCode(code)}b`)).toBe(false);
    }
  });
});

describe("GooglePlaceId", () => {
  it.each(["ChIJN1t_tDeuEmsRUsoyG83frY4", "a", "A-b_9", "x".repeat(300)])("accepts %s", (value) => {
    expect(valid(googlePlaceIdSchema, value)).toBe(true);
  });

  it.each(["", "x".repeat(301), "a b", "../x", "a.b", "a/b"])("rejects %j", (value) => {
    expect(valid(googlePlaceIdSchema, value)).toBe(false);
  });
});
