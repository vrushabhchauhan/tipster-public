// TIP-404 items 1 to 3 and TIP-405 items 4 and 5: the SEC-1 PreToolUse hook for the booking tools of
// District and Swiggy Dineout.
// - hooks.json has a second entry for these tools, in exec form with onFailure block.
// - The matcher covers the booking tools under any server name, and `execute` of any server whose name
//   contains "district" in any case. No tool of tipster-core matches.
// - The script asks for every matched tool, except District `execute` with a read operation. It never allows.
// - The tool names and read operations of the hook equal the TIP-401 config (drift test).
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { regionAgentProviders } from "../../src/regions/index.js";
import { session } from "../tools/ledger/support.js";

const HOOKS_DIR = fileURLToPath(new URL("../../../plugin/hooks/", import.meta.url));
const read = (name: string): string => readFileSync(`${HOOKS_DIR}${name}`, "utf8").replaceAll("\r\n", "\n");

interface Config {
  booking_tools: string[];
  login_tools: string[];
  read_gates: { tool: string; server_contains: string; operations: string[] }[];
}
interface HooksFile {
  hooks: Record<string, { matcher: string; hooks: Record<string, unknown>[] }[]>;
}

const config = JSON.parse(read("booking-tools.json")) as Config;
const hooksFile = JSON.parse(read("hooks.json")) as HooksFile;
const entry = (hooksFile.hooks.PreToolUse ?? []).find((candidate) => JSON.stringify(candidate.hooks).includes("booking-gate.mjs"));
const providers = regionAgentProviders("in");

/** The short names of the booking tools of the config, in order, with no repeat. */
function configTools(): string[] {
  return [...new Set(providers.flatMap((provider) => provider.booking_tools))];
}

/** The login tools: the never tools of the config that send a code or sign in (ruling 8). */
function loginTools(): string[] {
  return [...new Set(providers.flatMap((provider) => provider.never_tools.filter((tool) => tool.endsWith("_otp"))))];
}

/** The matcher that the config asks for: the booking and login tools and `execute`, under any server name (rulings 3 and 8). */
function expectedMatcher(): string {
  const gates = config.read_gates.map((gate) => gate.tool);
  return `^mcp__.+__(?:${[...config.booking_tools, ...config.login_tools, ...gates].join("|")})$`;
}

/** Whether Claude Code would match a tool name, read two ways: a search, and a full match (the rules of the docs are unverified). */
function matches(name: string): boolean {
  const matcher = entry?.matcher ?? "(?!)";
  const search = new RegExp(matcher).test(name);
  const full = new RegExp(`^(?:${matcher})$`).test(name);
  expect(full, `search and full match agree for ${JSON.stringify(name)}`).toBe(search);
  return search;
}

/** Runs the script the way Claude Code does: tool input as JSON on stdin. */
function run(input: string): { status: number | null; stdout: string; stderr: string } {
  return spawnSync(process.execPath, [`${HOOKS_DIR}booking-gate.mjs`], { input, encoding: "utf8" });
}
const call = (tool: string, toolInput: unknown): string => JSON.stringify({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: toolInput });
const ASK = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: expect.stringContaining("Approve only if you asked") as string } };

