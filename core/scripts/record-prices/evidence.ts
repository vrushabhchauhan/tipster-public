// The report of a recording run: what each step did, and the evidence for each unverified item
// of the notes (docs/notes/tip-204.md, tip-205.md, tip-213.md, tip-216.md).
//
// The report holds numbers, codes, field names and query key names. Provider text appears only
// as city-id candidate names, cut to letters, digits and simple punctuation, so a provider cannot
// put instructions or personal data into the text that a maintainer pastes back.
import type { SourceResult } from "../../src/prices/source.js";
import type { Exchange } from "./capture.js";
import { jsonOrText } from "./output.js";
import { CREDIT_CAP, SEARCH_CAP, type Step, type Used } from "./plan.js";

/** How one step ended. */
export type StepStatus = "ok" | "partial" | "error" | "skipped" | "not_run";

/** The record of one step of a run. */
export interface StepRecord {
  readonly step: Step;
  readonly status: StepStatus;
  /** The error code of a failed step, or the skip reason code. */
  readonly code?: string;
  readonly result?: SourceResult;
  readonly exchanges: readonly Exchange[];
  /** Credits and searches that the budget guard settled in this step. */
  readonly credits: number;
  readonly searches: number;
}

/** The facts of the run that the report states. */
export interface RunFacts {
  readonly phase: string;
  readonly startedAt: string;
  readonly startDate: string;
  readonly records: readonly StepRecord[];
  readonly before: Used;
  readonly thisRun: Used;
  /** Why the run stopped early, or null. */
  readonly stopped: string | null;
  readonly fixtures: number;
  readonly fixtureProblems: number;
  readonly runDir: string;
}

type Json = Record<string, unknown>;

function rec(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;
}

function arr(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** A short provider code (a currency, a status, a scope) or "(other)". Never free text. */
function code(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,40}$/u.test(value) ? value : "(other)";
}

