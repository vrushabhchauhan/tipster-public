// TIP-319: the Google day (Pacific day), the quota classes and the daily count from the usage log.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  GoogleDailyCapError,
  countGoogleDay,
  googleClassOfKind,
  googleClassOfSku,
  googleDay,
  googleDayMonths,
  googleDayReset,
  googleDailyWarnLevel,
  localTimeText,
  readGoogleDay,
  suspectCount,
} from "../../src/net/budget/google-day.js";
import { UsageLog, usageFileName, type UsageRecord } from "../../src/net/budget/usage-log.js";

function record(patch: Partial<UsageRecord>): UsageRecord {
  return {
    v: 1,
    ts: "2026-12-17T10:00:00.000Z",
    backend: "google_places",
    provider: "places",
    capability: "text_search",
    outcome: "OK",
    sent: true,
    attempts: 1,
    cache_hit: false,
    credits: 0,
    searches: 0,
    google_sku: "text_search_pro",
    google_calls: 1,
    duration_ms: 5,
    ...patch,
  };
}

const lines = (records: UsageRecord[]): string => records.map((item) => JSON.stringify(item)).join("\n");

describe("googleDay: the Pacific day", () => {
  it.each([
    ["the last millisecond before midnight in winter (PST, UTC-8)", "2026-12-18T07:59:59.999Z", "2026-12-17"],
    ["midnight in winter", "2026-12-18T08:00:00.000Z", "2026-12-18"],
    ["the last millisecond before midnight in summer (PDT, UTC-7)", "2026-07-18T06:59:59.999Z", "2026-07-17"],
    ["midnight in summer", "2026-07-18T07:00:00.000Z", "2026-07-18"],
    ["the UTC day that has already ended in India", "2026-12-17T20:00:00.000Z", "2026-12-17"],
    ["a UTC New Year that is still the old Pacific year", "2027-01-01T03:00:00.000Z", "2026-12-31"],
    ["before the March change (PST)", "2026-03-08T07:59:59.999Z", "2026-03-07"],
    ["the start of the short March day (PST)", "2026-03-08T08:00:00.000Z", "2026-03-08"],
    ["after the March change (PDT), the same day", "2026-03-09T06:59:59.999Z", "2026-03-08"],
    ["the day after the March change (PDT)", "2026-03-09T07:00:00.000Z", "2026-03-09"],
    ["the start of the long November day (PDT)", "2026-11-01T07:00:00.000Z", "2026-11-01"],
    ["after the November change (PST), the same day", "2026-11-02T07:59:59.999Z", "2026-11-01"],
    ["the day after the November change (PST)", "2026-11-02T08:00:00.000Z", "2026-11-02"],
    ["2027: before the March change (PST)", "2027-03-14T07:59:59.999Z", "2027-03-13"],
    ["2027: the start of the short March day", "2027-03-14T08:00:00.000Z", "2027-03-14"],
    ["2027: the end of the short March day (PDT)", "2027-03-15T06:59:59.999Z", "2027-03-14"],
    ["2027: the day after the March change", "2027-03-15T07:00:00.000Z", "2027-03-15"],
    ["2027: before the November change (PDT)", "2027-11-07T06:59:59.999Z", "2027-11-06"],
    ["2027: the start of the long November day", "2027-11-07T07:00:00.000Z", "2027-11-07"],
    ["2027: the end of the long November day (PST)", "2027-11-08T07:59:59.999Z", "2027-11-07"],
    ["2027: the day after the November change", "2027-11-08T08:00:00.000Z", "2027-11-08"],
    ["the leap day of 2028 at the UTC month change", "2028-03-01T07:59:59.999Z", "2028-02-29"],
  ])("%s", (_label, iso, day) => {
    expect(googleDay(new Date(iso))).toBe(day);
  });
});

