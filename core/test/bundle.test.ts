// Tests on the built bundle, plugin/dist/tipster-core.mjs (built by test/global-setup.ts).
// They spawn it the way Claude Code does: `node <bundle>` with stdio pipes.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SETTING_VARS } from "../src/settings.js";
import { KEY_VARS as KEY_VAR_MAP } from "../src/tools/health.js";
import { TRIP_TOOL_NAMES } from "../src/tools/ledger/index.js";
import { PRICE_SEARCH_TOOL } from "../src/tools/prices/index.js";
import { USAGE_REPORT_TOOL } from "../src/tools/usage/index.js";
import { VERSION } from "../src/version.js";
import { JsonRpcClient, PROTOCOL_VERSION } from "./support/json-rpc.js";

const BUNDLE = fileURLToPath(new URL("../../plugin/dist/tipster-core.mjs", import.meta.url));

function preload(name: string): string {
  return pathToFileURL(fileURLToPath(new URL(`./support/${name}`, import.meta.url))).href;
}

const FAKE_NODE_PRELOAD = preload("fake-node-version.mjs");
const CRASH_PRELOAD = preload("crash-on-stdin.mjs");
const FETCH_PROBE_PRELOAD = preload("fetch-probe.mjs");
// Blocks raw sockets and DNS in every spawned bundle, like setup-net.ts does in tests.
const SOCKET_GUARD_PRELOAD = preload("socket-guard.ts");
const CANARY = "CANARY-KEY-7f3a";
// A data folder path holds the user's account name, so it is a canary too.
const DIR_CANARY = "CANARY-USER-9b2e";
const CANARY_DATA_DIR = `C:/Users/${DIR_CANARY}/.claude/plugins/data/tipster-tipster`;
const KEY_VARS = Object.values(KEY_VAR_MAP);
const CANARY_ENV = {
  FIRECRAWL_API_KEY: CANARY,
  GOOGLE_PLACES_API_KEY: CANARY,
  SERPAPI_API_KEY: CANARY,
  TIPSTER_DATA_DIR: CANARY_DATA_DIR,
};

/** Asserts that no canary, and no part of one, is in the process output. */
function expectNoCanary(run: { stdout: () => string; stderr: () => string }): void {
  for (const text of [run.stdout(), run.stderr()]) {
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain("7f3a");
    expect(text).not.toContain(DIR_CANARY);
    expect(text).not.toContain("9b2e");
  }
}

interface Run {
  child: ChildProcessWithoutNullStreams;
  client: JsonRpcClient;
  stdout: () => string;
  stderr: () => string;
  exit: Promise<number | null>;
}

const children: ChildProcessWithoutNullStreams[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill();
  }
});

/** Spawns the bundle with the caller's env on top of a copy of process.env without any real keys. */
function spawnBundle(extraEnv: Record<string, string>, nodeArgs: string[] = []): Run {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of [
    ...KEY_VARS,
    "TIPSTER_DATA_DIR",
    "TIPSTER_FIXTURE_MODE",
    "TIPSTER_ALLOW_LIVE",
    ...Object.values(SETTING_VARS),
    "FAKE_NODE_VERSION",
    "CRASH_MESSAGE",
    "FETCH_PROBE_WAIT_MS",
  ]) {
    env[name] = undefined;
  }
  // Set explicitly, so the live gate is closed even if the parent env changes.
  env.NODE_ENV = "test";
  Object.assign(env, extraEnv);
  // Older Node.js 22 releases warn that type stripping (for the .ts preload) is
  // experimental. That warning is not bundle output, so hide it.
  const guardArgs = ["--disable-warning=ExperimentalWarning", "--import", SOCKET_GUARD_PRELOAD];
  const child = spawn(process.execPath, [...guardArgs, ...nodeArgs, BUNDLE], { env, stdio: "pipe" });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => (stdout += chunk));
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  const exit = new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    child,
    client: new JsonRpcClient(child.stdin, child.stdout),
    stdout: () => stdout,
    stderr: () => stderr,
    exit,
  };
}

describe("bundle", () => {
  it("exists", () => {
    expect(existsSync(BUNDLE)).toBe(true);
  });

  it("answers initialize and tools/list, and lists all 15 tools", async () => {
    const run = spawnBundle({});
    const init = await run.client.initialize();
    expect(init.error).toBeUndefined();
    expect(init.result).toMatchObject({
      protocolVersion: PROTOCOL_VERSION,
      serverInfo: { name: "tipster-core", version: VERSION },
    });
    const list = await run.client.request("tools/list");
    const names = ((list.result?.tools ?? []) as { name: string }[]).map((tool) => tool.name);
    expect(names).toEqual(["health", ...TRIP_TOOL_NAMES, PRICE_SEARCH_TOOL, "place_lookup", "call_script", "trend_scout", "region_info", "plan_begin", "plan_lint", USAGE_REPORT_TOOL]);
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
  });

  it("reports empty keys as not configured", async () => {
    const run = spawnBundle({ FIRECRAWL_API_KEY: "", GOOGLE_PLACES_API_KEY: "", SERPAPI_API_KEY: "" });
    await run.client.initialize();
    const call = await run.client.request("tools/call", { name: "health", arguments: {} });
    expect(call.result?.structuredContent).toMatchObject({
      ok: true,
      data: { keys_present: { firecrawl: false, google_places: false, serpapi: false } },
    });
  });

  it("exits with code 0 and no stderr when stdin closes", async () => {
    const run = spawnBundle({});
    await run.client.initialize();
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
    expect(run.stderr()).toBe("");
  });
});

