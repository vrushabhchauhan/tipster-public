import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ContractError } from "../../src/contracts/errors.js";
import {
  ID_ALPHABET,
  ITEM_ID_PATTERN,
  MEMBER_ID_PATTERN,
  TRIP_ID_PATTERN,
  assertTripId,
  isTripId,
  itemIdSchema,
  memberIdSchema,
  newItemId,
  newMemberId,
  newTripId,
  tripIdSchema,
} from "../../src/contracts/ids.js";

const BAD_TRIP_IDS: unknown[] = [
  "../x",
  "trp_ABC",
  "trp_ABCDEFGHIJKL",
  "trp_abc",
  "trp_abcdefghijklm",
  "trp_abcdefghijk",
  "trp_abcdefghij_l",
  "trp_abcdefghijk/",
  "trp_abcdefghijk.",
  "../trp_abcdefghijkl",
  "trp_abcdefghijkl/../x",
  "trp_abcdefghijkl\n",
  " trp_abcdefghijkl",
  "TRP_abcdefghijkl",
  "mem_abcdefgh",
  "itm_abcdefghijkl",
  "",
  "trp_",
  "trp_abcdéfghijkl",
  "trp_abcdefghijkl\u0000",
  12,
  null,
  undefined,
  { id: "trp_abcdefghijkl" },
];

describe("id patterns", () => {
  it("match ADR-002 §1 exactly", () => {
    expect(TRIP_ID_PATTERN.source).toBe("^trp_[a-z0-9]{12}$");
    expect(MEMBER_ID_PATTERN.source).toBe("^mem_[a-z0-9]{8}$");
    expect(ITEM_ID_PATTERN.source).toBe("^itm_[a-z0-9]{12}$");
    expect(ID_ALPHABET).toBe("abcdefghijklmnopqrstuvwxyz0123456789");
  });
});

describe("TripId validator", () => {
  it("accepts a valid id", () => {
    expect(isTripId("trp_abcdefghij12")).toBe(true);
    expect(assertTripId("trp_abcdefghij12")).toBe("trp_abcdefghij12");
    expect(tripIdSchema.parse("trp_0123456789az")).toBe("trp_0123456789az");
  });

  it.each(BAD_TRIP_IDS)("rejects %j", (value) => {
    expect(isTripId(value)).toBe(false);
    expect(tripIdSchema.safeParse(value).success).toBe(false);
    expect(() => assertTripId(value)).toThrow(ContractError);
  });

  it("throws INVALID_INPUT with a fixed message that does not echo the value", () => {
    try {
      assertTripId("../CANARY-9b2e");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ContractError);
      const contractError = error as ContractError;
      expect(contractError.code).toBe("INVALID_INPUT");
      expect(contractError.retryable).toBe(false);
      expect(contractError.message).toBe("The trip id is not valid.");
    }
  });

  it("regression: rejects a valid id with a trailing line feed", () => {
    expect(isTripId("trp_abcdefghijkl\n")).toBe(false);
    expect(tripIdSchema.safeParse("trp_abcdefghijkl\n").success).toBe(false);
    expect(() => assertTripId("trp_abcdefghijkl\n")).toThrow(ContractError);
  });

  it("property: candidates built near the format are accepted exactly when they match it", () => {
    const unit = fc.constantFrom(...Array.from("abcdefghijklmnopqrstuvwxyz0123456789"), ".", "/", "\\", "%", "A", "Z", "T", "\n");
    const candidate = fc.tuple(
      fc.constantFrom("trp_", "trp_", "trp_", "", "TRP_", "trp", "trp-", "mem_", "./trp_", "../"),
      fc.string({ unit, minLength: 10, maxLength: 14 }),
      fc.constantFrom("", "", "", "\n", "/", ".json", "%00"),
    );
    // Oracle written without the regex: prefix, length and alphabet checked by hand.
    const oracle = (prefix: string, body: string, suffix: string): boolean =>
      prefix === "trp_" && suffix === "" && body.length === 12 && Array.from(body).every((char) => ID_ALPHABET.includes(char));
    fc.assert(
      fc.property(candidate, ([prefix, body, suffix]) => {
        const value = `${prefix}${body}${suffix}`;
        const expected = oracle(prefix, body, suffix);
        expect(isTripId(value)).toBe(expected);
        expect(tripIdSchema.safeParse(value).success).toBe(expected);
        if (expected) {
          expect(assertTripId(value)).toBe(value);
        } else {
          expect(() => assertTripId(value)).toThrow(ContractError);
        }
      }),
      { numRuns: 5000 },
    );
  });

  it("property: accepts only strings that match the regex, so no path separator or dot gets through", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 20 }), (value) => {
        const accepted = isTripId(value);
        expect(accepted).toBe(TRIP_ID_PATTERN.test(value));
        if (accepted) {
          expect(value).not.toMatch(/[./\\:\s]/u);
        }
      }),
    );
  });
});

describe("member and item ids", () => {
  it.each(["mem_abcd1234"])("member id accepts %s", (value) => {
    expect(memberIdSchema.parse(value)).toBe(value);
  });

  it.each(["mem_abc", "mem_ABCD1234", "mem_abcd12345", "itm_abcd1234", ""])("member id rejects %j", (value) => {
    expect(memberIdSchema.safeParse(value).success).toBe(false);
  });

  it.each(["itm_abcdefgh1234"])("item id accepts %s", (value) => {
    expect(itemIdSchema.parse(value)).toBe(value);
  });

  it.each(["itm_abc", "itm_ABCDEFGH1234", "trp_abcdefgh1234", "itm_abcdefgh12345"])("item id rejects %j", (value) => {
    expect(itemIdSchema.safeParse(value).success).toBe(false);
  });
});

describe("id generators", () => {
  it("property: newTripId always matches the regex, for any random source", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: 0, max: ID_ALPHABET.length - 1 }), { minLength: 12, maxLength: 12 }), (indexes) => {
        let call = 0;
        const id = newTripId(() => indexes[call++] ?? 0);
        expect(id).toMatch(TRIP_ID_PATTERN);
        expect(isTripId(id)).toBe(true);
        expect(id.slice(4)).toBe(indexes.map((i) => ID_ALPHABET[i]).join(""));
      }),
    );
  });

  it("property: the crypto-backed generators always give valid ids", () => {
    fc.assert(
      fc.property(fc.constant(null), () => {
        expect(newTripId()).toMatch(TRIP_ID_PATTERN);
        expect(newMemberId()).toMatch(MEMBER_ID_PATTERN);
        expect(newItemId()).toMatch(ITEM_ID_PATTERN);
      }),
      { numRuns: 2000 },
    );
  });

  it("gives different ids on each call", () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newTripId()));
    expect(ids.size).toBe(1000);
  });

  it("asks the random source for an index below the alphabet size", () => {
    const sizes: number[] = [];
    newMemberId((size) => {
      sizes.push(size);
      return 0;
    });
    expect(sizes).toEqual(Array.from({ length: 8 }, () => 36));
    expect(newItemId(() => 35)).toBe("itm_999999999999");
  });

  it.each([-1, 36, 1.5, Number.NaN])("throws when the random source gives %d", (index) => {
    expect(() => newTripId(() => index)).toThrow(RangeError);
  });
});
