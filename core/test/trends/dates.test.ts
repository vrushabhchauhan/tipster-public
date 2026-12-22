// TIP-307 part C: event date extraction (items 12 to 14). Pure rules, no network.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { dayNumber, extractDates, isoDay, parseDateExpression, regionCurrencyWords, type DateAnchor } from "../../src/trends/index.js";

/** A post from Sunday 2026-12-06, 13:30 in India. */
const SUNDAY: DateAnchor = { postedAt: "2026-12-06T08:00:00.000Z", timeZone: "Asia/Kolkata" };

function at(postedAt: string, timeZone = "Asia/Kolkata"): DateAnchor {
  return { postedAt, timeZone };
}

describe("supported patterns, day before month, in the city time zone (item 12)", () => {
  it.each<[string, string[]]>([
    ["15 Dec", ["2026-12-15"]],
    ["15th December", ["2026-12-15"]],
    ["Dec 15", ["2026-12-15"]],
    ["December 15th", ["2026-12-15"]],
    ["1st jan", ["2027-01-01"]],
    ["22nd Sept", ["2027-09-22"]],
    ["3rd Mar", ["2027-03-03"]],
    ["15/12", ["2026-12-15"]],
    ["15-12", ["2026-12-15"]],
    ["15.12", ["2026-12-15"]],
    ["15/12/2026", ["2026-12-15"]],
    ["15-12-26", ["2026-12-15"]],
    ["5/01", ["2027-01-05"]],
    ["13-15 Dec", ["2026-12-13", "2026-12-14", "2026-12-15"]],
    ["13th to 15th Dec", ["2026-12-13", "2026-12-14", "2026-12-15"]],
    ["28 Dec - 2 Jan", ["2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]],
    ["28 Dec – 30 Dec", ["2026-12-28", "2026-12-29", "2026-12-30"]],
    ["today", ["2026-12-06"]],
    ["Tonight", ["2026-12-06"]],
    ["tomorrow", ["2026-12-07"]],
    ["Friday", ["2026-12-11"]],
    ["this friday", ["2026-12-11"]],
    ["Sunday", ["2026-12-06"]],
    ["this Sunday", ["2026-12-06"]],
    ["Monday", ["2026-12-07"]],
    ["this weekend", ["2026-12-06"]],
  ])("reads %j", (text, dates) => {
    expect(parseDateExpression(text, SUNDAY)).toEqual(dates);
  });

  it("reads 'this weekend' as the coming Saturday and Sunday, or both days on a Saturday", () => {
    expect(parseDateExpression("this weekend", at("2026-12-09T06:00:00.000Z"))).toEqual(["2026-12-12", "2026-12-13"]);
    expect(parseDateExpression("this weekend", at("2026-12-12T06:00:00.000Z"))).toEqual(["2026-12-12", "2026-12-13"]);
  });

  it("uses the local day of the city: 20:00 UTC on 6 Dec is already 7 Dec in India", () => {
    const late = at("2026-12-06T20:00:00.000Z");
    expect(parseDateExpression("today", late)).toEqual(["2026-12-07"]);
    expect(parseDateExpression("tomorrow", late)).toEqual(["2026-12-08"]);
    expect(parseDateExpression("Monday", late)).toEqual(["2026-12-07"]);
    expect(parseDateExpression("today", at("2026-12-06T20:00:00.000Z", "UTC"))).toEqual(["2026-12-06"]);
  });

  it("finds every date of a post text, sorted, each once", () => {
    const text = "Open mic on 14 Dec! Also 13-15 Dec at the flea, and again on 15/12. Not 12/25, not kal.";
    expect(extractDates(text, SUNDAY)).toEqual(["2026-12-13", "2026-12-14", "2026-12-15"]);
  });

  it("does not read numbers that only look like dates", () => {
    expect(extractDates("4.5 stars, 2-3 people, 10:30 pm, 12.30pm, 1/2 price, 2026-12-12, ref 15/12/2", SUNDAY)).toEqual([]);
    expect(extractDates("Fri, Sat and Sun, Fridays, 15 Decent", SUNDAY)).toEqual([]);
  });
});

describe("a numeric day-month next to a time word is refused (item 30, review R1)", () => {
  it.each([
    "8-11 pm",
    "8-11pm",
    "7-10 am",
    "9.10 pm",
    "9.10p.m.",
    "9.10 a.m.",
    "15/12 hrs",
    "15/12 hr",
    "15/12 h",
    "15/12 baje",
    "15/12 onwards",
    "from 15/12",
    "between 15-12",
    "timings 15.12",
    "time: 15/12",
    "Time 15/12",
  ])("refuses %j", (text) => {
    expect(extractDates(text, SUNDAY)).toEqual([]);
  });

  it("refuses the three inputs of review R1", () => {
    expect(extractDates("Live music 7-10 pm this Saturday", at("2026-09-28T06:00:00.000Z"))).toEqual(["2026-10-03"]);
    expect(extractDates("Gig at Toit Brewery, 8-11 pm", at("2026-11-01T06:00:00.000Z"))).toEqual([]);
    expect(extractDates("Doors at 9.10 pm", at("2026-10-01T06:00:00.000Z"))).toEqual([]);
  });

  it("keeps a numeric date with a year, a date with a month name, and a numeric date before other words", () => {
    expect(extractDates("15/12/2026 7 pm", SUNDAY)).toEqual(["2026-12-15"]);
    expect(extractDates("from 15 Dec onwards", SUNDAY)).toEqual(["2026-12-15"]);
    expect(extractDates("15-12 at 7 pm", SUNDAY)).toEqual(["2026-12-15"]);
    expect(extractDates("15/12 hotel stay, 15/12 happy hours", SUNDAY)).toEqual(["2026-12-15"]);
    expect(extractDates("sometime 15/12", SUNDAY)).toEqual(["2026-12-15"]);
  });
});

describe("a numeric day-month next to a money or count word is refused (item 39, red team RT6)", () => {
  /** The anchor of {@link SUNDAY} with the currency words of region `in`. */
  const INDIA: DateAnchor = { ...SUNDAY, currencyWords: regionCurrencyWords("in") };

  it("takes the currency words from the region, and has none for an unknown region", () => {
    expect(regionCurrencyWords("in")).toEqual(["INR", "Rs", "₹"]);
    expect(regionCurrencyWords("xx")).toEqual([]);
    expect(extractDates("Rs 12.12", SUNDAY)).toEqual(["2026-12-12"]);
    expect(extractDates("Rs 12.12", { ...SUNDAY, currencyWords: ["Rs"] })).toEqual([]);
  });

  it.each(["Rs 12.12", "Rs. 12.12", "rs12.12", "₹12.12", "₹ 12-12", "INR 10/12", "10-12 people", "10-12 pax", "10-12 persons", "10-12 guests", "1.12 crore", "1.12 lakh", "10.12 k", "10.12 stars", "10.12%", "10.12 %"])(
    "refuses %j",
    (text) => {
      expect(extractDates(text, INDIA)).toEqual([]);
    },
  );

  it("keeps a date with a month name or a year next to the same words", () => {
    expect(extractDates("Rs 500 on 12 Dec", INDIA)).toEqual(["2026-12-12"]);
    expect(extractDates("12/12/2026 people", INDIA)).toEqual(["2026-12-12"]);
    expect(extractDates("Prices 12.12 tickets", INDIA)).toEqual(["2026-12-12"]);
    expect(extractDates("Hrs 12.12", INDIA)).toEqual(["2026-12-12"]);
  });
});

describe("a range keeps the current year when its end is on or after the post day (item 32, review R3)", () => {
  it("keeps a range that runs on the post day", () => {
    expect(parseDateExpression("13-15 Dec", at("2026-12-14T06:00:00.000Z"))).toEqual(["2026-12-13", "2026-12-14", "2026-12-15"]);
    expect(parseDateExpression("13-15 Dec", at("2026-12-15T06:00:00.000Z"))).toEqual(["2026-12-13", "2026-12-14", "2026-12-15"]);
    expect(parseDateExpression("25 Dec - 2 Jan", at("2026-12-28T06:00:00.000Z"))).toEqual([
      "2026-12-25",
      "2026-12-26",
      "2026-12-27",
      "2026-12-28",
      "2026-12-29",
      "2026-12-30",
      "2026-12-31",
      "2027-01-01",
      "2027-01-02",
    ]);
  });

  it("keeps a range that started in the year before the post and still runs", () => {
    expect(parseDateExpression("30 Dec - 2 Jan", at("2027-01-01T06:00:00.000Z"))).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
  });

  it("moves a range that ended before the post day to the next year, as item 13", () => {
    expect(parseDateExpression("13-15 Dec", at("2026-12-16T06:00:00.000Z"))).toEqual(["2027-12-13", "2027-12-14", "2027-12-15"]);
    expect(parseDateExpression("1-3 Jan", SUNDAY)).toEqual(["2027-01-01", "2027-01-02", "2027-01-03"]);
  });

  it("keeps item 13 for a single date", () => {
    expect(parseDateExpression("13 Dec", at("2026-12-14T06:00:00.000Z"))).toEqual(["2027-12-13"]);
  });
});

describe("relative words and missing years anchor on the post day (item 13)", () => {
  it("takes the first such day on or after the local post day", () => {
    expect(parseDateExpression("6 Dec", SUNDAY)).toEqual(["2026-12-06"]);
    expect(parseDateExpression("5 Dec", SUNDAY)).toEqual(["2027-12-05"]);
    expect(parseDateExpression("2 Jan", SUNDAY)).toEqual(["2027-01-02"]);
    expect(parseDateExpression("29 Feb", SUNDAY)).toEqual(["2028-02-29"]);
  });

  it("property: a day and month with no year gives that day and month, on or after the post day, within a year", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 28 }),
        fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) }),
        fc.constantFrom("Asia/Kolkata", "UTC", "America/New_York"),
        (month, day, time, timeZone) => {
          const postedAt = new Date(time).toISOString();
          const names = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
          const [date] = parseDateExpression(`${String(day)} ${String(names[month - 1])}`, { postedAt, timeZone }) ?? [];
          const local = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(time);
          expect(date).toBeDefined();
          expect(Number(date?.slice(5, 7))).toBe(month);
          expect(Number(date?.slice(8, 10))).toBe(day);
          expect(String(date) >= local).toBe(true);
          expect(Date.parse(String(date)) - Date.parse(local)).toBeLessThan(366 * 86_400_000);
        },
      ),
    );
  });
});

