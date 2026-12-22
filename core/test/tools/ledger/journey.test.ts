// J2 to J4 end to end through the MCP tools (ADR-002 §10): create the Goa trip with 4 members,
// add the flights and the hostel, mark them paid, then read the balances and settle-up views.
import { describe, expect, it } from "vitest";
import { w } from "../../support/untrusted.js";
import { createGoa, expectOk, session } from "./support.js";

describe("J2 to J4 through the tools", () => {
  it("gives the exact J4 balances and 3 payments", async () => {
    const s = await session();
    const { tripId, members } = await createGoa(s);
    const [asha, rohan, meera, kabir] = members;

    // J2: "Asha paid ₹9,600 for flights for all 4."
    const flights = expectOk(
      await s.call("item_upsert", { trip_id: tripId, item: { type: "travel", travel_mode: "flight", title: "Flights" } }),
    );
    const flightsId = flights.subject_id as string;
    const paidFlights = expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: flightsId,
        status: "paid",
        amount: { amount_minor: 960000 },
        payer_id: asha,
      }),
    );
    expect(paidFlights.changed).toBe(true);

    // J2: "Paid ₹4,200 for the Anjuna hostel, Rohan paid."
    const hostel = expectOk(await s.call("item_upsert", { trip_id: tripId, item: { type: "stay", title: "Anjuna hostel" } }));
    const paidHostel = expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: hostel.subject_id,
        status: "paid",
        amount: { amount_minor: 420000 },
        payer_id: rohan,
      }),
    );
    // M1-CEO-21: the summary uses the views' money text (₹4,200), as in ADR-002 §7.
    expect((paidHostel.change as { summary: string }).summary).toBe(
      "Marked 'Anjuna hostel' paid: ₹4,200, Rohan paid, split 4 ways.",
    );

    // J3: both items are done.
    const checklist = expectOk(await s.call("trip_view", { trip_id: tripId, view: "checklist" }));
    const groups = checklist.groups as Record<string, { title: string }[]>;
    expect(groups.done?.map((item) => item.title)).toEqual([w("Flights"), w("Anjuna hostel")]);

    // J4: balances.
    const balances = expectOk(await s.call("trip_view", { trip_id: tripId, view: "balances" }));
    const rows = (balances.members as { member_id: string; paid: number; owed: number; balance: number }[]).map((row) => [
      row.member_id,
      row.paid,
      row.owed,
      row.balance,
    ]);
    expect(rows).toEqual([
      [asha, 960000, 345000, 615000],
      [rohan, 420000, 345000, 75000],
      [meera, 0, 345000, -345000],
      [kabir, 0, 345000, -345000],
    ]);

    // J4: settle-up, 3 payments in the ADR order.
    const settle = expectOk(await s.call("trip_view", { trip_id: tripId, view: "settle_up" }));
    const payments = (
      settle.payments as { from: { member_id: string }; to: { member_id: string }; amount: { amount_minor: number } }[]
    ).map((payment) => [payment.from.member_id, payment.to.member_id, payment.amount.amount_minor]);
    expect(payments).toEqual([
      [meera, asha, 345000],
      [kabir, asha, 270000],
      [kabir, rohan, 75000],
    ]);

    const text = expectOk(await s.call("trip_view", { trip_id: tripId, view: "settle_up", format: "markdown" }));
    expect(text.text).toContain("₹3,450");
    expect(text.text).toContain("₹2,700");
    expect(text.text).toContain("₹750");
  });
});
