// TIP-401: the agent provider config of region `in` (ADR-004). Config only: no network, no key.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_REGION_ID,
  parseAgentPriority,
  parseAgentProviders,
  HANDOFF_APPS,
  regionAgentPriority,
  regionAgentProviders,
  type AgentProvider,
} from "../../src/regions/index.js";

const ADR = readFileSync(fileURLToPath(new URL("../../../docs/adr/ADR-004-district-swiggy.md", import.meta.url)), "utf8");
const providers = regionAgentProviders(DEFAULT_REGION_ID);
const byId = (id: string): AgentProvider => {
  const found = providers.find((provider) => provider.id === id);
  if (found === undefined) throw new Error(`no provider ${id}`);
  return found;
};
const district = byId("district");
const swiggy = byId("swiggy");

/** A valid provider that tests change one field of. */
const BASE = {
  id: "pp",
  server: "p-server",
  purposes: ["tables"],
  modes: { tables: { mode: "read_only" } },
  read_tools: ["a"],
  booking_tools: ["b"],
  never_tools: ["n"],
};
const WITH_OPS = { read_tools: ["execute"], booking_tools: ["act"], execute_read_operations: ["consumer.x"], act_operations: ["consumer.table_checkout"] };

describe("agent providers of region in", () => {
  it("item 1: region in has the list, and an unknown region has none", () => {
    expect(providers.map((provider) => provider.id)).toEqual(["district", "swiggy"]);
    expect(regionAgentProviders()).toBe(providers);
    expect(regionAgentProviders("zz")).toEqual([]);
    expect(regionAgentPriority("zz")).toEqual({ tables: [], events: [] });
  });

  it("item 2: District fields", () => {
    expect(district).toEqual({
      id: "district",
      server: "district",
      purposes: ["events", "tables"],
      modes: { events: { mode: "read_only" }, tables: { mode: "book_after_two_yeses" } },
      read_tools: ["search", "execute"],
      execute_read_operations: [
        "consumer.discovery",
        "consumer.search",
        "consumer.dining_listing",
        "consumer.restaurant_details",
        "consumer.table_slots",
        "consumer.table_slot_availability",
      ],
      booking_tools: ["act", "pay", "cancel_payment"],
      never_tools: ["pay", "cancel_payment", "generate_otp", "validate_otp", "resend_otp", "payment_options", "payment_status"],
      act_operations: ["consumer.table_checkout"],
    });
  });

  it("item 2: Swiggy fields", () => {
    expect(swiggy).toEqual({
      id: "swiggy",
      server: "swiggy-dineout",
      purposes: ["tables"],
      modes: { tables: { mode: "handoff", app: "Swiggy" } },
      read_tools: ["search_restaurants_dineout", "get_restaurant_details"],
      booking_tools: ["book_table", "create_cart", "confirm_order", "check_payment_status"],
      never_tools: ["book_table", "create_cart", "confirm_order", "check_payment_status"],
    });
  });

  it("item 3: priority per purpose", () => {
    expect(regionAgentPriority()).toEqual({
      tables: [
        { provider: "district" },
        { provider: "swiggy" },
        { fallback: "call_to_book", tools: ["place_lookup", "call_script"] },
      ],
      events: [{ provider: "district" }],
    });
    // Every provider step names a provider that serves that purpose.
    for (const [purpose, steps] of Object.entries(regionAgentPriority())) {
      for (const step of steps) {
        if ("provider" in step) expect(byId(step.provider).purposes).toContain(purpose);
      }
    }
  });

  it("item 5: safety lists", () => {
    expect(district.booking_tools).toEqual(expect.arrayContaining(["act", "pay", "cancel_payment"]));
    expect(swiggy.booking_tools).toEqual(expect.arrayContaining(["book_table", "create_cart", "confirm_order", "check_payment_status"]));
    expect(district.execute_read_operations).not.toContain("consumer.table_cart");
    expect(district.act_operations).toEqual(["consumer.table_checkout"]);
    const districtNames = [...district.read_tools, ...district.booking_tools];
    const swiggyNames = [...swiggy.read_tools, ...swiggy.booking_tools];
    expect(districtNames.filter((name) => swiggyNames.includes(name))).toEqual([]);
    expect(swiggy.execute_read_operations).toBeUndefined();
    expect(swiggy.act_operations).toBeUndefined();
  });

  it("item 6: the config matches ADR-004 (drift)", () => {
    const quoted = (name: string): boolean => ADR.includes(`\`${name}\``);
    for (const provider of providers) {
      for (const name of [
        ...provider.read_tools,
        ...provider.booking_tools,
        ...(provider.execute_read_operations ?? []),
        ...(provider.act_operations ?? []),
      ]) {
        expect(quoted(name), `${name} is in the ADR`).toBe(true);
      }
    }
    // Rule 3: the fixed list sentence, from "fixed list of operations:" to "All six".
    const rule = /fixed list of operations: (.*?)\. All six/s.exec(ADR);
    expect(rule).not.toBeNull();
    const listed = [...(rule?.[1] ?? "").matchAll(/`([^`]+)`/g)].map((match) => match[1]);
    expect(listed).toHaveLength(6);
    expect(district.execute_read_operations).toEqual(listed);
    // The TIP-405 hook list names the same booking tools.
    const hook = /Cover this tool list.*?District (.*?); Swiggy (.*?)\. The hook/s.exec(ADR);
    const names = (text: string | undefined): string[] => [...(text ?? "").matchAll(/`([a-z_]+)`/g)].map((match) => match[1] ?? "");
    expect(names(hook?.[1]).filter((name) => name !== "execute")).toEqual(district.booking_tools);
    expect(names(hook?.[2])).toEqual(swiggy.booking_tools);
  });
});

describe("item 1: never_tools", () => {
  it("lists the ADR-004 never tools, and no read tool is one of them", () => {
    for (const provider of providers) {
      for (const tool of provider.read_tools) expect(provider.never_tools).not.toContain(tool);
    }
    expect(district.never_tools).toEqual(expect.arrayContaining(["pay", "cancel_payment", "generate_otp", "validate_otp", "resend_otp", "payment_options", "payment_status"]));
    expect(swiggy.never_tools).toEqual(["book_table", "create_cart", "confirm_order", "check_payment_status"]);
    expect(district.never_tools).not.toContain("act");
  });

  it("keeps every never tool of the ADR in the ADR text (drift)", () => {
    for (const name of [...district.never_tools, ...swiggy.never_tools]) expect(ADR.includes(`\`${name}\``), name).toBe(true);
  });
});

