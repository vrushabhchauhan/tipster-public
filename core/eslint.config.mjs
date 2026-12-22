import { defineConfig } from "eslint/config";
import tseslint from "typescript-eslint";

// Network rules for server code (TIP-004, ADR-001). Adapters send requests with
// undici's own fetch or request, through the global dispatcher, and call
// assertLiveAllowed() from src/net/live-gate.ts first. The global fetch is Node's
// private undici copy, raw node:http/net sockets bypass undici's dispatcher, and an
// own Agent, Pool or Client or a `dispatcher` option bypasses the global dispatcher.
// In each case the server guard (src/net/guard.ts) cannot see the call.
const NETWORK_MESSAGE = "Use undici through the global dispatcher, so the network guard sees the call (TIP-004).";
const UNDICI_DISPATCHERS =
  "/^(Agent|Pool|Client|BalancedPool|RoundRobinPool|ProxyAgent|EnvHttpProxyAgent|RetryAgent|H2CClient|Socks5ProxyAgent)$/";

const rawSocketImports = ["http", "https", "http2", "net", "tls", "dgram"].flatMap((name) =>
  [name, `node:${name}`].map((path) => ({ name: path, message: NETWORK_MESSAGE })),
);

// Ledger rules (TIP-111, ADR-002 §9, L1-6). Trip data must never leave the computer through
// Tipster, so ledger code may not import any network module at all: no raw sockets, no DNS
// and no undici (not even through the global dispatcher). child_process is banned too, because
// a child process can open a connection that the server guard does not see. The price cache
// (TIP-203) follows the same rules: it only reads and writes local files.
const LEDGER_PATHS = ["src/ledger/**/*.ts", "src/tools/ledger/**/*.ts", "src/net/cache/**/*.ts"];
const LEDGER_MESSAGE = "Ledger and price cache code must not use the network (TIP-111, TIP-203, ADR-002 §9, L1-6).";
const ledgerNetworkImports = ["http", "https", "http2", "net", "tls", "dgram", "dns", "dns/promises", "child_process"]
  .flatMap((name) => [name, `node:${name}`])
  .concat(["undici"])
  .map((path) => ({ name: path, message: LEDGER_MESSAGE }));
const ledgerNetworkPatterns = [
  { group: ["undici/*"], message: LEDGER_MESSAGE },
  // TIP-202: the HTTP clients, the budget guard and the provider adapters send or meter
  // network calls, so ledger code may not import them either.
  { group: ["**/net/clients", "**/net/clients/**", "**/net/budget", "**/net/budget/**", "**/providers/**"], message: LEDGER_MESSAGE },
];

// The src/ rules below. The ledger block repeats them and adds its own entries, because a
// later flat-config block replaces the options of a rule instead of merging them.
const SRC_GLOBALS = [
  { name: "fetch", message: 'Import fetch from "undici" (ADR-001, TIP-004).' },
  { name: "WebSocket", message: NETWORK_MESSAGE },
  { name: "EventSource", message: NETWORK_MESSAGE },
];
// TIP-211: a child process can open connections that the server guard does not see. Only the
// trvl process runner may start one, and it calls the live gate first (src/providers/trvl/).
// A worker thread or a cluster worker would run code past the same rules.
const TRVL_PROCESS_FILE = "src/providers/trvl/process.ts";
const PROCESS_MESSAGE = `Only ${TRVL_PROCESS_FILE} may start a process, after the live gate (TIP-211).`;
const PROCESS_MODULES = ["child_process", "worker_threads", "cluster"].flatMap((name) => [name, `node:${name}`]);
const PROCESS_MODULE_PATTERN = "/^(node:)?(child_process|worker_threads|cluster)$/";
const SRC_SYNTAX = [
  // M2-CEO-16: a dynamic import() or require() of a process module, also in the trvl runner.
  { selector: `ImportExpression[source.value=${PROCESS_MODULE_PATTERN}]`, message: PROCESS_MESSAGE },
  { selector: `CallExpression[callee.name='require'][arguments.0.value=${PROCESS_MODULE_PATTERN}]`, message: PROCESS_MESSAGE },
  { selector: `NewExpression[callee.name=${UNDICI_DISPATCHERS}]`, message: NETWORK_MESSAGE },
  { selector: `NewExpression[callee.property.name=${UNDICI_DISPATCHERS}]`, message: NETWORK_MESSAGE },
  { selector: "Property[key.name='dispatcher']", message: NETWORK_MESSAGE },
  { selector: "Property[key.value='dispatcher']", message: NETWORK_MESSAGE },
  { selector: "AssignmentExpression[left.property.name='dispatcher']", message: NETWORK_MESSAGE },
];

