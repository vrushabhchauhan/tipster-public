// Bundles tipster-core into one ES module file: plugin/dist/tipster-core.mjs.
//
// The plugin starts the server with `node ${CLAUDE_PLUGIN_ROOT}/dist/tipster-core.mjs`,
// so every dependency must be inside the bundle (ADR-001). The output is committed,
// and CI rebuilds it and fails on any diff, so the build must be deterministic.
//
// Usage: node build.mjs

import { statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const coreDir = dirname(fileURLToPath(import.meta.url));

export const outfile = resolve(coreDir, "../plugin/dist/tipster-core.mjs");

// undici 8 is CommonJS. In an ESM bundle, esbuild turns its require("node:assert") and
// similar calls into a stub that throws 'Dynamic require of "node:assert" is not
// supported', unless the bundle defines `require`. This banner defines it. See
// docs/notes/tip-003.md. Since TIP-004 the server imports undici (src/net/guard.ts),
// and test/bundle.test.ts starts the built bundle to prove the banner works.
const REQUIRE_BANNER =
  'import { createRequire as __tipsterCreateRequire } from "node:module";\n' +
  "const require = __tipsterCreateRequire(import.meta.url);";

export async function buildBundle() {
  await build({
    // Paths in bundle comments are relative to this folder, whatever the caller's cwd.
    absWorkingDir: coreDir,
    entryPoints: ["src/main.ts"],
    outfile,
    bundle: true,
    // Since esbuild 0.22, platform "node" keeps packages external by default.
    packages: "bundle",
    platform: "node",
    format: "esm",
    target: "node22",
    banner: { js: REQUIRE_BANNER },
    legalComments: "eof",
    logLevel: "warning",
  });
  return statSync(outfile).size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const bytes = await buildBundle();
  console.log(`Built ${outfile} (${bytes} bytes)`);
}
