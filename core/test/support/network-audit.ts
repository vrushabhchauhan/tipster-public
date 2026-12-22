// Network audit for a spawned bundle (TIP-111 point 2). Load it with
// `node --import <socket-guard.ts> --import <this file> <bundle>`: after socket-guard.ts.
//
// socket-guard.ts makes every socket and DNS call fail. This file counts the attempts, so a
// test can assert that none happened, even when the caller caught and hid the error. It
// wraps each entry point and calls the original (or the socket-guard stub) after it counts:
// - net.connect, net.createConnection, net.Socket#connect and tls.connect (not local IPC),
// - every dns lookup, lookupService, reverse and resolve* function, also on dns.promises and
//   both Resolver classes,
// - http and https request and get, http2.connect and dgram.createSocket,
// - the global fetch, WebSocket and EventSource,
// - the diagnostics channels that undici and Node publish for a request or a socket.
//
// At exit it writes the list of attempts as JSON to the file in TIPSTER_NET_AUDIT_FILE.
// Node.js runs this .ts file with its built-in type stripping, so it imports only node: modules.
import dgram from "node:dgram";
import diagnosticsChannel from "node:diagnostics_channel";
import dns from "node:dns";
import { writeFileSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

type AnyFunction = (...args: unknown[]) => unknown;

const attempts: string[] = [];

/** True when the connect arguments name a local IPC path, not a host and port (as in socket-guard.ts). */
function isIpc(args: unknown[]): boolean {
  let first = args[0];
  if (Array.isArray(first)) {
    first = first[0];
  }
  if (typeof first === "string") {
    return !/^\d+$/.test(first);
  }
  if (typeof first !== "object" || first === null) {
    return false;
  }
  const options = first as { path?: unknown; host?: unknown; hostname?: unknown; port?: unknown };
  return typeof options.path === "string" && options.host == null && options.hostname == null && options.port == null;
}

/** Replaces `owner[name]` with a function that records `label` and then calls the original. */
function count(owner: object, name: string, label: string, skipIpc = false): void {
  const table = owner as Record<string, unknown>;
  const original = table[name];
  if (typeof original !== "function") {
    return;
  }
  const call = original as AnyFunction;
  table[name] = function (this: unknown, ...args: unknown[]) {
    if (!(skipIpc && isIpc(args))) {
      attempts.push(label);
    }
    return call.apply(this, args);
  };
}

/** Replaces the global constructor `name` with a subclass that records each `new`. */
function countConstructor(name: string): void {
  const table = globalThis as unknown as Record<string, unknown>;
  const original = table[name];
  if (typeof original !== "function") {
    return;
  }
  table[name] = new Proxy(original, {
    construct(target, args, newTarget) {
      attempts.push(`globalThis.${name}`);
      return Reflect.construct(target, args, newTarget) as object;
    },
  });
}

function countDns(owner: object, label: string): void {
  for (const name of Object.getOwnPropertyNames(owner)) {
    if (name.startsWith("resolve") || name === "lookup" || name === "lookupService" || name === "reverse") {
      count(owner, name, `${label}.${name}`);
    }
  }
}

count(net, "connect", "net.connect", true);
count(net, "createConnection", "net.createConnection", true);
count(net.Socket.prototype, "connect", "net.Socket.connect", true);
count(tls, "connect", "tls.connect", true);
countDns(dns, "dns");
countDns(dns.Resolver.prototype, "dns.Resolver");
countDns(dns.promises, "dns.promises");
countDns(dns.promises.Resolver.prototype, "dns.promises.Resolver");
count(http, "request", "http.request");
count(http, "get", "http.get");
count(https, "request", "https.request");
count(https, "get", "https.get");
count(http2, "connect", "http2.connect");
count(dgram, "createSocket", "dgram.createSocket");
count(globalThis, "fetch", "globalThis.fetch");
countConstructor("WebSocket");
countConstructor("EventSource");
syncBuiltinESMExports();

for (const channel of [
  "undici:request:create",
  "undici:client:beforeConnect",
  "undici:websocket:open",
  "net.client.socket",
  "http.client.request.start",
  "http2.client.stream.created",
]) {
  diagnosticsChannel.subscribe(channel, () => {
    attempts.push(`channel ${channel}`);
  });
}

const file = process.env.TIPSTER_NET_AUDIT_FILE;
if (file !== undefined && file !== "") {
  process.on("exit", () => {
    writeFileSync(file, `${JSON.stringify(attempts)}\n`);
  });
}
