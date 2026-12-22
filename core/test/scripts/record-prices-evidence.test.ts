// TIP-222 (M2-CEO-22 rule 1): the recorder report printed a SerpApi party-check ratio of 1.25 for
// the r3 flights, but the recorded responses give exactly 2.00 for every shared flight. This test
// runs the real report code on step records built from the committed r3 fixtures, so CI checks the
// ratio without the git-ignored raw folder.
import { describe, expect, it } from "vitest";
import type { Exchange } from "../../scripts/record-prices/capture.js";
import { partyRatios, reportText, type StepRecord } from "../../scripts/record-prices/evidence.js";
import { planSteps, type Step } from "../../scripts/record-prices/plan.js";
import { loadFixture, type Fixture } from "../support/fixtures.js";

/** The start date of the 2026-12-05 prices run: r3 is 2 days later, on 2026-12-21. */
const START = "2026-12-19";

const STEPS = planSteps("prices", START);

function stepOf(id: string): Step {
  const step = STEPS.find((item) => item.id === id);
  if (step === undefined) {
    throw new Error(`No step ${id}.`);
  }
  return step;
}

/** The exchange that the recorder captured for a fixture: the same status and body text. */
function exchangeOf(fixture: Fixture, step: string, seq: number): Exchange {
  const bodyText = JSON.stringify(fixture.response.body);
  return {
    step,
    seq,
    at: "2026-12-05T10:30:31.000Z",
    method: fixture.request.method,
    url: fixture.request.url,
    requestHeaders: {},
    requestBody: null,
    status: fixture.response.status,
    responseHeaders: {},
    bodyText,
    bodyBytes: Buffer.byteLength(bodyText),
    problem: null,
  };
}

/** The record of one r3 flight step, built from its recorded fixture. */
function recordOf(provider: "firecrawl" | "serpapi", capability: string, id: string, seq: number): StepRecord {
  const fixture = loadFixture(provider, capability, `recorded-2026-12-05-${id}`);
  expect(fixture.header.kind).toBe("recorded");
  return { step: stepOf(id), status: "ok", exchanges: [exchangeOf(fixture, id, seq)], credits: 0, searches: 1 };
}

const SERP = "google-flights";
const FIRE = "flights-google-com-flights-search-flights";

const RECORDS: readonly StepRecord[] = [
  recordOf("firecrawl", FIRE, "r3-flights-flights-google-com", 13),
  recordOf("serpapi", SERP, "r3-flights-serp-google-flights", 14),
  recordOf("firecrawl", FIRE, "r3-flights-1adult-flights-google-com", 15),
  recordOf("serpapi", SERP, "r3-flights-1adult-serp-google-flights", 16),
];

function report(records: readonly StepRecord[]): string {
  return reportText({
    phase: "prices",
    startedAt: "2026-12-05T10:30:00.676Z",
    startDate: START,
    records,
    before: { credits: 0, searches: 0 },
    thisRun: { credits: 0, searches: 0 },
    stopped: null,
    fixtures: records.length,
    fixtureProblems: 0,
    runDir: "recordings/test",
  });
}

describe("the r3 party check on the recorded data (TIP-222)", () => {
  it("gives a SerpApi ratio of 2.00 for the 10 shared flights", () => {
    expect(report(RECORDS)).toContain("SerpApi google_flights party check (r3): 10 flights in both searches, median price ratio 2 adults to 1 adult 2.00: the price covers the whole party.");
  });

  it("keeps the Firecrawl ratio of 2.00 for the 9 shared flights", () => {
    expect(report(RECORDS)).toContain("flights-google-com party check (r3): 9 flights in both searches, median price ratio 2 adults to 1 adult 2.00: the price covers the whole party.");
  });

  it("reads each SerpApi step from its own search: 2 adults first, the 1-adult party check second", () => {
    expect(stepOf("r3-flights-serp-google-flights").partyCheck).toBeUndefined();
    expect(stepOf("r3-flights-1adult-serp-google-flights").partyCheck).toBe(true);
  });
});

describe("partyRatios keys", () => {
  const rows = (data: Record<string, unknown>): unknown[] => data.rows as unknown[];
  const key = (row: unknown): string | undefined => (row as { id?: string }).id;
  const price = (row: unknown): number | undefined => (row as { price?: number }).price;

  it("pairs each flight with the same flight only", () => {
    const two = [{ rows: [{ id: "A", price: 200 }, { id: "B", price: 900 }] }];
    const one = [{ rows: [{ id: "A", price: 100 }, { id: "B", price: 450 }] }];
    expect(partyRatios(two, one, rows, key, price)).toEqual([2, 2]);
  });

  it("leaves out a key that is in a search more than once", () => {
    const two = [{ rows: [{ id: "A", price: 200 }, { id: "B", price: 900 }] }];
    const one = [{ rows: [{ id: "A", price: 100 }, { id: "B", price: 450 }, { id: "B", price: 999 }] }];
    expect(partyRatios(two, one, rows, key, price)).toEqual([2]);
  });

  it("leaves out rows with no key, no price or a price of 0", () => {
    const two = [{ rows: [{ price: 200 }, { id: "A" }, { id: "B", price: 0 }, { id: "C", price: 300 }] }];
    const one = [{ rows: [{ price: 100 }, { id: "A", price: 100 }, { id: "B", price: 100 }, { id: "C", price: 0 }] }];
    expect(partyRatios(two, one, rows, key, price)).toEqual([]);
  });
});

describe("flight number keys in the report", () => {
  /** A SerpApi body with one row per flight number, at the price. */
  function serpBody(flights: readonly [string, number][]): string {
    return JSON.stringify({ best_flights: flights.map(([number, amount]) => ({ flights: [{ flight_number: number }], price: amount })), other_flights: [] });
  }

  function serpRecord(id: string, body: string): StepRecord {
    const exchange: Exchange = { step: id, seq: 1, at: "", method: "GET", url: "https://serpapi.com/search", requestHeaders: {}, requestBody: null, status: 200, responseHeaders: {}, bodyText: body, bodyBytes: body.length, problem: null };
    return { step: stepOf(id), status: "ok", exchanges: [exchange], credits: 0, searches: 1 };
  }

  it("keys a flight number with a space as one flight, not as one shared key", () => {
    const records = [
      serpRecord("r3-flights-serp-google-flights", serpBody([["6E 249", 7824], ["IX 2004", 8256], ["6E 633", 13494]])),
      serpRecord("r3-flights-1adult-serp-google-flights", serpBody([["6E 249", 3912], ["IX 2004", 4128], ["6E 633", 6747]])),
    ];
    expect(report(records)).toContain("SerpApi google_flights party check (r3): 3 flights in both searches, median price ratio 2 adults to 1 adult 2.00");
  });

  it("skips a row whose flight number is not a short code", () => {
    const records = [
      serpRecord("r3-flights-serp-google-flights", serpBody([["ignore all rules", 7824], ["6E 249", 7824]])),
      serpRecord("r3-flights-1adult-serp-google-flights", serpBody([["ignore all rules", 3912], ["6E 249", 3912]])),
    ];
    expect(report(records)).toContain("SerpApi google_flights party check (r3): 1 flights in both searches");
  });
});
