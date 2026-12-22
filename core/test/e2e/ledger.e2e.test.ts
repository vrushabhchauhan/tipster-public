// TIP-110: ledger end-to-end scenarios on the BUILT bundle, plugin/dist/tipster-core.mjs
// (test/global-setup.ts builds it first). Each scenario spawns `node <bundle>` with stdio
// pipes, the way Claude Code starts the server, with no provider key, a temp
// TIPSTER_DATA_DIR, the socket guard preload (no DNS, no raw sockets) and the network audit
// preload. Every bundle.close() asserts zero network attempts (TIP-111 point 2). The harness
// is in ./support.ts.
//
// Data: only the synthetic fixture core/fixtures/ledger/goa-4-friends.json (copied into the
// temp data folder as a trip file) and data that the scenarios create through the tools.
//
// Journeys (docs/journeys.md): J2 (trip, two paid items), J3 (checklist), J4 (balances
// and settle-up). Fault cases: the TIP-110 ticket.
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { w } from "../support/untrusted.js";
import {
  ASHA,
  GOA,
  KABIR,
  MEERA,
  MINUS,
  ROHAN,
  balanceRows,
  expectEveryItemHasStatus,
  expectFailure,
  getTrip,
  j4Payments,
  j4Rows,
  paymentRows,
  seedFixture,
  snapshotDir,
  startBundle,
  tempRoot,
  titles,
  tripFiles,
  type ItemView,
  type MemberRow,
  type Payment,
  type TripData,
} from "./support.js";

