import { describe, expect, it } from "vitest";
import { AMOUNT_MINOR_MAX } from "../../../src/contracts/index.js";
import { formatFetchedTime, formatMoney, formatSignedMoney } from "../../../src/ledger/views/index.js";

describe("formatMoney", () => {
  it("formats INR with en-IN grouping and drops .00 on whole rupees", () => {
    expect(formatMoney(615000, "INR")).toBe("₹6,150");
    expect(formatMoney(420000, "INR")).toBe("₹4,200");
    expect(formatMoney(12345678, "INR")).toBe("₹1,23,456.78");
    expect(formatMoney(1, "INR")).toBe("₹0.01");
    expect(formatMoney(10, "INR")).toBe("₹0.10");
    expect(formatMoney(0, "INR")).toBe("₹0");
  });

  it("formats the largest amount, 1e10 paise, exactly", () => {
    expect(AMOUNT_MINOR_MAX).toBe(1e10);
    expect(formatMoney(1e10, "INR")).toBe("₹10,00,00,000");
    expect(formatMoney(1e10 - 1, "INR")).toBe("₹9,99,99,999.99");
  });

  it("formats sums above the float-precise range of rupees exactly (integer arithmetic)", () => {
    // 500 items × 1e10 paise, and the largest safe integer.
    expect(formatMoney(5e12, "INR")).toBe("₹50,00,00,00,000");
    expect(formatMoney(Number.MAX_SAFE_INTEGER, "INR")).toBe("₹9,00,71,99,25,47,409.91");
  });

  it("uses U+2212 for a negative amount", () => {
    expect(formatMoney(-345000, "INR")).toBe("−₹3,450");
  });

  it("formats another trip currency with the same en-IN rules", () => {
    const expected = new Intl.NumberFormat("en-IN", { style: "currency", currency: "USD" }).format(1234.5);
    expect(formatMoney(123450, "USD")).toBe(expected);
  });

  it("refuses an amount that is not a safe integer", () => {
    expect(() => formatMoney(1.5, "INR")).toThrow(RangeError);
    expect(() => formatMoney(Number.NaN, "INR")).toThrow(RangeError);
    expect(() => formatMoney(2 ** 53, "INR")).toThrow(RangeError);
  });
});

describe("formatSignedMoney", () => {
  it("adds + to a credit and U+2212 to a debt, and no sign to 0", () => {
    expect(formatSignedMoney(615000, "INR")).toBe("+₹6,150");
    expect(formatSignedMoney(-345000, "INR")).toBe("−₹3,450");
    expect(formatSignedMoney(0, "INR")).toBe("₹0");
  });
});

describe("formatFetchedTime", () => {
  it("shows a UTC timestamp as IST hours and minutes", () => {
    expect(formatFetchedTime("2026-12-01T08:35:00.000Z")).toBe("14:05 IST");
    expect(formatFetchedTime("2026-12-01T18:45:00.000Z")).toBe("00:15 IST");
    expect(formatFetchedTime("2026-12-01T18:29:59.999Z")).toBe("23:59 IST");
  });

  it("refuses a value that is not a timestamp", () => {
    expect(() => formatFetchedTime("not a time")).toThrow(RangeError);
  });
});
