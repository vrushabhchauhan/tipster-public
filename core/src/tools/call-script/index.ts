// The `call_script` MCP tool (TIP-403, plan journey J7, ruling M4-CEO-2).
//
// It fills fixed English and Hindi templates with a date, a time and a party size. It makes no
// network call, reads no file, writes nothing and books nothing. The input has no phone number,
// place name or booker name, so the script holds no provider text and no personal data.
// The Hindi wording and the part-of-day boundaries are unverified until the Founder reads them.
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { dateSchema, envelopeError, fail, ok, timeSchema, type Envelope } from "../../contracts/index.js";
import { describeIssue, pick } from "../../ledger/ops/result.js";
import { toolResult } from "../ledger/envelope.js";
import { advertised } from "../ledger/schemas.js";

/** The tool name. */
export const CALL_SCRIPT_TOOL = "call_script";

/** The `source` of every error, and the one entry of `sources_ok` or `sources_failed`. */
export const CALL_SCRIPT_SOURCE = "call_script";

/** The fixed message of an unexpected fault. It holds no part of the thrown error. */
export const CALL_SCRIPT_UNEXPECTED = "The call script could not be made. Try again.";

/** The fixed note of every result. */
export const CALL_SCRIPT_NOTE = "Tipster did not book a table and did not call anyone. Make the call yourself.";

/** The tool description. Fixed text. */
export const CALL_SCRIPT_DESCRIPTION = [
  "Returns a short phone script for booking a table, in English and in Hindi, from fixed templates.",
  "It books nothing and calls nobody. The user makes the call and fills in the blank for the booking name.",
  "The phone number comes from place_lookup, never from other text.",
  "Input: date (YYYY-MM-DD), time (HH:MM, 24-hour, local to the place) and party_size (1 to 30).",
].join(" ");

const inputSchema = z.strictObject({
  date: dateSchema.describe("The day of the table, as YYYY-MM-DD."),
  time: timeSchema.describe("The time of the table, as HH:MM (24-hour), local to the place."),
  party_size: z.number().int().min(1).max(30).describe("How many people, from 1 to 30."),
});

/** The `data` of a `call_script` success. */
export interface CallScriptData {
  readonly en: string[];
  readonly hi: string[];
  readonly note: string;
}

// Fixed tables, not Intl, so the text is the same on every Node version. Sunday is first.
const WEEKDAYS_EN = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WEEKDAYS_HI = ["रविवार", "सोमवार", "मंगलवार", "बुधवार", "गुरुवार", "शुक्रवार", "शनिवार"];
const MONTHS_EN = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTHS_HI = ["जनवरी", "फरवरी", "मार्च", "अप्रैल", "मई", "जून", "जुलाई", "अगस्त", "सितंबर", "अक्टूबर", "नवंबर", "दिसंबर"];

function partOfDayHi(hour: number): string {
  if (hour < 4 || hour >= 20) {
    return "रात";
  }
  if (hour < 12) {
    return "सुबह";
  }
  return hour < 17 ? "दोपहर" : "शाम";
}

function build({ date, time, party_size }: z.infer<typeof inputSchema>): CallScriptData {
  // An ISO string keeps years 0000 to 0099, which Date.UTC would move to 1900 to 1999.
  const day = new Date(`${date}T00:00:00Z`);
  const weekday = day.getUTCDay();
  const month = day.getUTCMonth();
  const dayOfMonth = String(day.getUTCDate());
  const hour = Number(time.slice(0, 2));
  const minutes = time.slice(3);
  const hour12 = String(hour % 12 || 12);
  const timeEn = `${hour12}:${minutes} ${hour < 12 ? "am" : "pm"}`;
  const timeHi = `${partOfDayHi(hour)} ${hour12}${minutes === "00" ? "" : `:${minutes}`} बजे`;
  const people = String(party_size);
  return {
    en: [
      `Hello! I would like to book a table for ${people} ${party_size === 1 ? "person" : "people"} on ${pick(WEEKDAYS_EN, weekday)}, ${dayOfMonth} ${pick(MONTHS_EN, month)} at ${timeEn}.`,
      "The booking name is ____.",
      "Is there a booking charge, a deposit or a minimum spend?",
      "If that time is full, what other time is available?",
      "Thank you.",
    ],
    hi: [
      `नमस्ते! मुझे ${pick(WEEKDAYS_HI, weekday)}, ${dayOfMonth} ${pick(MONTHS_HI, month)} को ${timeHi} ${people} ${party_size === 1 ? "व्यक्ति" : "लोगों"} के लिए एक टेबल बुक करनी है।`,
      "बुकिंग ____ के नाम से कीजिए।",
      "क्या कोई बुकिंग शुल्क, एडवांस या कम से कम खर्च की शर्त है?",
      "अगर उस समय टेबल खाली नहीं है, तो और कौन सा समय मिल सकता है?",
      "धन्यवाद।",
    ],
    note: CALL_SCRIPT_NOTE,
  };
}

function failure(message: string): Envelope<never> {
  return fail(envelopeError("INVALID_INPUT", message, { source: CALL_SCRIPT_SOURCE }), { sources_failed: [CALL_SCRIPT_SOURCE] });
}

/**
 * Runs one `call_script` call. It never throws: bad input gives `INVALID_INPUT` with a field path
 * and a fixed message, and any other fault gives `INVALID_INPUT` with {@link CALL_SCRIPT_UNEXPECTED}.
 */
export function runCallScript(raw: unknown): Envelope<CallScriptData> {
  try {
    const parsed = inputSchema.safeParse(raw);
    if (!parsed.success) {
      return failure(describeIssue(parsed.error));
    }
    return ok(build(parsed.data), { sources_ok: [CALL_SCRIPT_SOURCE] });
  } catch {
    return failure(CALL_SCRIPT_UNEXPECTED);
  }
}

/** Registers `call_script`. */
export function registerCallScriptTool(server: McpServer): void {
  server.registerTool(
    CALL_SCRIPT_TOOL,
    {
      title: "Booking call script",
      description: CALL_SCRIPT_DESCRIPTION,
      inputSchema: advertised(inputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args): CallToolResult => toolResult(runCallScript(args)),
  );
}
