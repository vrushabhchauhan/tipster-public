# ADR-001: Language and runtime for `tipster-core`

- **Status:** Accepted by the CEO at merge (G2), 2026-11-30, with four Ops fixes applied.
- **Date:** 2026-11-30
- **Ticket:** TIP-001
- **Author:** Architect
- **Decider:** CEO sets "Accepted" at merge (Gate G2)
- **Related:** [ROADMAP.md](../../ROADMAP.md) (M0), [docs/decisions.md](../decisions.md). Tickets TIP-002, TIP-003, TIP-004, TIP-005. Section numbers such as §4.8 and §8 refer to the internal version 1 plan, which is not in this repository. The envelope of §4.8 is described in [ADR-002](ADR-002-trip-ledger.md) §8.

## Context

Tipster is a Claude Code plugin. Its local logic runs in one stdio MCP server, `tipster-core`. The server holds the trip ledger, the provider adapters, the budget guard and the cache.

Constraints:

1. Users install only the plugin and Node.js. Users never run `npm install`.
2. The plugin starts the server with `node ${CLAUDE_PLUGIN_ROOT}/dist/tipster-core.mjs`. So the server must be one file with all dependencies inside it.
3. Every tool returns one envelope (§4.8). Every contract needs one schema that both validates input and gives types.
4. Tests must never make a live network call. Recorded fixtures must replay offline (TIP-004).
5. Property tests check balances and settle-up (§8).
6. The code must be clean enough to show in public.

Facts checked on 2026-11-30:

- **Node.js release status** (nodejs/Release `schedule.json`, nodejs.org `dist/index.json`):
  - Node 26 "Lithium" is the **Active LTS** line since 2026-10-28. Latest: 26.13.1 (2026-11-10). Maintenance starts 2027-10-20. End of life 2029-04-30.
  - Node 24 "Krypton" is **Maintenance LTS** since 2026-10-20. Latest: 24.22.3 (2026-11-10). End of life 2028-04-30.
  - Node 22 "Jod" is **Maintenance LTS**. Latest: 22.23.5 (2026-11-11). **End of life 2027-04-30**, five months from today.
  - Node 27 is in alpha. Its first release is planned for 2027-04-22.
- **Claude Code and Node** (code.claude.com/docs/en/setup): the recommended native installer needs no Node.js. The npm install method needs Node.js 22 or later. So a Claude Code user does not always have Node. Tipster must state Node as a requirement in its install guide.
- **MCP TypeScript SDK** (npm, GitHub `modelcontextprotocol/typescript-sdk` README): v2 is the stable line since 2026-07-27. v2 ships as split packages (`@modelcontextprotocol/server`, `@modelcontextprotocol/client`). The v1 package `@modelcontextprotocol/sdk` is now on the `v1.x` branch. It gets bug fixes and security updates "for at least six months after the v2 release". That window can end on or after 2027-01-27.
- **MCP protocol versions** (SDK doc `docs/migration/support-2026-07-28.md`): a v2 `McpServer` speaks the 2025-era protocol (2024-10-07 to 2025-11-25) by default. The 2026-07-28 revision is opt-in only.

## Decision

Build `tipster-core` in **TypeScript**, run it on **Node.js**, and ship it as **one esbuild bundle**.