const childProcessImports = PROCESS_MODULES.map((path) => ({ name: path, message: PROCESS_MESSAGE }));

function restrictedImports(allowSetGlobalDispatcher, allowChildProcess = false) {
  const paths = [...rawSocketImports];
  if (!allowChildProcess) {
    paths.push(...childProcessImports);
  }
  if (!allowSetGlobalDispatcher) {
    paths.push({
      name: "undici",
      importNames: ["setGlobalDispatcher"],
      message: "Only src/net/guard.ts may set the global dispatcher (TIP-004).",
    });
  }
  return ["error", { paths }];
}

export default defineConfig(
  { ignores: ["node_modules/", "coverage/"] },
  {
    files: ["**/*.ts"],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // TIP-514: tests cast objects that are not real instances to class types on purpose
    // (for example `{} as BudgetGuard`), so this rule is off here. It stays on everywhere else.
    files: ["test/**/*.ts"],
    rules: { "@typescript-eslint/no-unsafe-class-instance-assignment": "off" },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      "no-restricted-globals": ["error", ...SRC_GLOBALS],
      "no-restricted-properties": [
        "error",
        { object: "globalThis", property: "fetch", message: 'Import fetch from "undici" (ADR-001, TIP-004).' },
      ],
      "no-restricted-imports": restrictedImports(false),
      "no-restricted-syntax": ["error", ...SRC_SYNTAX],
    },
  },
  {
    files: ["src/net/guard.ts"],
    rules: {
      "no-restricted-imports": restrictedImports(true),
    },
  },
  {
    files: [TRVL_PROCESS_FILE],
    rules: {
      "no-restricted-imports": restrictedImports(false, true),
    },
  },
  {
    files: LEDGER_PATHS,
    rules: {
      "no-restricted-globals": [
        "error",
        ...SRC_GLOBALS,
        ...["XMLHttpRequest", "WebTransport", "navigator"].map((name) => ({ name, message: LEDGER_MESSAGE })),
      ],
      "no-restricted-properties": [
        "error",
        ...["fetch", "WebSocket", "EventSource", "XMLHttpRequest", "WebTransport", "navigator"].map((property) => ({
          object: "globalThis",
          property,
          message: LEDGER_MESSAGE,
        })),
        { object: "process", property: "binding", message: LEDGER_MESSAGE },
        { object: "process", property: "dlopen", message: LEDGER_MESSAGE },
      ],
      "no-restricted-imports": ["error", { paths: ledgerNetworkImports, patterns: ledgerNetworkPatterns }],
      "no-restricted-syntax": [
        "error",
        ...SRC_SYNTAX,
        // A dynamic import() or require() could load a network module past no-restricted-imports.
        { selector: "ImportExpression", message: LEDGER_MESSAGE },
        { selector: "CallExpression[callee.name='require']", message: LEDGER_MESSAGE },
        { selector: "CallExpression[callee.name='createRequire']", message: LEDGER_MESSAGE },
      ],
    },
  },
  {
    files: ["**/*.mjs"],
    extends: [tseslint.configs.recommended],
  },
);
