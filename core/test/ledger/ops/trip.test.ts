import { describe, expect, it } from "vitest";
import { z } from "zod";
import { HISTORY_MAX, SUMMARY_MAX, toTimestamp, tripSchema, type Trip } from "../../../src/contracts/index.js";
import { createTrip, updateTrip, upsertMember } from "../../../src/ledger/ops/index.js";
import { checked, describeIssue, fitSummary, formatMoney, pick, sameJson } from "../../../src/ledger/ops/result.js";
import { formatMoney as viewMoney } from "../../../src/ledger/views/index.js";
import { START, T0, context, expectChanged, expectFailure, expectUnchanged, goa, item, logged } from "./support.js";

const base = { name: "Goa trip", destination: "Goa", start: "2026-12-19", end: "2026-12-21" };

describe("trip_upsert: create", () => {
  it("creates a trip with version 1, no history, INR and the members in order", () => {
    const ctx = context();
    const result = createTrip({ ...base, members: ["Asha", "Rohan", "Meera", "Kabir"] }, ctx);
    if (!result.ok) throw new Error("create failed");
    expect(() => tripSchema.parse(result.trip)).not.toThrow();
    expect(result.changed).toBe(true);
    expect(result.entry).toBeNull();
    expect(result.trip).toMatchObject({
      schema_version: 1,
      version: 1,
      currency: "INR",
      history: [],
      items: [],
      created_at: "2026-12-01T08:00:01.000Z",
      updated_at: "2026-12-01T08:00:01.000Z",
    });
    expect(result.trip.id).toMatch(/^trp_[a-z0-9]{12}$/u);
    expect(result.trip.members.map((member) => member.display_name)).toEqual(["Asha", "Rohan", "Meera", "Kabir"]);
    expect(new Set(result.trip.members.map((member) => member.id)).size).toBe(4);
    expect(result.subject_id).toBe(result.trip.id);
    expect(result.summary).toBe("Created trip 'Goa trip' with 4 members.");
    expect(ctx.calls()).toBe(1);
  });

  it("creates a trip with a currency and one member, or none", () => {
    const one = createTrip({ ...base, currency: "USD", members: ["Asha"] }, context());
    expect(one.ok && one.trip.currency).toBe("USD");
    expect(one.ok && one.summary).toBe("Created trip 'Goa trip' with 1 member.");
    const none = createTrip(base, context());
    expect(none.ok && none.summary).toBe("Created trip 'Goa trip' with 0 members.");
  });

  it("fails duplicate names after trim and case folding", () => {
    expectFailure(createTrip({ ...base, members: ["Asha", " asha"] }, context()), "INVALID_INPUT", /unique/u);
  });

  it("fails the NFC and NFD spellings of one name (M1-CEO-10)", () => {
    expectFailure(createTrip({ ...base, members: ["Zoë", "ZOË"] }, context()), "INVALID_INPUT", /unique/u);
  });

  it("returns the trip that passed the final tripSchema check, and that check fails a bad trip", () => {
    const result = createTrip({ ...base, members: ["Asha"] }, context());
    expect(result.ok && tripSchema.safeParse(result.trip).success).toBe(true);
    const failed = checked({ id: "trp_bad" }, new Date(START), () => {
      throw new Error("build must not run for a bad trip");
    });
    expectFailure(failed, "INVALID_INPUT", /^Not valid at trip\./u);
  });

  it("fails end before start", () => {
    expectFailure(createTrip({ ...base, end: "2026-12-18" }, context()), "INVALID_INPUT", /end must be on or after start/u);
  });

  it("fails a currency with 0 or 3 minor-unit digits", () => {
    expectFailure(createTrip({ ...base, currency: "JPY" }, context()), "INVALID_INPUT", /currency/u);
    expectFailure(createTrip({ ...base, currency: "KWD" }, context()), "INVALID_INPUT", /currency/u);
  });

  it("creates a trip with only a name and members (M1-CEO-24)", () => {
    const result = createTrip({ name: "Trip with friends", members: ["Asha", "Rohan"] }, context());
    if (!result.ok) throw new Error("create failed");
    expect(tripSchema.safeParse(result.trip).success).toBe(true);
    expect(result.trip.destination).toBeUndefined();
    expect(result.trip.start).toBeUndefined();
    expect(result.trip.end).toBeUndefined();
    expect(Object.keys(result.trip)).not.toContain("start");
    expect(result.summary).toBe("Created trip 'Trip with friends' with 2 members.");
  });

  it("creates a trip with a destination and no dates, or dates and no destination", () => {
    const place = createTrip({ name: "Goa trip", destination: "Goa" }, context());
    expect(place.ok && [place.trip.destination, place.trip.start]).toEqual(["Goa", undefined]);
    const dates = createTrip({ name: "Goa trip", start: "2026-12-19", end: "2026-12-21" }, context());
    expect(dates.ok && [dates.trip.destination, dates.trip.start, dates.trip.end]).toEqual([undefined, "2026-12-19", "2026-12-21"]);
  });

  it("fails a start without an end, and an end without a start", () => {
    expectFailure(createTrip({ name: "Goa trip", start: "2026-12-19" }, context()), "INVALID_INPUT", /start and end must both be set/u);
    expectFailure(createTrip({ name: "Goa trip", end: "2026-12-21" }, context()), "INVALID_INPUT", /start and end must both be set/u);
  });

  it("fails a missing name", () => {
    expectFailure(createTrip({ destination: "Goa", start: "2026-12-19", end: "2026-12-21" }, context()), "INVALID_INPUT", /name/u);
  });
});

