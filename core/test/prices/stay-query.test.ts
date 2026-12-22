// TIP-205: the stay query of a price source (ADR-003 §9, stay part).
import { describe, expect, it } from "vitest";
import { MAX_GUESTS, STAY_TYPES, nightsBetween, stayQuerySchema, type StayQuery } from "../../src/prices/source.js";

const J5_STAY: StayQuery = { kind: "stay", destination: "goa", date_from: "2026-12-12", date_to: "2026-12-15", adults: 2 };

describe("stayQuerySchema", () => {
  it("accepts the J5 stay and every optional field", () => {
    expect(stayQuerySchema.parse(J5_STAY)).toEqual(J5_STAY);
    const full: StayQuery = { ...J5_STAY, children_ages: [4, 12], rooms: 2, stay_type: "hostel", currency: "USD", region: "in" };
    expect(stayQuerySchema.parse(full)).toEqual(full);
  });

  it("allows 1 night and 90 nights", () => {
    expect(stayQuerySchema.safeParse({ ...J5_STAY, date_to: "2026-12-13" }).success).toBe(true);
    expect(stayQuerySchema.safeParse({ ...J5_STAY, date_to: "2027-03-12" }).success).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ["0 nights", { date_to: "2026-12-12" }],
    ["a check-out before the check-in", { date_to: "2026-12-11" }],
    ["91 nights", { date_to: "2027-03-13" }],
    ["no check-out", { date_to: undefined }],
    ["a bad date", { date_from: "2026-02-30" }],
    ["10 guests", { adults: 5, children_ages: [5, 5, 5, 5, 5] }],
    ["more rooms than adults", { rooms: 3 }],
    ["0 adults", { adults: 0 }],
    ["an unknown stay type", { stay_type: "castle" }],
    ["a child of 18", { children_ages: [18] }],
    ["a flight kind", { kind: "flight" }],
    ["an unknown field", { dest_id: -2092174 }],
  ])("refuses %s", (_label, patch) => {
    expect(stayQuerySchema.safeParse({ ...J5_STAY, ...patch }).success).toBe(false);
  });

  it("names the stay types and the guest limit", () => {
    expect(STAY_TYPES).toEqual(["any", "hostel", "hotel", "apartment"]);
    expect(MAX_GUESTS).toBe(9);
  });
});

describe("nightsBetween", () => {
  it("counts the days between two dates, also across a month and a year", () => {
    expect(nightsBetween("2026-12-12", "2026-12-15")).toBe(3);
    expect(nightsBetween("2026-12-30", "2027-01-02")).toBe(3);
    expect(nightsBetween("2028-02-28", "2028-03-01")).toBe(2);
  });
});
