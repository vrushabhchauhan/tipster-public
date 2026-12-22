import { describe, expect, it } from "vitest";
import { MEMBERS_MAX } from "../../../src/contracts/index.js";
import { ID_ATTEMPTS, removeMember, upsertMember } from "../../../src/ledger/ops/index.js";
import { ALL, ASHA, KABIR, MEERA, ROHAN, context, expectChanged, expectFailure, expectUnchanged, goa, item, logged } from "./support.js";

const paidByRohan = () =>
  goa([
    item({ status: "paid", price: logged(420000), payer_id: ROHAN, split: { mode: "equal", members: [ASHA, ROHAN] } }),
    item({ id: "itm_boattour0001", title: "Boat", status: "cancelled", cancelled_from: "idea", split: { mode: "equal", members: [MEERA] } }),
  ]);

describe("member_upsert: add", () => {
  it("adds a member at the end of member order and joins no existing split", () => {
    const trip = paidByRohan();
    const result = upsertMember(trip, { display_name: "Dev" }, context());
    const success = expectChanged(result, trip);
    expect(success.trip.members.map((member) => member.display_name)).toEqual(["Asha", "Rohan", "Meera", "Kabir", "Dev"]);
    expect(success.subject_id).toMatch(/^mem_[a-z0-9]{8}$/u);
    expect(success.trip.items).toEqual(trip.items);
    expect(success.summary).toBe("Added member 'Dev'.");
    expect(success.entry?.tool).toBe("member_upsert");
  });

  it("fails a name equal to another after trim and case folding", () => {
    const failed = expectFailure(upsertMember(goa(), { display_name: "  ASHA " }, context()), "INVALID_INPUT", /mem_asha0001/u);
    expect(failed.errors[0]?.message).not.toContain("ASHA");
  });

  it("fails the NFD spelling of an NFC name (M1-CEO-10)", () => {
    const trip = goa([], { members: [{ id: ASHA, display_name: "Zoë" }] });
    expectFailure(upsertMember(trip, { display_name: "Zoë" }, context()), "INVALID_INPUT", /mem_asha0001/u);
    expectFailure(upsertMember(goa(), { member_id: ROHAN, display_name: "  ASHA " }, context()), "INVALID_INPUT", /mem_asha0001/u);
  });

  it("fails a 51st member", () => {
    const members = Array.from({ length: MEMBERS_MAX }, (_, index) => ({
      id: `mem_${String(index).padStart(8, "0")}`,
      display_name: `M${String(index)}`,
    }));
    expectFailure(upsertMember(goa([], { members }), { display_name: "One more" }, context()), "INVALID_INPUT", /at most 50/u);
  });

  it("fails a bad name or an unknown key", () => {
    expectFailure(upsertMember(goa(), { display_name: " " }, context()), "INVALID_INPUT", /display_name/u);
    expectFailure(upsertMember(goa(), { display_name: "Dev", phone: "1" }, context()), "INVALID_INPUT");
  });

  it("throws when the random source repeats a taken id", () => {
    // Index 0 every time gives "mem_aaaaaaaa", which the trip already uses.
    const trip = goa([], { members: [{ id: "mem_aaaaaaaa", display_name: "A" }] });
    let draws = 0;
    const ctx = { now: () => new Date(0), random: () => (draws++, 0) };
    expect(() => upsertMember(trip, { display_name: "B" }, ctx)).toThrow(/already uses/u);
    expect(draws).toBe(ID_ATTEMPTS * 8);
  });
});

describe("member_upsert: rename", () => {
  it("renames a member and keeps every reference", () => {
    const trip = paidByRohan();
    const result = upsertMember(trip, { member_id: ROHAN, display_name: "Ro" }, context());
    const success = expectChanged(result, trip);
    expect(success.trip.members[1]).toEqual({ id: ROHAN, display_name: "Ro" });
    expect(success.trip.items).toEqual(trip.items);
    expect(success.summary).toBe("Renamed member 'Rohan' to 'Ro'.");
  });

  it("allows a case change of the member's own name", () => {
    const trip = goa();
    expectChanged(upsertMember(trip, { member_id: ASHA, display_name: "ASHA" }, context()), trip);
  });

  it("is a no-op for the exact same name", () => {
    const trip = goa();
    expectUnchanged(upsertMember(trip, { member_id: ASHA, display_name: "Asha" }, context()), trip);
  });

  it("fails a rename to another member's name", () => {
    expectFailure(upsertMember(goa(), { member_id: ASHA, display_name: "kabir" }, context()), "INVALID_INPUT", new RegExp(KABIR, "u"));
  });

  it("fails an unknown member with NOT_FOUND", () => {
    expectFailure(upsertMember(goa(), { member_id: "mem_zzzzzzzz", display_name: "Z" }, context()), "NOT_FOUND", /mem_zzzzzzzz/u);
  });
});

describe("member_remove", () => {
  it("removes an unused member", () => {
    const trip = paidByRohan();
    const result = removeMember(trip, { member_id: KABIR }, context());
    const success = expectChanged(result, trip);
    expect(success.trip.members.map((member) => member.id)).toEqual([ASHA, ROHAN, MEERA]);
    expect(success.summary).toBe("Removed member 'Kabir'.");
    expect(success.entry?.tool).toBe("member_remove");
  });

  it("fails for a payer and lists the item ids", () => {
    const failed = expectFailure(removeMember(paidByRohan(), { member_id: ROHAN }, context()), "INVALID_INPUT");
    expect(failed.errors[0]?.message).toBe(`Member ${ROHAN} is used by items: itm_flights00001.`);
  });

  it("fails for a member only in a split, also on a cancelled item", () => {
    expectFailure(removeMember(paidByRohan(), { member_id: ASHA }, context()), "INVALID_INPUT", /itm_flights00001/u);
    expectFailure(removeMember(paidByRohan(), { member_id: MEERA }, context()), "INVALID_INPUT", /itm_boattour0001/u);
  });

  it("fails an unknown member and a bad id", () => {
    expectFailure(removeMember(goa(), { member_id: "mem_zzzzzzzz" }, context()), "NOT_FOUND");
    expectFailure(removeMember(goa(), { member_id: "../x" }, context()), "INVALID_INPUT", /member_id/u);
  });

  it("lets a member go after the items that use them are gone", () => {
    const trip = goa([item({ status: "idea" })]);
    expectChanged(removeMember(trip, { member_id: ALL[3] }, context()), trip);
  });
});