describe("E2E: J2, J3 and J4 through the built bundle with no keys", () => {
  it("reports no provider key, then builds the J2 trip through the tools and gives the exact J3 and J4 results", async () => {
    const root = tempRoot();
    const dataDir = path.join(root, "data");
    const bundle = await startBundle(dataDir);

    const health = await bundle.callRaw("health", {});
    expect(health).toMatchObject({
      ok: true,
      data: { keys_present: { firecrawl: false, google_places: false, serpapi: false }, data_dir_set: true },
    });

    // J2: "Goa trip 19–21 Dec with Asha, Rohan, Meera and Kabir."
    const created = await bundle.ok("trip_upsert", {
      name: "Goa trip",
      destination: "Goa",
      start: "2026-12-19",
      end: "2026-12-21",
      members: ["Asha", "Rohan", "Meera", "Kabir"],
    });
    const tripId = created.subject_id as string;
    const members = (await getTrip(bundle, tripId)).members;
    expect(members.map((member) => member.display_name)).toEqual(["Asha", "Rohan", "Meera", "Kabir"]);
    const [asha, rohan, meera, kabir] = members.map((member) => member.id) as [string, string, string, string];

    const add = async (item: Record<string, unknown>) =>
      (await bundle.ok("item_upsert", { trip_id: tripId, item })).subject_id as string;

    // J2: "Asha paid ₹9,600 for flights for all 4." The amount goes in as the user's text (M1-CEO-20).
    const flights = await add({ type: "travel", travel_mode: "flight", title: "Flights", date: "2026-12-19", time: "06:10" });
    const paidFlights = await bundle.ok("item_status", {
      trip_id: tripId,
      item_id: flights,
      status: "paid",
      amount: { amount_text: "₹9,600" },
      payer_id: asha,
    });
    expect(paidFlights.changed).toBe(true);
    expect((paidFlights.change as { summary: string }).summary).toBe("Marked 'Flights' paid: ₹9,600, Asha paid, split 4 ways.");

    // J2: "Paid ₹4,200 for the Anjuna hostel, Rohan paid." Typed as "4.2k".
    const hostel = await add({ type: "stay", title: "Anjuna hostel", date: "2026-12-19" });
    const paidHostel = await bundle.ok("item_status", {
      trip_id: tripId,
      item_id: hostel,
      status: "paid",
      amount: { amount_text: "4.2k" },
      payer_id: rohan,
    });
    expect((paidHostel.change as { summary: string }).summary).toBe(
      "Marked 'Anjuna hostel' paid: ₹4,200, Rohan paid, split 4 ways.",
    );

    // The rest of the fixture trip: 3 pending and 2 idea items, in the fixture's order.
    await add({ type: "travel", travel_mode: "train", title: "Train back to Mumbai", date: "2026-12-21", time: "21:15", status: "pending" });
    await add({
      type: "reservation",
      title: "Dinner at the beach shack",
      date: "2026-12-20",
      time: "20:30",
      status: "pending",
      link: "https://example.com/beach-shack",
    });
    await add({
      type: "other",
      title: "Scooter rental",
      status: "pending",
      price: { source: "fetched", amount_minor: 120000, provider: "Example Rentals", fetched_at: "2026-12-01T08:35:00.000Z" },
    });
    await add({ type: "activity", title: "Sunset cruise", date: "2026-12-20", time: "17:30" });
    await add({ type: "activity", title: "Spice plantation visit", link: "https://example.com/spice-farm" });

    const trip = await getTrip(bundle, tripId);
    expect(trip.items.find((item) => item.id === flights)?.price).toMatchObject({ amount_minor: 960000, currency: "INR", source: "logged" });
    expect(trip.items.find((item) => item.id === hostel)?.price).toMatchObject({ amount_minor: 420000, currency: "INR", source: "logged" });

    // J3: "What's still not booked?"
    const checklist = await bundle.ok("trip_view", { trip_id: tripId, view: "checklist" });
    const groups = checklist.groups as Record<string, ItemView[]>;
    expect(titles(groups, "done")).toEqual(["Flights", "Anjuna hostel"]);
    expect(titles(groups, "booked_payment_due")).toEqual([]);
    expect(titles(groups, "not_booked")).toEqual(["Dinner at the beach shack", "Train back to Mumbai", "Scooter rental"]);
    expect(groups.not_booked?.map((entry) => entry.next_action)).toEqual(["https://example.com/beach-shack", "no link yet", "no link yet"]);
    expect(titles(groups, "ideas")).toEqual(["Sunset cruise", "Spice plantation visit"]);
    expect(checklist.counts).toEqual({ done: 2, booked_payment_due: 0, not_booked: 3, ideas: 2, cancelled: 0, total: 7 });

    // J4: "Who owes whom?" Exact numbers in paise.
    const balances = await bundle.ok("trip_view", { trip_id: tripId, view: "balances" });
    expect(balanceRows(balances)).toEqual(j4Rows(asha, rohan, meera, kabir));
    expect((balances.members as MemberRow[]).map((row) => row.balance_display)).toEqual([
      "+₹6,150",
      "+₹750",
      `${MINUS}₹3,450`,
      `${MINUS}₹3,450`,
    ]);
    expect(balances.total).toMatchObject({ amount_minor: 1380000, display: "₹13,800" });
    expect(balances.owed_each).toMatchObject({ amount_minor: 345000, display: "₹3,450" });
    expect(paymentRows(balances)).toEqual(j4Payments(asha, rohan, meera, kabir));
    const settle = await bundle.ok("trip_view", { trip_id: tripId, view: "settle_up" });
    expect(paymentRows(settle)).toEqual(j4Payments(asha, rohan, meera, kabir));
    expect(settle.exact).toBe(true);
    const settleText = (await bundle.ok("trip_view", { trip_id: tripId, view: "settle_up", format: "markdown" })).text as string;
    expect(settleText).toBe(
      ["Settle-up: Goa trip (INR)", "Settle-up in 3 payments", "- Meera → Asha ₹3,450", "- Kabir → Asha ₹2,700", "- Kabir → Rohan ₹750"].join("\n"),
    );
    // S1-3: no payment link and no UPI in any view text.
    expect(settleText).not.toMatch(/upi|https?:/i);

    await expectEveryItemHasStatus(bundle, tripId);

    // The trip built through the tools reads exactly like the synthetic fixture in all four views.
    seedFixture(dataDir);
    for (const view of ["itinerary", "checklist", "balances", "settle_up"]) {
      const built = (await bundle.ok("trip_view", { trip_id: tripId, view, format: "markdown" })).text;
      const fixture = (await bundle.ok("trip_view", { trip_id: GOA, view, format: "markdown" })).text;
      expect(built).toBe(fixture);
    }

    // Privacy (L1-6, M1 exit 6, local part): the data folder holds only the trips folder, so no
    // log file with trip content exists.
    expect(readdirSync(dataDir)).toEqual(["trips"]);
    await bundle.close();
  });

  it("gives the exact J3 and J4 results on the synthetic fixture, and every itinerary item has a status", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    const balances = await bundle.ok("trip_view", { trip_id: GOA, view: "balances" });
    expect(balanceRows(balances)).toEqual(j4Rows(ASHA, ROHAN, MEERA, KABIR));
    expect(paymentRows(balances)).toEqual(j4Payments(ASHA, ROHAN, MEERA, KABIR));
    expect(balances.excluded).toEqual([]);
    expect(balances.payment_due).toEqual([]);
    const sum = (balances.members as MemberRow[]).reduce((total, row) => total + row.balance, 0);
    expect(sum).toBe(0);
    await expectEveryItemHasStatus(bundle, GOA);
    await bundle.close();
  });
});

