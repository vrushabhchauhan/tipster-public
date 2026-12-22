// SEC-2 canary: with canary keys and a canary data folder, no tool output holds a canary, the
// data folder, the home folder or a stack, also for a corrupt trip file and a forced fs failure.
import * as nodeFs from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRIP_TOOL_NAMES } from "../../../src/tools/ledger/index.js";
import { expectFailure, expectOk, session, tempFolder } from "./support.js";

const KEY_CANARY = "CANARY-KEY-7f3a";
const DIR_CANARY = "CANARY-USER-9b2e";

/** The forms in which a path can appear in JSON text. */
function pathForms(value: string): string[] {
  const forward = value.replaceAll("\\", "/");
  return [value, forward, value.replaceAll("\\", "\\\\"), forward.toLowerCase()];
}

let stderr = "";

beforeEach(() => {
  stderr = "";
  vi.spyOn(process.stderr, "write").mockImplementation((chunk: string | Uint8Array) => {
    stderr += String(chunk);
    return true;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("canary (SEC-2)", () => {
  it("no tool output holds a key, the data folder, the home folder or a stack", async () => {
    const dataDir = path.join(tempFolder(DIR_CANARY), "data");
    let failOpen = false;
    const faultyFs = {
      ...nodeFs,
      open: ((...args: Parameters<typeof nodeFs.open>) => {
        if (failOpen) {
          const error = Object.assign(new Error(`EACCES: permission denied, open '${dataDir}${path.sep}x.tmp'`), {
            code: "EACCES",
            path: dataDir,
          });
          return Promise.reject(error);
        }
        return nodeFs.open(...args);
      }) as typeof nodeFs.open,
    };
    const s = await session(
      {
        FIRECRAWL_API_KEY: KEY_CANARY,
        GOOGLE_PLACES_API_KEY: KEY_CANARY,
        SERPAPI_API_KEY: KEY_CANARY,
        TIPSTER_DATA_DIR: dataDir,
      },
      { store: { fs: faultyFs, sleep: () => Promise.resolve() } },
    );

    // Happy paths of every tool.
    const created = expectOk(
      await s.call("trip_upsert", {
        name: "Goa trip",
        destination: "Goa",
        start: "2026-12-19",
        end: "2026-12-21",
        members: ["Asha", "Rohan"],
      }),
    );
    const tripId = created.subject_id as string;
    const got = expectOk(await s.call("trip_get"));
    const [asha] = (got.trip as { members: { id: string }[] }).members;
    const member = expectOk(await s.call("member_upsert", { trip_id: tripId, display_name: "Meera" }));
    expectOk(await s.call("member_remove", { trip_id: tripId, member_id: member.subject_id }));
    const item = expectOk(await s.call("item_upsert", { trip_id: tripId, item: { type: "stay", title: "Hostel" } }));
    expectOk(
      await s.call("item_status", {
        trip_id: tripId,
        item_id: item.subject_id,
        status: "paid",
        amount: { amount_minor: 420000 },
        payer_id: asha?.id,
      }),
    );
    for (const view of ["itinerary", "checklist", "balances", "settle_up"]) {
      expectOk(await s.call("trip_view", { trip_id: tripId, view, format: "markdown" }));
    }
    expectOk(await s.call("trip_undo", { trip_id: tripId }));
    const exportDir = tempFolder(DIR_CANARY);
    await nodeFs.mkdir(exportDir, { recursive: true });
    const target = path.join(exportDir, "goa.json");
    expectOk(await s.call("trip_export", { trip_id: tripId, path: target }));

    // Errors: export rules, a forced fs failure and a corrupt trip file.
    expectFailure(await s.call("trip_export", { trip_id: tripId, path: target }), "INVALID_INPUT");
    expectFailure(await s.call("trip_export", { trip_id: tripId, path: path.join(dataDir, "x.json") }), "INVALID_INPUT");
    failOpen = true;
    const storage = await s.call("member_upsert", { trip_id: tripId, display_name: "Kabir" });
    expect(expectFailure(storage, "STORAGE_ERROR")).toBe("A trip file operation failed (EACCES).");
    failOpen = false;
    writeFileSync(path.join(dataDir, "trips", `${tripId}.json`), `{"stack": "${KEY_CANARY}"`);
    for (const file of await nodeFs.readdir(path.join(dataDir, "trips"))) {
      if (file.endsWith(".bak")) {
        await nodeFs.unlink(path.join(dataDir, "trips", file));
      }
    }
    expectFailure(await s.call("trip_get", { trip_id: tripId }), "LEDGER_CORRUPT");
    expectFailure(await s.call("trip_view", { trip_id: tripId, view: "balances" }), "LEDGER_CORRUPT");
    expectOk(await s.call("trip_delete", { trip_id: tripId, confirm: true }));
    // Bad input to every tool.
    for (const name of TRIP_TOOL_NAMES) {
      expectFailure(await s.call(name, { trip_id: dataDir, [KEY_CANARY]: 1 }), "INVALID_INPUT");
    }

    const output = s.output();
    for (const text of [output, stderr]) {
      expect(text).not.toContain(KEY_CANARY);
      expect(text).not.toContain("7f3a");
      expect(text).not.toContain(DIR_CANARY);
      expect(text).not.toContain("9b2e");
      for (const form of [...pathForms(homedir()), ...pathForms(dataDir)]) {
        expect(text).not.toContain(form);
      }
      // A stack frame names a source file with a line and a column.
      expect(text).not.toMatch(/\.(?:ts|js|mjs|cjs):\d+:\d+/);
      expect(text).not.toContain("Error:");
    }
  });
});