describe("the day boundary (property, spec item 2)", () => {
  const HOUR = 3_600_000;
  const FROM = Date.UTC(2000, 0, 1);
  const TO = Date.UTC(2100, 0, 1);
  /** The calendar day after `day` (`YYYY-MM-DD`), by date arithmetic, not by Intl. */
  const nextDay = (day: string): string => {
    const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
    return new Date(Date.UTC(year, month - 1, date + 1)).toISOString().slice(0, 10);
  };

  it("holds for any instant of 100 years, which cross every daylight saving change: the reset is the first instant of the next day", () => {
    fc.assert(
      fc.property(fc.integer({ min: FROM, max: TO }), (millis) => {
        const now = new Date(millis);
        const reset = googleDayReset(now);
        const day = googleDay(now);
        // The reset is in the future, and at most one day of at most 25 hours away.
        expect(reset.getTime()).toBeGreaterThan(millis);
        expect(reset.getTime() - millis).toBeLessThanOrEqual(25 * HOUR);
        // It is the first instant of the next day: one millisecond before it is still this day.
        expect(googleDay(new Date(reset.getTime() - 1))).toBe(day);
        expect(googleDay(reset)).toBe(nextDay(day));
        // The next day is 23, 24 or 25 hours long.
        expect([23, 24, 25]).toContain((googleDayReset(reset).getTime() - reset.getTime()) / HOUR);
      }),
      { numRuns: 500 },
    );
  });

  it("puts every line between two resets in one day, and a line at a reset in the next day", () => {
    fc.assert(
      fc.property(fc.integer({ min: FROM, max: TO }), fc.double({ min: 0, max: 1, noNaN: true }), (millis, share) => {
        const start = googleDayReset(new Date(millis)).getTime();
        const end = googleDayReset(new Date(start)).getTime();
        const inside = start + Math.floor(share * (end - start - 1));
        expect(googleDay(new Date(inside))).toBe(googleDay(new Date(start)));
        expect(googleDay(new Date(end))).not.toBe(googleDay(new Date(start)));
      }),
      { numRuns: 300 },
    );
  });
});

describe("googleDayReset", () => {
  it.each([
    ["a winter day", "2026-12-17T10:00:00.000Z", "2026-12-18T08:00:00.000Z"],
    ["a summer day", "2026-07-17T10:00:00.000Z", "2026-07-18T07:00:00.000Z"],
    ["the exact start of a day", "2026-12-18T08:00:00.000Z", "2026-12-19T08:00:00.000Z"],
    ["the last millisecond of a day", "2026-12-18T07:59:59.999Z", "2026-12-18T08:00:00.000Z"],
    ["the short March day (23 hours)", "2026-03-08T08:00:00.000Z", "2026-03-09T07:00:00.000Z"],
    ["after the March change on that day", "2026-03-08T20:00:00.000Z", "2026-03-09T07:00:00.000Z"],
    ["the long November day (25 hours)", "2026-11-01T07:00:00.000Z", "2026-11-02T08:00:00.000Z"],
    ["after the November change on that day", "2026-11-01T20:00:00.000Z", "2026-11-02T08:00:00.000Z"],
  ])("%s", (_label, now, reset) => {
    expect(googleDayReset(new Date(now)).toISOString()).toBe(reset);
  });

  it("shows the time of an unknown region in UTC", () => {
    expect(localTimeText(new Date("2026-12-18T08:00:00.000Z"), "xx")).toBe("2026-12-18 08:00 UTC");
  });

  it("shows the reset as an India time", () => {
    expect(localTimeText(new Date("2026-12-18T08:00:00.000Z"))).toBe("2026-12-18 13:30 IST");
    // In summer the reset is 07:00 UTC, which is 12:30 in India.
    expect(localTimeText(googleDayReset(new Date("2026-07-17T10:00:00.000Z")))).toBe("2026-07-18 12:30 IST");
  });
});