| Area | Choice |
|---|---|
| Language | TypeScript 6.0.3, `strict` mode, ES modules |
| Runtime for users | Node.js **22.19.0 or later** (`engines.node: ">=22.19.0"`) |
| Runtime for development | Node.js 26 (Active LTS) |
| CI | Matrix on Node 22.19.0 (the exact floor), 22.x, 24.x and 26.x. Lint, build and the bundle check run on 26.x only. |
| MCP server | `@modelcontextprotocol/server` 2.4.0 (SDK v2). `McpServer` with `StdioServerTransport` from `@modelcontextprotocol/server/stdio`. Default (2025-era) protocol. Do not opt in to 2026-07-28 in v1. |
| Schemas | zod 4.6.7. One schema per contract. Types come from `z.infer`. |
| HTTP | `undici` 8.12.4 as a **runtime** dependency. Adapters call `fetch` imported from `undici`, not the global `fetch`. |
| Bundle | esbuild 0.28.2 to `plugin/dist/tipster-core.mjs`. `platform: "node"`, `format: "esm"`, `target: "node22"`, all packages bundled. The bundle is committed. CI rebuilds it and fails on any diff. |
| Tests | vitest 5.1.0 with `@vitest/coverage-v8` 5.1.0 and vite 8.3.8 (required peer). fast-check 4.10.2 for property tests. undici `MockAgent` as the global dispatcher, with `disableNetConnect()`, in the global vitest setup. |
| Lint | eslint 10.15.0 with typescript-eslint 8.72.2 (its eslint peer range `^8.57.0 \|\| ^9.0.0 \|\| ^10.0.0` includes 10, checked by the CEO on npm) |
| Versions | Exact versions in `package.json` (no `^` or `~`). `package-lock.json` is committed. CI uses `npm ci`. |

### Compatibility checks

- **SDK and zod.** `@modelcontextprotocol/server` 2.4.0 and `@modelcontextprotocol/core` 2.4.0 depend on `zod ^4.2.0`. zod 4.6.7 is in that range, so npm installs one zod copy. The SDK takes tool schemas as Standard Schema objects. A zod 4 `z.object(...)` is one. The SDK README example passes `inputSchema: z.object({...})` to `server.registerTool(...)` and connects a `StdioServerTransport`. This is the API that TIP-003 uses.
- **SDK and Node.** `@modelcontextprotocol/server` and `core` 2.4.0 need Node `>=20`. This is below our floor.
- **undici and Node.** undici 8.12.4 needs Node `>=22.19.0`. This sets our floor.
- **vitest and Node.** vitest 5.1.0 needs Node `^22.12.0 || ^24.0.0 || >=26.0.0`. Its peer `@types/node` range is `^22.0.0 || >=24.0.0`. Its `vite` peer (`^6.4.0 || ^7.0.0 || ^8.0.0`) is not optional, so vite is pinned.
- **eslint and Node.** eslint 10.15.0 needs Node `^20.19.0 || ^22.13.0 || >=24`. This is below our floor.
- **TypeScript and lint.** typescript-eslint 8.72.2 supports `typescript >=4.8.4 <6.1.0`. So TypeScript stays on 6.0.3, not 7.x.
- **Types and Node.** `@types/node` 22.20.5 matches the lowest supported Node major. Code cannot use an API that Node 22 does not have without a type error.

### Why `undici` is a runtime dependency

Node bundles its own copy of undici for the global `fetch`. The copy changes with the Node major. Node 26.13.0 on a test machine reports undici 8.12.2. Node 22 and Node 24 ship older majors (exact versions unverified). A `MockAgent` from the npm package does not always intercept a global `fetch` from a different undici major (unverified, but a known risk). Adapters import `fetch` from the same pinned `undici` that the tests use. So the code under test and the shipped code use one HTTP stack on every supported Node version. The global guard also catches a stray global `fetch`, because both copies read the same global dispatcher symbol (unverified across majors).

## Alternatives

### A1. Python with `uv` (rejected)

Python has an official MCP SDK (`mcp` on PyPI), and `uv` can run a script with inline dependencies. It lost for these reasons:

1. **It adds an install step.** Users need `uv` (or a matching Python) in addition to the plugin. `uv run` downloads the dependencies on first start. This breaks constraint 1. It also adds a network fetch from PyPI at run time, outside the lockfile review.
2. **It cannot ship as one file.** The Python MCP SDK depends on pydantic, which needs the compiled `pydantic-core` wheel. Wheels are per platform. We cannot commit one portable file the way `tipster-core.mjs` works.
3. **The plan's test tools are TypeScript tools.** Record/replay with `MockAgent` and property tests with fast-check map directly to §8. Python has equivalents (respx, Hypothesis), but a second toolchain helps no one here.
4. **The TypeScript SDK is the reference SDK.** New protocol features reach it first.