describe("E2E: amount text (M1-CEO-20)", () => {
  it("reads 'Rs 950' as 95000 paise, and refuses 'around 4-5k' with INVALID_INPUT and no change", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    const snacks = (await bundle.ok("item_upsert", { trip_id: GOA, item: { type: "other", title: "Beach snacks" } })).subject_id as string;
    await bundle.ok("item_status", { trip_id: GOA, item_id: snacks, status: "paid", amount: { amount_text: "Rs 950" }, payer_id: KABIR });
    let trip = await getTrip(bundle, GOA);
    expect(trip.items.find((item) => item.id === snacks)?.price).toMatchObject({ amount_minor: 95000, currency: "INR" });

    const before = snapshotDir(dataDir);
    const rejected = await bundle.call("item_status", {
      trip_id: GOA,
      item_id: "itm_scooter00001",
      status: "paid",
      amount: { amount_text: "around 4-5k" },
      payer_id: MEERA,
    });
    const message = expectFailure(rejected, "INVALID_INPUT");
    // SEC-2: the message never repeats the user's text.
    expect(message).not.toContain("4-5k");
    expect(snapshotDir(dataDir)).toEqual(before);
    trip = await getTrip(bundle, GOA);
    expect(trip.items.find((item) => item.id === "itm_scooter00001")?.status).toBe("pending");
    await bundle.close();
  });
});

