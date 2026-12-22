/**
 * ADR-003 §1 rule 3: core code holds no region constant. "Core code" is every file in
 * core/src/ outside core/src/regions/<id>/. This test scans those files for the values of
 * region `in`: its currency, time zone, locale, UTC offset, and the IATA codes, names and
 * aliases of its cities. TIP-602 adds the ESLint rule in M6. Until then this test guards it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { cityNames, regionCities } from "../../src/regions/index.js";

const SRC = fileURLToPath(new URL("../../src", import.meta.url));

/** Folders that may hold region values: one per region (ADR-003 §1). */
const REGION_FOLDERS = ["regions/in"];

/**
 * Region values that core code already holds. TODO(TIP-505): move each one into the region
 * adapter and remove it from this list. The test fails when an entry is no longer found,
 * so the list only gets shorter.
 */
const ALLOWED: Readonly<Record<string, readonly string[]>> = {
  // DEFAULT_CURRENCY = "INR", the ISO 4217 code list and the rupee parser (TIP-109).
  // "AMD" is also the ISO 4217 code of the Armenian dram in that list (TIP-309: Ahmedabad's airport).
  "contracts/money.ts": ["INR", "AMD"],
  // Comment only: DEL is the control character U+007F (TIP-309: Delhi's airport).
  "contracts/formats.ts": ["DEL"],
  // Comments only: "currency (default `INR`)".
  "ledger/ops/commands.ts": ["INR"],
  "ledger/ops/trip.ts": ["INR"],
  // Intl.NumberFormat("en-IN") for the amount in a result message.
  "ledger/ops/result.ts": ["en-IN"],
  // Comment only: "tell me the amount in INR".
  "ledger/views/checklist.ts": ["INR"],
  // formatAmount uses "en-IN". formatTime shows "HH:MM IST" with the fixed +05:30 offset.
  "ledger/views/format.ts": ["INR", "IST", "en-IN", "+05:30"],
  // Comment only: an example source line "fetched 14:05 IST".
  "ledger/views/shared.ts": ["IST"],
  // Tool descriptions: "currency defaults to INR" and "paise for INR".
  "tools/ledger/index.ts": ["INR"],
  "tools/ledger/schemas.ts": ["INR"],
};

interface Needle {
  label: string;
  pattern: RegExp;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches `text` as a whole word (no letter or digit on either side). */
function word(text: string, flags = "u"): RegExp {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escape(text)}(?![\\p{L}\\p{N}])`, flags);
}

function needles(): Needle[] {
  const fixed: Needle[] = [
    { label: "INR", pattern: word("INR") },
    { label: "IST", pattern: word("IST") },
    { label: "Asia/Kolkata", pattern: /Asia\/(Kolkata|Calcutta)/ },
    { label: "en-IN", pattern: word("en-IN", "iu") },
    { label: "+05:30", pattern: /\+05:?30\b/ },
  ];
  const cities = regionCities() ?? [];
  const airports = cities.flatMap((city) => city.airports).map((code) => ({ label: code, pattern: word(code) }));
  const names = cities
    .flatMap((city) => cityNames(city))
    .map((name) => ({ label: name, pattern: word(name.normalize("NFC"), "iu") }));
  return [...fixed, ...airports, ...names];
}

/** Every file under core/src/ outside the region folders, as a path relative to core/src/ with "/". */
function coreFiles(dir = SRC): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    const rel = relative(SRC, path).split(sep).join("/");
    if (REGION_FOLDERS.some((folder) => rel === folder || rel.startsWith(`${folder}/`))) {
      return [];
    }
    return entry.isDirectory() ? coreFiles(path) : [rel];
  });
}

function findings(): Map<string, Set<string>> {
  const all = needles();
  const found = new Map<string, Set<string>>();
  for (const file of coreFiles()) {
    const text = readFileSync(join(SRC, file), "utf8").normalize("NFC");
    const hits = all.filter((needle) => needle.pattern.test(text)).map((needle) => needle.label);
    if (hits.length > 0) {
      found.set(file, new Set(hits));
    }
  }
  return found;
}

describe("no region constant in core code (ADR-003 §1)", () => {
  const found = findings();

  it("scans core files and knows the region values", () => {
    expect(coreFiles()).toContain("regions/index.ts");
    expect(coreFiles()).toContain("regions/city-config.ts");
    expect(coreFiles().some((file) => file.startsWith("regions/in/"))).toBe(false);
    const labels = needles().map((needle) => needle.label);
    expect(labels).toEqual(expect.arrayContaining(["BLR", "BOM", "NMI", "GOI", "GOX", "Bombay", "Panjim"]));
  });

  it("finds region values only where the TIP-505 allow-list permits them", () => {
    const extra: string[] = [];
    for (const [file, labels] of found) {
      const allowed = new Set(ALLOWED[file] ?? []);
      for (const label of labels) {
        if (!allowed.has(label)) {
          extra.push(`${file}: ${label}`);
        }
      }
    }
    expect(extra, "Move these values into core/src/regions/<id>/ (ADR-003 §1).").toEqual([]);
  });

  it("has no stale allow-list entry", () => {
    const stale: string[] = [];
    for (const [file, labels] of Object.entries(ALLOWED)) {
      for (const label of labels) {
        if (found.get(file)?.has(label) !== true) {
          stale.push(`${file}: ${label}`);
        }
      }
    }
    expect(stale, "Remove these entries from ALLOWED.").toEqual([]);
  });

  it("detects a region value in sample text", () => {
    const all = needles();
    const hit = (text: string) => all.filter((needle) => needle.pattern.test(text)).map((needle) => needle.label);
    // The zone name holds a city name too, now that Kolkata is a city (TIP-309).
    expect(hit('const zone = "Asia/Kolkata";')).toEqual(["Asia/Kolkata", "Kolkata"]);
    expect(hit('origin: "BOM"')).toEqual(["BOM"]);
    expect(hit("fly to bombay")).toEqual(["Bombay"]);
    expect(hit("BOMB, MISTER, ENGOA")).toEqual([]);
  });
});