### A2. MCP SDK v1, `@modelcontextprotocol/sdk` 1.32.2 (rejected)

This was the PM recommendation. It works with zod 4 (`zod ^3.25 || ^4.0`). It lost because v1 is now the legacy line. Its guaranteed fixes can end on or after 2027-01-27, which is likely before Tipster v1.0 (unverified: v1.0 has no date). It also pulls in HTTP server packages (express, hono, cors and others) that a stdio server does not need. v2 `server` 2.4.0 depends only on `zod` and `@modelcontextprotocol/core`.

### A3. Global `fetch` plus `undici` as a test-only dependency (rejected)

This was the PM recommendation. It gives a smaller bundle. It lost because the tests would mock one undici copy while production uses another copy, which differs per Node major. See "Why `undici` is a runtime dependency".

### A4. A single native binary (Node SEA, Bun or Deno compile) (rejected for v1)

This removes the Node requirement for users. It lost for v1 because it needs one binary per OS and CPU (about 50 to 100 MB each, unverified), code signing on macOS and Windows, and a larger release process. Revisit if TIP-002 check 7 shows that many users do not have Node.

### A5. TypeScript 7 (native compiler) (rejected for now)

TypeScript 7.0.2 is the npm `latest` tag. typescript-eslint 8.72.2 does not support it (`<6.1.0`). esbuild strips types itself, so TypeScript is only the type checker here. Revisit when typescript-eslint supports TypeScript 7.

### A6. Node 22 only in CI (rejected)

The plan had CI on Node 22. Node 22 reaches end of life on 2027-04-30, and Node 26 is the Active LTS. A matrix on an exact 22.19.0, 22.x, 24.x and 26.x tests the floor, the latest 22, the middle and the line most new users install. A bare "22.x" resolves to the newest 22 release, so it does not test the floor.

## Consequences

Positive:

- Users run one committed file with `node`. No `npm install`, no build step, no network fetch at start.
- One zod schema per contract gives runtime checks and TypeScript types from one source.
- The test HTTP stack and the production HTTP stack are the same code.
- The SDK v2 line has a longer support future than v1.

Negative and risks:

- **Node is a user prerequisite.** The native Claude Code installer does not install Node. The README must say "Node.js 22.19 or later" and show how to check it (`node --version`). `tipster-core` must fail with a clear message on an older Node. A static `import` of undici or the SDK can throw before a guard runs, and `engines` is not enforced for users who never run npm. So the bundle entry is a small stub that checks `process.versions.node` first and then loads the server with a dynamic `import()`.
- **Node 22 floor ends on 2027-04-30.** On that date, raise the floor to Node 24 in a new ADR, drop 22.x from the CI matrix and move `@types/node` to 24.x.
- **ESM bundle with a CommonJS dependency.** undici 8 is published as CommonJS (unverified: TIP-003 confirms). esbuild's ESM output cannot call `require` for Node built-ins unless the bundle defines `require` (for example a banner that uses `createRequire(import.meta.url)`). This is known esbuild behaviour. TIP-003 must prove that the bundle starts and answers `initialize` and `tools/list`.
- **Bundle size grows** with undici inside it. The size is unverified. TIP-003 records it.
- **SDK v2 is newer than v1.** Fewer public examples exist. Its API differs from v1 (for example `inputSchema` takes a `z.object`, not a raw shape).
- **Exact pins need updates.** A monthly update ticket refreshes pins and re-runs the full CI matrix. Security fixes in undici, zod or the SDK go in at once.
- **Committed build output.** Every change to `core/src` must include the rebuilt `plugin/dist/tipster-core.mjs`. CI enforces it.

Follow-up actions:

