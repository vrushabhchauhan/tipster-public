import { describe, expect, it } from "vitest";
import { ContractError, ERROR_CODES, LEDGER_ERROR_CODES, errorCodeSchema, isContractError } from "../../src/contracts/errors.js";

describe("ErrorCode", () => {
  it("lists exactly the ADR-002 §8 codes, with STORAGE_ERROR (L1-8)", () => {
    expect([...ERROR_CODES].sort()).toEqual(
      [
        "AUTH_MISSING",
        "AUTH_FAILED",
        "BUDGET_EXCEEDED",
        "RATE_LIMITED",
        "UPSTREAM_ERROR",
        "TIMEOUT",
        "STORAGE_ERROR",
        "NOT_FOUND",
        "INVALID_INPUT",
        "SCHEMA_DRIFT",
        "LIVE_CALL_BLOCKED",
        "ILLEGAL_TRANSITION",
        "LEDGER_CORRUPT",
      ].sort(),
    );
  });

  it.each(ERROR_CODES)("accepts %s", (code) => {
    expect(errorCodeSchema.parse(code)).toBe(code);
  });

  it.each(["", "storage_error", "UNKNOWN", 1, null])("rejects %j", (code) => {
    expect(errorCodeSchema.safeParse(code).success).toBe(false);
  });

  it("gives the ledger only the five ADR-002 §8 codes", () => {
    expect([...LEDGER_ERROR_CODES].sort()).toEqual(
      ["INVALID_INPUT", "NOT_FOUND", "ILLEGAL_TRANSITION", "LEDGER_CORRUPT", "STORAGE_ERROR"].sort(),
    );
    for (const code of LEDGER_ERROR_CODES) {
      expect(ERROR_CODES).toContain(code);
    }
  });
});

describe("ContractError", () => {
  it("carries a code and a retryable flag that defaults to false", () => {
    const error = new ContractError("INVALID_INPUT", "The trip id is not valid.");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("ContractError");
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.retryable).toBe(false);
    expect(error.message).toBe("The trip id is not valid.");
  });

  it("keeps an explicit retryable flag", () => {
    expect(new ContractError("STORAGE_ERROR", "EBUSY", true).retryable).toBe(true);
  });

  it("is recognised by isContractError, and other values are not", () => {
    expect(isContractError(new ContractError("NOT_FOUND", "x"))).toBe(true);
    expect(isContractError(new Error("x"))).toBe(false);
    expect(isContractError({ code: "NOT_FOUND" })).toBe(false);
    expect(isContractError(undefined)).toBe(false);
  });
});
