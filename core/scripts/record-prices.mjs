// Starts the TIP-209 price recording tool (scripts/record-prices.ts).
//
// The tool imports the price sources from src/, which Node cannot run as TypeScript directly.
// So this file bundles it with esbuild into node_modules/.cache (git-ignored) and runs it.
// The bundle keeps undici and zod as imports from node_modules.
//
// Keys: this file copies the environment, then removes the key variables from process.env
// before esbuild starts its service process. So no child process gets a key (M2-CEO-19). The
// recorder gets the keys from the copy.
//
// Usage: npm run record-prices -- [--phase ids|prices] [--start YYYY-MM-DD] [--spend]
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const env = { ...process.env };
for (const name of Object.keys(process.env)) {
  if (/^(FIRECRAWL|SERPAPI|GOOGLE_PLACES)_API_KEY$/i.test(name)) {
    delete process.env[name];
  }
}

const { build } = await import("esbuild");
const coreDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = resolve(coreDir, "node_modules/.cache/tipster-record-prices/record-prices.mjs");

await build({
  absWorkingDir: coreDir,
  entryPoints: ["scripts/record-prices.ts"],
  outfile,
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  target: "node22",
  logLevel: "warning",
});

const { cliMain } = await import(pathToFileURL(outfile).href);
await cliMain(coreDir, env);
