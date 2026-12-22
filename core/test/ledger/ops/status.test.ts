import { describe, expect, it } from "vitest";
import { setItemStatus } from "../../../src/ledger/ops/index.js";
import {
  ALL,
  ASHA,
  KABIR,
  MEERA,
  ROHAN,
  context,
  expectChanged,
  expectFailure,
  expectUnchanged,
  goa,
  item,
  itemOf,
  logged,
} from "./support.js";

const ID = "itm_flights00001";
const idea = () => goa([item()]);

describe("item_status: forward moves and required fields", () => {
  it("moves idea to paid in one call, logs the price and adds the default equal split", () => {
    const trip = idea();
    const ctx = context();
    const result = setItemStatus(trip, { item_id: ID, status: "paid", amount: { amount_minor: 960000 }, payer_id: ASHA }, ctx);
    const success = expectChanged(result, trip);
    const paid = itemOf(result, ID);
    expect(paid.status).toBe("paid");
    expect(paid.price).toEqual({
      amount_minor: 960000,
      currency: "INR",
      source: "logged",
      logged_at: "2026-12-01T08:00:01.000Z",
    });
    expect(paid.payer_id).toBe(ASHA);
    expect(paid.split).toEqual({ mode: "equal", members: ALL });
    expect(paid.updated_at).toBe("2026-12-01T08:00:01.000Z");
    expect(ctx.calls()).toBe(1);
    expect(success.summary).toBe("Marked 'Flights' paid: ₹9,600, Asha paid, split 4 ways.");
    expect(success.subject_id).toBe(ID);
  });

  it("fails paid without a payer and names payer_id", () => {
    const trip = idea();
    expectFailure(setItemStatus(trip, { item_id: ID, status: "paid", amount: { amount_minor: 100 } }, context()), "INVALID_INPUT", /needs payer_id/u);
  });

  it("fails paid without a price and names price", () => {
    const trip = idea();
    expectFailure(setItemStatus(trip, { item_id: ID, status: "paid", payer_id: ASHA }, context()), "INVALID_INPUT", /needs price/u);
  });

  it("fails an unknown payer", () => {
    const trip = idea();
    const result = setItemStatus(trip, { item_id: ID, status: "paid", amount: { amount_minor: 100 }, payer_id: "mem_zzzzzzzz" }, context());
    expectFailure(result, "INVALID_INPUT", /payer_id is not a member/u);
  });

  it("fails a split with an unknown member", () => {
    const trip = idea();
    const result = setItemStatus(
      trip,
      { item_id: ID, status: "booked", split: { mode: "equal", members: [ASHA, "mem_zzzzzzzz"] } },
      context(),
    );
    expectFailure(result, "INVALID_INPUT", /split\.members/u);
  });

  it("puts split members and shares in member order", () => {
    const trip = idea();
    const result = setItemStatus(
      trip,
      {
        item_id: ID,
        status: "paid",
        amount: { amount_minor: 400000 },
        payer_id: KABIR,
        split: { mode: "shares", members: [KABIR, ASHA, MEERA], shares: [3, 2, 1] },
      },
      context(),
    );
    expectChanged(result, trip);
    expect(itemOf(result, ID).split).toEqual({ mode: "shares", members: [ASHA, MEERA, KABIR], shares: [2, 1, 3] });
  });

  it("keeps a given equal split, in member order, and the payer need not be in it", () => {
    const trip = idea();
    const result = setItemStatus(
      trip,
      { item_id: ID, status: "paid", amount: { amount_minor: 300 }, payer_id: ASHA, split: { mode: "equal", members: [MEERA] } },
      context(),
    );
    expect(itemOf(result, ID).split).toEqual({ mode: "equal", members: [MEERA] });
    expect(result.ok && result.summary).toBe("Marked 'Flights' paid: ₹3, Asha paid, split 1 way.");
  });

  it("stores an amount in another currency as given", () => {
    const trip = idea();
    const result = setItemStatus(trip, { item_id: ID, status: "booked", amount: { amount_minor: 5000, currency: "USD" } }, context());
    expect(itemOf(result, ID).price?.currency).toBe("USD");
    expect(itemOf(result, ID).split).toEqual({ mode: "equal", members: ALL });
  });

  it("books with no price, payer or split and says so plainly", () => {
    const trip = idea();
    const result = setItemStatus(trip, { item_id: ID, status: "booked" }, context());
    expectChanged(result, trip);
    expect(result.ok && result.summary).toBe("Marked 'Flights' booked.");
    expect(itemOf(result, ID).split).toBeUndefined();
  });

  it("fails an unknown item with NOT_FOUND", () => {
    const trip = idea();
    expectFailure(setItemStatus(trip, { item_id: "itm_zzzzzzzzzzzz", status: "paid" }, context()), "NOT_FOUND", /itm_zzzzzzzzzzzz/u);
  });

  it("fails a command that breaks its schema", () => {
    const trip = idea();
    expectFailure(setItemStatus(trip, { item_id: ID, status: "done" }, context()), "INVALID_INPUT", /status/u);
    expectFailure(setItemStatus(trip, { item_id: ID, status: "paid", amount: { amount_minor: 0 } }, context()), "INVALID_INPUT");
    expectFailure(setItemStatus(trip, { item_id: ID, status: "paid", extra: 1 }, context()), "INVALID_INPUT");
    expectFailure(setItemStatus(trip, null, context()), "INVALID_INPUT");
  });
});

