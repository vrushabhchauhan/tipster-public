// Proves the eslint network rules for src/ (eslint.config.mjs) fail on bad code.
// Each case lints a snippet as if it were src/env.ts (a real file, so typed linting
// can resolve it), with the project config. The file on disk does not change.
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const coreDir = fileURLToPath(new URL("..", import.meta.url));
const SRC_FILE = fileURLToPath(new URL("../src/env.ts", import.meta.url));
const TEST_FILE = fileURLToPath(new URL("./live-gate.test.ts", import.meta.url));

const eslint = new ESLint({ cwd: coreDir });

async function ruleIds(code: string, filePath = SRC_FILE): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((message) => message.ruleId ?? "fatal");
}

// The first typed lint builds the TypeScript program. Under a full parallel run it took more than
// the 20 s default once (TIP-204), so this file gets 60 s per test.
describe("eslint network rules in src/", { timeout: 60_000 }, () => {
  it("rejects the global fetch", async () => {
    const ids = await ruleIds('export const response = await fetch("https://example.test/");\n');
    expect(ids).toContain("no-restricted-globals");
  });

  it("rejects globalThis.fetch", async () => {
    const ids = await ruleIds('export const response = await globalThis.fetch("https://example.test/");\n');
    expect(ids).toContain("no-restricted-properties");
  });

  it.each(["node:http", "https", "node:net"])("rejects an import of %s", async (name) => {
    const ids = await ruleIds(`import * as raw from "${name}";\nexport const keep = raw;\n`);
    expect(ids).toContain("no-restricted-imports");
  });

  it.each([
    ["new Agent", 'import { Agent } from "undici";\nexport const a = new Agent();\n'],
    ["new Pool", 'import { Pool } from "undici";\nexport const p = new Pool("https://example.test");\n'],
    ["new Client", 'import { Client } from "undici";\nexport const c = new Client("https://example.test");\n'],
    ["new undici.Agent", 'import * as undici from "undici";\nexport const a = new undici.Agent();\n'],
    [
      "a dispatcher option",
      'import { Agent, fetch } from "undici";\ndeclare const d: Agent;\nexport const r = await fetch("https://example.test/", { dispatcher: d });\n',
    ],
    [
      "a quoted dispatcher option",
      'import { Agent, request } from "undici";\ndeclare const d: Agent;\nexport const r = await request("https://example.test/", { "dispatcher": d });\n',
    ],
    ["a dispatcher assignment", "export const options: Record<string, unknown> = {};\noptions.dispatcher = null;\n"],
  ])("rejects %s", async (_label, code) => {
    const ids = await ruleIds(code);
    expect(ids).toContain("no-restricted-syntax");
  });

  it("rejects node:child_process outside the trvl process runner, and allows it there (TIP-211)", async () => {
    const code = 'import { spawn } from "node:child_process";\nexport const start = spawn;\n';
    expect(await ruleIds(code)).toContain("no-restricted-imports");
    expect(await ruleIds(code.replace("node:child_process", "child_process"))).toContain("no-restricted-imports");
    const runner = fileURLToPath(new URL("../src/providers/trvl/process.ts", import.meta.url));
    expect(await ruleIds(code, runner)).not.toContain("no-restricted-imports");
  });

  it.each([
    ["a dynamic import of node:child_process", 'export const m = await import("node:child_process");\n'],
    ["a dynamic import of worker_threads", 'export const m = await import("worker_threads");\n'],
    ["a require of cluster", 'declare function require(name: string): unknown;\nexport const m = require("node:cluster");\n'],
  ])("rejects %s in src/, also in the trvl runner (M2-CEO-16)", async (_label, code) => {
    expect(await ruleIds(code)).toContain("no-restricted-syntax");
    const runner = fileURLToPath(new URL("../src/providers/trvl/process.ts", import.meta.url));
    expect(await ruleIds(code, runner)).toContain("no-restricted-syntax");
  });

  it.each(["node:worker_threads", "cluster"])("rejects a static import of %s in src/", async (name) => {
    expect(await ruleIds(`import * as m from "${name}";\nexport const keep = m;\n`)).toContain("no-restricted-imports");
  });

  it("rejects setGlobalDispatcher outside src/net/guard.ts, and allows it there", async () => {
    const code = 'import { setGlobalDispatcher, Agent } from "undici";\nexport const set = setGlobalDispatcher;\nexport type A = Agent;\n';
    expect(await ruleIds(code)).toContain("no-restricted-imports");
    const guard = fileURLToPath(new URL("../src/net/guard.ts", import.meta.url));
    expect(await ruleIds(code, guard)).not.toContain("no-restricted-imports");
  });

  it("accepts fetch imported from undici", async () => {
    const ids = await ruleIds(
      'import { fetch } from "undici";\nexport const response = await fetch("https://example.test/");\n',
    );
    expect(ids).toEqual([]);
  });

  it("does not apply the rule to tests, which may probe the global fetch", async () => {
    const ids = await ruleIds('export const response = await fetch("https://example.test/");\n', TEST_FILE);
    expect(ids).not.toContain("no-restricted-globals");
  });
});
