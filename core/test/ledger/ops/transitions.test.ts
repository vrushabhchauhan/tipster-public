import { describe, expect, it } from "vitest";
import { STATUSES, type Status } from "../../../src/contracts/index.js";
import { REQUIRED_FIELDS, TRANSITIONS, setItemStatus, transitionKind } from "../../../src/ledger/ops/index.js";
import { ALL, ASHA, context, expectChanged, expectFailure, expectUnchanged, goa, item, logged } from "./support.js";

// ADR-002 §3, copied cell by cell. "=" no-op, "ok" allowed, "reopen" allowed backward move,
// "x" ILLEGAL_TRANSITION.
const ADR_TABLE = `
            idea  shortlisted  pending  booked  paid  cancelled
idea        =     ok           ok       ok      ok    ok
shortlisted x     =            ok       ok      ok    ok
pending     x     x            =        ok      ok    ok
booked      x     x            reopen   =       ok    ok
paid        x     x            x        x       =     ok
cancelled   x     x            reopen   x       x     =
`;

function parseTable(text: string): Map<string, string> {
  const rows = text.trim().split("\n").map((line) => line.trim().split(/\s+/u));
  const [header = [], ...body] = rows;
  const cells = new Map<string, string>();
  for (const [from = "", ...marks] of body) {
    marks.forEach((mark, index) => cells.set(`${from}>${header[index] ?? ""}`, mark));
  }
  return cells;
}

const CELLS = parseTable(ADR_TABLE);
const PAIRS = STATUSES.flatMap((from) => STATUSES.map((to) => ({ from, to, mark: CELLS.get(`${from}>${to}`) })));

/** An item in `from` with a price, a payer and a split, so every status's required fields hold. */
function tripWith(from: Status) {
  const cancelled = from === "cancelled" ? { cancelled_from: "booked", refunded_amount: 1000 } : {};
  return goa([
    item({
      status: from,
      price: logged(400000),
      payer_id: ASHA,
      split: { mode: "equal", members: ALL },
      ...cancelled,
    }),
  ]);
}

describe("transition table (ADR-002 §3)", () => {
  it("has 36 cells copied from the ADR", () => {
    expect(PAIRS).toHaveLength(36);
    expect(PAIRS.every((pair) => pair.mark !== undefined)).toBe(true);
  });

  it.each(PAIRS)("$from -> $to is $mark in the data table", ({ from, to, mark }) => {
    const expected = {
      "=": "noop",
      x: "illegal",
      reopen: "reopen",
      ok: to === "cancelled" ? "cancel" : "forward",
    }[mark ?? ""];
    expect(TRANSITIONS[from][to]).toBe(expected);
    expect(transitionKind(from, to)).toBe(expected);
  });

  it.each(PAIRS)("item_status $from -> $to ($mark)", ({ from, to, mark }) => {
    const trip = tripWith(from);
    const result = setItemStatus(trip, { item_id: "itm_flights00001", status: to }, context());
    if (mark === "=") {
      expectUnchanged(result, trip);
      return;
    }
    if (mark === "x") {
      const failed = expectFailure(result, "ILLEGAL_TRANSITION");
      expect(failed.errors[0]?.message).toBe(`An item cannot move from ${from} to ${to}.`);
      return;
    }
    const success = expectChanged(result, trip);
    const moved = success.trip.items[0];
    expect(moved?.status).toBe(to);
    expect(moved?.price).toEqual(trip.items[0]?.price);
    expect(moved?.payer_id).toBe(ASHA);
    expect(moved?.split).toEqual(trip.items[0]?.split);
    if (to === "cancelled") {
      expect(moved?.cancelled_from).toBe(from);
      expect(moved?.refunded_amount).toBeUndefined();
    } else {
      expect(moved?.cancelled_from).toBeUndefined();
      expect(moved?.refunded_amount).toBeUndefined();
    }
    expect(success.entry?.tool).toBe("item_status");
  });

  it("requires a price and a payer only for paid", () => {
    expect(REQUIRED_FIELDS).toEqual({
      idea: [],
      shortlisted: [],
      pending: [],
      booked: [],
      paid: ["price", "payer_id"],
      cancelled: [],
    });
  });
});
