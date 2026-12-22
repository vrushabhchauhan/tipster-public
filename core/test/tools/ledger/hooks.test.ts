// M1-CEO-8: the plugin PreToolUse hook matches trip_delete and trip_export, and only ever
// returns "ask". Static checks on plugin/hooks/hooks.json, plus one run of the hook script.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HOOKS_DIR = fileURLToPath(new URL("../../../../plugin/hooks/", import.meta.url));
const PLUGIN_ROOT = fileURLToPath(new URL("../../../../plugin", import.meta.url));

// Claude Code names a plugin MCP tool mcp__plugin_<plugin>_<server>__<tool> (docs/notes/tip-002.md).
const GATED = ["mcp__plugin_tipster_tipster-core__trip_delete", "mcp__plugin_tipster_tipster-core__trip_export"];

interface CommandHook {
  type: string;
  command: string;
  args?: string[];
  timeout?: number;
  onFailure?: string;
}

interface HooksFile {
  description?: string;
  hooks: Record<string, { matcher: string; hooks: CommandHook[] }[]>;
}

const raw = readFileSync(`${HOOKS_DIR}hooks.json`, "utf8");
const hooks = JSON.parse(raw) as HooksFile;
const script = readFileSync(`${HOOKS_DIR}ask-user.mjs`, "utf8");

/** The plugin name and the server name that build the tool names. */
function pluginNames(): { plugin: string; servers: string[] } {
  const manifest = JSON.parse(readFileSync(`${PLUGIN_ROOT}/.claude-plugin/plugin.json`, "utf8")) as { name: string };
  const mcp = JSON.parse(readFileSync(`${PLUGIN_ROOT}/.mcp.json`, "utf8")) as { mcpServers: Record<string, unknown> };
  return { plugin: manifest.name, servers: Object.keys(mcp.mcpServers) };
}

describe("plugin/hooks/hooks.json", () => {
  it("has no BOM and only a PreToolUse event", () => {
    expect(raw.charCodeAt(0)).not.toBe(0xfeff);
    expect(Object.keys(hooks.hooks)).toEqual(["PreToolUse"]);
  });

  it("builds the gated tool names from the plugin and server names", () => {
    const { plugin, servers } = pluginNames();
    expect(servers).toContain("tipster-core");
    expect(GATED).toEqual([`mcp__plugin_${plugin}_tipster-core__trip_delete`, `mcp__plugin_${plugin}_tipster-core__trip_export`]);
  });

  it("matches exactly trip_delete and trip_export by their full names", () => {
    // The booking hook (TIP-404) is a second entry. Its own test is core/test/plugin/booking-hook.test.ts.
    const entries = (hooks.hooks.PreToolUse ?? []).filter((candidate) => candidate.hooks[0]?.args?.[0]?.endsWith("/ask-user.mjs") === true);
    expect(entries).toHaveLength(1);
    const [entry] = entries;
    // Only letters, digits, _, - and | make an exact-name list, not a regular expression.
    expect(entry?.matcher).toMatch(/^[A-Za-z0-9_|-]+$/);
    expect(entry?.matcher.split("|").sort()).toEqual([...GATED].sort());
  });

  it("runs the ask script in exec form and blocks the call when the hook fails", () => {
    const [entry] = hooks.hooks.PreToolUse ?? [];
    expect(entry?.hooks).toEqual([
      {
        type: "command",
        command: "node",
        args: ["${CLAUDE_PLUGIN_ROOT}/hooks/ask-user.mjs"],
        timeout: 10,
        onFailure: "block",
      },
    ]);
  });

  it("never names another permission decision", () => {
    for (const word of ["allow", "deny", "defer", "approve", "block"]) {
      expect(script).not.toContain(`"${word}"`);
    }
    // "block" in hooks.json is only the onFailure value.
    for (const word of ["allow", "deny", "defer", "approve", "permissionDecision"]) {
      expect(raw).not.toContain(`"${word}"`);
    }
    expect(script.match(/permissionDecision:/g)).toHaveLength(1);
  });

  it("prints one fixed ask decision whatever the input", () => {
    for (const input of ["", '{"tool_name":"mcp__plugin_tipster_tipster-core__trip_delete","tool_input":{"confirm":true}}']) {
      const run = spawnSync(process.execPath, [`${HOOKS_DIR}ask-user.mjs`], { input, encoding: "utf8" });
      expect(run.status).toBe(0);
      expect(run.stderr).toBe("");
      expect(JSON.parse(run.stdout)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "ask",
          permissionDecisionReason: expect.stringContaining("needs your yes") as string,
        },
      });
    }
  });
});
