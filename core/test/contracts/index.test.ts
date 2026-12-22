import { describe, expect, it } from "vitest";
import * as contracts from "../../src/contracts/index.js";

describe("contracts barrel", () => {
  it.each([
    "envelopeSchema",
    "ok",
    "partial",
    "fail",
    "errorCodeSchema",
    "ContractError",
    "text120Schema",
    "newTripId",
    "assertTripId",
    "moneySchema",
    "parseAmount",
    "tripSchema",
    "itemSchema",
    "SCHEMA_VERSION",
  ])("exports %s", (name) => {
    expect(contracts).toHaveProperty(name);
  });
});