/** A string value, or "" for any other value. */
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A candidate name: letters, digits and `,.()'-` and spaces, at most 60 characters. */
function safeName(value: unknown): string {
  const text = typeof value === "string" ? value.normalize("NFKC").replace(/[^\p{L}\p{N} ,.()'-]/gu, "").trim() : "";
  return text === "" ? "(no name)" : text.slice(0, 60);
}

/** The distinct values, each once, in first-seen order, joined. "none" when empty. */
function listOf(values: Iterable<string>): string {
  const seen = [...new Set(values)];
  return seen.length === 0 ? "none" : seen.join(", ");
}

/** Counts of each value, for example "INR x12". */
function counted(values: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const value of values) {
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return counts.size === 0 ? "none" : [...counts].map(([value, count]) => `${value} x${String(count)}`).join(", ");
}

/** The query key names of a link, or [] when it is not a URL. Names only, never values. */
function queryKeys(link: unknown): string[] {
  const parsed = typeof link === "string" ? URL.parse(link) : null;
  return parsed === null ? [] : [...new Set([...parsed.searchParams.keys()].map(code))];
}

function okExchanges(record: StepRecord): Exchange[] {
  return record.exchanges.filter((exchange) => exchange.status !== null && exchange.status >= 200 && exchange.status < 300);
}

/** The Alexandria result of a Firecrawl body (`data.alexandria[0]`), or undefined. */
function alexandriaResult(body: unknown): Json | undefined {
  return rec(arr(rec(rec(body)?.data)?.alexandria)[0]);
}

/** The provider data of each successful exchange of the steps: Alexandria `data`, or the SerpApi body. */
function dataOf(records: readonly StepRecord[]): Json[] {
  return records.flatMap((record) =>
    okExchanges(record).flatMap((exchange) => {
      const body = jsonOrText(exchange.bodyText);
      const data = record.step.backend === "firecrawl" ? rec(alexandriaResult(body)?.data) : rec(body);
      return data === undefined ? [] : [data];
    }),
  );
}

function bySource(records: readonly StepRecord[], sourceId: string): StepRecord[] {
  return records.filter((record) => record.step.sourceId === sourceId);
}

function isWhole(value: number | undefined): boolean {
  return value !== undefined && Number.isInteger(value);
}

function yesNo(value: boolean): string {
  return value ? "yes" : "no";
}

function median(values: readonly number[]): number | undefined {
  if (values.length === 0) {
    return undefined;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

// 1. Credit cost per call.
function creditCost(records: readonly StepRecord[]): string[] {
  const groups = new Map<string, { calls: number; stated: number[]; settled: number }>();
  for (const record of records.filter((item) => item.step.backend === "firecrawl" && item.exchanges.length > 0)) {
    const label = `${record.step.provider} ${record.step.capability}`;
    const group = groups.get(label) ?? { calls: 0, stated: [], settled: 0 };
    for (const exchange of okExchanges(record)) {
      group.calls += 1;
      const stated = num(alexandriaResult(jsonOrText(exchange.bodyText))?.creditsCost);
      if (stated !== undefined) {
        group.stated.push(stated);
      }
    }
    group.settled += record.credits;
    groups.set(label, group);
  }
  if (groups.size === 0) {
    return ["no Firecrawl call ran."];
  }
  return [...groups].map(([label, group]) => {
    const stated = group.stated.length === 0 ? "the response states no creditsCost" : `creditsCost stated: ${group.stated.join(", ")}`;
    return `${label}: ${String(group.calls)} answered calls, ${stated}, ${String(group.settled)} credits settled (estimate 10 per call).`;
  });
}

// 2. Alexandria wrapper.
function wrapperShape(records: readonly StepRecord[]): string[] {
  const top = new Set<string>();
  const result = new Set<string>();
  for (const record of records.filter((item) => item.step.backend === "firecrawl")) {
    for (const exchange of record.exchanges) {
      const body = rec(jsonOrText(exchange.bodyText));
      Object.keys(body ?? {}).forEach((key) => top.add(code(key)));
      Object.keys(alexandriaResult(body) ?? {}).forEach((key) => result.add(code(key)));
    }
  }
  return [`top-level keys: ${listOf(top)}. Keys of data.alexandria[0]: ${listOf(result)}.`];
}

// 3. Currency and whole amounts.
function currencyLine(label: string, currencies: readonly string[], amounts: readonly (number | undefined)[]): string {
  const known = amounts.filter((amount): amount is number => amount !== undefined);
  const whole = known.every((amount) => isWhole(amount));
  const wholeText = known.length === 0 ? "no amounts" : `${String(known.length)} amounts, all whole numbers: ${yesNo(whole)}`;
  return `${label}: currencies ${counted(currencies)}. ${wholeText}.`;
}

function inrMarket(records: readonly StepRecord[]): string[] {
  const flights = dataOf(bySource(records, "firecrawl:flights-google-com")).flatMap((data) => arr(data.flights).map((row) => rec(rec(row)?.price)));
  const booking = dataOf(bySource(records, "firecrawl:booking-com")).flatMap((data) => arr(data.results).map((row) => rec(rec(row)?.price)));
  const agoda = dataOf(bySource(records, "firecrawl:agoda-com")).flatMap((data) => arr(data.properties).map((row) => rec(rec(row)?.price)));
  const serp = dataOf(records.filter((record) => record.step.backend === "serpapi"));
  const serpCurrency = serp.map((data) => code(rec(data.search_parameters)?.currency));
  const serpGl = serp.map((data) => code(rec(data.search_parameters)?.gl));
  const serpFlightPrices = serp.flatMap((data) => [...arr(data.best_flights), ...arr(data.other_flights)].map((row) => num(rec(row)?.price)));
  return [
    currencyLine("flights-google-com price", flights.map((price) => code(price?.currency)), flights.map((price) => num(price?.amount))),
    currencyLine("booking-com price", booking.map((price) => code(price?.currency)), booking.map((price) => num(price?.amount))),
    currencyLine("agoda-com price", agoda.map((price) => code(price?.currency)), agoda.map((price) => num(price?.total_inclusive))),
    `SerpApi: search_parameters.currency ${counted(serpCurrency)}, gl ${counted(serpGl)}. Flight prices whole numbers: ${serpFlightPrices.length === 0 ? "no prices" : yesNo(serpFlightPrices.every(isWhole))}.`,
  ];
}

/**
 * A flight number such as "6E 249" as one code ("6E249"), or undefined when it is not a short
 * code. A key must not go through `code`. `code` gives "(other)" for any text with a space, so
 * before TIP-222 every SerpApi flight got the same key.
 */
function flightNumber(value: unknown): string | undefined {
  const compact = typeof value === "string" ? value.replace(/\s+/gu, "").toUpperCase() : "";
  return /^[A-Z0-9]{2,10}$/u.test(compact) ? compact : undefined;
}

/** The flight numbers of the legs, joined, or undefined when a leg has no valid number. */
function legsKey(numbers: readonly (string | undefined)[]): string | undefined {
  return numbers.length === 0 || numbers.includes(undefined) ? undefined : numbers.join("+");
}

/** The flight numbers of a Firecrawl row (airline code and number of each segment), or undefined. */
function firecrawlFlightKey(row: unknown): string | undefined {
  return legsKey(arr(rec(row)?.segments).map((segment) => flightNumber(`${text(rec(segment)?.airline)}${text(rec(segment)?.flight_number)}`)));
}

/** The flight numbers of a SerpApi row (`flights[].flight_number`, for example "6E 249"), or undefined. */
function serpFlightKey(row: unknown): string | undefined {
  return legsKey(arr(rec(row)?.flights).map((leg) => flightNumber(rec(leg)?.flight_number)));
}

/** The price of each row by key. A key that is in the rows more than once is not clear, so it is left out. */
function pricedByKey(rows: readonly unknown[], key: (row: unknown) => string | undefined, price: (row: unknown) => number | undefined): Map<string, number> {
  const prices = new Map<string, number>();
  const repeated = new Set<string>();
  for (const row of rows) {
    const id = key(row);
    const amount = price(row);
    if (id === undefined || amount === undefined || amount <= 0) {
      continue;
    }
    if (prices.has(id)) {
      repeated.add(id);
    }
    prices.set(id, amount);
  }
  repeated.forEach((id) => prices.delete(id));
  return prices;
}

/** Price ratios of the same flight for 2 adults and for 1 adult. */
export function partyRatios(two: readonly Json[], one: readonly Json[], rows: (data: Json) => unknown[], key: (row: unknown) => string | undefined, price: (row: unknown) => number | undefined): number[] {
  const single = pricedByKey(one.flatMap(rows), key, price);
  return [...pricedByKey(two.flatMap(rows), key, price)].flatMap(([id, amount]) => {
    const base = single.get(id);
    return base === undefined ? [] : [amount / base];
  });
}

function ratioLine(label: string, ratios: readonly number[]): string {
  const middle = median(ratios);
  if (middle === undefined) {
    return `${label}: no flight was in both searches.`;
  }
  const verdict = Math.abs(middle - 2) <= 0.1 ? "the price covers the whole party" : Math.abs(middle - 1) <= 0.1 ? "the price is per person" : "not clear";
  return `${label}: ${String(ratios.length)} flights in both searches, median price ratio 2 adults to 1 adult ${middle.toFixed(2)}: ${verdict}.`;
}

// 4. Price basis.
function priceBasis(records: readonly StepRecord[]): string[] {
  const fire = bySource(records, "firecrawl:flights-google-com");
  const fireData = dataOf(fire);
  const r3 = (source: string, check: boolean): Json[] => dataOf(records.filter((record) => record.step.sourceId === source && record.step.route === "r3" && (record.step.partyCheck === true) === check));
  const fireRows = (data: Json): unknown[] => arr(data.flights);
  const serpRows = (data: Json): unknown[] => [...arr(data.best_flights), ...arr(data.other_flights)];
  const agoda = dataOf(bySource(records, "firecrawl:agoda-com"));
  const agodaRows = agoda.flatMap((data) => arr(data.properties).map((row) => ({ price: rec(rec(row)?.price), nights: num(data.nights) })));
  const agodaMatch = agodaRows.filter(({ price, nights }) => {
    const total = num(price?.total_inclusive);
    const perNight = num(price?.per_night_inclusive);
    return total !== undefined && perNight !== undefined && nights !== undefined && Math.abs(perNight * nights - total) <= Math.max(1, total * 0.01);
  }).length;
  const booking = dataOf(bySource(records, "firecrawl:booking-com"));
  const echoes = (data: readonly Json[], keys: readonly string[]): string => listOf(keys.filter((key) => data.some((item) => item[key] !== undefined && item[key] !== null)));
  const serpHotels = dataOf(bySource(records, "serpapi:google_hotels"));
  const nightsOf = (data: Json): number | undefined => {
    const params = rec(data.search_parameters);
    const from = typeof params?.check_in_date === "string" ? Date.parse(params.check_in_date) : Number.NaN;
    const to = typeof params?.check_out_date === "string" ? Date.parse(params.check_out_date) : Number.NaN;
    return Number.isNaN(from) || Number.isNaN(to) ? undefined : Math.round((to - from) / 86_400_000);
  };
  const hotelRows = serpHotels.flatMap((data) => arr(data.properties).map((row) => ({ row: rec(row), nights: nightsOf(data) })));
  const hotelMatch = hotelRows.filter(({ row, nights }) => {
    const total = num(rec(row?.total_rate)?.extracted_lowest);
    const perNight = num(rec(row?.rate_per_night)?.extracted_lowest);
    return total !== undefined && perNight !== undefined && nights !== undefined && Math.abs(perNight * nights - total) <= Math.max(1, total * 0.01);
  }).length;
  return [
    `flights-google-com price_scope: ${counted(fireData.map((data) => code(data.price_scope)))}. stage: ${counted(fireData.map((data) => code(data.stage)))}.`,
    ratioLine("flights-google-com party check (r3)", partyRatios(r3("firecrawl:flights-google-com", false), r3("firecrawl:flights-google-com", true), fireRows, firecrawlFlightKey, (row) => num(rec(rec(row)?.price)?.amount))),
    ratioLine("SerpApi google_flights party check (r3)", partyRatios(r3("serpapi:google_flights", false), r3("serpapi:google_flights", true), serpRows, serpFlightKey, (row) => num(rec(row)?.price))),
    `booking-com echoes: ${echoes(booking, ["checkin", "checkout", "adults", "children_ages", "rooms", "dest_type"])}. Check the multi-night total (r1, 3 nights) in the TIP-210 spot check.`,
    `agoda-com echoes: ${echoes(agoda, ["check_in", "check_out", "nights", "adults", "children", "rooms"])}. Rows where per-night times nights equals the total: ${String(agodaMatch)} of ${String(agodaRows.length)}.`,
    `SerpApi google_hotels rows where rate_per_night times nights equals total_rate (within 1%): ${String(hotelMatch)} of ${String(hotelRows.length)}.`,
  ];
}

// 5. Taxes.
function taxes(records: readonly StepRecord[]): string[] {
  const booking = dataOf(bySource(records, "firecrawl:booking-com")).flatMap((data) => arr(data.results).map(rec));
  const priced = booking.map((row) => (typeof row?.excluded_charges_all_priced === "boolean" ? String(row.excluded_charges_all_priced) : "missing"));
  const agoda = dataOf(bySource(records, "firecrawl:agoda-com")).flatMap((data) => arr(data.properties).map((row) => rec(rec(row)?.price)));
  const both = agoda.filter((price) => num(price?.total_inclusive) !== undefined && num(price?.total_exclusive) !== undefined);
  const higher = both.filter((price) => (num(price?.total_inclusive) ?? 0) > (num(price?.total_exclusive) ?? 0)).length;
  const hotels = dataOf(bySource(records, "serpapi:google_hotels")).flatMap((data) => arr(data.properties).map((row) => rec(rec(row)?.total_rate)));
  const beforeTax = hotels.filter((rate) => num(rate?.extracted_before_taxes_fees) !== undefined);
  const above = beforeTax.filter((rate) => (num(rate?.extracted_lowest) ?? 0) > (num(rate?.extracted_before_taxes_fees) ?? 0)).length;
  return [
    `booking-com excluded_charges_all_priced: ${counted(priced)}.`,
    `agoda-com rows with total_inclusive and total_exclusive: ${String(both.length)} of ${String(agoda.length)}, inclusive higher: ${String(higher)}.`,
    `SerpApi google_hotels rows with extracted_before_taxes_fees: ${String(beforeTax.length)} of ${String(hotels.length)}, extracted_lowest higher: ${String(above)}.`,
  ];
}

// 6. Link query keys.
function linkKeys(records: readonly StepRecord[]): string[] {
  const keysOf = (source: string, links: (data: Json) => unknown[]): string => listOf(dataOf(bySource(records, source)).flatMap(links).flatMap(queryKeys));
  return [
    `flights-google-com search_url: ${keysOf("firecrawl:flights-google-com", (data) => [data.search_url])}.`,
    `booking-com results[].url: ${keysOf("firecrawl:booking-com", (data) => arr(data.results).map((row) => rec(row)?.url))}.`,
    `agoda-com properties[].url: ${keysOf("firecrawl:agoda-com", (data) => arr(data.properties).map((row) => rec(row)?.url))}.`,
    `SerpApi google_flights_url: ${keysOf("serpapi:google_flights", (data) => [rec(data.search_metadata)?.google_flights_url])}.`,
    `SerpApi google_hotels_url: ${keysOf("serpapi:google_hotels", (data) => [rec(data.search_metadata)?.google_hotels_url])}. Property link keys: ${keysOf("serpapi:google_hotels", (data) => arr(data.properties).map((row) => rec(row)?.link))}.`,
  ];
}

// 7. SerpApi engines.
function serpCoverage(records: readonly StepRecord[]): string[] {
  return ["google_flights", "google_hotels"].map((engine) => {
    const steps = records.filter((record) => record.step.backend === "serpapi" && record.step.provider === engine);
    const exchanges = steps.flatMap((record) => record.exchanges);
    const statuses = exchanges.map((exchange) => String(exchange.status ?? "none"));
    const bodies = exchanges.map((exchange) => rec(jsonOrText(exchange.bodyText)));
    const meta = bodies.map((body) => code(rec(body?.search_metadata)?.status));
    const errors = bodies.filter((body) => body?.error !== undefined).length;
    return `${engine}: ${String(exchanges.length)} requests, HTTP ${counted(statuses)}, search_metadata.status ${counted(meta)}, bodies with an error field: ${String(errors)}.`;
  });
}

// 8. Body sizes.
function sizes(records: readonly StepRecord[]): string[] {
  const all = records.flatMap((record) => record.exchanges.map((exchange) => ({ bytes: exchange.bodyBytes, label: `${record.step.provider} ${record.step.capability}` })));
  const largest = all.reduce<{ bytes: number; label: string } | undefined>((best, item) => (best === undefined || item.bytes > best.bytes ? item : best), undefined);
  return largest === undefined
    ? ["no response arrived."]
    : [`largest response body on the wire: ${String(Math.ceil(largest.bytes / 1024))} KB (${largest.label}). The client cap is 2,048 KB.`];
}

// 9. City ids.
function cityIds(records: readonly StepRecord[]): string[] {
  const lookups = records.filter((record) => record.step.call.type === "lookup");
  if (lookups.length === 0) {
    return ["the ids phase did not run in this run."];
  }
  return lookups.map((record) => {
    const call = record.step.call;
    const city = call.type === "lookup" ? call.city : "";
    const results = dataOf([record]).flatMap((data) => arr(data.results).map(rec));
    if (record.step.provider === "agoda-com") {
      const found = results
        .filter((row) => (text(row?.kind) || text(row?.category)).toLowerCase() === "city" && text(row?.country_code).toUpperCase() === "IN")
        .slice(0, 3)
        .map((row) => `"${safeName(row?.name)}" city_id ${String(num(row?.city_id) ?? num(row?.object_id) ?? "none")} (${String(num(row?.property_count) ?? "?")} properties)`);
      return `Agoda ${city}: ${found.length === 0 ? `no city result (${String(results.length)} results)` : found.join("; ")}.`;
    }
    const found = results
      .filter((row) => num(row?.dest_id) !== undefined && text(row?.country_code).toLowerCase() === "in")
      .slice(0, 5)
      .map((row) => `"${safeName(row?.label ?? row?.name)}" dest_id ${String(num(row?.dest_id))} dest_type ${code(row?.dest_type)}`);
    return `Booking.com ${city}: ${found.length === 0 ? `no Indian destination (${String(results.length)} results)` : found.join("; ")}.`;
  });
}

function stepLine(record: StepRecord): string {
  const head = `${record.step.id}: ${record.status.toUpperCase()}`;
  if (record.status === "skipped" || record.status === "not_run") {
    return `${head} (${record.code ?? "no call"}).`;
  }
  const result = record.result;
  const parts = [
    record.code === undefined ? undefined : `code ${record.code}`,
    result === undefined ? undefined : `${String(result.offers.length)} offers, ${String(result.skipped)} rows dropped`,
    result === undefined || result.warnings.length === 0 ? undefined : `warnings ${result.warnings.join(" ")}`,
    result === undefined || result.errors.length === 0 ? undefined : `errors ${result.errors.map((error) => error.code).join(" ")}`,
    `${String(record.credits)} credits, ${String(record.searches)} searches, ${String(record.exchanges.length)} HTTP attempts`,
  ].filter((part): part is string => part !== undefined);
  return `${head}, ${parts.join(", ")}.`;
}

function section(title: string, lines: readonly string[]): string[] {
  return [title, ...lines.map((line) => `   - ${line}`)];
}

/** The report text. */
export function reportText(facts: RunFacts): string {
  const total: Used = { credits: facts.before.credits + facts.thisRun.credits, searches: facts.before.searches + facts.thisRun.searches };
  const records = facts.records;
  return [
    `TIP-209 recording report. Phase ${facts.phase}, started ${facts.startedAt}, start date ${facts.startDate}.`,
    `This run: ${String(facts.thisRun.credits)} credits, ${String(facts.thisRun.searches)} SerpApi searches. All runs: ${String(total.credits)} of ${String(CREDIT_CAP)} credits, ${String(total.searches)} of ${String(SEARCH_CAP)} searches.`,
    `Stopped early: ${facts.stopped ?? "no"}.`,
    `Fixtures written: ${String(facts.fixtures)}. Fixtures not written: ${String(facts.fixtureProblems)}.`,
    "",
    "Steps:",
    ...records.map((record) => `- ${stepLine(record)}`),
    "",
    "Evidence for the unverified items:",
    ...section("1. Credit cost per call (ADR-003 section 5, tip-204, tip-205)", creditCost(records)),
    ...section("2. Alexandria response wrapper (tip-204)", wrapperShape(records)),
    ...section("3. INR and market IN (tip-204, tip-205, tip-213)", inrMarket(records)),
    ...section("4. Price basis (tip-204, tip-205, tip-213)", priceBasis(records)),
    ...section("5. Taxes (tip-204, tip-205, tip-213)", taxes(records)),
    ...section("6. Link query keys (tip-205, tip-213)", linkKeys(records)),
    ...section("7. SerpApi engine coverage (tip-213)", serpCoverage(records)),
    ...section("8. Response size (2 MB body cap)", sizes(records)),
    ...section("9. City ids (tip-216)", cityIds(records)),
    "",
    `Raw files and this report: ${facts.runDir}`,
  ].join("\n");
}
