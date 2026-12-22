// M1-CEO-20: item_status and item_upsert take the user's amount text (`amount_text`) and convert
// it with the core parseAmount, in the trip currency. Exactly one of amount_minor and
// amount_text. A text that does not parse is INVALID_INPUT with a fixed message.
import { describe, expect, it } from "vitest";
import {
  AMOUNT_ONE_OF,
  AMOUNT_TEXT_CURRENCY,
  AMOUNT_TEXT_INVALID,
  REFUND_ONE_OF,
  REFUND_TEXT_CURRENCY,
} from "../../../src/tools/ledger/handlers.js";
import { createGoa, expectFailure, expectOk, session, type Session } from "./support.js";

interface Price {
  amount_minor: number;
  currency: string;
  source: string;
}

async function addItem(s: Session, tripId: string, title = "Anjuna hostel"): Promise<string> {
  const item = expectOk(await s.call("item_upsert", { trip_id: tripId, item: { type: "stay", title } }));
  return item.subject_id as string;
}

async function priceOf(s: Session, tripId: string, itemId: string): Promise<Price | undefined> {
  const got = expectOk(await s.call("trip_get", { trip_id: tripId }));
  const trip = got.trip as { items: { id: string; price?: Price }[] };
  return trip.items.find((item) => item.id === itemId)?.price;
}

describe("item_status amount_text (M1-CEO-20)", () => {
  it.each([
    ["4.2k", 420000],
    ["Rs 950", 95000],
    ["₹4,200", 420000],
    ["₹1,23,456.78", 12345678],
    ["300 rupees", 30000],
    ["9600 rupaye", 960000],
    ["1.5 lakh", 15000000],
  ])("converts %j to %d paise in the trip currency", async (text, amount) => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const itemId = await addItem(s, tripId);
    const data = expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: itemId,
        status: "paid",
        amount: { amount_text: text },
        payer_id: members[1],
      }),
    );
    expect(data.changed).toBe(true);
    expect(await priceOf(s, tripId, itemId)).toMatchObject({ amount_minor: amount, currency: "INR", source: "logged" });
  });

  it("writes the summary with the views money text", async () => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const itemId = await addItem(s, tripId);
    const data = expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: itemId,
        status: "paid",
        amount: { amount_text: "Rs 4,200" },
        payer_id: members[1],
      }),
    );
    expect((data.change as { summary: string }).summary).toBe("Marked 'Anjuna hostel' paid: ₹4,200, Rohan paid, split 4 ways.");
  });

  it("keeps a currency that the text names, and takes currency as the default", async () => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const named = await addItem(s, tripId, "Flights");
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: named,
        status: "paid",
        amount: { amount_text: "USD 12.50" },
        payer_id: members[0],
      }),
    );
    expect(await priceOf(s, tripId, named)).toMatchObject({ amount_minor: 1250, currency: "USD" });
    const given = await addItem(s, tripId, "Boat tour");
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: given,
        status: "booked",
        amount: { amount_text: "12.50", currency: "EUR" },
      }),
    );
    expect(await priceOf(s, tripId, given)).toMatchObject({ amount_minor: 1250, currency: "EUR" });
    const same = await addItem(s, tripId, "Scooter");
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: same,
        status: "booked",
        amount: { amount_text: "EUR 3", currency: "EUR" },
      }),
    );
    expect(await priceOf(s, tripId, same)).toMatchObject({ amount_minor: 300, currency: "EUR" });
  });

  it("still takes amount_minor, with or without currency", async () => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const plain = await addItem(s, tripId, "Flights");
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: plain,
        status: "paid",
        amount: { amount_minor: 960000 },
        payer_id: members[0],
      }),
    );
    expect(await priceOf(s, tripId, plain)).toMatchObject({ amount_minor: 960000, currency: "INR" });
    const usd = await addItem(s, tripId, "Visa fee");
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: usd,
        status: "booked",
        amount: { amount_minor: 2500, currency: "USD" },
      }),
    );
    expect(await priceOf(s, tripId, usd)).toMatchObject({ amount_minor: 2500, currency: "USD" });
  });

  it.each([
    ["both", { amount_minor: 420000, amount_text: "4.2k" }],
    ["neither", {}],
    ["only a currency", { currency: "INR" }],
  ])("needs exactly one of amount_minor and amount_text (%s)", async (_name, amount) => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const itemId = await addItem(s, tripId);
    const message = expectFailure(
      await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "paid", amount, payer_id: members[1] }),
      "INVALID_INPUT",
    );
    expect(message).toBe(`Not valid at amount: ${AMOUNT_ONE_OF}`);
  });

  it.each(["around 4-5k", "4,200.505", "42,00", "₹300 USD", "four thousand", "0", "CANARY-7f3a 4200"])(
    "rejects %j with a fixed message that never echoes the text",
    async (text) => {
      const s = await session();
      const { tripId, members } = await createGoa(s);
      const itemId = await addItem(s, tripId);
      const message = expectFailure(
        await s.call("item_status", {
          trip_id: tripId,
          item_id: itemId,
          status: "paid",
          amount: { amount_text: text },
          payer_id: members[1],
        }),
        "INVALID_INPUT",
      );
      expect(message).toBe(`Not valid at amount.amount_text: ${AMOUNT_TEXT_INVALID}`);
      expect(s.output()).not.toContain("CANARY");
      expect(await priceOf(s, tripId, itemId)).toBeUndefined();
    },
  );

  it("rejects a text that names another currency than currency", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    const itemId = await addItem(s, tripId);
    const message = expectFailure(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: itemId,
        status: "booked",
        amount: { amount_text: "₹4,200", currency: "USD" },
      }),
      "INVALID_INPUT",
    );
    expect(message).toBe(`Not valid at amount.amount_text: ${AMOUNT_TEXT_CURRENCY}`);
  });

  it("checks the text shape in the schema: empty and over 64 characters", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    const itemId = await addItem(s, tripId);
    for (const text of ["", "1".repeat(65)]) {
      const message = expectFailure(
        await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "booked", amount: { amount_text: text } }),
        "INVALID_INPUT",
      );
      expect(message).toMatch(/^Not valid at amount\.amount_text: failed the too_(?:small|big) check\.$/u);
    }
  });

  it("a status move with no amount is unchanged", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    const itemId = await addItem(s, tripId);
    expectOk(await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "booked" }));
    expect(await priceOf(s, tripId, itemId)).toBeUndefined();
  });
});

