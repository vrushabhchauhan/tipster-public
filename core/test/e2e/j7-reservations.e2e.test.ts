// TIP-503: journey J7 (table check) and SEC-1. Two layers:
// - the built bundle: the tool list holds no booking, cart, pay or confirm tool, and call_script
//   and place_lookup work with no key;
// - the fixture server: place_lookup replays the committed Google Places fixtures. The committed
//   phone fixture is scrubbed ("[PHONE]"), so the phone case uses a temp copy with a made-up
//   number written in the phone fields.
// The booking tools are District's and Swiggy's. They are user MCP servers outside the bundle, so
// no scenario can run them (the skill static tests and the hook tests cover them (unverified here)).
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  copyFixtures,
  E2E_TIMEOUT_MS,
  editFixture,
  type FixtureSet,
  list,
  obj,
  outsideUntrusted,
  startBundle,
  startFixtureServer,
  tempRoot,
} from "./support.js";

/** Every tool of the bundle, in the order of createServer. */
const TIPSTER_TOOLS = [
  "health",
  "trip_upsert",
  "trip_get",
  "member_upsert",
  "member_remove",
  "item_upsert",
  "item_status",
  "trip_view",
  "trip_undo",
  "trip_export",
  "trip_delete",
  "price_search",
  "place_lookup",
  "call_script",
  "trend_scout",
  "region_info",
  "plan_begin",
  "plan_lint",
  "usage_report",
];

const LOOKUP = { name: "Example Filter Coffee House", city: "bengaluru" };
const LOOKUP_FIXTURES: FixtureSet = {
  googlePlaces: [
    ["text-search", "synthetic-bengaluru-name"],
    ["place-details", "synthetic-phone"],
  ],
};

interface PlaceOut {
  place_id: string;
  phone_e164: string | null;
  phone_national: string | null;
}

describe("E2E J7 on the bundle: no booking tool, and the script without a key", { timeout: E2E_TIMEOUT_MS }, () => {
  it("lists only the Tipster tools: no tool books, holds, pays, carts or confirms, and none has a provider's booking tool name", async () => {
    const bundle = await startBundle(path.join(tempRoot(), "data"), { ledgerOnly: false });
    const names = (await bundle.listTools()).map((tool) => tool.name);
    expect(names).toEqual(TIPSTER_TOOLS);
    expect(names.filter((name) => /book|cart|pay|confirm|order|checkout|reserve|otp/iu.test(name))).toEqual([]);

    // region_info names the tools of each agent provider. None of them is on this server.
    const info = await bundle.ok("region_info");
    const providers = info.agent_providers as { id: string; booking_tools: string[]; never_tools: string[] }[];
    expect(providers.map((provider) => provider.id)).toEqual(["district", "swiggy"]);
    for (const provider of providers) {
      for (const tool of [...provider.booking_tools, ...provider.never_tools]) {
        expect(names).not.toContain(tool);
      }
    }
    await bundle.close();
  });

  it("gives the call script in English and Hindi with a blank booking name and no phone number, and place_lookup with no key gives no phone", async () => {
    const bundle = await startBundle(path.join(tempRoot(), "data"), { ledgerOnly: false, expectBlocked: true });
    const script = await bundle.ok("call_script", { date: "2026-12-13", time: "20:30", party_size: 4 });
    expect(script.en).toEqual(expect.arrayContaining([expect.stringContaining("book a table for 4 people on Sunday, 13 December at 8:30 pm")]));
    expect((script.hi as string[]).join(" ")).toMatch(/[\u0900-\u097F]/u);
    expect(JSON.stringify(script)).not.toMatch(/\+?\d[\d\s-]{8,}\d/u);
    expect(script.note).toBe("Tipster did not book a table and did not call anyone. Make the call yourself.");

    const place = await bundle.call("place_lookup", LOOKUP);
    expect(place).toMatchObject({ ok: false, data: null, errors: [{ code: "LIVE_CALL_BLOCKED" }] });
    expect(JSON.stringify(place)).not.toContain("phone_e164");
    await bundle.close();
  });
});

describe("E2E J7 in fixture mode: the phone comes only from the phone fields", { timeout: E2E_TIMEOUT_MS }, () => {
  it("gives +E.164 and the national form from the phone fields, never from a name or an address, and the script after it", async () => {
    const root = copyFixtures();
    editFixture(root, "google-places", ["place-details", "synthetic-phone"], (fixture) => {
      const body = obj(fixture, "response", "body");
      body.internationalPhoneNumber = "+91 80 4123 4567";
      body.nationalPhoneNumber = "080 4123 4567";
      // Another number inside the name: the tool must not read it as the phone.
      obj(body, "displayName").text = "Example Filter Coffee House call +91 99999 00000";
    });
    editFixture(root, "google-places", ["text-search", "synthetic-bengaluru-name"], (fixture) => {
      obj(list(fixture, "response", "body", "places")[0]).formattedAddress = "Book on 98765 43210, 1 Example Road, Bengaluru";
    });
    const s = await startFixtureServer({ root, fixtures: LOOKUP_FIXTURES });
    const looked = await s.call("place_lookup", LOOKUP);
    expect(looked).toMatchObject({ ok: true, partial: false, errors: [] });
    const place = looked.data?.place as PlaceOut;
    expect(place).toMatchObject({ place_id: "ChIJ_synthetic_cafe_1", phone_e164: "+918041234567", phone_national: "080 4123 4567" });
    expect(looked.data).toMatchObject({ match: "name", google_calls: { text_search_pro: 0, place_details_enterprise: 0 } });
    // The other numbers are in the name and the address only, inside the untrusted wrappers.
    expect(outsideUntrusted(looked.data)).not.toMatch(/99999|98765/u);
    expect(looked.meta.credits_used).toBe(0);

    const script = await s.ok("call_script", { date: "2026-12-13", time: "20:30", party_size: 4 });
    expect((script.en as string[]).length).toBeGreaterThan(1);
    expect((script.hi as string[]).length).toBeGreaterThan(1);
    // No tool of the server books or calls. The result is text for the user to say on the phone.
    expect(script.note).toContain("did not call anyone");
    await s.close();
  });

  it("gives no phone for a place with none, so the skill's call-to-book text applies, and the script still works", async () => {
    // The committed fixture is scrubbed: its phone fields hold [PHONE], which is not a phone.
    const s = await startFixtureServer({ fixtures: LOOKUP_FIXTURES });
    const looked = await s.ok("place_lookup", LOOKUP);
    expect(looked.place).toMatchObject({ place_id: "ChIJ_synthetic_cafe_1", phone_e164: null, phone_national: null });
    const script = await s.ok("call_script", { date: "2026-12-13", time: "13:00", party_size: 2 });
    expect((script.en as string[])[0]).toContain("book a table for 2 people on Sunday, 13 December at 1:00 pm");
    expect((script.hi as string[]).join(" ")).toContain("दोपहर 1 बजे");
    await s.close();
  });

  it("answers LIVE_CALL_BLOCKED for a place with no fixture and makes no phone number up", async () => {
    const s = await startFixtureServer({ fixtures: LOOKUP_FIXTURES });
    const missing = await s.call("place_lookup", { name: "Nowhere Bistro", city: "bengaluru" });
    expect(missing).toMatchObject({ ok: false, data: null, errors: [{ code: "LIVE_CALL_BLOCKED", source: "google_places:text_search" }] });
    await s.close();
  });
});