describe("refused patterns give null, never a guess (item 14)", () => {
  it.each([
    ["kal", "it means both yesterday and tomorrow"],
    ["Kal", "case does not matter"],
    ["next Friday", "next week or this week is not clear"],
    ["last friday", "a past day"],
    ["next weekend", "not clear"],
    ["12/25", "month-first numeric date"],
    ["31 Feb", "a day that does not exist"],
    ["31/02", "a numeric day that does not exist"],
    ["30-31 Feb", "a range with a day that does not exist"],
    ["31 Feb - 2 Mar", "a range that starts on a day that does not exist"],
    ["15-13 Dec", "a range that runs backwards"],
    ["1-15 Dec", "a range of 15 days"],
    ["13 Dec - 2 Jan", "a range of 21 days"],
    ["31/02/2027", "an explicit year with a day that does not exist"],
  ])("refuses %j (%s)", (text) => {
    expect(parseDateExpression(text, SUNDAY)).toBeNull();
  });

  it("does not read the weekday of a refused 'next <weekday>' alone", () => {
    expect(extractDates("Gig next Friday", SUNDAY)).toEqual([]);
  });

  it("keeps a 14-day range", () => {
    expect(parseDateExpression("1-14 Dec", at("2026-11-20T06:00:00.000Z"))).toHaveLength(14);
  });

  it("refuses every date of a post with no posted_at, or with a time that does not parse", () => {
    expect(parseDateExpression("15 Dec", { postedAt: null, timeZone: "Asia/Kolkata" })).toBeNull();
    expect(parseDateExpression("today", { postedAt: "not a time", timeZone: "Asia/Kolkata" })).toBeNull();
    expect(extractDates("15 Dec, tomorrow", { postedAt: null, timeZone: "Asia/Kolkata" })).toEqual([]);
  });

  it("is null for text that is not one date expression", () => {
    expect(parseDateExpression("hello", SUNDAY)).toBeNull();
    expect(parseDateExpression("15 Dec and 16 Dec", SUNDAY)).toBeNull();
    expect(parseDateExpression("on 15 Dec", SUNDAY)).toBeNull();
  });
});

