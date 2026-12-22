#!/usr/bin/env node
// TIP-002: plugin skeleton check.
//
// 1. Runs `claude plugin validate --strict` on the plugin and on the
//    marketplace, and checks the exact success text (with either symbol form).
// 2. Runs it on a temporary copy of the plugin that has one unknown field,
//    and checks that --strict fails with the exact failure text. This proves
//    that check 1 can fail.
// 3. Checks that plugin/.mcp.json has no "tmp-http-check" server and that the
//    tipster-core env holds only ${...} references (no literal secrets).
// 4. Checks that the tipster-core env sets no developer or test switch
//    (TIPSTER_ALLOW_LIVE, TIPSTER_FIXTURE_MODE, NODE_ENV), and that the
//    live_prices userConfig option is off by default (TIP-220).
//
// Usage: node scripts/validate-plugin.mjs
// Exit code 0 when every check passes, 1 when a check fails.
// No npm dependencies. Needs the `claude` CLI on PATH.

import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

// Result lines printed by `claude plugin validate` (Claude Code 2.1.318). The
// symbol depends on the console: a Unicode console shows ✔ ✘ ⚠, and Windows
// PowerShell 5.1 shows √ × ‼. Each pattern accepts both forms, and the text
// after the symbol must match exactly.
const SUCCESS_LINE = "Validation passed";
const SUCCESS = /^[✔√] Validation passed$/;
const STRICT_FAIL_LINE = "Validation failed (--strict treats warnings as errors)";
const STRICT_FAIL = /^[✘×] Validation failed \(--strict treats warnings as errors\)$/;
// A manifest warning block starts with this line. The separate
// "⚠ Found N plugin directory warning(s):" block is advisory: it is about
// Anthropic's public plugin directory and does not change the result.
const MANIFEST_WARNING = /^[⚠‼] Found \d+ warnings?:$/;

const failures = [];

function fail(message) {
  failures.push(message);
  console.error(`FAIL: ${message}`);
}

function pass(message) {
  console.log(`ok: ${message}`);
}

// Validate targets must stay constants in this script ("plugin", "."). The
// command runs through a shell, so a target must never come from input.
const SAFE_TARGET = /^[\w.-]+$/;

function validate(target, cwd) {
  if (!SAFE_TARGET.test(target)) {
    throw new Error(`unsafe validate target: ${JSON.stringify(target)}`);
  }
  // One command string with a shell: on Windows the npm shim is claude.cmd,
  // which needs a shell.
  const result = spawnSync(`claude plugin validate --strict "${target}"`, {
    cwd,
    encoding: "utf8",
    shell: true,
  });
  if (result.error) {
    fail(`could not run claude: ${result.error.message}`);
    return { status: -1, output: "", lines: [] };
  }
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  const lines = output.split(/\r?\n/).map((line) => line.trim());
  return { status: result.status, output, lines };
}

function expectPass(target) {
  const { status, output, lines } = validate(target, repoRoot);
  if (status !== 0) {
    fail(`validate --strict ${target} exited ${status}:\n${output}`);
  } else if (!lines.some((line) => SUCCESS.test(line))) {
    fail(`validate --strict ${target}: no line "${SUCCESS_LINE}":\n${output}`);
  } else if (lines.some((line) => MANIFEST_WARNING.test(line))) {
    fail(`validate --strict ${target} printed a manifest warning:\n${output}`);
  } else {
    pass(`validate --strict ${target}: "${SUCCESS_LINE}"`);
  }
}

function expectStrictFailOnWarning() {
  const dir = mkdtempSync(join(tmpdir(), "tipster-validate-"));
  try {
    // dereference: false copies symlinks as links, never their targets.
    cpSync(join(repoRoot, "plugin"), join(dir, "plugin"), {
      recursive: true,
      dereference: false,
    });
    const manifestPath = join(dir, "plugin", ".claude-plugin", "plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.homepageUrl = "https://example.com"; // unknown top-level field
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
    const { status, output, lines } = validate("plugin", dir);
    if (status === 1 && lines.some((line) => STRICT_FAIL.test(line))) {
      pass(`validate --strict fails on an unknown field: "${STRICT_FAIL_LINE}"`);
    } else {
      fail(`validate --strict did not fail on an unknown field (exit ${status}):\n${output}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function readJson(relativePath) {
  try {
    return JSON.parse(readFileSync(join(repoRoot, relativePath), "utf8"));
  } catch (error) {
    fail(`cannot read ${relativePath}: ${error.message}`);
    return {};
  }
}

// 1. The plugin and the marketplace validate with no manifest warnings.
expectPass("plugin");
expectPass(".");

// 2. The check itself can fail.
expectStrictFailOnWarning();

// 3. The throwaway check-10 server is not in the committed config.
const mcp = readJson("plugin/.mcp.json");
const servers = mcp.mcpServers ?? mcp;
if ("tmp-http-check" in servers) {
  fail('plugin/.mcp.json still has "tmp-http-check" (remove it before commit)');
} else {
  pass('plugin/.mcp.json has no "tmp-http-check"');
}

// 4. Every value in the tipster-core env is a reference, never a literal.
const env = servers["tipster-core"]?.env ?? {};
if (Object.keys(env).length === 0) {
  fail("tipster-core has no env block");
}
for (const [key, value] of Object.entries(env)) {
  if (!/^\$\{[A-Za-z_.]+\}$/.test(value)) {
    fail(`tipster-core env ${key} is not a \${...} reference`);
  }
}

// 5. Sensitive userConfig options have no default value.
const manifest = readJson("plugin/.claude-plugin/plugin.json");
for (const [key, option] of Object.entries(manifest.userConfig ?? {})) {
  if (option.sensitive && "default" in option) {
    fail(`userConfig ${key} is sensitive but has a default`);
  }
}

// 6. The plugin never sets a developer or test switch (TIP-220). Live calls for a user come
//    only from the Live prices setting, which is off by default.
for (const name of ["TIPSTER_ALLOW_LIVE", "TIPSTER_FIXTURE_MODE", "NODE_ENV"]) {
  if (name in env) {
    fail(`tipster-core env sets ${name}`);
  }
}
if (manifest.userConfig?.live_prices?.default !== false) {
  fail("userConfig live_prices is not off by default");
}

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed.`);
  process.exit(1);
}
pass("tipster-core env holds only ${...} references");
pass("sensitive userConfig options have no default");
pass("tipster-core env sets no developer or test switch, and Live prices is off by default");
console.log("\nAll plugin checks passed.");