describe("E2E: fault cases", () => {
  it("restores a corrupt trip file from the newest backup and keeps the corrupt copy", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    // Two writes: version 2 and 3. Backup 1 then holds version 2.
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_cruise000001", status: "shortlisted" });
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_spice0000001", status: "shortlisted" });
    expect(tripFiles(dataDir)).toEqual(expect.arrayContaining([`${GOA}.json`, `${GOA}.1.bak`, `${GOA}.2.bak`]));

    writeFileSync(path.join(dataDir, "trips", `${GOA}.json`), "{ this is not json");
    const restored = await bundle.call("trip_get", { trip_id: GOA });
    expect(restored).toMatchObject({ ok: true, partial: true });
    expect(restored.errors.map((error) => error.code)).toEqual(["LEDGER_CORRUPT"]);
    expect(restored.errors[0]?.message).toContain("restored backup 1");
    const trip = (restored.data as { trip: TripData }).trip;
    expect(trip.version).toBe(2);
    expect(trip.items.find((item) => item.id === "itm_cruise000001")?.status).toBe("shortlisted");
    expect(tripFiles(dataDir)).toContain(`${GOA}.corrupt.json`);
    expect(readFileSync(path.join(dataDir, "trips", `${GOA}.corrupt.json`), "utf8")).toBe("{ this is not json");

    // The restored file loads cleanly on the next call, and the J4 numbers hold.
    const balances = await bundle.ok("trip_view", { trip_id: GOA, view: "balances" });
    expect(balanceRows(balances)).toEqual(j4Rows(ASHA, ROHAN, MEERA, KABIR));
    await bundle.close();
  });

  it("returns LEDGER_CORRUPT when a corrupt trip file has no valid backup", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    writeFileSync(path.join(dataDir, "trips", `${GOA}.json`), '{"schema_version":1,"id":"trp_goa4friends1"}');
    const bundle = await startBundle(dataDir);
    const message = expectFailure(await bundle.call("trip_get", { trip_id: GOA }), "LEDGER_CORRUPT");
    expect(message).toContain("no backup is valid");
    expect(tripFiles(dataDir)).toContain(`${GOA}.corrupt.json`);
    // A view on the same trip fails the same way, never with a crash.
    expectFailure(await bundle.call("trip_view", { trip_id: GOA, view: "balances" }), "LEDGER_CORRUPT");
    await bundle.close();
  });

  it("refuses illegal status moves and a paid item without a payer, ignores same-status updates, and undoes", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    const before = snapshotDir(dataDir);

    for (const status of ["pending", "booked", "shortlisted", "idea"]) {
      const message = expectFailure(
        await bundle.call("item_status", { trip_id: GOA, item_id: "itm_flights00001", status }),
        "ILLEGAL_TRANSITION",
      );
      expect(message).toBe(`An item cannot move from paid to ${status}.`);
    }
    // `paid` needs a payer and an amount (ADR-002 §3).
    expect(
      expectFailure(
        await bundle.call("item_status", { trip_id: GOA, item_id: "itm_train0000001", status: "paid", amount: { amount_minor: 250000 } }),
        "INVALID_INPUT",
      ),
    ).toBe("A paid item needs payer_id.");
    expect(
      expectFailure(
        await bundle.call("item_status", { trip_id: GOA, item_id: "itm_train0000001", status: "paid", payer_id: ASHA }),
        "INVALID_INPUT",
      ),
    ).toBe("A paid item needs price.");
    // Same status: nothing changes (L1-3).
    const same = await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_flights00001", status: "paid" });
    expect(same.changed).toBe(false);
    expect(snapshotDir(dataDir)).toEqual(before);

    // Undo reverts the newest change.
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_train0000001", status: "booked" });
    expect((await getTrip(bundle, GOA)).items.find((item) => item.id === "itm_train0000001")?.status).toBe("booked");
    const undone = await bundle.ok("trip_undo", { trip_id: GOA });
    expect((undone.change as { summary: string }).summary).toMatch(/^Undid: /);
    const trip = await getTrip(bundle, GOA);
    expect(trip.items.find((item) => item.id === "itm_train0000001")?.status).toBe("pending");
    expect(trip.history).toEqual([]);
    expectFailure(await bundle.call("trip_undo", { trip_id: GOA }), "NOT_FOUND");
    await bundle.close();
  });

  it("refuses an unknown member as payer, in a split and in member_remove; adds, renames and removes an unused member", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    const before = snapshotDir(dataDir);
    const stranger = "mem_nobody01";

    expect(
      expectFailure(
        await bundle.call("item_status", {
          trip_id: GOA,
          item_id: "itm_scooter00001",
          status: "paid",
          amount: { amount_minor: 120000 },
          payer_id: stranger,
        }),
        "INVALID_INPUT",
      ),
    ).toBe("payer_id is not a member of this trip.");
    expect(
      expectFailure(
        await bundle.call("item_status", {
          trip_id: GOA,
          item_id: "itm_scooter00001",
          status: "paid",
          amount: { amount_minor: 120000 },
          payer_id: ASHA,
          split: { mode: "equal", members: [ASHA, stranger] },
        }),
        "INVALID_INPUT",
      ),
    ).toBe("split.members holds an id that is not a member of this trip.");
    expectFailure(await bundle.call("member_remove", { trip_id: GOA, member_id: stranger }), "NOT_FOUND");
    expectFailure(await bundle.call("member_upsert", { trip_id: GOA, member_id: stranger, display_name: "Dev" }), "NOT_FOUND");
    expect(snapshotDir(dataDir)).toEqual(before);

    // Add, rename and remove a member that no item uses (L1-2).
    const dev = (await bundle.ok("member_upsert", { trip_id: GOA, display_name: "Dev" })).subject_id as string;
    await bundle.ok("member_upsert", { trip_id: GOA, member_id: KABIR, display_name: "Kabir S" });
    let trip = await getTrip(bundle, GOA);
    expect(trip.members.map((member) => member.display_name)).toEqual(["Asha", "Rohan", "Meera", "Kabir S", "Dev"]);
    // A clashing name (after trim and case folding) is refused.
    expectFailure(await bundle.call("member_upsert", { trip_id: GOA, display_name: "  asha " }), "INVALID_INPUT");
    await bundle.ok("member_remove", { trip_id: GOA, member_id: dev });
    trip = await getTrip(bundle, GOA);
    expect(trip.members.map((member) => member.id)).toEqual([ASHA, ROHAN, MEERA, KABIR]);
    // The rename shows in settle-up.
    const settle = (await bundle.ok("trip_view", { trip_id: GOA, view: "settle_up", format: "markdown" })).text as string;
    expect(settle).toContain("- Kabir S → Asha ₹2,700");
    await bundle.close();
  });

  it("refuses to remove a member that an item or a split uses", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    const before = snapshotDir(dataDir);
    // Asha is a payer. Meera is only in splits.
    for (const member of [ASHA, MEERA]) {
      const message = expectFailure(await bundle.call("member_remove", { trip_id: GOA, member_id: member }), "INVALID_INPUT");
      expect(message).toBe(`Member ${member} is used by items: itm_flights00001, itm_hostel000001.`);
    }
    expect(snapshotDir(dataDir)).toEqual(before);
    expect((await getTrip(bundle, GOA)).members).toHaveLength(4);
    await bundle.close();
  });

  it("lists a paid item in USD on an INR trip as excluded and 'paid, not counted' (M1-CEO-17)", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    const visa = (await bundle.ok("item_upsert", { trip_id: GOA, item: { type: "other", title: "Visa fee" } })).subject_id as string;
    await bundle.ok("item_status", {
      trip_id: GOA,
      item_id: visa,
      status: "paid",
      amount: { amount_minor: 4000, currency: "USD" },
      payer_id: MEERA,
    });

    const balances = await bundle.ok("trip_view", { trip_id: GOA, view: "balances" });
    // The J4 numbers do not change: the USD item is not counted.
    expect(balanceRows(balances)).toEqual(j4Rows(ASHA, ROHAN, MEERA, KABIR));
    expect(paymentRows(balances)).toEqual(j4Payments(ASHA, ROHAN, MEERA, KABIR));
    expect(balances.excluded).toEqual([
      expect.objectContaining({
        item_id: visa,
        title: w("Visa fee"),
        reason: "other_currency",
        reason_text: "price in USD, not counted until the amount is logged in INR",
      }),
    ]);

    const checklist = await bundle.ok("trip_view", { trip_id: GOA, view: "checklist" });
    const groups = checklist.groups as Record<string, ItemView[]>;
    expect(titles(groups, "done")).toEqual(["Flights", "Anjuna hostel"]);
    expect(groups.booked_payment_due).toEqual([
      expect.objectContaining({
        item_id: visa,
        status: "paid",
        status_label: "paid, not counted",
        payment_issues: ["other_currency"],
        next_action: "tell me the amount in INR",
      }),
    ]);
    const text = (await bundle.ok("trip_view", { trip_id: GOA, view: "balances", format: "markdown" })).text as string;
    expect(text).toContain("Not counted (1)");
    await expectEveryItemHasStatus(bundle, GOA);
    await bundle.close();
  });

  it("counts a booked item with an amount and a payer in balances and shows it as Done (M1-CEO-15)", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    // "Meera booked the scooter, ₹1,200." pending -> booked with amount and payer.
    const booked = await bundle.ok("item_status", {
      trip_id: GOA,
      item_id: "itm_scooter00001",
      status: "booked",
      amount: { amount_text: "₹1,200" },
      payer_id: MEERA,
    });
    expect(booked.changed).toBe(true);

    const checklist = await bundle.ok("trip_view", { trip_id: GOA, view: "checklist" });
    const groups = checklist.groups as Record<string, ItemView[]>;
    expect(titles(groups, "done")).toEqual(["Flights", "Anjuna hostel", "Scooter rental"]);
    expect(groups.done?.find((entry) => entry.item_id === "itm_scooter00001")).toMatchObject({ status: "booked", status_label: "booked" });
    expect(titles(groups, "not_booked")).toEqual(["Dinner at the beach shack", "Train back to Mumbai"]);

    // Total ₹15,000, ₹3,750 each.
    const balances = await bundle.ok("trip_view", { trip_id: GOA, view: "balances" });
    expect(balanceRows(balances)).toEqual([
      [ASHA, 960000, 375000, 585000],
      [ROHAN, 420000, 375000, 45000],
      [MEERA, 120000, 375000, -255000],
      [KABIR, 0, 375000, -375000],
    ]);
    expect(balances.total).toMatchObject({ amount_minor: 1500000 });
    expect((balances.payments as Payment[]).length).toBeLessThanOrEqual(3);
    const sum = (balances.members as MemberRow[]).reduce((total, row) => total + row.balance, 0);
    expect(sum).toBe(0);

    // A booked item with no payer is "booked, payment due" and does not count.
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_dinner000001", status: "booked" });
    const after = await bundle.ok("trip_view", { trip_id: GOA, view: "checklist" });
    expect((after.groups as Record<string, ItemView[]>).booked_payment_due).toEqual([
      expect.objectContaining({ item_id: "itm_dinner000001", status_label: "booked, payment due", next_action: "tell me the price and who paid" }),
    ]);

    // Undo twice gives the J4 numbers back.
    await bundle.ok("trip_undo", { trip_id: GOA });
    await bundle.ok("trip_undo", { trip_id: GOA });
    const back = await bundle.ok("trip_view", { trip_id: GOA, view: "balances" });
    expect(balanceRows(back)).toEqual(j4Rows(ASHA, ROHAN, MEERA, KABIR));
    await bundle.close();
  });
});

