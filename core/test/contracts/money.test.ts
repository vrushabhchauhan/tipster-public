import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  AMOUNT_MINOR_MAX,
  AMOUNT_TEXT_MAX,
  DEFAULT_CURRENCY,
  TWO_DECIMAL_CURRENCIES,
  amountMinorSchema,
  currencySchema,
  isTwoDecimalCurrency,
  moneySchema,
  parseAmount,
  refundedAmountSchema,
} from "../../src/contracts/money.js";

describe("AmountMinor", () => {
  it("has the ADR-002 C11 upper limit of ₹10 crore in paise", () => {
    expect(AMOUNT_MINOR_MAX).toBe(10_000_000_000);
  });

  it.each([1, 420000, AMOUNT_MINOR_MAX])("accepts %d", (value) => {
    expect(amountMinorSchema.parse(value)).toBe(value);
  });

  it.each([0, -1, 1.5, 0.01, AMOUNT_MINOR_MAX + 1, Number.NaN, Number.POSITIVE_INFINITY, "100", null])("rejects %j", (value) => {
    expect(amountMinorSchema.safeParse(value).success).toBe(false);
  });

  it("property: rejects every float that is not an integer", () => {
    fc.assert(
      fc.property(fc.double({ noNaN: true, noDefaultInfinity: true }).filter((v) => !Number.isInteger(v)), (value) => {
        expect(amountMinorSchema.safeParse(value).success).toBe(false);
        expect(moneySchema.safeParse({ amount_minor: value, currency: "INR" }).success).toBe(false);
      }),
    );
  });

  it("property: rejects zero and every negative integer", () => {
    fc.assert(
      fc.property(fc.integer({ min: Number.MIN_SAFE_INTEGER, max: 0 }), (value) => {
        expect(amountMinorSchema.safeParse(value).success).toBe(false);
        expect(moneySchema.safeParse({ amount_minor: value, currency: "INR" }).success).toBe(false);
      }),
    );
  });

  it("property: rejects every integer above the limit", () => {
    fc.assert(
      fc.property(fc.integer({ min: AMOUNT_MINOR_MAX + 1, max: Number.MAX_SAFE_INTEGER }), (value) => {
        expect(amountMinorSchema.safeParse(value).success).toBe(false);
      }),
    );
  });

  it("property: accepts every integer from 1 to the limit", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: AMOUNT_MINOR_MAX }), (value) => {
        expect(moneySchema.parse({ amount_minor: value, currency: "INR" })).toEqual({ amount_minor: value, currency: "INR" });
      }),
    );
  });
});

describe("refunded amount", () => {
  it.each([0, 1, AMOUNT_MINOR_MAX])("accepts %d", (value) => {
    expect(refundedAmountSchema.parse(value)).toBe(value);
  });

  it.each([-1, 0.5, AMOUNT_MINOR_MAX + 1])("rejects %d", (value) => {
    expect(refundedAmountSchema.safeParse(value).success).toBe(false);
  });
});

describe("Currency", () => {
  it("defaults to INR", () => {
    expect(DEFAULT_CURRENCY).toBe("INR");
  });

  it.each(["INR", "USD", "EUR", "GBP", "AED", "SGD", "THB"])("accepts %s", (code) => {
    expect(isTwoDecimalCurrency(code)).toBe(true);
    expect(currencySchema.parse(code)).toBe(code);
  });

  it.each(["JPY", "KRW", "VND", "KWD", "BHD", "OMR", "CLF", "XAU", "XXX", "ABC"])("rejects %s (not a 2-digit ISO 4217 currency)", (code) => {
    expect(isTwoDecimalCurrency(code)).toBe(false);
    expect(currencySchema.safeParse(code).success).toBe(false);
  });

  it.each(["inr", "IN", "INRR", "", "₹"])("rejects the malformed code %j", (code) => {
    expect(currencySchema.safeParse(code).success).toBe(false);
  });

  it("lists only well-formed codes, each once", () => {
    for (const code of TWO_DECIMAL_CURRENCIES) {
      expect(code).toMatch(/^[A-Z]{3}$/);
    }
    expect(new Set(TWO_DECIMAL_CURRENCIES).size).toBe(TWO_DECIMAL_CURRENCIES.length);
    expect(TWO_DECIMAL_CURRENCIES).toContain(DEFAULT_CURRENCY);
  });

  it.each(TWO_DECIMAL_CURRENCIES)("%s uses 2 decimals in Node's ICU data (M1-CEO-4)", (code) => {
    const digits = new Intl.NumberFormat("en", { style: "currency", currency: code }).resolvedOptions().maximumFractionDigits;
    expect(digits).toBe(2);
  });

  it.each(["AFN", "ALL", "COP", "HUF", "IDR", "IRR", "KPW", "LAK", "LBP", "MGA", "MMK", "PKR", "SOS", "SYP", "YER", "RSD"])(
    "drops %s, where ISO 4217 and ICU disagree (M1-CEO-4; RSD on Node 22.19.0)",
    (code) => {
      expect(isTwoDecimalCurrency(code)).toBe(false);
      expect(currencySchema.safeParse(code).success).toBe(false);
    },
  );
});