describe("item 1: hooks.json", () => {
  it("has a second PreToolUse entry for the booking tools, in exec form, blocking on failure", () => {
    expect(entry).toBeDefined();
    expect(entry?.hooks).toEqual([{ type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/hooks/booking-gate.mjs"], timeout: 10, onFailure: "block" }]);
    expect(hooksFile.hooks.PreToolUse).toHaveLength(2);
  });

  it("builds the matcher from the config: a regular expression that is anchored at both ends", () => {
    expect(entry?.matcher).toBe(expectedMatcher());
    expect(entry?.matcher.startsWith("^")).toBe(true);
    expect(config.login_tools).toEqual(["generate_otp", "validate_otp", "resend_otp"]);
    expect(entry?.matcher.endsWith("$")).toBe(true);
    expect(configTools()).toEqual(["act", "pay", "cancel_payment", "book_table", "create_cart", "confirm_order", "check_payment_status"]);
  });

  it("matches the known names and the same tools under other server names (item 4)", () => {
    for (const server of ["district", "swiggy-dineout", "District", "DISTRICT", "claude_ai_District", "my-district-2", "plugin_x_swiggy", "other", "a_b", "x-y_z"]) {
      for (const tool of configTools()) expect(matches(`mcp__${server}__${tool}`), `${server} ${tool}`).toBe(true);
    }
    // Ruling 3: `execute` asks under any server name, also a connector with a UUID name.
    for (const server of ["district", "District", "DISTRICT", "claude_ai_District", "my-district-2", "plugin_district_x", "dIsTrIcT", "other", "swiggy-dineout", "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b", "events", "d_istrict"]) {
      expect(matches(`mcp__${server}__execute`), server).toBe(true);
    }
    // Ruling 8: the login tools ask under any server name.
    for (const server of ["district", "x", "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b"]) {
      for (const tool of ["generate_otp", "resend_otp", "validate_otp"]) expect(matches(`mcp__${server}__${tool}`), `${server} ${tool}`).toBe(true);
    }
  });

  it("does not match unrelated tools or other tools of a server (extra asks are fine, these are not needed)", () => {
    for (const name of ["mcp__district__search", "mcp__district__payment_options", "mcp__district__payment_status", "mcp__swiggy-dineout__get_restaurant_details", "mcp__swiggy-dineout__report_error", "mcp__district__act_now", "act", "pay", "district__execute", "Bash", "mcp__district__"]) {
      expect(matches(name), name).toBe(false);
    }
  });

  it("property: a name matches when it is mcp__<server>__<booking tool>, or execute under any server", () => {
    const server = fc.stringMatching(/^[A-Za-z0-9_-]{1,12}$/);
    const tools = [...configTools(), "execute", "search", "get_booking_status", "act_", "ACT", "report_error"];
    fc.assert(
      fc.property(server, fc.constantFrom(...tools), (name, tool) => {
        const expected = configTools().includes(tool) || tool === "execute";
        expect(matches(`mcp__${name}__${tool}`), `${name} ${tool}`).toBe(expected);
      }),
    );
  });

  it("matches no tool name of tipster-core (item 5: no false ask on Tipster's own tools)", async () => {
    const tools = ((await (await session()).client.request("tools/list", {})).result as { tools: { name: string }[] }).tools;
    expect(tools.length).toBeGreaterThan(10);
    for (const tool of tools) {
      expect(matches(tool.name), tool.name).toBe(false);
      // The name that Claude Code builds for the plugin server.
      expect(matches(`mcp__plugin_tipster_tipster-core__${tool.name}`), tool.name).toBe(false);
    }
  });
});

describe("item 3: drift", () => {
  it("booking-tools.json holds the tool names and the District read operations of the config", () => {
    expect(config.booking_tools).toEqual(configTools());
    expect(config.login_tools).toEqual(loginTools());
    const district = providers.find((provider) => provider.id === "district");
    expect(config.read_gates).toEqual([{ tool: "execute", server_contains: district?.server, operations: [...(district?.execute_read_operations ?? [])] }]);
    // The server text is lower case: the hook lower-cases the server name before it looks for it.
    expect(config.read_gates[0]?.server_contains).toBe(config.read_gates[0]?.server_contains.toLowerCase());
    // No other provider has read operations: a new one must be added to the hook file too.
    expect(providers.filter((provider) => provider.execute_read_operations !== undefined)).toHaveLength(config.read_gates.length);
  });

  it("keeps consumer.table_cart and consumer.table_checkout out of the read list", () => {
    const operations = config.read_gates.flatMap((gate) => gate.operations);
    expect(operations).not.toContain("consumer.table_cart");
    expect(operations).not.toContain("consumer.table_checkout");
  });
});

describe("item 2: the script", () => {
  it("asks for every matched tool with no input detail", () => {
    const names = ["district", "swiggy-dineout", "District", "other-server"].flatMap((server) => [...config.booking_tools, ...config.login_tools].map((tool) => `mcp__${server}__${tool}`));
    for (const tool of names) {
      const result = run(call(tool, { operation: "consumer.table_slots" }));
      expect(result.status).toBe(0);
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(ASK);
    }
  });

  it("asks for act, even with the table_checkout operation or a read operation", () => {
    for (const operation of ["consumer.table_checkout", "consumer.table_slots"]) {
      expect(JSON.parse(run(call("mcp__district__act", { operation })).stdout)).toEqual(ASK);
    }
  });

  it("gives no decision for execute with each read operation, also on a server with district in its name", () => {
    for (const tool of ["mcp__district__execute", "mcp__District__execute", "mcp__claude_ai_DISTRICT__execute"]) {
      for (const operation of config.read_gates[0]?.operations ?? []) {
        const result = run(call(tool, { operation, arguments: { res_id: "x" } }));
        expect([result.status, result.stdout, result.stderr], `${tool} ${operation}`).toEqual([0, "", ""]);
      }
    }
  });

  it("asks for act, pay and the Swiggy tools under other server names (item 4)", () => {
    for (const tool of ["mcp__x__generate_otp", "mcp__x__validate_otp", "mcp__x__resend_otp", "mcp__claude_ai_District__act", "mcp__other__pay", "mcp__dine__book_table", "mcp__x__create_cart", "mcp__x__confirm_order", "mcp__x__check_payment_status", "mcp__x__cancel_payment"]) {
      expect(JSON.parse(run(call(tool, { operation: "consumer.table_slots" })).stdout), tool).toEqual(ASK);
    }
  });

  it("asks for execute with the cart, another operation, a missing or odd operation", () => {
    for (const toolInput of [{ operation: "consumer.table_cart" }, { operation: "consumer.table_checkout" }, {}, { operation: null }, { operation: 5 }, { operation: ["consumer.table_slots"] }, { operation: "consumer.table_slots " }, { operation: "Consumer.table_slots" }, null, "consumer.table_slots", []]) {
      expect(JSON.parse(run(call("mcp__district__execute", toolInput)).stdout), JSON.stringify(toolInput)).toEqual(ASK);
    }
  });

  it("asks when the input cannot be parsed or has no tool name", () => {
    for (const input of ["", "not json", "null", "[]", "{}", '{"tool_name":5}', '{"tool_name":"mcp__district__execute"}', "\u0000"]) {
      expect(JSON.parse(run(input).stdout), input).toEqual(ASK);
    }
  });

  it("asks for execute when the server name has no district, or the name is not exactly mcp__<server>__execute", () => {
    for (const tool of ["mcp__3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b__execute", "mcp__events__execute", "mcp__other__execute", "mcp__swiggy-dineout__execute", "mcp__x__district__execute", "mcp__district__execute2", "mcp__district___execute", "mcp__district__Execute", "mcp__district__execute ", "district__execute", "mcp____execute", "mcp__district__"]) {
      expect(JSON.parse(run(call(tool, { operation: "consumer.table_slots" })).stdout), tool).toEqual(ASK);
    }
  });

  it("never names allow, deny or defer", () => {
    for (const name of ["booking-gate.mjs", "booking-decide.mjs", "hooks.json"]) {
      const text = read(name);
      for (const word of ["allow", "deny", "defer", "approve\""]) expect(text, `${name} ${word}`).not.toContain(`"${word}`);
    }
    expect(read("booking-gate.mjs").match(/permissionDecision:/g)).toHaveLength(1);
  });
});

describe("item 2: a broken install still asks (RT-6, R3)", () => {
  /** Runs a copy of the hooks folder after `damage` changed it. */
  function runDamaged(damage: (dir: string) => void): { status: number | null; stdout: string } {
    const dir = mkdtempSync(`${tmpdir()}/tipster-hook-`);
    try {
      cpSync(HOOKS_DIR, dir, { recursive: true });
      damage(dir);
      const result = spawnSync(process.execPath, [`${dir}/booking-gate.mjs`], { input: call("mcp__district__act", { operation: "consumer.table_checkout" }), encoding: "utf8" });
      return { status: result.status, stdout: result.stdout };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("asks when booking-tools.json is broken, missing or has the wrong shape", () => {
    for (const damage of [(dir: string) => { writeFileSync(`${dir}/booking-tools.json`, "{"); }, (dir: string) => { rmSync(`${dir}/booking-tools.json`); }, (dir: string) => { writeFileSync(`${dir}/booking-tools.json`, "{}"); }]) {
      const result = runDamaged(damage);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(ASK);
    }
  });

  it("asks, with exit 0, when booking-decide.mjs is missing or has a syntax error", () => {
    for (const damage of [(dir: string) => { rmSync(`${dir}/booking-decide.mjs`); }, (dir: string) => { writeFileSync(`${dir}/booking-decide.mjs`, "export function decide( {"); }]) {
      const result = runDamaged(damage);
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual(ASK);
    }
  });

  it("loads the helper inside the try block", () => {
    const text = read("booking-gate.mjs");
    expect(text).not.toMatch(/^import .*booking-decide/m);
    expect(text.indexOf('await import("./booking-decide.mjs")')).toBeGreaterThan(text.indexOf("try {"));
  });
});

describe("item 2: the input fuzz (decide)", () => {
  // The decide module is plain JavaScript without types.
  const load = async (): Promise<(raw: string, cfg: Config) => string> => ((await import(`${HOOKS_DIR}booking-decide.mjs`)) as { decide: (raw: string, cfg: Config) => string }).decide;

  it("gives none only for the exact read tool with an exact read operation, for any input", async () => {
    const decide = await load();
    const operations = new Set(config.read_gates.flatMap((gate) => gate.operations));
    const servers = fc.oneof(fc.constantFrom("district", "District", "DISTRICT", "claude_ai_District", "x-district-y", "other", "swiggy-dineout", "a_b", ""), fc.stringMatching(/^[A-Za-z0-9_-]{0,10}$/));
    const tools = fc.constantFrom(...config.booking_tools, "execute", "search", "Execute", "execute_", "");
    const named = fc.tuple(servers, tools).map(([server, tool]) => `mcp__${server}__${tool}`);
    const toolArb = fc.oneof(named, fc.string(), fc.constant("mcp__district__execute"));
    const operationArb = fc.oneof(fc.constantFrom(...operations), fc.string(), fc.anything());
    fc.assert(
      fc.property(toolArb, operationArb, fc.anything(), (tool, operation, extra) => {
        const verdict = decide(JSON.stringify({ tool_name: tool, tool_input: { operation, extra } }), config);
        const parts = /^mcp__(.+?)__(.+)$/s.exec(tool);
        const isRead = parts?.[2] === "execute" && parts[1]?.toLowerCase().includes("district") === true && typeof operation === "string" && operations.has(operation);
        expect(verdict).toBe(isRead ? "none" : "ask");
      }),
    );
  });

  it("gives ask for any text that is not a tool call, and for a broken config", async () => {
    const decide = await load();
    fc.assert(
      fc.property(fc.string(), (raw) => {
        expect(decide(raw, config)).toBe("ask");
      }),
    );
    fc.assert(
      fc.property(fc.anything(), (value) => {
        expect(decide(JSON.stringify([value]), config)).toBe("ask");
      }),
    );
    expect(decide(call("mcp__district__execute", { operation: "consumer.table_slots" }), {} as Config)).toBe("ask");
    expect(decide(call("mcp__district__execute", { operation: "consumer.table_slots" }), { read_gates: [{ tool: "execute" }] } as unknown as Config)).toBe("ask");
    expect(decide(call("mcp__district__execute", { operation: "consumer.table_slots" }), null as unknown as Config)).toBe("ask");
  });
});
