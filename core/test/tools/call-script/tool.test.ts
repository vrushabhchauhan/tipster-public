// TIP-403: the call_script tool: input, exact lines, tables, times, envelope and registration.
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import type { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import fc from "fast-check";
import { z } from "zod";
import { envelopeSchema, hasHiddenCharacter } from "../../../src/contracts/index.js";
import { createServer } from "../../../src/index.js";
import { KNOWN_TOOL_NAMES, looksLikeInstruction } from "../../../src/text/sanitize.js";
import {
  CALL_SCRIPT_DESCRIPTION,
  CALL_SCRIPT_NOTE,
  CALL_SCRIPT_SOURCE,
  CALL_SCRIPT_TOOL,
  CALL_SCRIPT_UNEXPECTED,
  runCallScript,
  type CallScriptData,
} from "../../../src/tools/call-script/index.js";
import { JsonRpcClient } from "../../support/json-rpc.js";

// 2026-12-11 is a Friday.
const INPUT = { date: "2026-12-11", time: "20:30", party_size: 4 };

function script(change: Partial<typeof INPUT> = {}): CallScriptData {
  const envelope = runCallScript({ ...INPUT, ...change });
  if (!envelope.ok) {
    throw new Error("call_script refused a valid input");
  }
  return envelope.data;
}

describe("call_script input (acceptance 1)", () => {
  it.each([
    ["a day that does not exist", { ...INPUT, date: "2026-02-30" }, "date"],
    ["29 February in a common year", { ...INPUT, date: "2027-02-29" }, "date"],
    ["a short date", { ...INPUT, date: "2026-2-3" }, "date"],
    ["hour 24", { ...INPUT, time: "24:00" }, "time"],
    ["minute 60", { ...INPUT, time: "20:60" }, "time"],
    ["a one-digit hour", { ...INPUT, time: "8:30" }, "time"],
    ["a party of 0", { ...INPUT, party_size: 0 }, "party_size"],
    ["a party of 31", { ...INPUT, party_size: 31 }, "party_size"],
    ["half a person", { ...INPUT, party_size: 2.5 }, "party_size"],
    ["a party size as text", { ...INPUT, party_size: "4" }, "party_size"],
    ["a missing date", { time: "20:30", party_size: 4 }, "date"],
    ["an unknown phone field", { ...INPUT, phone: "canary-secret" }, "the input"],
    ["an unknown name field", { ...INPUT, "canary-secret": 1 }, "the input"],
    ["a canary value", { ...INPUT, date: "canary-secret" }, "date"],
    ["no input", undefined, "the input"],
    ["null", null, "the input"],
    ["a string", "canary-secret", "the input"],
    ["a list", [INPUT], "the input"],
  ])("refuses %s with INVALID_INPUT and no echo", (_label, raw, where) => {
    const envelope = runCallScript(raw);
    expect(envelope).toMatchObject({ ok: false, data: null, errors: [{ code: "INVALID_INPUT", source: CALL_SCRIPT_SOURCE }] });
    expect(envelope.errors[0]?.message.startsWith(`Not valid at ${where}: `)).toBe(true);
    expect(JSON.stringify(envelope)).not.toContain("canary-secret");
  });

  it("accepts the limits: party 1 and 30, 00:00 and 23:59, 29 February in a leap year", () => {
    for (const change of [{ party_size: 1 }, { party_size: 30 }, { time: "00:00" }, { time: "23:59" }, { date: "2028-02-29" }]) {
      expect(runCallScript({ ...INPUT, ...change }).ok).toBe(true);
    }
  });
});

describe("call_script lines (acceptance 2)", () => {
  it("returns the exact English and Hindi lines and a note that nothing is booked", () => {
    expect(script()).toEqual({
      en: [
        "Hello! I would like to book a table for 4 people on Friday, 11 December at 8:30 pm.",
        "The booking name is ____.",
        "Is there a booking charge, a deposit or a minimum spend?",
        "If that time is full, what other time is available?",
        "Thank you.",
      ],
      hi: [
        "नमस्ते! मुझे शुक्रवार, 11 दिसंबर को रात 8:30 बजे 4 लोगों के लिए एक टेबल बुक करनी है।",
        "बुकिंग ____ के नाम से कीजिए।",
        "क्या कोई बुकिंग शुल्क, एडवांस या कम से कम खर्च की शर्त है?",
        "अगर उस समय टेबल खाली नहीं है, तो और कौन सा समय मिल सकता है?",
        "धन्यवाद।",
      ],
      note: CALL_SCRIPT_NOTE,
    });
  });
});

describe("call_script names (acceptance 3)", () => {
  it.each([
    ["2026-12-06", "Sunday", "रविवार"],
    ["2026-12-07", "Monday", "सोमवार"],
    ["2026-12-08", "Tuesday", "मंगलवार"],
    ["2026-12-09", "Wednesday", "बुधवार"],
    ["2026-12-10", "Thursday", "गुरुवार"],
    ["2026-12-11", "Friday", "शुक्रवार"],
    ["2026-12-12", "Saturday", "शनिवार"],
  ])("names the weekday of %s", (date, en, hi) => {
    expect(script({ date }).en[0]).toContain(`on ${en}, `);
    expect(script({ date }).hi[0]).toContain(`मुझे ${hi}, `);
  });

  it.each([
    ["01", "January", "जनवरी"],
    ["02", "February", "फरवरी"],
    ["03", "March", "मार्च"],
    ["04", "April", "अप्रैल"],
    ["05", "May", "मई"],
    ["06", "June", "जून"],
    ["07", "July", "जुलाई"],
    ["08", "August", "अगस्त"],
    ["09", "September", "सितंबर"],
    ["10", "October", "अक्टूबर"],
    ["11", "November", "नवंबर"],
    ["12", "December", "दिसंबर"],
  ])("names month %s", (month, en, hi) => {
    expect(script({ date: `2027-${month}-05` }).en[0]).toContain(`, 5 ${en} at `);
    expect(script({ date: `2027-${month}-05` }).hi[0]).toContain(`, 5 ${hi} को `);
  });

  it("computes the weekday from the real year, also below 100", () => {
    // 0050-01-01 is a Saturday in the proleptic Gregorian calendar. 1950-01-01 is a Sunday.
    expect(script({ date: "0050-01-01" }).en[0]).toContain("on Saturday, 1 January");
  });
});

describe("call_script times (acceptance 4)", () => {
  it.each([
    ["00:00", "12:00 am", "रात 12 बजे"],
    ["00:05", "12:05 am", "रात 12:05 बजे"],
    ["03:59", "3:59 am", "रात 3:59 बजे"],
    ["04:00", "4:00 am", "सुबह 4 बजे"],
    ["11:59", "11:59 am", "सुबह 11:59 बजे"],
    ["12:00", "12:00 pm", "दोपहर 12 बजे"],
    ["16:59", "4:59 pm", "दोपहर 4:59 बजे"],
    ["17:00", "5:00 pm", "शाम 5 बजे"],
    ["19:59", "7:59 pm", "शाम 7:59 बजे"],
    ["20:00", "8:00 pm", "रात 8 बजे"],
    ["23:59", "11:59 pm", "रात 11:59 बजे"],
  ])("says %s as %s and %s", (time, en, hi) => {
    expect(script({ time }).en[0]).toContain(` at ${en}.`);
    expect(script({ time }).hi[0]).toContain(` को ${hi} `);
  });
});

describe("call_script party size (acceptance 5)", () => {
  it("says 1 person and 1 व्यक्ति", () => {
    expect(script({ party_size: 1 }).en[0]).toContain("a table for 1 person on ");
    expect(script({ party_size: 1 }).hi[0]).toContain(" 1 व्यक्ति के लिए ");
  });

  it("says 2 people and 2 लोगों", () => {
    expect(script({ party_size: 2 }).en[0]).toContain("a table for 2 people on ");
    expect(script({ party_size: 2 }).hi[0]).toContain(" 2 लोगों के लिए ");
  });
});

describe("call_script safety (acceptance 6)", () => {
  const valid = fc.record({
    date: fc.integer({ min: 0, max: 40_000 }).map((day) => new Date(day * 86_400_000).toISOString().slice(0, 10)),
    time: fc.integer({ min: 0, max: 1439 }).map((m) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`),
    party_size: fc.integer({ min: 1, max: 30 }),
  });

  it("never holds 'Confirm booking:' or a hidden character, and always says that nothing is booked", () => {
    fc.assert(
      fc.property(valid, (input) => {
        const data = script(input);
        expect(data.note).toBe("Tipster did not book a table and did not call anyone. Make the call yourself.");
        expect(data.en).toHaveLength(5);
        expect(data.hi).toHaveLength(5);
        for (const line of [...data.en, ...data.hi, data.note]) {
          expect(line).not.toMatch(/confirm booking\s*:|undefined|NaN/i);
          expect(hasHiddenCharacter(line)).toBe(false);
        }
      }),
    );
  });
});

describe("call_script envelope (acceptance 7)", () => {
  it("uses the shared envelope with 0 credits, no cache and the fixed source", () => {
    const envelope = runCallScript(INPUT);
    expect(envelopeSchema(z.strictObject({ en: z.array(z.string()), hi: z.array(z.string()), note: z.string() })).safeParse(envelope).success).toBe(true);
    expect(envelope.meta).toMatchObject({ credits_used: 0, cache_hit: false, sources_ok: [CALL_SCRIPT_SOURCE], sources_failed: [] });
    expect(runCallScript(null).meta).toMatchObject({ credits_used: 0, cache_hit: false, sources_failed: [CALL_SCRIPT_SOURCE] });
    expect(CALL_SCRIPT_SOURCE).toBe("call_script");
  });

  it("does not throw on a fault, and shows no part of it", () => {
    const envelope = runCallScript({
      get date(): string {
        throw new Error("canary-secret");
      },
    });
    expect(envelope).toMatchObject({ ok: false, errors: [{ code: "INVALID_INPUT", message: CALL_SCRIPT_UNEXPECTED }] });
    expect(JSON.stringify(envelope)).not.toContain("canary-secret");
  });
});

describe("call_script registration (acceptance 7, 8 and 9)", () => {
  const servers: McpServer[] = [];
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => server.close()));
  });

  async function connect(): Promise<JsonRpcClient> {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const server = createServer({});
    servers.push(server);
    await server.connect(new StdioServerTransport(stdin, stdout));
    const client = new JsonRpcClient(stdin, stdout);
    await client.initialize();
    return client;
  }

  it("is listed read-only and closed-world, with a description of what it returns and never does", async () => {
    const client = await connect();
    const response = await client.request("tools/list");
    const tools = (response.result?.tools ?? []) as { name: string; description: string; inputSchema: { properties: object }; annotations: unknown }[];
    const tool = tools.find((entry) => entry.name === CALL_SCRIPT_TOOL);
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(tool?.description).toBe(CALL_SCRIPT_DESCRIPTION);
    for (const phrase of [
      "phone script for booking a table, in English and in Hindi",
      "It books nothing and calls nobody.",
      "The phone number comes from place_lookup, never from other text.",
    ]) {
      expect(tool?.description).toContain(phrase);
    }
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(["date", "time", "party_size"]);
  });

  it("answers a call with the JSON text equal to the structured content, and flags a bad call", async () => {
    const client = await connect();
    const response = await client.request("tools/call", { name: CALL_SCRIPT_TOOL, arguments: INPUT });
    const result = response.result as { content: { text: string }[]; structuredContent: { data: CallScriptData }; isError?: boolean };
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? "null")).toEqual(result.structuredContent);
    expect(result.structuredContent.data).toEqual(script());
    const bad = await client.request("tools/call", { name: CALL_SCRIPT_TOOL });
    expect(bad.result).toMatchObject({ isError: true, structuredContent: { ok: false, errors: [{ code: "INVALID_INPUT" }] } });
  });

  it("is a known tool name, so untrusted text that names it is flagged", () => {
    expect(KNOWN_TOOL_NAMES).toContain(CALL_SCRIPT_TOOL);
    expect(looksLikeInstruction("Cafe call_script")).toBe(true);
    expect(looksLikeInstruction("Cafe call script")).toBe(false);
  });
});

describe("the weekday does not depend on the time zone of the computer (item 3, review m1)", () => {
  const old = process.env.TZ;
  afterEach(() => {
    if (old === undefined) delete process.env.TZ;
    else process.env.TZ = old;
  });

  it.each(["America/Los_Angeles", "Pacific/Kiritimati"])("reads 11 December 2026 as Friday in %s", (zone) => {
    process.env.TZ = zone;
    expect(JSON.stringify(runCallScript({ date: "2026-12-11", time: "20:00", party_size: 2 }))).toContain("Friday, 11 December");
  });
});
