import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { tripSchema, type Trip } from "../../../src/contracts/index.js";
import { deepFreeze } from "../ops/support.js";

/** The folder of the ledger fixtures: core/fixtures/ledger/. */
export const LEDGER_FIXTURES_DIR = fileURLToPath(new URL("../../../fixtures/ledger/", import.meta.url));

/**
 * A ledger fixture: a header and one trip file. Only hand-written (`synthetic`) trips with
 * fictional names are allowed (ADR-002 §9).
 */
export const ledgerFixtureSchema = z.strictObject({
  header: z.strictObject({
    kind: z.literal("synthetic"),
    date: z.iso.date(),
    note: z.string().min(1),
  }),
  trip: tripSchema,
});

/** Loads and checks core/fixtures/ledger/<name>.json and returns its frozen trip. */
export function loadLedgerFixture(name: string): Trip {
  const raw: unknown = JSON.parse(readFileSync(`${LEDGER_FIXTURES_DIR}${name}.json`, "utf8"));
  return deepFreeze(ledgerFixtureSchema.parse(raw).trip);
}

/** The J2 trip: Goa, 4 friends, the J2 items plus 3 pending and 2 idea items. */
export function goaFixture(): Trip {
  return loadLedgerFixture("goa-4-friends");
}