describe("item_status: same status (L1-3)", () => {
  it("returns the trip unchanged even with an amount, payer, split or refund", () => {
    const trip = goa([item({ status: "paid", price: logged(400000), payer_id: ASHA, split: { mode: "equal", members: ALL } })]);
    const result = setItemStatus(
      trip,
      { item_id: ID, status: "paid", amount: { amount_minor: 1 }, payer_id: ROHAN, split: { mode: "equal", members: [ROHAN] } },
      context(),
    );
    const success = expectUnchanged(result, trip);
    expect(success.summary).toBe(
      "Nothing changed: 'Flights' is already paid. Use item_upsert to change the amount, payer or split.",
    );
  });

  it("treats a second cancel as a no-op", () => {
    const trip = goa([item({ status: "cancelled", cancelled_from: "paid", price: logged(100), payer_id: ASHA, split: { mode: "equal", members: ALL } })]);
    expectUnchanged(setItemStatus(trip, { item_id: ID, status: "cancelled", refunded_amount: 50 }, context()), trip);
  });
});

describe("item_status: cancel and refund (L1-7, C12)", () => {
  const paidBoat = () =>
    goa([
      item({
        id: "itm_boattour0001",
        type: "activity",
        title: "Boat tour",
        status: "paid",
        price: logged(200000),
        payer_id: MEERA,
        split: { mode: "equal", members: ALL },
      }),
    ]);

  it("cancels a paid item with a partial refund (ADR-002 §10 extension)", () => {
    const trip = paidBoat();
    const result = setItemStatus(trip, { item_id: "itm_boattour0001", status: "cancelled", refunded_amount: 120000 }, context());
    const success = expectChanged(result, trip);
    const boat = itemOf(result, "itm_boattour0001");
    expect(boat).toMatchObject({ status: "cancelled", cancelled_from: "paid", refunded_amount: 120000, payer_id: MEERA });
    expect(boat.price?.amount_minor).toBe(200000);
    expect(success.summary).toBe("Cancelled 'Boat tour'. ₹1,200 refunded. ₹800 still counts in balances.");
  });

  it("cancels a paid item with no refund: the full amount still counts", () => {
    const trip = paidBoat();
    const result = setItemStatus(trip, { item_id: "itm_boattour0001", status: "cancelled" }, context());
    expect(itemOf(result, "itm_boattour0001").refunded_amount).toBeUndefined();
    expect(result.ok && result.summary).toBe("Cancelled 'Boat tour'. ₹2,000 still counts in balances.");
  });

  it("accepts a full refund and a refund of 0", () => {
    const full = setItemStatus(paidBoat(), { item_id: "itm_boattour0001", status: "cancelled", refunded_amount: 200000 }, context());
    expect(full.ok && full.summary).toMatch(/₹0 still counts/u);
    const zero = setItemStatus(paidBoat(), { item_id: "itm_boattour0001", status: "cancelled", refunded_amount: 0 }, context());
    expect(itemOf(zero, "itm_boattour0001").refunded_amount).toBe(0);
  });

  it("fails a refund above the price, and changes nothing", () => {
    const trip = paidBoat();
    const result = setItemStatus(trip, { item_id: "itm_boattour0001", status: "cancelled", refunded_amount: 200001 }, context());
    expectFailure(result, "INVALID_INPUT", /item\.refunded_amount: refunded_amount must be at most the price amount/u);
  });

  it("checks the refund against an amount given in the same call", () => {
    const result = setItemStatus(idea(), { item_id: ID, status: "cancelled", amount: { amount_minor: 500 }, refunded_amount: 600 }, context());
    expectFailure(result, "INVALID_INPUT", /at most the price amount/u);
    const fine = setItemStatus(idea(), { item_id: ID, status: "cancelled", amount: { amount_minor: 500 }, refunded_amount: 500 }, context());
    expect(itemOf(fine, ID)).toMatchObject({ cancelled_from: "idea", refunded_amount: 500 });
  });

  it("fails a refund on an item with no price", () => {
    const result = setItemStatus(idea(), { item_id: ID, status: "cancelled", refunded_amount: 0 }, context());
    expectFailure(result, "INVALID_INPUT", /only on a cancelled item with a price/u);
  });

  it("fails a refund on a move that is not a cancel", () => {
    const result = setItemStatus(paidBoat(), { item_id: "itm_boattour0001", status: "paid", refunded_amount: 1 }, context());
    // Same status wins: the call is a no-op before the refund rule.
    expect(result.ok).toBe(true);
    const booked = goa([item({ status: "booked", price: logged(100) })]);
    expectFailure(setItemStatus(booked, { item_id: ID, status: "paid", payer_id: ASHA, refunded_amount: 1 }, context()), "INVALID_INPUT", /only when status is cancelled/u);
    expectFailure(setItemStatus(booked, { item_id: ID, status: "pending", refunded_amount: 1 }, context()), "INVALID_INPUT");
  });

  it("says a cancelled pending item does not count (C12)", () => {
    const trip = goa([item({ status: "pending", price: logged(100), payer_id: ASHA, split: { mode: "equal", members: ALL } })]);
    const result = setItemStatus(trip, { item_id: ID, status: "cancelled", refunded_amount: 40 }, context());
    expect(result.ok && result.summary).toBe("Cancelled 'Flights'. ₹0.40 refunded. It does not count in balances.");
  });

  it("says a cancelled item without a payer or in another currency does not count", () => {
    const noPayer = goa([item({ status: "booked", price: logged(100) })]);
    const a = setItemStatus(noPayer, { item_id: ID, status: "cancelled" }, context());
    expect(a.ok && a.summary).toBe("Cancelled 'Flights'. It does not count in balances.");
    const usd = goa([item({ status: "paid", price: logged(100, "USD"), payer_id: ASHA, split: { mode: "equal", members: ALL } })]);
    const b = setItemStatus(usd, { item_id: ID, status: "cancelled" }, context());
    expect(b.ok && b.summary).toBe("Cancelled 'Flights'. It does not count in balances.");
    const unpriced = goa([item({ status: "booked" })]);
    const c = setItemStatus(unpriced, { item_id: ID, status: "cancelled" }, context());
    expect(c.ok && c.summary).toBe("Cancelled 'Flights'. It does not count in balances.");
  });
});