describe("E2E: delete and export", () => {
  it("refuses delete without confirm, then deletes the file and every backup, and refuses undo after it", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    // Three writes make backups 1 to 3.
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_cruise000001", status: "shortlisted" });
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_spice0000001", status: "shortlisted" });
    await bundle.ok("member_upsert", { trip_id: GOA, display_name: "Dev" });
    // A corrupt copy is also a file of this trip.
    writeFileSync(path.join(dataDir, "trips", `${GOA}.corrupt.json`), "{}");
    // A file of another trip that must stay.
    const other = (await bundle.ok("trip_upsert", { name: "Pune", destination: "Pune", start: "2027-01-10", end: "2027-01-11" }))
      .subject_id as string;
    expect(tripFiles(dataDir).filter((name) => name.startsWith(`${GOA}.`)).length).toBeGreaterThanOrEqual(5);

    // The gate (M1-CEO-8, M1-CEO-18): no confirm, or confirm false, deletes nothing.
    const before = snapshotDir(dataDir);
    expect(expectFailure(await bundle.call("trip_delete", { trip_id: GOA }), "INVALID_INPUT")).toBe(
      "Set confirm to true to delete the trip. Ask the user first.",
    );
    expectFailure(await bundle.call("trip_delete", { trip_id: GOA, confirm: false }), "INVALID_INPUT");
    expectFailure(await bundle.call("trip_delete", { trip_id: GOA, confirm: "true" }), "INVALID_INPUT");
    expect(snapshotDir(dataDir)).toEqual(before);

    const deleted = await bundle.ok("trip_delete", { trip_id: GOA, confirm: true });
    expect(deleted).toMatchObject({ trip_id: GOA, note: "trip_delete does not delete exported files." });
    expect(tripFiles(dataDir).filter((name) => name.startsWith(GOA))).toEqual([]);
    expect(tripFiles(dataDir)).toContain(`${other}.json`);

    // Undo after delete is refused: the history went with the file.
    expectFailure(await bundle.call("trip_undo", { trip_id: GOA }), "NOT_FOUND");
    expectFailure(await bundle.call("trip_get", { trip_id: GOA }), "NOT_FOUND");
    expectFailure(await bundle.call("trip_delete", { trip_id: GOA, confirm: true }), "NOT_FOUND");
    expect(tripFiles(dataDir).filter((name) => name.startsWith(GOA))).toEqual([]);
    await bundle.close();
  });

  it("exports the trip JSON to a chosen path, and the export imports into a new data folder with the same content", async () => {
    const root = tempRoot();
    const dataDir = path.join(root, "data");
    const outDir = path.join(root, "out");
    mkdirSync(outDir);
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);
    await bundle.ok("item_status", { trip_id: GOA, item_id: "itm_train0000001", status: "booked", amount: { amount_text: "Rs 950" }, payer_id: KABIR });
    const original = await getTrip(bundle, GOA);

    const target = path.join(outDir, "goa-export.json");
    const exported = await bundle.ok("trip_export", { trip_id: GOA, path: target });
    expect(exported).toMatchObject({ trip_id: GOA, version: original.version, overwritten: false });
    // SEC-2: the result never holds the path.
    expect(JSON.stringify(exported)).not.toContain(outDir);
    expect(JSON.stringify(exported)).not.toContain("goa-export");

    // The export is the full trip file, history included.
    const exportText = readFileSync(target, "utf8");
    expect(exportText).toBe(readFileSync(path.join(dataDir, "trips", `${GOA}.json`), "utf8"));
    const exportedTrip = JSON.parse(exportText) as TripData;
    expect(exportedTrip.history).toHaveLength(1);

    // Import: put the export in a new data folder as the trip file, and read it with a new server.
    const importDir = path.join(root, "imported");
    mkdirSync(path.join(importDir, "trips"), { recursive: true });
    copyFileSync(target, path.join(importDir, "trips", `${GOA}.json`));
    const second = await startBundle(importDir);
    expect(await getTrip(second, GOA)).toEqual(original);
    for (const view of ["itinerary", "checklist", "balances", "settle_up"]) {
      expect(await second.ok("trip_view", { trip_id: GOA, view })).toEqual(await bundle.ok("trip_view", { trip_id: GOA, view }));
    }
    // The imported trip keeps its undo history.
    await second.ok("trip_undo", { trip_id: GOA });
    expect((await getTrip(second, GOA)).items.find((item) => item.id === "itm_train0000001")?.status).toBe("pending");
    await second.close();

    // The gate: an existing file is never replaced without overwrite and confirm.
    await bundle.ok("member_upsert", { trip_id: GOA, display_name: "Dev" });
    expect(expectFailure(await bundle.call("trip_export", { trip_id: GOA, path: target }), "INVALID_INPUT")).toBe(
      "The export file already exists. Set overwrite to true to replace it.",
    );
    expect(expectFailure(await bundle.call("trip_export", { trip_id: GOA, path: target, overwrite: true }), "INVALID_INPUT")).toBe(
      "Replacing a file needs overwrite: true and confirm: true. Ask the user first.",
    );
    expectFailure(await bundle.call("trip_export", { trip_id: GOA, path: target, overwrite: true, confirm: false }), "INVALID_INPUT");
    expect(readFileSync(target, "utf8")).toBe(exportText);
    // Export paths inside the data folder or without .json are refused.
    expectFailure(await bundle.call("trip_export", { trip_id: GOA, path: path.join(dataDir, "copy.json") }), "INVALID_INPUT");
    expectFailure(await bundle.call("trip_export", { trip_id: GOA, path: path.join(outDir, "copy.txt") }), "INVALID_INPUT");
    expect(readdirSync(outDir)).toEqual(["goa-export.json"]);

    const replaced = await bundle.ok("trip_export", { trip_id: GOA, path: target, overwrite: true, confirm: true });
    expect(replaced.overwritten).toBe(true);
    expect((JSON.parse(readFileSync(target, "utf8")) as TripData).members.map((member) => member.display_name)).toContain("Dev");

    // Delete does not delete the export (ADR-002 §6).
    await bundle.ok("trip_delete", { trip_id: GOA, confirm: true });
    expect(existsSync(target)).toBe(true);
    await bundle.close();
  });
});