- TIP-002: record the Node check (check 7) against the setup doc quoted above.
- TIP-003: use the pins below and add the `engines` field. Put the Node version check in an entry stub that runs first and loads the server with a dynamic `import()`; test it with a mocked old Node version. Test the bundle start. Confirm the peer ranges with a clean `npm ci` and `npm ls`.
- TIP-004: install `MockAgent` with `disableNetConnect()` in the global vitest setup. Also add the eslint rule `no-restricted-globals` for `fetch` in `core/src`, and a test that fails if the global `fetch` can reach the network, because the guard may not catch Node's own undici copy (unverified).
- TIP-005: change the CI Node version from "22" to the matrix 22.19.0, 22.x, 24.x, 26.x.

## Pinned versions

All versions are on npm today. Each one is at least 14 days old (released on or before 2026-11-16). Where a newer patch exists that is less than 14 days old, the older version is pinned and the newer one is named.

| Package | Version | Release date | Role | Source URL |
|---|---|---|---|---|
| Node.js (floor) | 22.19.0 or later | — | User runtime | <https://github.com/nodejs/Release/blob/main/schedule.json> |
| Node.js (development) | 26.x (26.13.1 latest) | 2026-11-10 | Dev and CI | <https://nodejs.org/dist/index.json> |
| `@modelcontextprotocol/server` | 2.4.0 | 2026-10-23 | MCP stdio server | <https://www.npmjs.com/package/@modelcontextprotocol/server> |
| `@modelcontextprotocol/core` | 2.4.0 (via `server`) | 2026-10-23 | MCP types and schemas | <https://www.npmjs.com/package/@modelcontextprotocol/core> |
| `zod` | 4.6.7 | 2026-10-12 | Contract schemas | <https://www.npmjs.com/package/zod> |
| `undici` | 8.12.4 | 2026-11-05 | HTTP client, bundled. 8.13.x and 8.14.0 are newer than 14 days. | <https://www.npmjs.com/package/undici> |
| `typescript` | 6.0.3 | 2026-04-16 | Type checker (dev) | <https://www.npmjs.com/package/typescript> |
| `esbuild` | 0.28.2 | 2026-08-08 | Bundler (dev) | <https://www.npmjs.com/package/esbuild> |
| `vitest` | 5.1.0 | 2026-11-02 | Test runner (dev). 5.1.1 and 5.1.2 are newer than 14 days. | <https://www.npmjs.com/package/vitest> |
| `@vitest/coverage-v8` | 5.1.0 | 2026-11-02 | Coverage (dev) | <https://www.npmjs.com/package/@vitest/coverage-v8> |
| `vite` | 8.3.8 | 2026-11-11 | vitest peer (dev) | <https://www.npmjs.com/package/vite> |
| `fast-check` | 4.10.2 | 2026-09-19 | Property tests (dev). 4.10.3 and 4.11.0 are newer than 14 days. | <https://www.npmjs.com/package/fast-check> |
| `@types/node` | 22.20.5 | 2026-10-01 | Node 22 types (dev) | <https://www.npmjs.com/package/@types/node> |
| `eslint` | 10.15.0 | 2026-11-13 | Linter (dev) | <https://www.npmjs.com/package/eslint> |
| `typescript-eslint` | 8.72.2 | 2026-11-09 | TypeScript lint rules (dev) | <https://www.npmjs.com/package/typescript-eslint> |

Release dates come from the npm registry `time` field (`npm view <package> time`), read on 2026-11-30.

## Unverified

- That Claude Code connects to an SDK v2 server on the default 2025-era protocol. The SDK docs say v2 speaks it by default. No live test yet. TIP-003 checks it.
- Which undici major Node 22 and Node 24 bundle, and whether an npm `MockAgent` intercepts a global `fetch` from a different major. This design avoids the question but does not answer it.
- The esbuild `require` banner need and the bundle size. TIP-003 measures both.
- How many Claude Code users already have Node (TIP-002 check 7).
- The size of a single native binary (A4).
- Whether TypeScript 7 has other blockers beyond the typescript-eslint peer range.
- The bundled Node versions were read from the registry and docs, not run. Only Node 26.13.0 was run locally.
