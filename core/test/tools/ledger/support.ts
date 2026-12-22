// In-process MCP server for the ledger tool tests: the real server and the JSON-RPC client,
// with a temp TIPSTER_DATA_DIR. Every call goes through tools/call.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { afterEach, expect } from "vitest";
import { envelopeSchema } from "../../../src/contracts/index.js";
import { createServer } from "../../../src/index.js";
import type { TripToolOptions } from "../../../src/tools/ledger/index.js";
import { JsonRpcClient } from "../../support/json-rpc.js";
import { z } from "zod";

const servers: McpServer[] = [];
const folders: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
  for (const folder of folders.splice(0)) {
    rmSync(folder, { recursive: true, force: true });
  }
});

/** Makes a temp folder that is deleted after the test. `segment` adds a named sub folder. */
export function tempFolder(segment?: string): string {
  const root = mkdtempSync(path.join(tmpdir(), "tipster-tools-"));
  folders.push(root);
  return segment === undefined ? root : path.join(root, segment);
}

/** The envelope as the tests read it. */
export interface Env {
  ok: boolean;
  partial: boolean;
  data: Record<string, unknown> | null;
  errors: { code: string; source: string; message: string; retryable: boolean }[];
  meta: { fetched_at: string; credits_used: number; cache_hit: boolean; sources_ok: string[]; sources_failed: string[] };
}

const anyEnvelope = envelopeSchema(z.unknown());

/** A connected client with a `call` helper. */
export interface Session {
  client: JsonRpcClient;
  dataDir: string | undefined;
  /** Calls a tool and returns its envelope. Checks the envelope shape and that text equals structuredContent. */
  call(name: string, args?: Record<string, unknown>): Promise<Env>;
  /** Every JSON-RPC line the server wrote. */
  output(): string;
}

/**
 * Starts the server in process with `env` (default: a new temp data folder) and initializes it.
 */
export async function session(
  env: Record<string, string | undefined> = { TIPSTER_DATA_DIR: tempFolder("data") },
  options: TripToolOptions = {},
): Promise<Session> {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const server = createServer(env, options);
  servers.push(server);
  await server.connect(new StdioServerTransport(stdin, stdout));
  const client = new JsonRpcClient(stdin, stdout);
  await client.initialize();
  return {
    client,
    dataDir: env.TIPSTER_DATA_DIR,
    output: () => client.lines.join("\n"),
    async call(name, args = {}) {
      const response = await client.request("tools/call", { name, arguments: args });
      expect(response.error).toBeUndefined();
      const result = response.result as {
        content: { type: string; text: string }[];
        structuredContent: unknown;
        isError?: boolean;
      };
      const [content] = result.content;
      expect(content?.type).toBe("text");
      const parsed = JSON.parse(content?.text ?? "null") as unknown;
      expect(parsed).toEqual(result.structuredContent);
      expect(anyEnvelope.safeParse(parsed).success).toBe(true);
      const envelope = parsed as Env;
      expect(result.isError === true).toBe(!envelope.ok);
      for (const error of envelope.errors) {
        expect(error.source).toBe("ledger");
      }
      return envelope;
    },
  };
}

/** Asserts a failure with one error of `code`, and returns the message. */
export function expectFailure(envelope: Env, code: string): string {
  expect(envelope).toMatchObject({ ok: false, partial: false, data: null });
  expect(envelope.errors).toHaveLength(1);
  expect(envelope.meta.sources_failed).toEqual(["ledger"]);
  const [error] = envelope.errors;
  expect(error?.code).toBe(code);
  return error?.message ?? "";
}

/** Asserts a full success and returns `data`. */
export function expectOk(envelope: Env): Record<string, unknown> {
  expect(envelope).toMatchObject({ ok: true, partial: false, errors: [] });
  expect(envelope.meta).toMatchObject({ credits_used: 0, cache_hit: false, sources_ok: ["ledger"], sources_failed: [] });
  return envelope.data ?? {};
}

/** Creates the Goa trip with 4 members. Returns the trip id and the member ids in order. */
export async function createGoa(s: Session): Promise<{ tripId: string; members: string[] }> {
  const created = expectOk(
    await s.call("trip_upsert", {
      name: "Goa trip",
      destination: "Goa",
      start: "2026-12-19",
      end: "2026-12-21",
      members: ["Asha", "Rohan", "Meera", "Kabir"],
    }),
  );
  const tripId = created.subject_id as string;
  const got = expectOk(await s.call("trip_get", { trip_id: tripId }));
  const trip = got.trip as { members: { id: string }[] };
  return { tripId, members: trip.members.map((member) => member.id) };
}