describe("quota classes and warning level", () => {
  it("puts text_search in search and both details kinds and every Place Details SKU in details", () => {
    expect(googleClassOfKind("text_search")).toBe("search");
    expect(googleClassOfKind("details_rating")).toBe("details");
    expect(googleClassOfKind("details_phone")).toBe("details");
    expect(googleClassOfSku("text_search_essentials_ids")).toBe("search");
    expect(googleClassOfSku("text_search_pro")).toBe("search");
    expect(googleClassOfSku("place_details_enterprise")).toBe("details");
    expect(googleClassOfSku("place_details_essentials")).toBe("details");
  });

  it("starts the warning at 80% of the cap, rounded up, without a float error", () => {
    expect(googleDailyWarnLevel(30, 0.8)).toBe(24);
    expect(googleDailyWarnLevel(15, 0.8)).toBe(12);
    expect(googleDailyWarnLevel(35, 0.8)).toBe(28);
    expect(googleDailyWarnLevel(7, 0.8)).toBe(6);
    expect(googleDailyWarnLevel(1, 0.8)).toBe(1);
  });
});

describe("googleDayMonths", () => {
  it("reads one file when the Pacific date is in the UTC month", () => {
    expect(googleDayMonths(new Date("2026-12-17T10:00:00.000Z"))).toEqual(["2026-12"]);
    expect(googleDayMonths(new Date("2026-12-31T23:59:59.999Z"))).toEqual(["2026-12"]);
  });

  it("reads the current and the previous file in the first hours of a UTC month", () => {
    expect(googleDayMonths(new Date("2027-01-01T03:00:00.000Z"))).toEqual(["2027-01", "2026-12"]);
    expect(googleDayMonths(new Date("2026-12-01T07:59:59.999Z"))).toEqual(["2026-12", "2026-11"]);
    // From 08:00 UTC (winter) the Pacific day is the UTC day again.
    expect(googleDayMonths(new Date("2026-12-01T08:00:00.000Z"))).toEqual(["2026-12"]);
  });
});

describe("countGoogleDay", () => {
  const day = "2026-12-17";

  it("sums google_calls per class for the Pacific day, over both files of a month change", () => {
    const counts = countGoogleDay(
      [
        record({ ts: "2026-12-17T08:00:00.000Z", google_calls: 2 }),
        record({ ts: "2026-12-18T07:59:59.999Z", google_sku: "text_search_essentials_ids" }),
        record({ ts: "2026-12-17T12:00:00.000Z", capability: "place_details", google_sku: "place_details_enterprise", google_calls: 3 }),
        record({ ts: "2026-12-17T13:00:00.000Z", capability: "place_details", google_sku: "place_details_pro" }),
      ],
      day,
    );
    expect(counts).toEqual({ search: 3, details: 4 });
  });

  it("ignores lines of other Pacific days, refusals, cache hits, non-Google lines and unsent lines", () => {
    const counts = countGoogleDay(
      [
        record({ ts: "2026-12-17T07:59:59.999Z" }),
        record({ ts: "2026-12-18T08:00:00.000Z" }),
        record({ outcome: "BUDGET_EXCEEDED", sent: false, attempts: 0, google_calls: 0 }),
        record({ sent: false, google_calls: 1 }),
        record({ cache_hit: true, sent: false, attempts: 0, google_calls: 0 }),
        record({ cache_hit: true, google_calls: 1 }),
        record({ backend: "serpapi", provider: "google_flights", capability: "search", searches: 1, google_sku: null, google_calls: 0 }),
      ],
      day,
    );
    expect(counts).toEqual({ search: 0, details: 0 });
  });

  it("counts a failed call that was sent, with all its attempts", () => {
    expect(countGoogleDay([record({ outcome: "UPSTREAM_ERROR", attempts: 3, google_calls: 3 })], day)).toEqual({ search: 3, details: 0 });
  });
});