describe("item_upsert price.amount_text (M1-CEO-20)", () => {
  it("converts a logged price text on create and on edit", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    const created = expectOk(
      await s.call("item_upsert", {
        trip_id: tripId,
        item: { type: "activity", title: "Boat tour", price: { source: "logged", amount_text: "2k" } },
      }),
    );
    const itemId = created.subject_id as string;
    expect(await priceOf(s, tripId, itemId)).toMatchObject({ amount_minor: 200000, currency: "INR", source: "logged" });
    expectOk(
      await s.call("item_upsert", {
        trip_id: tripId,
        item: { id: itemId, price: { source: "logged", amount_text: "Rs 2,500" } },
      }),
    );
    expect(await priceOf(s, tripId, itemId)).toMatchObject({ amount_minor: 250000, currency: "INR" });
  });

  it("still takes a logged amount_minor, a fetched price and a null price", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    const created = expectOk(
      await s.call("item_upsert", {
        trip_id: tripId,
        item: { type: "stay", title: "Hostel", price: { source: "logged", amount_minor: 420000 } },
      }),
    );
    const itemId = created.subject_id as string;
    expect(await priceOf(s, tripId, itemId)).toMatchObject({ amount_minor: 420000 });
    expectOk(
      await s.call("item_upsert", {
        trip_id: tripId,
        item: {
          id: itemId,
          price: { source: "fetched", amount_minor: 390000, provider: "Booking.com", fetched_at: "2026-12-01T08:35:00.000Z" },
        },
      }),
    );
    expect(await priceOf(s, tripId, itemId)).toMatchObject({ amount_minor: 390000, source: "fetched" });
    expectOk(await s.call("item_upsert", { trip_id: tripId, item: { id: itemId, price: null } }));
    expect(await priceOf(s, tripId, itemId)).toBeUndefined();
  });

  it("rejects a fetched price with amount_text, both amounts, and a bad text", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    expectFailure(
      await s.call("item_upsert", {
        trip_id: tripId,
        item: {
          type: "stay",
          title: "Hostel",
          price: { source: "fetched", amount_text: "4.2k", fetched_at: "2026-12-01T08:35:00.000Z" },
        },
      }),
      "INVALID_INPUT",
    );
    const both = expectFailure(
      await s.call("item_upsert", {
        trip_id: tripId,
        item: { type: "stay", title: "Hostel", price: { source: "logged", amount_minor: 1, amount_text: "4.2k" } },
      }),
      "INVALID_INPUT",
    );
    expect(both).toBe(`Not valid at item.price: ${AMOUNT_ONE_OF}`);
    const bad = expectFailure(
      await s.call("item_upsert", {
        trip_id: tripId,
        item: { type: "stay", title: "Hostel", price: { source: "logged", amount_text: "about 4k" } },
      }),
      "INVALID_INPUT",
    );
    expect(bad).toBe(`Not valid at item.price.amount_text: ${AMOUNT_TEXT_INVALID}`);
  });
});

