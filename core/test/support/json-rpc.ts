// Minimal newline-delimited JSON-RPC client for MCP stdio tests. It works on any pair of
// streams: the stdio of a spawned bundle, or PassThrough streams for an in-process server.
import type { Readable, Writable } from "node:stream";

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

/** Protocol version that the tests send. It is the SDK's newest 2025-era version. */
export const PROTOCOL_VERSION = "2025-11-25";

export class JsonRpcClient {
  private nextId = 1;
  private buffer = "";
  private readonly waiting = new Map<number, (response: JsonRpcResponse) => void>();
  /** Every line the server wrote, in order. */
  readonly lines: string[] = [];

  constructor(
    private readonly input: Writable,
    output: Readable,
  ) {
    output.setEncoding("utf8");
    output.on("data", (chunk: string) => {
      this.onData(chunk);
    });
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let newline = this.buffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (line !== "") {
        this.lines.push(line);
        const message = JSON.parse(line) as Partial<JsonRpcResponse>;
        if (typeof message.id === "number") {
          this.waiting.get(message.id)?.(message as JsonRpcResponse);
          this.waiting.delete(message.id);
        }
      }
      newline = this.buffer.indexOf("\n");
    }
  }

  request(method: string, params: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<JsonRpcResponse> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`no response to ${method} within ${String(timeoutMs)} ms`));
      }, timeoutMs);
      this.waiting.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  /** Writes text to the server as it is, for malformed-input tests. */
  writeRaw(text: string): void {
    this.input.write(text);
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.input.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  /** Sends initialize and notifications/initialized. Returns the initialize response. */
  async initialize(): Promise<JsonRpcResponse> {
    const response = await this.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "tipster-core-test", version: "0.0.0" },
    });
    this.notify("notifications/initialized");
    return response;
  }
}