describe("damaged lines (round 2, ruling 8)", () => {
  const now = new Date("2026-12-17T10:00:00.000Z");

  it("counts a damaged Google line whose day is within one UTC day of today, and ignores the others", () => {
    expect(suspectCount(["2026-12-16", "2026-12-17", "2026-12-18"], now)).toBe(3);
    expect(suspectCount(["2026-12-15", "2026-12-19", "2025-12-17", "2026-13-45"], now)).toBe(0);
    expect(suspectCount([], now)).toBe(0);
  });

  it("adds each suspect line to every class of the day", () => {
    expect(countGoogleDay([record({ google_calls: 2 })], "2026-12-17", 3)).toEqual({ search: 5, details: 3 });
  });
});

describe("readGoogleDay", () => {
  function logWith(files: Record<string, UsageRecord[]>): UsageLog {
    const dir = mkdtempSync(path.join(tmpdir(), "tipster-gday-"));
    for (const [month, records] of Object.entries(files)) {
      writeFileSync(path.join(dir, usageFileName(month)), `${lines(records)}\n`);
    }
    return new UsageLog(dir);
  }

  it("counts a Pacific day that crosses a UTC month: lines of the old month file and of the new one", async () => {
    // 2027-01-01T03:00Z is still 2026-12-31 in Los Angeles. The day began at 2026-12-31T08:00Z.
    const usage = logWith({
      "2026-12": [
        record({ ts: "2026-12-31T07:59:59.999Z" }),
        record({ ts: "2026-12-31T08:00:00.000Z" }),
        record({ ts: "2026-12-31T23:59:59.000Z", capability: "place_details", google_sku: "place_details_enterprise" }),
      ],
      "2027-01": [record({ ts: "2027-01-01T01:00:00.000Z" }), record({ ts: "2027-01-01T08:00:00.000Z" })],
    });
    await expect(readGoogleDay(usage, new Date("2027-01-01T03:00:00.000Z"))).resolves.toEqual({ day: "2026-12-31", counts: { search: 2, details: 1 } });
    // From 08:00 UTC the new Pacific day has only the new line.
    await expect(readGoogleDay(usage, new Date("2027-01-01T08:00:00.000Z"))).resolves.toEqual({ day: "2027-01-01", counts: { search: 1, details: 0 } });
  });

  it("counts a missing file as 0 and does not read the previous month in the middle of a month", async () => {
    const usage = logWith({});
    await expect(readGoogleDay(usage, new Date("2026-12-17T10:00:00.000Z"))).resolves.toEqual({ day: "2026-12-17", counts: { search: 0, details: 0 } });
    await expect(readGoogleDay(usage, new Date("2027-01-01T03:00:00.000Z"))).resolves.toEqual({ day: "2026-12-31", counts: { search: 0, details: 0 } });
  });

  it("counts a damaged Google line of today in both classes", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "tipster-gday-"));
    const whole = JSON.stringify(record({}));
    writeFileSync(path.join(dir, usageFileName("2026-12")), `${whole}\n${whole.slice(0, 110)}\n\uFEFF${whole}\n`);
    await expect(readGoogleDay(new UsageLog(dir), new Date("2026-12-17T10:00:00.000Z"))).resolves.toEqual({ day: "2026-12-17", counts: { search: 3, details: 2 } });
  });

  it("passes a read error other than a missing file", async () => {
    const usage = { read: () => Promise.reject(new Error("EACCES")) };
    await expect(readGoogleDay(usage, new Date("2026-12-17T10:00:00.000Z"))).rejects.toThrow("EACCES");
  });
});

describe("GoogleDailyCapError", () => {
  it("is BUDGET_EXCEEDED with the reason, the class, the count and the cap, and no key or path", () => {
    const error = new GoogleDailyCapError("google_places:text_search", "search", 30, 30);
    expect(error).toMatchObject({ code: "BUDGET_EXCEEDED", sent: false, attempts: 0, retryable: false, reason: "google_daily_cap", quotaClass: "search", count: 30, cap: 30 });
    expect(error.message).toBe("google_places:text_search: BUDGET_EXCEEDED (google_daily_cap: search 30 of 30 today)");
    expect(error.message).not.toMatch(/key|[\\/]/i);
  });
});