describe("date helpers", () => {
  it("checks that a calendar date exists", () => {
    expect(dayNumber(2026, 2, 29)).toBeNull();
    expect(dayNumber(2028, 2, 29)).not.toBeNull();
    expect(isoDay(Number(dayNumber(2026, 12, 15)))).toBe("2026-12-15");
  });
});

describe("a written year is within one year of the post (TIP-225 RT-1)", () => {
  const anchor = { postedAt: "2026-12-02T06:00:00.000Z", timeZone: "Asia/Kolkata" };

  it.each<[string, string[]]>([
    ["Fest 15/12/2025", ["2025-12-15"]],
    ["Fest 15/12/27", ["2027-12-15"]],
    ["Fest 15/12/2028", []],
    ["Fest 15/12/2024", []],
    ["Fest 15/12/98", []],
    ["Fest 15.12.2076", []],
  ])("reads %s as %j", (text, dates) => {
    expect(extractDates(text, anchor)).toEqual(dates);
  });
});

describe("the money pattern cache is keyed by the whole word list (TIP-309 item 30, TIP-307 RT9)", () => {
  const anchor = (currencyWords: string[]): DateAnchor => ({ ...SUNDAY, currencyWords });

  it("item 30: two lists that join to the same text get two patterns, in either order", () => {
    // ["x|y"] is one literal word, so "y 12.12" is a date. ["x", "y"] is two words, so it is money.
    const literal = extractDates("y 12.12", anchor(["x|y"]));
    expect(literal).not.toEqual([]);
    expect(extractDates("y 12.12", anchor(["x", "y"]))).toEqual([]);
    expect(extractDates("w 12.12", anchor(["v", "w"]))).toEqual([]);
    expect(extractDates("w 12.12", anchor(["v|w"]))).not.toEqual([]);
  });

  it("item 30: two lists with the same first word get two patterns", () => {
    expect(extractDates("qq 12.12", anchor(["pp"]))).not.toEqual([]);
    expect(extractDates("qq 12.12", anchor(["pp", "qq"]))).toEqual([]);
    expect(extractDates("qq 12.12", anchor(["pp", "rr"]))).not.toEqual([]);
  });
});