describe("item 2 and 3: state-changing names and the hand-off app", () => {
  it("allows act only as a booking tool and execute only as a read tool in the real config", () => {
    for (const provider of providers) {
      expect(provider.read_tools).not.toContain("act");
      expect(provider.never_tools).not.toContain("act");
      expect(provider.booking_tools).not.toContain("execute");
      expect(provider.never_tools).not.toContain("execute");
      expect(provider.execute_read_operations ?? []).not.toContain("consumer.table_cart");
      expect(provider.execute_read_operations ?? []).not.toContain("consumer.table_checkout");
    }
  });

  it("names the hand-off app of Swiggy as the fixed value", () => {
    expect(swiggy.modes.tables).toEqual({ mode: "handoff", app: "Swiggy" });
    expect(HANDOFF_APPS).toEqual({ district: "District", swiggy: "Swiggy" });
    expect(Object.isFrozen(HANDOFF_APPS)).toBe(true);
  });
});

describe("parseAgentProviders (item 4)", () => {
  it("accepts a valid provider and returns it frozen", () => {
    const parsed = parseAgentProviders([BASE]);
    expect(parsed[0]?.server).toBe("p-server");
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it("accepts a hand-off to the fixed app of the provider (item 3)", () => {
    expect(() => parseAgentProviders([{ ...BASE, id: "swiggy", booking_tools: ["n"], modes: { tables: { mode: "handoff", app: "Swiggy" } } }])).not.toThrow();
    expect(() => parseAgentProviders([{ ...BASE, id: "district", booking_tools: ["n"], modes: { tables: { mode: "handoff", app: "District" } } }])).not.toThrow();
  });

  it.each([
    ["a mode that is not known", { ...BASE, modes: { tables: { mode: "auto_book" } } }],
    ["a hand-off with no app name", { ...BASE, modes: { tables: { mode: "handoff" } } }],
    ["a hand-off with free text for the app (item 3)", { ...BASE, id: "swiggy", booking_tools: ["n"], modes: { tables: { mode: "handoff", app: "Click here: example" } } }],
    ["a hand-off app of another provider (item 3)", { ...BASE, id: "swiggy", booking_tools: ["n"], modes: { tables: { mode: "handoff", app: "District" } } }],
    ["a hand-off for a provider with no fixed app (item 3)", { ...BASE, booking_tools: ["n"], modes: { tables: { mode: "handoff", app: "Swiggy" } } }],
    ["a never tool list that is missing (item 1)", { ...BASE, never_tools: undefined }],
    ["an empty never tool list (item 1)", { ...BASE, never_tools: [] }],
    ["a read tool that is a never tool (item 1)", { ...BASE, read_tools: ["n"] }],
    ["a repeated never tool", { ...BASE, never_tools: ["n", "n"] }],
    ["act as a read tool (item 2)", { ...BASE, read_tools: ["act"], booking_tools: ["b"] }],
    ["act as a never tool (item 2)", { ...BASE, ...WITH_OPS, never_tools: ["act"] }],
    ["execute as a booking tool (item 2)", { ...BASE, read_tools: ["a"], booking_tools: ["execute"] }],
    ["execute as a never tool (item 2)", { ...BASE, never_tools: ["execute"] }],
    ["the cart as a read operation (item 2)", { ...BASE, ...WITH_OPS, execute_read_operations: ["consumer.table_cart"] }],
    ["a read operation that starts with the cart name (ruling 9)", { ...BASE, ...WITH_OPS, execute_read_operations: ["consumer.table_cart2"] }],
    ["a read operation that starts with the cart name and a dot (ruling 9)", { ...BASE, ...WITH_OPS, execute_read_operations: ["consumer.table_cart.v2"] }],
    ["a read operation that starts with the checkout name (ruling 9)", { ...BASE, ...WITH_OPS, execute_read_operations: ["consumer.table_checkout_x"] }],
    ["an act operation that is not the checkout (ruling 9)", { ...BASE, ...WITH_OPS, act_operations: ["consumer.table_cart"] }],
    ["an act operation with another name (ruling 9)", { ...BASE, ...WITH_OPS, act_operations: ["consumer.x"] }],
    ["a hand-off provider with a booking tool that is not a never tool (ruling 9)", { ...BASE, id: "swiggy", booking_tools: ["b", "c"], never_tools: ["b"], modes: { tables: { mode: "handoff", app: "Swiggy" } } }],
    ["a hand-off for the id constructor (ruling 9)", { ...BASE, id: "constructor", booking_tools: ["n"], modes: { tables: { mode: "handoff", app: "Swiggy" } } }],
    ["the checkout as a read operation (item 2)", { ...BASE, ...WITH_OPS, execute_read_operations: ["consumer.table_checkout"], act_operations: ["consumer.table_checkout"] }],
    ["a purpose with no mode", { ...BASE, purposes: ["tables", "events"] }],
    ["a mode for a purpose that is not listed", { ...BASE, modes: { tables: { mode: "read_only" }, events: { mode: "read_only" } } }],
    ["an unknown purpose", { ...BASE, purposes: ["rides"], modes: { rides: { mode: "read_only" } } }],
    ["an extra field", { ...BASE, extra: 1 }],
    ["a read tool that is a booking tool", { ...BASE, read_tools: ["b"] }],
    [
      "an operation that is an act operation",
      { ...BASE, read_tools: ["execute"], booking_tools: ["act"], execute_read_operations: ["consumer.x"], act_operations: ["consumer.x"] },
    ],
    ["execute with no operation list", { ...BASE, read_tools: ["execute"] }],
    ["an operation list without execute", { ...BASE, execute_read_operations: ["consumer.x"] }],
    ["act with no act operations", { ...BASE, booking_tools: ["act"] }],
    ["act operations without act", { ...BASE, act_operations: ["consumer.table_checkout"] }],
    ["a tool name with a capital", { ...BASE, read_tools: ["Act"] }],
    ["a tool name with a trailing space", { ...BASE, read_tools: ["act "] }],
    ["a tool name with a leading space", { ...BASE, read_tools: [" act"] }],
    ["a tool name with a tab", { ...BASE, read_tools: ["act\t"] }],
    ["a tool name with a new line", { ...BASE, read_tools: ["act\n"] }],
    ["a full-width tool name", { ...BASE, read_tools: ["\uff41\uff43\uff54"] }],
    ["a tool name with a Cyrillic letter", { ...BASE, read_tools: ["\u0430ct"] }],
    ["a tool name with a zero-width space", { ...BASE, read_tools: ["a\u200bct"] }],
    ["a tool name with the mcp__ prefix", { ...BASE, read_tools: ["mcp__district__act"] }],
    ["a tool name of white space", { ...BASE, read_tools: [" "] }],
    ["an operation with a capital", { ...BASE, read_tools: ["execute"], booking_tools: ["act"], execute_read_operations: ["consumer.X"], act_operations: ["consumer.table_checkout"] }],
    ["an operation with a trailing space", { ...BASE, read_tools: ["execute"], booking_tools: ["act"], execute_read_operations: ["consumer.x "], act_operations: ["consumer.table_checkout"] }],
    ["an operation with no dot", { ...BASE, read_tools: ["execute"], booking_tools: ["act"], execute_read_operations: ["search"], act_operations: ["consumer.table_checkout"] }],
    ["a repeated read tool", { ...BASE, read_tools: ["a", "a"] }],
    ["a repeated booking tool", { ...BASE, booking_tools: ["b", "b"] }],
    ["a repeated operation", { ...BASE, read_tools: ["execute"], booking_tools: ["act"], execute_read_operations: ["consumer.x", "consumer.x"], act_operations: ["consumer.table_checkout"] }],
    ["a duplicate id", [BASE, BASE]],
    ["a duplicate server", [BASE, { ...BASE, id: "qq" }]],
    ["an empty tool name", { ...BASE, read_tools: [""] }],
  ])("fails the load for %s", (_label, value) => {
    expect(() => parseAgentProviders(Array.isArray(value) ? value : [value])).toThrow();
  });

  it("property: any overlap of read tools with booking tools fails, no overlap passes", () => {
    // Prefixes keep generated names apart from the fixed names of BASE.
    const name = fc.stringMatching(/^[a-z_]{1,8}$/).map((value) => `t_${value}`);
    fc.assert(
      fc.property(fc.uniqueArray(name, { minLength: 1, maxLength: 4 }), fc.uniqueArray(name, { minLength: 1, maxLength: 4 }), (read, booking) => {
        const overlaps = read.some((tool) => booking.includes(tool));
        const run = (): unknown => parseAgentProviders([{ ...BASE, read_tools: read, booking_tools: booking }]);
        if (overlaps) expect(run).toThrow();
        else expect(run).not.toThrow();
      }),
    );
  });

  it("every read item of the real config is outside its booking lists", () => {
    for (const provider of providers) {
      for (const tool of provider.read_tools) expect(provider.booking_tools).not.toContain(tool);
      for (const operation of provider.execute_read_operations ?? []) expect(provider.act_operations ?? []).not.toContain(operation);
    }
  });
});

describe("parseAgentPriority (item 3)", () => {
  const ok = { tables: [{ provider: "pp" }], events: [{ provider: "pp" }] };
  const both = { ...BASE, purposes: ["tables", "events"], modes: { tables: { mode: "read_only" }, events: { mode: "read_only" } } };

  it("accepts steps for providers that serve the purpose", () => {
    expect(parseAgentPriority(ok, parseAgentProviders([both]))).toEqual(ok);
  });

  it("fails for an unknown provider and for a provider that does not serve the purpose", () => {
    expect(() => parseAgentPriority({ ...ok, tables: [{ provider: "x" }] }, parseAgentProviders([both]))).toThrow();
    expect(() => parseAgentPriority(ok, parseAgentProviders([BASE]))).toThrow();
  });

  it("fails for a fallback that is not call to book", () => {
    expect(() => parseAgentPriority({ ...ok, tables: [{ fallback: "other", tools: ["a"] }] }, parseAgentProviders([both]))).toThrow();
  });
});

describe("round 2 hardening", () => {
  const second = { ...BASE, id: "qq", server: "q-server" };

  it("refuses a read name of one provider that is a booking name of another", () => {
    expect(() => parseAgentProviders([BASE, { ...second, read_tools: ["b"], booking_tools: ["c"] }])).toThrow();
    expect(() => parseAgentProviders([BASE, { ...second, read_tools: ["c"], booking_tools: ["a"] }])).toThrow();
    // A read name of one provider that is a never name of another.
    expect(() => parseAgentProviders([BASE, { ...second, read_tools: ["n"], booking_tools: ["c"], never_tools: ["m"] }])).toThrow();
    const ops = { read_tools: ["execute"], booking_tools: ["act"] };
    expect(() =>
      parseAgentProviders([
        { ...BASE, ...ops, execute_read_operations: ["consumer.x"], act_operations: ["consumer.table_checkout"] },
        { ...second, ...ops, execute_read_operations: ["consumer.table_checkout"], act_operations: ["consumer.table_checkout"] },
      ]),
    ).toThrow();
    expect(() => parseAgentProviders([BASE, { ...second, read_tools: ["c"], booking_tools: ["d"] }])).not.toThrow();
  });

  it("deep-freezes providers, lists and priority, and a write throws", () => {
    const first = district;
    expect(Object.isFrozen(first)).toBe(true);
    expect(Object.isFrozen(first.read_tools)).toBe(true);
    expect(Object.isFrozen(first.booking_tools)).toBe(true);
    expect(Object.isFrozen(first.execute_read_operations)).toBe(true);
    expect(Object.isFrozen(first.never_tools)).toBe(true);
    expect(() => (first.never_tools).push("act")).toThrow();
    expect(() => (swiggy.never_tools).splice(0, 1)).toThrow();
    expect(Object.isFrozen(first.modes)).toBe(true);
    expect(Object.isFrozen(first.modes.tables)).toBe(true);
    expect(() => (first.booking_tools).splice(0, 1)).toThrow();
    expect(() => (first.read_tools).push("act")).toThrow();
    const priority = regionAgentPriority("in");
    expect(Object.isFrozen(priority)).toBe(true);
    expect(Object.isFrozen(priority.tables)).toBe(true);
    expect(Object.isFrozen(priority.tables[0])).toBe(true);
    expect(() => (priority.tables as unknown[]).unshift({ provider: "swiggy" })).toThrow();
    expect(first.booking_tools).toEqual(["act", "pay", "cancel_payment"]);
  });

  it("an unknown region cannot change another unknown region", () => {
    expect(() => (regionAgentPriority("zz").tables as unknown[]).push({ provider: "x" })).toThrow();
    expect(() => (regionAgentProviders("zz") as unknown[]).push({})).toThrow();
    expect(regionAgentPriority("yy")).toEqual({ tables: [], events: [] });
    expect(regionAgentProviders("yy")).toEqual([]);
  });

  describe("priority", () => {
    const both = { ...BASE, purposes: ["tables", "events"], modes: { tables: { mode: "read_only" }, events: { mode: "read_only" } } };
    const fallback = { fallback: "call_to_book", tools: ["place_lookup", "call_script"] };
    const providers = (): readonly AgentProvider[] => parseAgentProviders([both]);

    it("accepts the exact fallback under tables", () => {
      expect(() => parseAgentPriority({ tables: [{ provider: "pp" }, fallback], events: [{ provider: "pp" }] }, providers())).not.toThrow();
    });

    it.each([
      ["a provider twice in one list", { tables: [{ provider: "pp" }, { provider: "pp" }], events: [{ provider: "pp" }] }],
      ["the fallback under events", { tables: [{ provider: "pp" }], events: [{ provider: "pp" }, fallback] }],
      ["the fallback twice", { tables: [{ provider: "pp" }, fallback, fallback], events: [{ provider: "pp" }] }],
      ["other fallback tools", { tables: [{ provider: "pp" }, { ...fallback, tools: ["book_table"] }], events: [{ provider: "pp" }] }],
      ["an extra fallback tool", { tables: [{ provider: "pp" }, { ...fallback, tools: ["place_lookup", "call_script", "x"] }], events: [{ provider: "pp" }] }],
      ["the fallback tools in another order", { tables: [{ provider: "pp" }, { ...fallback, tools: ["call_script", "place_lookup"] }], events: [{ provider: "pp" }] }],
    ])("refuses %s", (_label, raw) => {
      expect(() => parseAgentPriority(raw, providers())).toThrow();
    });
  });
});