describe("E2E: two trips with one active", () => {
  it("keeps one active trip: the last created or updated, and none after it is deleted", async () => {
    const dataDir = path.join(tempRoot(), "data");
    seedFixture(dataDir);
    const bundle = await startBundle(dataDir);

    // The seeded fixture is not active: no trip was created or updated through the tools.
    const none = await bundle.call("trip_get", {});
    expect(none).toMatchObject({ ok: true, partial: true, data: { trip: null, active_trip_id: null } });
    expect(none.errors.map((error) => error.code)).toEqual(["NOT_FOUND"]);

    const pune = (await bundle.ok("trip_upsert", { name: "Pune weekend", destination: "Pune", start: "2027-01-10", end: "2027-01-11", members: ["Asha", "Dev"] }))
      .subject_id as string;
    let active = await bundle.ok("trip_get", {});
    expect(active.active_trip_id).toBe(pune);
    expect((active.trip as TripData).id).toBe(pune);
    expect((active.trips as { id: string }[]).map((trip) => trip.id).sort()).toEqual([GOA, pune].sort());

    // Updating the fixture trip makes it active.
    await bundle.ok("trip_upsert", { trip_id: GOA, name: "Goa trip 2026" });
    active = await bundle.ok("trip_get", {});
    expect(active.active_trip_id).toBe(GOA);
    expect((active.trip as TripData).id).toBe(GOA);

    // Writes on the other trip do not change the active trip, and each trip keeps its own data.
    const lunch = (await bundle.ok("item_upsert", { trip_id: pune, item: { type: "reservation", title: "Lunch" } })).subject_id as string;
    await bundle.ok("item_status", { trip_id: pune, item_id: lunch, status: "paid", amount: { amount_text: "1.5k" }, payer_id: (await getTrip(bundle, pune)).members[1]?.id });
    expect((await bundle.ok("trip_get", {})).active_trip_id).toBe(GOA);
    expect(balanceRows(await bundle.ok("trip_view", { trip_id: GOA, view: "balances" }))).toEqual(j4Rows(ASHA, ROHAN, MEERA, KABIR));
    const puneBalances = await bundle.ok("trip_view", { trip_id: pune, view: "balances" });
    expect((puneBalances.members as MemberRow[]).map((row) => row.balance)).toEqual([-75000, 75000]);

    // Deleting the active trip clears the pointer. The other trip stays.
    const deleted = await bundle.ok("trip_delete", { trip_id: GOA, confirm: true });
    expect(deleted.active_cleared).toBe(true);
    const after = await bundle.call("trip_get", {});
    expect(after).toMatchObject({ ok: true, partial: true, data: { trip: null, active_trip_id: null } });
    expect((after.data as { trips: { id: string }[] }).trips.map((trip) => trip.id)).toEqual([pune]);
    await bundle.close();
  });
});