describe("item_status refunded_amount_text (M1-CEO-20)", () => {
  async function paidItem(s: Session, tripId: string, payer: string, amount: Record<string, unknown>): Promise<string> {
    const itemId = await addItem(s, tripId, "Boat tour");
    expectOk(await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "paid", amount, payer_id: payer }));
    return itemId;
  }

  async function refundOf(s: Session, tripId: string, itemId: string): Promise<number | undefined> {
    const got = expectOk(await s.call("trip_get", { trip_id: tripId }));
    const trip = got.trip as { items: { id: string; refunded_amount?: number }[] };
    return trip.items.find((item) => item.id === itemId)?.refunded_amount;
  }

  it("converts the refund text in the price currency", async () => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const itemId = await paidItem(s, tripId, members[2] ?? "", { amount_text: "₹2,000" });
    const data = expectOk(
      await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "cancelled", refunded_amount_text: "1.2k" }),
    );
    expect((data.change as { summary: string }).summary).toBe(
      "Cancelled 'Boat tour'. ₹1,200 refunded. ₹800 still counts in balances.",
    );
    expect(await refundOf(s, tripId, itemId)).toBe(120000);
  });

  it("uses the currency of the call's own amount, else of the price", async () => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const usd = await paidItem(s, tripId, members[0] ?? "", { amount_minor: 5000, currency: "USD" });
    expectOk(await s.call("item_status", { trip_id: tripId, item_id: usd, status: "cancelled", refunded_amount_text: "20" }));
    expect(await refundOf(s, tripId, usd)).toBe(2000);
    const fresh = await addItem(s, tripId, "Ferry");
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: fresh,
        status: "cancelled",
        amount: { amount_text: "EUR 30", currency: "EUR" },
        refunded_amount_text: "10",
      }),
    );
    expect(await refundOf(s, tripId, fresh)).toBe(1000);
    const inr = await addItem(s, tripId, "Kayak");
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: inr,
        status: "cancelled",
        amount: { amount_minor: 50000 },
        refunded_amount_text: "Rs 100",
      }),
    );
    expect(await refundOf(s, tripId, inr)).toBe(10000);
  });

  it("rejects both refund fields, a bad text and another currency", async () => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const itemId = await paidItem(s, tripId, members[2] ?? "", { amount_minor: 200000 });
    const both = expectFailure(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: itemId,
        status: "cancelled",
        refunded_amount: 1,
        refunded_amount_text: "1k",
      }),
      "INVALID_INPUT",
    );
    expect(both).toBe(`Not valid at refunded_amount_text: ${REFUND_ONE_OF}`);
    const bad = expectFailure(
      await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "cancelled", refunded_amount_text: "half" }),
      "INVALID_INPUT",
    );
    expect(bad).toBe(`Not valid at refunded_amount_text: ${AMOUNT_TEXT_INVALID}`);
    const other = expectFailure(
      await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "cancelled", refunded_amount_text: "USD 5" }),
      "INVALID_INPUT",
    );
    expect(other).toBe(`Not valid at refunded_amount_text: ${REFUND_TEXT_CURRENCY}`);
    expect(await refundOf(s, tripId, itemId)).toBeUndefined();
  });

  it("leaves the item checks to the operation: no price, and a missing item", async () => {
    const s = await session();
    const { tripId } = await createGoa(s);
    const itemId = await addItem(s, tripId);
    expectFailure(
      await s.call("item_status", { trip_id: tripId, item_id: itemId, status: "cancelled", refunded_amount_text: "100" }),
      "INVALID_INPUT",
    );
    expectFailure(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: "itm_zzzzzzzzzzzz",
        status: "cancelled",
        refunded_amount_text: "100",
      }),
      "NOT_FOUND",
    );
  });
});

describe("tools/list (M1-CEO-20)", () => {
  it("advertises amount_text on item_status and item_upsert", async () => {
    const s = await session();
    const response = await s.client.request("tools/list", {});
    const tools = (response.result as { tools: { name: string; description: string; inputSchema: unknown }[] }).tools;
    for (const name of ["item_status", "item_upsert"]) {
      const tool = tools.find((entry) => entry.name === name);
      expect(tool?.description).toContain("exactly one of amount_text");
      expect(JSON.stringify(tool?.inputSchema)).toContain('"amount_text"');
    }
  });
});
