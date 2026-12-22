#!/usr/bin/env node
// Packs the plugin into a zip for private testers (Founder decision R-6).
// The zip holds only what Claude Code needs to run Tipster:
//   .claude-plugin/marketplace.json, plugin/ (without plugin/evals/), INSTALL.md.
// Usage: node scripts/pack-test-build.mjs
// Output: release/tipster-<version>-test.zip (release/ is git-ignored).
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "plugin", ".claude-plugin", "plugin.json"), "utf8"));
const version = manifest.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("plugin.json version is not x.y.z");

const name = `tipster-${version}-test`;
const releaseDir = join(root, "release");
const stage = join(releaseDir, name);
const zip = join(releaseDir, `${name}.zip`);

rmSync(stage, { recursive: true, force: true });
rmSync(zip, { force: true });
mkdirSync(stage, { recursive: true });

// Plugin files, without the eval suite (testers do not need it).
const evals = join(root, "plugin", "evals");
cpSync(join(root, "plugin"), join(stage, "plugin"), {
  recursive: true,
  dereference: false,
  filter: (source) => source !== evals && !source.startsWith(evals + sep),
});
cpSync(join(root, ".claude-plugin"), join(stage, ".claude-plugin"), { recursive: true, dereference: false });
cpSync(join(root, "docs", "install-for-testers.md"), join(stage, "INSTALL.md"));

for (const required of [
  ".claude-plugin/marketplace.json",
  "plugin/.claude-plugin/plugin.json",
  "plugin/.mcp.json",
  "plugin/dist/tipster-core.mjs",
  "plugin/hooks/hooks.json",
  "plugin/skills/trip-ledger/SKILL.md",
  "INSTALL.md",
]) {
  if (!existsSync(join(stage, required))) throw new Error(`missing in the build: ${required}`);
}

// The zip contains one top-level folder, tipster-<version>-test/.
// bsdtar (Windows 10+, macOS) writes zip files with -a; Linux needs the zip command.
// Paths are relative to releaseDir: GNU tar (for example Git Bash's) reads "C:" as a remote host.
const zipName = `${name}.zip`;
if (process.platform === "linux") {
  execFileSync("zip", ["-qr", zipName, name], { cwd: releaseDir, stdio: "inherit" });
} else {
  // Windows: use the built-in bsdtar, not a GNU tar that may come first on PATH.
  const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  execFileSync(tar, ["-a", "-c", "-f", zipName, name], { cwd: releaseDir, stdio: "inherit" });
}
console.log(`built ${relative(root, zip)}`);