describe("trip_upsert: update", () => {
  it("updates name, destination and dates and adds a history entry", () => {
    const trip = goa();
    const result = updateTrip(trip, { name: "Goa 2026", destination: "North Goa", end: "2026-12-22" }, context());
    const success = expectChanged(result, trip);
    expect(success.trip).toMatchObject({ name: "Goa 2026", destination: "North Goa", end: "2026-12-22" });
    expect(success.entry?.previous).toMatchObject({ name: "Goa trip", destination: "Goa", end: "2026-12-21" });
    expect(success.entry?.tool).toBe("trip_upsert");
    expect(success.summary).toBe("Updated trip 'Goa 2026': destination, end, name.");
    expect(success.subject_id).toBe(trip.id);
  });

  it("adds dates and a destination to a trip that has none (M1-CEO-24)", () => {
    const trip = goa([], { destination: undefined, start: undefined, end: undefined });
    const result = updateTrip(trip, { destination: "Goa", start: "2026-12-19", end: "2026-12-21" }, context());
    const success = expectChanged(result, trip);
    expect(success.trip).toMatchObject({ destination: "Goa", start: "2026-12-19", end: "2026-12-21" });
    expect(success.summary).toBe("Updated trip 'Goa trip': destination, end, start.");
    expect(success.entry?.previous.start).toBeUndefined();
  });

  it("fails a start alone on a trip that has no dates", () => {
    const trip = goa([], { start: undefined, end: undefined });
    expectFailure(updateTrip(trip, { start: "2026-12-19" }, context()), "INVALID_INPUT", /start and end must both be set/u);
  });

  it("fails end before start after the merge", () => {
    expectFailure(updateTrip(goa(), { start: "2026-12-22" }, context()), "INVALID_INPUT", /end must be/u);
  });

  it("changes the currency while no item has a price", () => {
    const trip = goa([item()]);
    const result = updateTrip(trip, { currency: "EUR" }, context());
    expect(expectChanged(result, trip).trip.currency).toBe("EUR");
  });

  it("locks the currency once an item has a price (L1-9)", () => {
    const trip = goa([item({ price: logged(100) })]);
    expectFailure(updateTrip(trip, { currency: "EUR" }, context()), "INVALID_INPUT", /currency cannot change/u);
    expectUnchanged(updateTrip(trip, { currency: "INR" }, context()), trip);
  });

  it("refuses members on update", () => {
    expectFailure(updateTrip(goa(), { members: ["Dev"] }, context()), "INVALID_INPUT", /member_upsert/u);
  });

  it("is a no-op when nothing changes", () => {
    const trip = goa();
    expect(expectUnchanged(updateTrip(trip, {}, context()), trip).summary).toBe("Nothing changed in trip 'Goa trip'.");
    expectUnchanged(updateTrip(trip, { name: "Goa trip" }, context()), trip);
  });

  it("fails a bad command", () => {
    expectFailure(updateTrip(goa(), { start: "2026-02-30" }, context()), "INVALID_INPUT", /start/u);
    expectFailure(updateTrip(goa(), "Goa", context()), "INVALID_INPUT");
  });

  it("leaves version, updated_at and history to the store (M1-CEO-7)", () => {
    const entry = {
      version: 2,
      at: T0,
      tool: "trip_upsert",
      summary: "Old change.",
      previous: { name: "Old", destination: "Goa", start: "2026-12-19", end: "2026-12-21", currency: "INR", members: [], items: [] },
    };
    let trip: Trip = goa([], { version: 2, history: [entry] });
    const ctx = context();
    for (let round = 1; round <= HISTORY_MAX + 5; round += 1) {
      const result = updateTrip(trip, { name: `Goa ${String(round)}` }, ctx);
      const success = expectChanged(result, trip);
      expect(success.entry).toMatchObject({ version: 3, tool: "trip_upsert", at: toTimestamp(new Date(START + round * 1000)) });
      trip = success.trip;
    }
    expect(trip.name).toBe(`Goa ${String(HISTORY_MAX + 5)}`);
    expect(trip.version).toBe(2);
    expect(trip.updated_at).toBe(T0);
    expect(trip.history).toEqual([entry]);
  });

  it("cuts a long summary to 200 code points", () => {
    // "Renamed member '<120>' to '<120>'." is longer than 200 code points.
    const long = `${"é".repeat(60)}😀${"n".repeat(59)}`;
    const trip = goa([], { members: [{ id: "mem_aaaaaaaa", display_name: long }] });
    const result = upsertMember(trip, { member_id: "mem_aaaaaaaa", display_name: `${long.slice(0, -1)}m` }, context());
    const success = expectChanged(result, trip);
    expect(Array.from(success.summary)).toHaveLength(SUMMARY_MAX);
    expect(success.summary.endsWith("…")).toBe(true);
    expect(success.entry?.summary).toBe(success.summary);
  });
});