describe("item_status: other items", () => {
  it("changes only the named item and keeps item order", () => {
    const other = item({ id: "itm_other0000001", title: "Other" });
    const trip = goa([other, item()]);
    const result = setItemStatus(trip, { item_id: ID, status: "shortlisted" }, context());
    const success = expectChanged(result, trip);
    expect(success.trip.items[0]).toEqual(trip.items[0]);
    expect(success.trip.items.map((entry) => entry.status)).toEqual(["idea", "shortlisted"]);
  });
});

describe("item_status: reopen", () => {
  it("reopens a cancelled item and drops cancelled_from and refunded_amount", () => {
    const trip = goa([
      item({ status: "cancelled", cancelled_from: "paid", refunded_amount: 10, price: logged(100), payer_id: ASHA, split: { mode: "equal", members: ALL } }),
    ]);
    const result = setItemStatus(trip, { item_id: ID, status: "pending" }, context());
    const success = expectChanged(result, trip);
    const reopened = itemOf(result, ID);
    expect(reopened.status).toBe("pending");
    expect(reopened).not.toHaveProperty("cancelled_from");
    expect(reopened).not.toHaveProperty("refunded_amount");
    expect(reopened.price?.amount_minor).toBe(100);
    expect(reopened.payer_id).toBe(ASHA);
    expect(success.summary).toBe("Reopened 'Flights' as pending. It does not count in balances.");
  });

  it("fixes a mistaken paid with paid -> cancelled -> pending", () => {
    const trip = goa([item({ status: "paid", price: logged(100), payer_id: ASHA, split: { mode: "equal", members: ALL } })]);
    const ctx = context();
    const cancelled = setItemStatus(trip, { item_id: ID, status: "cancelled" }, ctx);
    if (!cancelled.ok) throw new Error("cancel failed");
    const reopened = setItemStatus(cancelled.trip, { item_id: ID, status: "pending" }, ctx);
    expect(itemOf(reopened, ID).status).toBe("pending");
    expect(reopened.ok && reopened.entry?.previous.items[0]?.status).toBe("cancelled");
  });
});
