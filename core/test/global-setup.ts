import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const coreDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Rebuild the bundle before any test runs, so the bundle tests exercise the current source.
// The build is deterministic, so a clean tree stays clean (CI checks `git diff plugin/dist`).
export default function setup(): void {
  execFileSync(process.execPath, ["build.mjs"], { cwd: coreDir, stdio: "inherit" });
}
