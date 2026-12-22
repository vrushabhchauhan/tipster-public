// TIP-111 point 1: proves that the ledger network rules in eslint.config.mjs fire. Each case
// lints a snippet as if it were a real ledger file (so typed linting can resolve it), with the
// project config. The files on disk do not change.
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it, vi } from "vitest";

// The first typed lint builds the TypeScript program. Under a full parallel run it took more than
// the 20 s default (TIP-204), so this file gets 60 s per test, as test/lint-network.test.ts does.
vi.setConfig({ testTimeout: 60_000 });

const coreDir = fileURLToPath(new URL("..", import.meta.url));
const at = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

/**
 * One real file in each ledger path of ADR-002 §9 (M1-CEO-23: tools/trip.ts means tools/ledger/),
 * and one in the price cache, which follows the same rules (TIP-203).
 */
const LEDGER_FILES = [at("src/ledger/store/paths.ts"), at("src/tools/ledger/envelope.ts"), at("src/net/cache/cache.ts")];
/** A src/ file outside the ledger, where adapters may use undici through the global dispatcher. */
const OTHER_SRC_FILE = at("src/env.ts");

const eslint = new ESLint({ cwd: coreDir });

async function ruleIds(code: string, filePath: string): Promise<string[]> {
  const [result] = await eslint.lintText(code, { filePath });
  return (result?.messages ?? []).map((message) => message.ruleId ?? "fatal");
}

const NETWORK_MODULES = [
  "node:http",
  "node:https",
  "node:http2",
  "node:net",
  "node:tls",
  "node:dgram",
  "node:dns",
  "node:dns/promises",
  "node:child_process",
  "http",
  "dns",
  "undici",
  "undici/lib/web/fetch/index.js",
];

describe.each(LEDGER_FILES)("eslint ledger network rules in %s", (file) => {
  it.each(NETWORK_MODULES)("rejects a namespace import of %s", async (name) => {
    expect(await ruleIds(`import * as m from "${name}";\nexport const keep = m;\n`, file)).toContain("no-restricted-imports");
  });

  it.each(["node:dns", "undici"])("rejects a named import and a re-export of %s", async (name) => {
    expect(await ruleIds(`import { lookup } from "${name}";\nexport const keep = lookup;\n`, file)).toContain(
      "no-restricted-imports",
    );
    expect(await ruleIds(`export { lookup } from "${name}";\n`, file)).toContain("no-restricted-imports");
  });

  it.each([
    ["fetch", 'export const r = await fetch("https://example.test/");\n'],
    ["WebSocket", 'export const w = new WebSocket("wss://example.test/");\n'],
    ["EventSource", 'export const e = new EventSource("https://example.test/");\n'],
  ])("rejects the global %s", async (_name, code) => {
    expect(await ruleIds(code, file)).toContain("no-restricted-globals");
  });

  it.each(["fetch", "WebSocket", "EventSource"])("rejects globalThis.%s", async (name) => {
    expect(await ruleIds(`export const g: unknown = globalThis.${name};\n`, file)).toContain("no-restricted-properties");
  });

  it.each([
    ["a dynamic import()", 'export const m = await import("node:http");\n'],
    ["require()", 'declare function require(id: string): unknown;\nexport const m = require("node:net");\n'],
    ["new Agent (the src/ rule still applies)", 'import { Agent } from "undici";\nexport const a = new Agent();\n'],
  ])("rejects %s", async (_label, code) => {
    expect(await ruleIds(code, file)).toContain("no-restricted-syntax");
  });

  it("accepts the modules that the ledger uses", async () => {
    const code = [
      'import { randomInt } from "node:crypto";',
      'import { readFile } from "node:fs/promises";',
      'import path from "node:path";',
      'import { z } from "zod";',
      "export const keep = [randomInt, readFile, path, z];",
      "",
    ].join("\n");
    expect(await ruleIds(code, file)).toEqual([]);
  });
});

describe("eslint ledger network rules: TIP-202 clients, budget guard and providers", () => {
  const MODULES = [
    "../../net/clients/firecrawl.js",
    "../../net/clients/index.js",
    "../../net/clients",
    "../../net/budget/guard.js",
    "../../net/budget/usage-log.js",
    "../../providers/firecrawl/costs.js",
  ];

  it.each(MODULES)("a ledger file may not import %s", async (name) => {
    for (const file of LEDGER_FILES) {
      expect(await ruleIds(`import * as m from "${name}";\nexport const keep = m;\n`, file)).toContain("no-restricted-imports");
    }
  });

  it("other src/ files may import the clients", async () => {
    expect(await ruleIds('import * as m from "./net/clients/firecrawl.js";\nexport const keep = m;\n', OTHER_SRC_FILE)).toEqual([]);
  });
});

describe("eslint ledger network rules: scope", () => {
  it("applies only to the ledger: other src/ files may still import fetch from undici", async () => {
    const code = 'import { fetch } from "undici";\nexport const response = await fetch("https://example.test/");\n';
    expect(await ruleIds(code, OTHER_SRC_FILE)).toEqual([]);
    for (const file of LEDGER_FILES) {
      expect(await ruleIds(code, file)).toContain("no-restricted-imports");
    }
  });
});
