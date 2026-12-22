// The socket and DNS guard (test/support/socket-guard.ts), installed by vitest setupFiles
// and used as a --import preload for child processes. Targets are TEST-NET-1 (RFC 5737)
// and reserved names, so a failed guard would reach nothing.
import { spawnSync } from "node:child_process";
import dns, { lookup as namedLookup } from "node:dns";
import dnsPromises from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { isLiveCallBlocked } from "../src/net/live-gate.js";
import { installSocketGuard } from "./support/socket-guard.js";

const SOCKET_GUARD = pathToFileURL(fileURLToPath(new URL("./support/socket-guard.ts", import.meta.url))).href;
const HOST = "192.0.2.1";

/** Runs `call` and returns what it threw, what it rejected with, or what it emitted as "error". */
function failureOf(call: () => unknown): Promise<unknown> {
  return new Promise((resolve) => {
    try {
      const result = call();
      if (result instanceof Promise) {
        result.then(() => { resolve(new Error("resolved")); }, resolve);
      } else if (result && typeof (result as { on?: unknown }).on === "function") {
        const emitter = result as http.ClientRequest;
        emitter.on("error", resolve);
        emitter.on("connect", () => { resolve(new Error("connected")); });
        setTimeout(() => {
          emitter.destroy(new Error("timeout"));
        }, 2000).unref();
      } else {
        resolve(new Error("returned"));
      }
    } catch (error: unknown) {
      resolve(error);
    }
  });
}

describe("socket and DNS guard", () => {
  it("is installed once per process", () => {
    expect(installSocketGuard()).toBe(false);
  });

  it.each<[string, () => unknown]>([
    ["a raw node:http request", () => http.get(`http://${HOST}:8080/probe`)],
    ["a raw node:https request", () => https.get(`https://${HOST}:8443/probe`)],
    ["net.connect", () => net.connect(8080, HOST)],
    ["net.createConnection", () => net.createConnection({ host: HOST, port: 8080 })],
    ["net.Socket#connect", () => new net.Socket().connect(8080, HOST)],
    ["tls.connect", () => tls.connect(8443, HOST)],
    ["dns.lookup", () => { dns.lookup("example.invalid", () => undefined); }],
    ["dns.lookup as an ES module named import", () => { namedLookup("example.invalid", () => undefined); }],
    ["dns.resolve4", () => { dns.resolve4("example.invalid", () => undefined); }],
    ["dns.resolveTxt", () => { dns.resolveTxt("example.invalid", () => undefined); }],
    ["dns.reverse", () => { dns.reverse(HOST, () => undefined); }],
    ["dns.Resolver#resolve", () => { new dns.Resolver().resolve("example.invalid", () => undefined); }],
    ["dns.promises.lookup", () => dns.promises.lookup("example.invalid")],
    ["node:dns/promises resolve6", () => dnsPromises.resolve6("example.invalid")],
    ["dns.promises.Resolver#resolveAny", () => new dnsPromises.Resolver().resolveAny("example.invalid")],
  ])("blocks %s with LIVE_CALL_BLOCKED", async (_label, call) => {
    const error = await failureOf(call);
    expect(isLiveCallBlocked(error)).toBe(true);
  });

  it("still allows a local IPC connection", async () => {
    const path =
      process.platform === "win32"
        ? `\\\\.\\pipe\\tipster-no-such-pipe-${String(process.pid)}`
        : join(tmpdir(), `tipster-no-such-${String(process.pid)}.sock`);
    const error = await failureOf(() => net.connect({ path }));
    expect(isLiveCallBlocked(error)).toBe(false);
    expect(error).toMatchObject({ code: "ENOENT" });
  });

  it("blocks net.connect and dns.lookup in a child process started with the preload", () => {
    for (const code of [
      `require("node:net").connect(8080, "${HOST}")`,
      `require("node:dns").lookup("example.invalid", () => {})`,
    ]) {
      const run = spawnSync(process.execPath, ["--import", SOCKET_GUARD, "-e", code], { encoding: "utf8" });
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("LIVE_CALL_BLOCKED");
    }
  });
});