describe("result helpers", () => {
  it("formats minor units with the views formatter (M1-CEO-21)", () => {
    expect(formatMoney).toBe(viewMoney);
    expect(formatMoney(1, "INR")).toBe("₹0.01");
    expect(formatMoney(420000, "INR")).toBe("₹4,200");
    expect(formatMoney(420050, "INR")).toBe("₹4,200.50");
    expect(formatMoney(12_345_678, "INR")).toBe("₹1,23,456.78");
  });

  it("keeps a short summary as it is", () => {
    expect(fitSummary("Short.")).toBe("Short.");
  });

  it("describes an error with no issues", () => {
    expect(describeIssue(new z.ZodError([]))).toBe("The input is not valid.");
  });

  it("picks only checked indexes", () => {
    expect(pick([1, 2], 1)).toBe(2);
    expect(() => pick([1], 1)).toThrow(RangeError);
  });

  it("compares JSON whatever the key order", () => {
    expect(sameJson({ a: 1, b: [{ c: 1, d: 2 }] }, { b: [{ d: 2, c: 1 }], a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
  });

  it("fails a commit whose trip would break the contract", async () => {
    const { commit } = await import("../../../src/ledger/ops/result.js");
    const trip = goa();
    const broken = { ...trip, end: "2026-12-01" };
    const result = commit(trip, broken, "trip_upsert", "x", new Date(0), trip.id);
    expectFailure(result, "INVALID_INPUT", /trip\.end/u);
  });
});