/** Waits until the fetch-probe preload writes its result line, and returns the result. */
async function fetchProbeResult(run: Run, timeoutMs = 10_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const match = /FETCH_PROBE (\S+)/.exec(run.stderr());
    if (match?.[1]) {
      return match[1];
    }
    if (Date.now() > deadline) {
      throw new Error("The fetch probe wrote no result.");
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The bundle now holds undici (CommonJS). These runs prove that the createRequire
// banner in build.mjs loads it, and that the server's own guard blocks the network.
describe("bundle with undici", () => {
  it("contains undici and still answers initialize and tools/list", async () => {
    expect(readFileSync(BUNDLE, "utf8")).toContain("undici.globalDispatcher.2");
    const run = spawnBundle({});
    const init = await run.client.initialize();
    expect(init.error).toBeUndefined();
    const list = await run.client.request("tools/list");
    expect(list.error).toBeUndefined();
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
    expect(run.stderr()).toBe("");
  });

  it("blocks Node's global fetch in the server process with LIVE_CALL_BLOCKED", async () => {
    const run = spawnBundle({}, ["--import", FETCH_PROBE_PRELOAD]);
    await run.client.initialize();
    expect(await fetchProbeResult(run)).toBe("LIVE_CALL_BLOCKED");
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
  });

  it("does not install the guard when the live gate is open", async () => {
    const run = spawnBundle({ TIPSTER_ALLOW_LIVE: "1", NODE_ENV: "production", FETCH_PROBE_WAIT_MS: "1000" }, [
      "--import",
      FETCH_PROBE_PRELOAD,
    ]);
    await run.client.initialize();
    // NO_GUARD means the probe saw no BlockingDispatcher and made no call.
    expect(await fetchProbeResult(run)).toBe("NO_GUARD");
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
  });

  // TIP-220: the Live prices setting, as plugin/.mcp.json passes it. The socket guard preload
  // still blocks every socket, so no run can reach the network.
  it("does not install the guard when the Live prices setting is on", async () => {
    const run = spawnBundle({ TIPSTER_LIVE_PRICES: "true", NODE_ENV: "production", FETCH_PROBE_WAIT_MS: "1000" }, ["--import", FETCH_PROBE_PRELOAD]);
    await run.client.initialize();
    expect(await fetchProbeResult(run)).toBe("NO_GUARD");
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
  });

  it("blocks global fetch when the Live prices setting is on but NODE_ENV is test", async () => {
    const run = spawnBundle({ TIPSTER_LIVE_PRICES: "true" }, ["--import", FETCH_PROBE_PRELOAD]);
    await run.client.initialize();
    expect(await fetchProbeResult(run)).toBe("LIVE_CALL_BLOCKED");
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
  });
});

// TIP-220: the settings as plugin/.mcp.json passes them, through the built bundle.
describe("bundle settings (TIP-220)", () => {
  it("reports the settings as true or false only, and never outputs a bad value", async () => {
    const run = spawnBundle({
      TIPSTER_LIVE_PRICES: "false",
      TIPSTER_TRVL_ENABLED: "${user_config.trvl_enabled}",
      TIPSTER_PLAN_CREDIT_CAP: CANARY,
      TIPSTER_TREND_RUN_CREDIT_CAP: "300",
      TIPSTER_FIRECRAWL_MONTHLY_CAP: "",
    });
    await run.client.initialize();
    const call = await run.client.request("tools/call", { name: "health", arguments: {} });
    expect(call.result?.structuredContent).toMatchObject({ ok: true, data: { live_prices: false, live_calls: false, settings_fallback: true } });
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
    expectNoCanary(run);
  });

  it("reports no fallback for the values that Claude Code passes by default", async () => {
    const run = spawnBundle({
      TIPSTER_LIVE_PRICES: "false",
      TIPSTER_TRVL_ENABLED: "false",
      TIPSTER_PLAN_CREDIT_CAP: "350",
      TIPSTER_TREND_RUN_CREDIT_CAP: "300",
      TIPSTER_FIRECRAWL_MONTHLY_CAP: "500",
    });
    await run.client.initialize();
    const call = await run.client.request("tools/call", { name: "health", arguments: {} });
    expect(call.result?.structuredContent).toMatchObject({ ok: true, data: { live_prices: false, live_calls: false, settings_fallback: false } });
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
  });
});

// SEC-2: no env value (keys or the data folder path) is ever output.
describe("bundle canary (SEC-2)", () => {
  it("never writes a key or the data folder path, on success and error paths", async () => {
    const run = spawnBundle(CANARY_ENV);
    await run.client.initialize();
    await run.client.request("tools/list");
    const call = await run.client.request("tools/call", { name: "health", arguments: {} });
    expect(call.result?.structuredContent).toMatchObject({
      ok: true,
      data: {
        keys_present: { firecrawl: true, google_places: true, serpapi: true },
        data_dir_set: true,
      },
    });
    // Error paths: an unknown tool, bad arguments and an unknown method.
    await run.client.request("tools/call", { name: "no_such_tool", arguments: {} });
    await run.client.request("tools/call", { name: "health", arguments: "not an object" });
    await run.client.request("no/such/method");
    run.child.stdin.end();
    expect(await run.exit).toBe(0);

    expect(run.client.lines.length).toBeGreaterThanOrEqual(6);
    expectNoCanary(run);
  });

  it("stays alive after a malformed line and still answers", async () => {
    const run = spawnBundle(CANARY_ENV);
    await run.client.initialize();
    run.client.writeRaw("{bad\n");
    run.client.writeRaw("not json at all\n");
    const list = await run.client.request("tools/list");
    expect(list.error).toBeUndefined();
    expect(run.child.exitCode).toBeNull();
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
    expectNoCanary(run);
  });

  it("exits cleanly when stdin ends in the middle of a line", async () => {
    const run = spawnBundle(CANARY_ENV);
    await run.client.initialize();
    run.client.writeRaw('{"jsonrpc":"2.0","id":99,"method":"tools/li');
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
    expectNoCanary(run);
  });

  it("prints only the error name when the server fails to start", async () => {
    const run = spawnBundle(
      { ...CANARY_ENV, CRASH_MESSAGE: `config parse failed near ${CANARY} in ${CANARY_DATA_DIR}` },
      ["--import", CRASH_PRELOAD],
    );
    expect(await run.exit).toBe(1);
    expect(run.stdout()).toBe("");
    expect(run.stderr().trim()).toBe("tipster-core could not start (Error).");
    expectNoCanary(run);
  });
});

// TIP-108: the ledger tools in the built bundle, inside the server's network guard.
describe("bundle ledger tools", () => {
  it("runs J2 to J4 with no stderr, no blocked call and no canary in the output", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "tipster-bundle-"));
    try {
      const dataDir = path.join(root, DIR_CANARY, "data");
      const run = spawnBundle({ ...CANARY_ENV, TIPSTER_DATA_DIR: dataDir });
      await run.client.initialize();
      const call = async (name: string, args: Record<string, unknown>) => {
        const response = await run.client.request("tools/call", { name, arguments: args });
        const envelope = response.result?.structuredContent as { ok: boolean; data: Record<string, unknown> };
        expect(envelope.ok).toBe(true);
        return envelope.data;
      };
      const created = await call("trip_upsert", {
        name: "Goa trip",
        destination: "Goa",
        start: "2026-12-19",
        end: "2026-12-21",
        members: ["Asha", "Rohan", "Meera", "Kabir"],
      });
      const tripId = created.subject_id as string;
      const got = await call("trip_get", {});
      const [asha, rohan] = (got.trip as { members: { id: string }[] }).members.map((member) => member.id);
      for (const [title, amount, payer] of [
        ["Flights", 960000, asha],
        ["Anjuna hostel", 420000, rohan],
      ] as const) {
        const item = await call("item_upsert", { trip_id: tripId, item: { type: "travel", title } });
        await call("item_status", {
          trip_id: tripId,
          item_id: item.subject_id,
          status: "paid",
          amount: { amount_minor: amount },
          payer_id: payer,
        });
      }
      const balances = await call("trip_view", { trip_id: tripId, view: "balances" });
      expect((balances.members as { balance: number }[]).map((row) => row.balance)).toEqual([
        615000, 75000, -345000, -345000,
      ]);
      expect(balances.payments).toHaveLength(3);
      run.child.stdin.end();
      expect(await run.exit).toBe(0);
      expect(run.stderr()).toBe("");
      expect(run.stdout()).not.toContain("LIVE_CALL_BLOCKED");
      expectNoCanary(run);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("bundle entry stub on an old Node.js", () => {
  it.each(["22.18.0", "20.19.0", "18.20.4"])(
    "exits with code 1 and one clear line on Node %s",
    async (version) => {
      const run = spawnBundle({ ...CANARY_ENV, FAKE_NODE_VERSION: version }, [
        "--import",
        FAKE_NODE_PRELOAD,
      ]);
      const code = await run.exit;
      expect(code).toBe(1);
      expect(run.stdout()).toBe("");
      const lines = run.stderr().trim().split(/\r?\n/);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("needs Node.js 22.19.0 or later");
      expect(lines[0]).toContain(`Node.js ${version}`);
      expectNoCanary(run);
    },
  );

  it("starts normally when the faked version is at the floor", async () => {
    const run = spawnBundle({ FAKE_NODE_VERSION: "22.19.0" }, ["--import", FAKE_NODE_PRELOAD]);
    const init = await run.client.initialize();
    expect(init.error).toBeUndefined();
    run.child.stdin.end();
    expect(await run.exit).toBe(0);
  });
});
