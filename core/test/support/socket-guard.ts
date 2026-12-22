// Socket and DNS guard for tests. It installs itself when it is imported.
//
// Two users:
// - test/support/setup-net.ts imports it, so it runs before every test file.
// - test/bundle.test.ts starts the bundle with `node --import <this file>`, so the
//   same stubs run in the child process. Node.js runs this .ts file with its
//   built-in type stripping, so the file imports only node: modules.
//
// It replaces net.connect, net.createConnection, net.Socket.prototype.connect,
// tls.connect, dns.lookup, dns.lookupService, dns.reverse, every dns.resolve*
// function and the same functions on dns.promises and both Resolver classes.
// Each stub fails with code LIVE_CALL_BLOCKED. Callback functions throw. Promise
// functions reject. A local IPC connection (a Unix socket or Windows named-pipe path)
// is still allowed, because it is not a network call.
import dns from "node:dns";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

const CODE = "LIVE_CALL_BLOCKED";
const INSTALLED = Symbol.for("tipster.socketGuard");

class SocketBlockedError extends Error {
  readonly code = CODE;

  constructor(what: string) {
    super(`${CODE}: ${what} is blocked in tests. Use a fixture.`);
    this.name = "LiveCallBlockedError";
  }
}

type AnyFunction = (...args: unknown[]) => unknown;

/** True when the connect arguments name a local IPC path, not a host and port. */
function isIpc(args: unknown[]): boolean {
  let first = args[0];
  // net.connect() passes its normalized arguments to Socket#connect as one array.
  if (Array.isArray(first)) {
    first = first[0];
  }
  if (typeof first === "string") {
    return !/^\d+$/.test(first);
  }
  if (typeof first !== "object" || first === null) {
    return false;
  }
  // http passes the request path as options.path too, with a host and a port.
  // A real IPC call has a path and no host, hostname or port.
  const options = first as { path?: unknown; host?: unknown; hostname?: unknown; port?: unknown };
  return typeof options.path === "string" && options.host == null && options.hostname == null && options.port == null;
}

function blockConnect(owner: object, name: string, label: string): void {
  const original = (owner as Record<string, AnyFunction>)[name];
  if (typeof original !== "function") {
    return;
  }
  (owner as Record<string, AnyFunction>)[name] = function (this: unknown, ...args: unknown[]) {
    if (isIpc(args)) {
      return original.apply(this, args);
    }
    throw new SocketBlockedError(label);
  };
}

function isDnsName(name: string): boolean {
  return name.startsWith("resolve") || name === "lookup" || name === "lookupService" || name === "reverse";
}

function blockDns(owner: object, label: string, rejects: boolean): void {
  for (const name of Object.getOwnPropertyNames(owner)) {
    if (!isDnsName(name) || typeof (owner as Record<string, unknown>)[name] !== "function") {
      continue;
    }
    (owner as Record<string, AnyFunction>)[name] = rejects
      ? () => Promise.reject(new SocketBlockedError(`${label}.${name}`))
      : () => {
          throw new SocketBlockedError(`${label}.${name}`);
        };
  }
}

/** Installs the stubs once per process. Returns false when they were already installed. */
export function installSocketGuard(): boolean {
  const state = globalThis as Record<symbol, unknown>;
  if (state[INSTALLED] === true) {
    return false;
  }
  blockConnect(net, "connect", "net.connect");
  blockConnect(net, "createConnection", "net.createConnection");
  blockConnect(net.Socket.prototype, "connect", "net.Socket.connect");
  blockConnect(tls, "connect", "tls.connect");
  blockDns(dns, "dns", false);
  blockDns(dns.Resolver.prototype, "dns.Resolver", false);
  blockDns(dns.promises, "dns.promises", true);
  blockDns(dns.promises.Resolver.prototype, "dns.promises.Resolver", true);
  // Update the named exports that ES modules see, for example `import { lookup } from "node:dns"`.
  syncBuiltinESMExports();
  state[INSTALLED] = true;
  return true;
}

installSocketGuard();