describe("Money", () => {
  it("rejects extra keys and a bad currency", () => {
    expect(moneySchema.safeParse({ amount_minor: 1, currency: "INR", note: "x" }).success).toBe(false);
    expect(moneySchema.safeParse({ amount_minor: 1, currency: "JPY" }).success).toBe(false);
    expect(moneySchema.safeParse({ amount_minor: 1 }).success).toBe(false);
  });
});

describe("parseAmount", () => {
  // The TIP-102 table: 15 or more cases, valid and invalid.
  it.each([
    ["₹4,200", 420000, "INR"],
    ["Rs 4200", 420000, "INR"],
    ["4.2k", 420000, "INR"],
    ["INR 4,200.50", 420050, "INR"],
    ["Rs. 4,200/-", 420000, "INR"],
    ["rs4200", 420000, "INR"],
    ["₹ 4,20,000", 42000000, "INR"],
    ["420,000", 42000000, "INR"],
    ["1.5 lakh", 15000000, "INR"],
    ["2L", 20000000, "INR"],
    ["1 lac", 10000000, "INR"],
    ["4200 INR", 420000, "INR"],
    ["1 cr", 1000000000, "INR"],
    ["0.01", 1, "INR"],
    ["4200.500", 420050, "INR"],
    ["USD 12.34", 1234, "USD"],
    ["12.34 usd", 1234, "USD"],
    ["  ₹100  ", 10000, "INR"],
    ["10 crore", AMOUNT_MINOR_MAX, "INR"],
    ["2.5K", 250000, "INR"],
  ])("parses %j as %d %s", (text, amount, currency) => {
    expect(parseAmount(text)).toEqual({ ok: true, money: { amount_minor: amount, currency } });
  });

  it("uses the given default currency when the text names none", () => {
    expect(parseAmount("12.50", "EUR")).toEqual({ ok: true, money: { amount_minor: 1250, currency: "EUR" } });
    expect(parseAmount("₹12.50", "EUR")).toEqual({ ok: true, money: { amount_minor: 1250, currency: "INR" } });
  });

  it.each([
    ["a fractional paisa", "4,200.505"],
    ["a fractional paisa after a multiplier", "1.0000001k"],
    ["zero", "0"],
    ["zero paise", "0.00"],
    ["a negative amount", "-4200"],
    ["more than ₹10 crore", "10,00,00,000.01"],
    ["a huge number", "9".repeat(40)],
    ["bad grouping", "42,00"],
    ["bad Indian grouping", "4,2,000"],
    ["a trailing comma", "4,200,"],
    ["no digits", "Rs"],
    ["empty", ""],
    ["words", "four thousand"],
    ["two numbers", "4200 5000"],
    ["a 0-digit currency", "JPY 4200"],
    ["a 3-digit currency", "KWD 4.200"],
    ["an unknown code", "ABC 10"],
    ["two currencies", "₹ 4200 USD"],
    ["a dollar sign", "$12"],
    ["a bare dot", "."],
    ["a trailing dot", "4200."],
    ["an exponent", "4e3"],
  ])("rejects %s", (_name, text) => {
    const result = parseAmount(text);
    expect(result.ok).toBe(false);
  });

  it.each([
    ["Rs 500", 50000, "INR"],
    ["Rs.500", 50000, "INR"],
    ["rs500", 50000, "INR"],
    ["INR 500", 50000, "INR"],
    ["INR500", 50000, "INR"],
    ["₹500", 50000, "INR"],
    ["USD 500", 50000, "USD"],
  ])("reads the currency of %j as %s %s", (text, amount, currency) => {
    expect(parseAmount(text)).toEqual({ ok: true, money: { amount_minor: amount, currency } });
  });

  it.each(["RSD 500", "Rsd 500", "500 RSD"])("reads %j as the code RSD, not as rupees", (text) => {
    // RSD is a code, and v1 does not accept it (M1-CEO-4), so the result is a currency error.
    const result = parseAmount(text);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toMatch(/currency/u);
    }
  });

  // TIP-109 (M1-CEO-20): users type the rupee word, in English or Hinglish, before or after the number.
  it.each([
    ["300 rupees", 30000],
    ["1 rupee", 100],
    ["9600 rupaye", 960000],
    ["9600 Rupay", 960000],
    ["1.5k rupees", 150000],
    ["4,200rupees", 420000],
    ["rupees 300", 30000],
    ["Rupaye 950", 95000],
    ["rupees300", 30000],
  ])("reads the rupee word in %j as INR %d", (text, amount) => {
    expect(parseAmount(text, "EUR")).toEqual({ ok: true, money: { amount_minor: amount, currency: "INR" } });
  });

  it.each([
    ["a rupee word with another marker", "₹300 rupees"],
    ["a rupee word with a code", "USD 300 rupees"],
    ["a rupee word with a trailing code", "rupees 300 INR"],
    ["a longer word", "300 rupeesx"],
    ["a word that ends in a rupee word", "300 xrupees"],
    ["a longer prefix word", "rupeesx 300"],
    ["only the word", "rupees"],
  ])("rejects %s", (_name, text) => {
    expect(parseAmount(text).ok).toBe(false);
  });

  it.each(["RsD500", "INRX 500", "Rs-500"])("rejects the prefix in %j", (text) => {
    expect(parseAmount(text).ok).toBe(false);
  });

  it("rejects text longer than 64 characters before parsing", () => {
    expect(AMOUNT_TEXT_MAX).toBe(64);
    const padded = `${" ".repeat(60)}₹100`;
    expect(padded).toHaveLength(64);
    expect(parseAmount(padded)).toEqual({ ok: true, money: { amount_minor: 10000, currency: "INR" } });
    expect(parseAmount(` ${padded}`)).toEqual({ ok: false, code: "INVALID_INPUT", message: "The amount text is too long." });
    expect(parseAmount("1".repeat(10_000)).ok).toBe(false);
  });

  it("rejects a default currency that is not a 2-digit ISO 4217 code", () => {
    expect(parseAmount("100", "JPY").ok).toBe(false);
  });

  it("never echoes the input in its message", () => {
    const result = parseAmount("CANARY 4,200.505");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INVALID_INPUT");
      expect(result.message).not.toContain("CANARY");
      expect(result.message).not.toContain("4,200");
    }
  });

  it("property: any integer rupee amount round-trips through ₹ text", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: AMOUNT_MINOR_MAX / 100 }), (rupees) => {
        expect(parseAmount(`₹${String(rupees)}`)).toEqual({ ok: true, money: { amount_minor: rupees * 100, currency: "INR" } });
      }),
    );
  });

  it("property: any amount in paise round-trips through a 2-decimal string", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: AMOUNT_MINOR_MAX }), (paise) => {
        const text = `${String(Math.floor(paise / 100))}.${String(paise % 100).padStart(2, "0")}`;
        expect(parseAmount(text)).toEqual({ ok: true, money: { amount_minor: paise, currency: "INR" } });
      }),
    );
  });

  // Template-built amounts: the oracle below computes the expected result with BigInt,
  // independently of parseAmount, so the property checks both the success and failure paths.
  const westernGroups = (digits: string): string => digits.replace(/\B(?=(\d{3})+$)/gu, ",");
  const indianGroups = (digits: string): string => {
    if (digits.length <= 3) {
      return digits;
    }
    const head = digits.slice(0, -3);
    return `${head.replace(/\B(?=(\d{2})+$)/gu, ",")},${digits.slice(-3)}`;
  };
  const templateAmount = fc.record({
    prefix: fc.constantFrom("", "₹", "₹ ", "Rs ", "Rs.", "rs", "INR "),
    integer: fc.bigInt({ min: 0n, max: 10n ** 11n }),
    grouping: fc.constantFrom("none", "western", "indian"),
    fraction: fc.string({ unit: fc.constantFrom(...Array.from("0123456789")), maxLength: 4 }),
    unit: fc.constantFrom<[string, bigint]>(["", 1n], ["k", 1_000n], [" lakh", 100_000n], ["L", 100_000n], [" cr", 10_000_000n]),
    tail: fc.constantFrom("", "/-", " /-"),
  });

  it("property: template amounts parse exactly when the oracle says they are valid", () => {
    fc.assert(
      fc.property(templateAmount, ({ prefix, integer, grouping, fraction, unit, tail }) => {
        const digits = integer.toString();
        const grouped = grouping === "western" ? westernGroups(digits) : grouping === "indian" ? indianGroups(digits) : digits;
        const text = `${prefix}${grouped}${fraction === "" ? "" : `.${fraction}`}${unit[0]}${tail}`;
        const numerator = BigInt(digits + fraction) * 100n * unit[1];
        const scale = 10n ** BigInt(fraction.length);
        const minor = numerator / scale;
        const expected = text.length <= AMOUNT_TEXT_MAX && numerator % scale === 0n && minor >= 1n && minor <= BigInt(AMOUNT_MINOR_MAX);
        const result = parseAmount(text);
        if (expected) {
          expect(result).toEqual({ ok: true, money: { amount_minor: Number(minor), currency: "INR" } });
        } else {
          expect(result.ok).toBe(false);
        }
      }),
      { numRuns: 2000 },
    );
  });

  it("property: a broken template amount always fails", () => {
    const breakage = fc.constantFrom("-", "$", "e3", "..", ",,", ".", "k k", "/-/-", "₹₹", "4 5");
    fc.assert(
      fc.property(templateAmount, breakage, fc.boolean(), ({ prefix, integer, unit }, broken, before) => {
        // "rs" + "." + digits is the valid "rs.1", not a broken amount.
        fc.pre(!(before && broken === "." && prefix === "rs"));
        const number = `${integer.toString()}${unit[0]}`;
        const text = before ? `${prefix}${broken}${number}` : `${prefix}${number}${broken}`;
        expect(parseAmount(text).ok).toBe(false);
      }),
      { numRuns: 1000 },
    );
  });

  it("property: a result is always a valid Money value", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), (text) => {
        const result = parseAmount(text);
        if (result.ok) {
          expect(moneySchema.safeParse(result.money).success).toBe(true);
        }
      }),
    );
  });
});
