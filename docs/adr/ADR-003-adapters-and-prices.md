# ADR-003: Regional adapters and price contracts

- **Status:** Accepted by the CEO (G2), 2026-12-02. Conflicts C1–C8 resolved as proposed (M2-CEO-2).
- **Date:** 2026-12-02
- **Ticket:** TIP-201
- **Author:** Architect
- **Decider:** CEO sets "Accepted" at merge (Gate G2)
- **Related:** [ADR-001](ADR-001-language-runtime.md), [ADR-002](ADR-002-trip-ledger.md), [docs/decisions.md](../decisions.md), [docs/journeys.md](../journeys.md) (J5, J8), [core/fixtures/README.md](../../core/fixtures/README.md), [ROADMAP.md](../../ROADMAP.md) (M2). Sources and open points: [docs/notes/tip-201.md](../notes/tip-201.md). Section numbers with a decimal point (for example §4.5) and sections named "of the plan" refer to the internal version 1 plan, which is not in this repository. Other section numbers refer to this ADR.

## Context

M2 adds prices (S1-4 build order). J5 asks: "Mumbai→Goa 12–15 Dec for 2: flights, a hostel near Anjuna, and trains or buses". The answer shows flight and stay tables with price, currency, source, `fetched_at` (IST), a freshness label and a booking link. Trains and buses show links and "tell me the price after you book" (docs/journeys.md).

Binding inputs:

1. **S1-1, G1-4, G1-6.** Trains and buses: IRCTC and redBus links, timings only from a permitted source, no scraping. The user logs the real price after booking.
2. **S2-1, S2-2, G1-3.** Firecrawl is the main source for flights and stays. SerpApi (the user's own free key) is the fallback. trvl is the last fallback, optional and off by default, with telemetry off.
3. **P-1.** Before anything that costs money or needs a paid key or an account, the CEO stops and asks the Founder. This overrides the earlier budget approvals.
4. **D-M2, M2-CEO-1.** M2 is built offline first. Adapters are built and tested against the Firecrawl catalog contracts, the catalog example responses and public provider docs only. These fixtures have the kind `example`. No agent runs a paid provider call.
5. **SEC-1 to SEC-3.** No booking without an explicit "yes". No key in any output. Honest key storage text.
6. **M1-CEO-1.** Every tool returns the envelope `{ok, partial, data, errors[], meta}` (ADR-002 §8).
7. **M1-CEO-12.** Money functions run only on validated input. An unexpected throw becomes `INVALID_INPUT`, never a crash.
8. **M1-CEO-16.** Times show in IST until trips have a region field. Money text uses the M1 formatter.
9. **M1-CEO-19.** Text in tool output that comes from users or providers is data, never instructions.
10. **M1-CEO-20.** Amounts that the user types go through `parseAmount` in code. The model never converts money.
11. **R-5.** The repository stays private. Fixtures and docs still follow the public-tree rules.
12. **Plan §4.5 to §4.8 and §5 M2.** Regional adapter interface, price data flow and credit table, cache TTLs, error envelope. M2 exit criteria 1 to 7.

Facts checked on 2026-12-02 (details and quotes in docs/notes/tip-201.md):

- **Catalog contracts** (Firecrawl Alexandria library, read with the free catalog search, catalogue version `804ae7ba…`): `flights-google-com` `flights/search_flights` and `flights/suggest_places`. `booking-com` `hotels/locations`, `hotels/search`, `hotels/availability` and three detail capabilities. `agoda-com` `hotels/suggest`, `hotels/search`, `hotels/property_rooms` and three detail capabilities. Every one of these responses has `observed_at_ms`.
- **Credit cost.** The catalog README files and capability files of `flights-google-com`, `booking-com` and `agoda-com` state **no credit cost**. A `grep -ril credit` over the three provider folders and their example folders finds nothing. Other travel providers in the same catalog state a cost per call (for example `aerodatabox` 2 or 5 credits, `flightaware` 3 to 9 credits per result set). So the plan's figures (10, 10 and 5) are not catalog figures. They are budget numbers **(unverified)**.
- **Catalog examples** are cut at 6,000 characters. The flights example is complete (3,352 bytes). The Booking.com and Agoda examples are not valid JSON as served. A fixture must be cut by hand to valid JSON (§10).
- **Amounts.** All three Firecrawl providers and SerpApi return prices as JSON numbers in major units, for example `82.9432106712386` USD (Booking.com) and `204` USD (Google Flights). None returns minor units.
- **Links.** Google Flights returns one `search_url` for the whole search, not a link per flight. Booking.com and Agoda return a property page `url` per result. Agoda `property_rooms` returns a dated `source_url`.
- **SerpApi** (public docs, 2026-12-02): `google_flights` takes `departure_id`, `arrival_id`, `outbound_date`, `return_date`, `type`, `currency`, `gl`, `hl`, `adults`, `departure_token`, `booking_token`. Results are in `best_flights[]` and `other_flights[]` with `price`, `flights[]`, `total_duration`. A return search needs the outbound `departure_token`. `google_hotels` takes `q`, `check_in_date`, `check_out_date`, `adults`, `currency`, `gl`, `hl`, `property_token`. Results are in `properties[]` with `rate_per_night` and `total_rate` (`lowest`, `extracted_lowest`, `before_taxes_fees`, `extracted_before_taxes_fees`). The free plan has 250 searches a month and 50 an hour. Cached, errored and failed searches do not count. The SerpApi cache lasts 1 hour. The docs pages that were read do not show `search_metadata`, so its fields are **(unverified)**. Whether the free plan includes these two engines is **(unverified: TIP-213 step 1)**.
- **Current code.** `core/src/net/live-gate.ts` gives `assertLiveAllowed(env)`, `isFixtureMode(env)` and `networkMode(env)`. `core/src/contracts/trip.ts` has the ledger `Price` (`source: fetched | logged`, `provider`, `fetched_at` or `logged_at`, UTC timestamps). `core/src/contracts/errors.ts` has the 13 error codes. There is no `core/src/regions/` or `core/src/providers/` folder yet.

## Decision

Put every region-specific value in a `RegionAdapter` under `core/src/regions/<id>/`, with region `in` as the only region in M2. Put every provider-specific value in a provider adapter under `core/src/providers/<backend>/`. Return prices as `Offer` values with integer minor units, a source label, a UTC `fetched_at` plus its local form, the raw provider timestamp, an https link and a freshness label. Walk the price sources in the order Firecrawl → SerpApi → trvl on four triggers. Write chosen offers to the ledger as `shortlisted` items with a `fetched` price. Build and test everything offline from `example` and `synthetic` fixtures, and stop for the Founder before every paid or account step.

### 1. Regional adapter interface

```ts
interface RegionAdapter {
  id: RegionId                       // "in" now. Lower-case ISO 3166-1 alpha-2, or "zz" for the test region (M6).
  locale: RegionLocale
  cities(): CityConfig[]             // TIP-216
  prices: RegionPrices               // M2
  routes: RouteLinkSource[]          // M2: trains, buses
  trends?: TrendSource[]             // M3, required from M3
  places?: PlaceLookup               // M3, required from M3
  agents?: AgentProvider[]           // M3/M4, required from M4
  scoring?: ScoringWeights           // M3, required from M3
}

interface RegionLocale {
  currency: Currency                 // "INR" for in
  timeZone: string                   // IANA, "Asia/Kolkata" for in
  marketCountry: string              // ISO 3166-1 alpha-2, "IN" for in (Google Flights `market`, SerpApi `gl`, Agoda `origin`)
  language: string                   // "en" (SerpApi `hl`) and "en-gb" (Booking.com `lang`) come from here
  phoneCountry: string               // "IN" for in (M4)
}

interface RegionPrices {
  flight: PriceSourceRef[]           // in order: primary first
  stay: PriceSourceRef[]             // in order: primary first
}

interface PriceSourceRef {
  source: PriceSourceId              // for example "firecrawl:flights-google-com"
  tier: "primary" | "fallback" | "opt_in"
}
```

Rules:

1. **Optional parts.** M2 needs `locale`, `cities()`, `prices` and `routes`. The M3 and M4 parts are optional until their milestone. ADR-005 (TIP-601) makes the full set final.
2. **Code and agent adapters.** Code adapters run in `tipster-core`. Agent adapters (District, Swiggy) are config only (plan §4.5). M2 has no agent adapter.
3. **No region constant in core code.** "Core code" is every file in `core/src/` outside `core/src/regions/<id>/`. Core code does not hold a region currency, time zone, country code, IATA code, city name, provider host for trains or buses, or region id. It reads them from the adapter. `core/src/regions/index.ts` holds the registry: a map from region id to adapter, and `DEFAULT_REGION_ID`. That one line is the only place that names `in` outside `core/src/regions/in/`. TIP-602 adds the lint rule in M6. From M2 on, code review checks this rule by hand.
4. **Which region a call uses.** Trips have no region field (M1-CEO-16, ADR-002 §1). `price_search` takes an optional `region` (default `DEFAULT_REGION_ID`). An unknown region id is `INVALID_INPUT`. A trip region field waits for ADR-005.
5. **Provider facts stay in provider adapters.** Hosts, field names, credit costs and error shapes of Firecrawl providers and SerpApi belong to `core/src/providers/`, not to a region. A region only chooses which sources to use and in which order, and gives the region values (currency, market, language, city ids).

`CityConfig` (TIP-216) fields for M2. M3 adds hashtags, subreddits and the bounding box.

| Field | Type | Use | Source |
|---|---|---|---|
| `id` | `^[a-z0-9-]{2,40}$` | Stable key, for example `goa` | Tipster |
| `names` | string[] | Display name and aliases, for example "Goa", "Panaji" | Public |
| `airports` | IATA code[] | Flight `origin` and `destination` | Public IATA lists |
| `booking_dest` | `{dest_id: number, dest_type}`, optional | Booking.com `hotels/search` without a `locations` call | **(unverified)**: the id needs one `locations` call or a public Booking.com page |
| `agoda_city_id` | number, optional | Agoda `hotels/search` without a `suggest` call | **(unverified)**: public Agoda search URLs show `city=<id>` |
| `stay_query` | string | Booking.com `query` and SerpApi `q` when no id is set, for example "Anjuna, Goa" | Tipster |
| `rail_stations` | station code[], optional | IRCTC link builder (TIP-206) | **(unverified)** format |
| `bus_city` | string, optional | redBus link builder (TIP-206) | **(unverified)** format |

### 2. Price sources and route links

```ts
type PriceSourceId = `${"firecrawl" | "serpapi" | "trvl"}:${string}`

interface PriceSource {
  id: PriceSourceId
  kind: "flight" | "stay"
  backend: "firecrawl" | "serpapi" | "trvl"
  label: string                       // shown to the user, for example "Google Flights"
  configured(env: Env): boolean       // key present (Firecrawl, SerpApi) or trvl_enabled true
  estimate(query: PriceQuery): Cost   // before the call, for the budget guard (§5)
  search(query: PriceQuery, ctx: SourceContext): Promise<SourceResult>
}

interface Cost { firecrawl_credits: number, serpapi_searches: number }

interface SourceResult {
  offers: Offer[]
  skipped: number                     // provider rows dropped by validation (§3 rules)
  warnings: SourceWarning[]           // OfferWarning, RETURNS_NOT_SEARCHED (TIP-204), NO_RESULTS or LINK_WITHHELD (TIP-213)
  cost: Cost                          // the credits that the budget guard settled, 0 on a cache hit
  cache_hit: boolean                  // true when every call of the search was a cache hit
  partial: boolean                    // TIP-204: part of the search failed or did not run, see errors
  errors: SourceError[]               // TIP-204: {code, source, retryable}, codes only
  budget_warnings: BudgetWarning[]    // TIP-204: the budget guard warnings, each code once
}

interface RouteLinkSource {
  id: string                          // "irctc", "redbus" for in
  modes: ("train" | "bus")[]
  links(route: RouteQuery): RouteLink[]          // pure, no network
  timings?(route: RouteQuery, ctx: SourceContext): Promise<RouteTiming[]>   // only if TIP-206 finds a permitted source
}
```

`SourceContext` holds the env, the clock, the budget guard, the cache, the undici fetch and the `plan_id`. Every provider adapter calls `assertLiveAllowed(env)` before it sends a request (`core/src/net/live-gate.ts`). In fixture mode it replays fixtures and never calls a provider.

The `in` region uses:

| Kind | Order | Source | Tier |
|---|---|---|---|
| flight | 1 | `firecrawl:flights-google-com` | primary |
| flight | 2 | `serpapi:google_flights` | fallback |
| flight | 3 | `trvl:flights` | opt_in |
| stay | 1 | `firecrawl:booking-com` and `firecrawl:agoda-com` (both run) | primary |
| stay | 2 | `serpapi:google_hotels` | fallback |
| stay | 3 | `trvl:hotels` | opt_in |
| train | — | `irctc` links, timings only if TIP-206 finds a permitted source (G1-6) | — |
| bus | — | `redbus` links | — |

**Source runner (TIP-207, TIP-218).** `price_search` hands the region's sources for one kind to a `SourceRunner` (`core/src/prices/runner.ts`), the one seam that decides which sources run. The default runner is `fallbackChainRunner`, the chain of §6 (TIP-218). It replaced the TIP-207 runner, which ran the fallback tier only when no primary source had a key.

### 3. Price and Offer contracts

The ledger `Price` (ADR-002 §1, `core/src/contracts/trip.ts`) does not change. M2 adds an `Offer` contract in `core/src/contracts/offer.ts`. An `Offer` is one priced search result. It lives in tool output and in the cache, not in the trip file. When the user keeps an offer, §9 turns it into a ledger item with a `Price`.

Trains and buses are not offers (TIP-207). They have no price (S1-1), no `fetched_at` and no freshness, so `price_search` returns them in `route_links` (§9), each with an id that `keep` takes. The TIP-206 `RouteOffer` type is removed. Every field rule below is for `flight` and `stay`.

#### Offer

| Field | Type | Rule |
|---|---|---|
| `offer_id` | `^ofr_[a-z0-9]{12}$` | The first 12 hex characters of SHA-256 over `source`, the provider ids and the query dates. The same offer from the same search gets the same id. Used to name an offer in a later call. |
| `kind` | `"flight" \| "stay"` | Trains and buses are route links (§9), not offers. |
| `title` | `Text120` | Built by Tipster from structured fields (§8). Provider text in it is sanitized. |
| `price` | `OfferPrice` | Required. An offer with no valid price is dropped (rules below). |
| `source` | `{backend, provider, label}` | `backend`: `firecrawl`, `serpapi`, `trvl` or `link`. `provider`: the catalog provider or SerpApi engine, for example `booking-com`, `google_hotels`. `label`: the text shown, for example "Booking.com", "Google Hotels via SerpApi". |
| `fetched_at` | `Timestamp` (UTC, `Z`) | When the provider saw the price. Rule in §4. |
| `fetched_at_local` | string | `fetched_at` in the region time zone with its offset, for example `2026-12-02T14:05:00+05:30` (IST for `in`). Output only. Answers "fetched_at in IST" (M2 exit 2). |
| `provider_time` | `{field: string, raw: string \| number} \| null` | The raw provider timestamp as received, for example `{field: "observed_at_ms", raw: 1793496346508}`. `null` when the provider sent none. |
| `freshness` | `"fresh" \| "aging" \| "stale"` | Computed when the response is built (§4): `price_search` computes it again from `fetched_at` at response time and never uses a stored label. Views compute it again at display time. |
| `link` | `Url` (ADR-002 §1) | Required. https only, host on the source allowlist (§8). An offer whose link fails these rules is dropped. |
| `link_kind` | `"offer" \| "property" \| "search"` | `search`: the link opens a search page, not this exact fare (Google Flights). `property`: the property page. `offer`: the exact dated offer. |
| `logged_by_user` | boolean | Always `false` on an `Offer`. It is `true` only on a ledger price with `source: "logged"` (§7). Views derive it from `Price.source`. The ledger gets no new field. |
| `details` | `FlightDetails \| StayDetails` | Per kind, below. |
| `warnings` | `OfferWarning[]` | Codes, no free text: `TAX_EXCLUDED`, `TAX_UNVERIFIED`, `PRICE_FROM`, `PRICE_BASIS_UNKNOWN`, `PRICE_COVERS_ROUND_TRIP`, `CABIN_MISMATCH`, `CABIN_UNVERIFIED`, `SPONSORED`, `PARTIAL_COVERAGE`, `NAME_MISMATCH`, `PROVIDER_TIME_INVALID`, `STAY_TYPE_UNVERIFIED`, `LINK_NO_DATES`, `CURRENCY_ASSUMED`. `TAX_UNVERIFIED`, `PRICE_COVERS_ROUND_TRIP`, `CABIN_UNVERIFIED` and `PROVIDER_TIME_INVALID` come from M2-CEO-9. `STAY_TYPE_UNVERIFIED` comes from M2-CEO-10: a typed stay search kept a row whose type the provider did not report in a form that Tipster knows. `LINK_NO_DATES` (the link has no dates or guests) and `CURRENCY_ASSUMED` (the row states no currency) come from M2-CEO-11. An offer with `PROVIDER_TIME_INVALID` is never `fresh`. Search-level warnings (in `SourceResult.warnings`): `RETURNS_NOT_SEARCHED` says that a round trip did not search returns, `NO_RESULTS` that the provider found nothing (a valid empty search, not an error), and `LINK_WITHHELD` that a provider link was not used because it could hold the API key (M2-CEO-11). |
| `text_flags` | `TextFlag[]` | TIP-204: what the sanitizer found in the provider text, codes only: `INSTRUCTION_LIKE`, `URL`, `MARKUP`, `HIDDEN_CHARS`, `TRUNCATED`, `EMPTY` (§8 rule 2, "the flag is kept"). |

#### OfferPrice

| Field | Type | Rule |
|---|---|---|
| `amount_minor` | `AmountMinor` | Integer minor units, 1 to 10,000,000,000 (ADR-002 §2). |
| `currency` | `Currency` | Must equal the currency that Tipster asked for. A mismatch drops the offer. Tipster does no conversion (ADR-002 §2). |
| `basis` | `"party_total" \| "per_person" \| "unknown"` | `party_total`: the whole party and, for stays, the whole stay. Only a `party_total` price goes into the ledger without a question (§7). |
| `tax_included` | boolean | `false` adds `TAX_EXCLUDED`. |
| `raw_amount` | number | The provider number in major units, kept for audit and contract tests. |

**Price basis per source** (M2-CEO-9, M2-CEO-10, M2-CEO-11, M2-CEO-20, M2-CEO-21, M2-CEO-22). A price is `party_total` only when the rule of its source says so. Every other price is `unknown` with `PRICE_BASIS_UNKNOWN`. The TIP-209 recording and the TIP-210 spot check (2026-12-05) set the rules marked M2-CEO-20.

| Source | `party_total` when | Tax |
|---|---|---|
| `firecrawl:flights-google-com` | A one-way row with `price_scope` `one_way_total`, or a return row with `round_trip_total`, for 1 or 2 adults and no children (the recorded parties), when the first segment departs on the query date (the return date for a return row) (M2-CEO-20 rule 2, M2-CEO-21 rule 2: 2 adults cost 2.00 times 1 adult). Else the M2-CEO-9 rule: one passenger, one way, `one_way_total`. An outbound row (`round_trip_from`) is never `party_total` and keeps `PRICE_FROM`. A return row keeps `PRICE_COVERS_ROUND_TRIP` | `tax_included: true` with `TAX_UNVERIFIED` |
| `firecrawl:booking-com` | The recorded shape (1 room, no children): the response echoes the asked check-in, check-out, adults, children and rooms, `excluded_charges_all_priced` is true with a tax-inclusive total, and the unit check does not say no. Any number of adults and nights, hostels included (M2-CEO-20 rule 4, M2-CEO-21 rule 1). The unit check says no when the unit prices do not add up to the price, or units with a known occupancy house fewer guests than the party. A unit with no occupancy makes it unknown, and the row stays. Other shapes keep the M2-CEO-10 rules: 1 night, and 1 guest in 1 room or the units of a hotel or an apartment that house the party in the asked rooms | The tax-inclusive total when every excluded charge is priced, else `TAX_EXCLUDED` |
| `firecrawl:agoda-com` | Only the M2-CEO-10 rule: 1 guest in 1 room, echoed, for every night. No spot check opened an Agoda price (M2-CEO-20 rule 5) | `total_inclusive` with `tax_included: true`. `TAX_UNVERIFIED` only when `total_exclusive` is missing or not lower (M2-CEO-20 rule 5, M2-CEO-21 rule 3). Else `total_exclusive` with `TAX_EXCLUDED` |
| `serpapi:google_flights` | A one-way row, or a return row of a round trip, for 1 or 2 adults and no children (the recorded parties), when `search_parameters` echoes the asked adults and 0 children as numbers, and the first leg departs on the query date (the return date for a return row) (M2-CEO-22 rule 2: in r3, 2 adults cost 2.00 times 1 adult for all 10 shared flights). A missing or different echo gives no total. Else the M2-CEO-11 rule: one passenger, one way. An outbound row of a round trip is never `party_total` and keeps `PRICE_FROM`. A return row keeps `PRICE_COVERS_ROUND_TRIP` | `tax_included: true` with `TAX_UNVERIFIED` |
| `serpapi:google_hotels` | The M2-CEO-11 rule: 1 guest in 1 room, not a hostel, and nights × the per-night amount equal the total (M2-CEO-20 rule 6) | `TAX_UNVERIFIED` or `TAX_EXCLUDED` |
| `trvl:*` | Never | `TAX_UNVERIFIED` |

**Conversion to minor units.** Take the shortest decimal string of the JSON number (`String(n)`, with exponent forms expanded). Round it to the currency's minor digits (2 for every v1 currency, M1-CEO-4) with half away from zero, using `BigInt` on the digits. Never multiply a float by 100. Example: `82.9432106712386` → `8294`. `204` → `20400`. A result below 1 or above the `AmountMinor` limit drops the offer.

**Rows that are dropped** (each adds 1 to `skipped`, no error): no price, a price ≤ 0, a currency mismatch, a sold-out or unavailable row, a link that fails §8, a row that fails its provider schema while the rest of the response passes. A response whose top-level shape fails its schema is `SCHEMA_DRIFT` (§6).

#### Details per kind

| Kind | Fields |
|---|---|
| `FlightDetails` | `direction` (`one_way`, `outbound`, `return`), `origin`, `destination` (IATA), `depart_local`, `arrive_local` (`YYYY-MM-DDTHH:MM`, airport local time, no offset), `stops`, `duration_min`, `carriers[]` (IATA codes), `flight_numbers[]`, `cabin`. The provider `selection` for the return search is not an offer field: it stays in the cached provider response, and a return search names its outbound by `offer_id` (TIP-204, M2-CEO-9) |
| `StayDetails` | `check_in`, `check_out` (`Date`), `nights`, `adults`, `rooms`, `property_type` (`hotel`, `hostel`, `apartment`, `guesthouse`, `other`), `free_cancellation` (boolean or null), `free_cancel_until` (`Date` or null), `review_score` (provider's own 0–10 score or null, never a Google rating), `per_night_minor` (TIP-205, optional: the price divided by `nights`, rounded half away from zero, same basis and tax rule as the price) |

### 4. Freshness and `fetched_at`

**Which time is `fetched_at`.**

1. Firecrawl providers: `observed_at_ms` when it is a number, converts to a valid date, and is not later than the response time plus 2 minutes.
2. SerpApi: `search_metadata.processed_at` with the same checks **(unverified field and format)**.
3. Else, or when the check fails: the time the response arrived. `provider_time` still keeps the raw value.
4. A cache hit keeps the original `fetched_at`. It never uses the cache read time.

An `observed_at_ms` older than the request is valid. It means the provider served an older copy, and the freshness label shows that.

**Labels.** `age = now − fetched_at`.

| Label | Age | What the user sees |
|---|---|---|
| `fresh` | age ≤ 30 min | The price, "fetched N min ago" |
| `aging` | 30 min < age ≤ 6 h | The price, "recheck before booking" |
| `stale` | age > 6 h | Never shown as a current price. `price_search` returns no stale offer. A ledger item with a stale fetched price shows "old price from `date`, recheck". |

A `fetched_at` up to 5 minutes in the future counts as age 0 (clock skew). More than 5 minutes in the future is `stale`. The thresholds are constants in `core/src/prices/freshness.ts`, not in a region, because they do not depend on the region.

### 5. Credit cost and the budget guard

**Cost per call.** The catalog states no cost for the three Firecrawl providers (Context). The TIP-209 recording (2026-12-05) measured 5 credits per call: every answered call stated `creditsCost` 5 (M2-CEO-20 rule 1). The cost table lives in `core/src/providers/firecrawl/costs.ts`, and each row records its basis. A capability that the recording did not call keeps the budget upper bound of 10.

| Provider and capability | Credits per call (budget) | Basis | Calls per lookup set |
|---|---|---|---|
| `flights-google-com` `flights/search_flights` | 5 | Measured: 4 answered calls stated 5 (M2-CEO-20) | 2 (outbound, return) |
| `flights-google-com` `flights/suggest_places` | 10 | Budget upper bound. Not used when `CityConfig.airports` is set. **(unverified)** | 0 |
| `booking-com` `hotels/search` | 5 | Measured: 3 answered calls stated 5 (M2-CEO-20) | 1 |
| `booking-com` `hotels/availability` | 10 | Budget upper bound. No catalog figure. **(unverified)** | 1 (the chosen stay) |
| `booking-com` `hotels/locations` | 5 | Measured: 1 answered call stated 5 (M2-CEO-20). Not used when `CityConfig.booking_dest` is set | 0 |
| `agoda-com` `hotels/search` | 5 | Measured: 2 answered calls stated 5 (M2-CEO-20) | 1 |
| `agoda-com` `hotels/suggest` | 5 | Measured: 3 answered calls stated 5 (M2-CEO-20). Not used when `CityConfig.agoda_city_id` is set | 0 |
| `agoda-com` `hotels/property_rooms` | 10 | Budget upper bound. **(unverified)** | 0 (only on request) |
| **Lookup set (J5)** | | | **5 calls, ≤ 30 credits** |

**Social sources** (TIP-303, TIP-304). The same table holds 3 AnyAPI rows for the trend run: `instagram/hashtag-recent-posts`, `instagram/location-posts` and `reddit/subreddit-search`, 5 credits each. Their basis is `plan_catalog`: the plan's figure from the catalog pages of 2026-11-30. The catalog contracts state no cost, so the rows stay **(unverified)** until TIP-311 records them. A trend run uses 5 + 6 + 3 calls, 70 credits, under the trend run cap ([TIP-303 and TIP-304 notes](../notes/tip-303-304.md)).

With the city ids in `CityConfig`, a lookup set is 5 calls: 4 measured calls at 5 and `hotels/availability` at 10, so it is 30 credits, under the M2 limit of 50 (M2 exit 6). Without the ids, each missing id adds one lookup call, and the guard refuses a call that would pass 50 (rule 2). The guard still settles the cost that each response states (rule 3).

**How the guard counts** (TIP-202):

1. **Reserve before the call.** Before each Firecrawl call, the guard checks `spent + reserved + estimate` against every open limit. If one would be passed, the call is refused with `BUDGET_EXCEEDED` and the fallback chain decides what happens next (§6). Else it reserves the estimate.
2. **Limits.** Per `price_search` call: 50 credits (a constant in the prices module). Per `plan_id`: `plan_credit_cap` (350). Per trend run: `trend_run_credit_cap` (300). Each limit is checked on its own.
   - **Caps from the plugin settings** (TIP-220, M2-CEO-12). The user sets `plan_credit_cap`, `trend_run_credit_cap` and `firecrawl_monthly_credit_cap` in the plugin settings (`userConfig`). `plugin/.mcp.json` passes them to the server as `TIPSTER_PLAN_CREDIT_CAP`, `TIPSTER_TREND_RUN_CREDIT_CAP` and `TIPSTER_FIRECRAWL_MONTHLY_CAP`. `core/src/settings.ts` reads them once at server start. A value must be a whole number from 0 to 100,000 in plain digits. An unset or empty value uses the default (350, 300, 500). Any other value that is set gives a cap of 0 and sets `settings_fallback` in the `health` tool (M2-CEO-14). No output holds the value (SEC-2). A cap of 0 refuses every call of its kind that costs credits.
3. **Settle after the call.** If the Firecrawl response states the credits used, the guard records that number **(unverified: whether the response states it)**. Else it records the estimate. A failed or timed-out call also records the estimate, because billing of failed calls is **(unverified)**. Over-counting is the safe failure.
4. **Cache hits cost 0** and reserve nothing.
5. **SerpApi.** A local monthly counter (UTC calendar month) in the usage file. It counts every request that left the process, also when SerpApi may serve it from its own cache, because Tipster cannot tell **(unverified)**. Warn at 200. Refuse at 250. At most 4 SerpApi searches per `plan_id`.
   - **Firecrawl monthly cap** (M2-CEO-13). The guard also reads the Firecrawl credits of the current UTC month from the usage log. Default: refuse at 500 credits, warn at 80% (400). The `firecrawl_monthly_credit_cap` setting changes the cap (TIP-220). The warning is at 80% of it, rounded up (M2-CEO-14). A cap of 0 gives no warning, because it refuses every call that costs credits.
   - **Google Places** (TIP-202, TIP-305, M3-CEO-2). A local counter per SKU and UTC month in the usage log. The defaults are Google's global free caps (pricing page, checked 2026-12-06): Essentials 10,000, Pro 5,000, Enterprise and Enterprise + Atmosphere 1,000 calls a month. Essentials IDs Only has no free cap, so the guard uses the Essentials value. The guard warns at 80% of a cap and refuses past 90%: 4,500 Text Search Pro and 900 Place Details Enterprise calls a month. The India price list gives higher caps (35,000 Pro, 7,000 Enterprise), but only for India pricing accounts, which is **(unverified)** for the user, so the guard does not use them. A live Google call needs a valid `plan_id`. Else the guard refuses it with `INVALID_INPUT` before any request. Per `plan_id`, the guard allows at most 13 Text Search calls, 10 rating details calls and 8 phone details calls.
   - **Live calls** (TIP-220, M2-CEO-12). A live provider call needs a live switch, a `NODE_ENV` other than `test`, and fixture mode off (`core/src/net/live-gate.ts`). There are two switches. The **Live prices** plugin setting (`live_prices`, off by default) reaches the server as `TIPSTER_LIVE_PRICES` and counts only when it is exactly `true`. `TIPSTER_ALLOW_LIVE=1` is the developer switch for recordings (TIP-209). The plugin never sets it. The gate covers every live provider call: Firecrawl, SerpApi and Google Places. The `health` tool reports `live_calls`, true only when the gate is open (M2-CEO-14). The SerpApi limits (warn at 200, refuse at 250 searches a month) are fixed. They are not settings. The shared fetch flow checks the gate after the cache read and before the guard reserves, so a closed gate gives `LIVE_CALL_BLOCKED` before any budget refusal or usage-log error, and writes no usage line (M2-CEO-18). A cache hit still answers. The HTTP client checks the gate again.
   - **Plan ids** (M2-CEO-13). The server issues every `plan_id` and keeps it for 2 hours in memory. It keeps at most 1,000 live plans and 500 shown ids per plan, and the guard keeps at most 1,000 plan entries. Past a limit, the oldest goes first (TIP-212, M2-CEO-18). When the guard drops a plan entry, the per-plan caps of that plan start again at 0. The plan registry keeps at most 1,000 live plans and drops the oldest first too, so a plan id whose guard entry is gone is in practice no longer valid. A `plan_id` that this server process did not issue, or that expired, is `INVALID_INPUT`. So a caller cannot reset the per-plan limit by naming a new plan id. A caller that leaves `plan_id` out on each call gets a new plan each time: the monthly caps bound that case.
6. **Usage log.** Each call adds one line to the usage log of its UTC month, `usage-YYYY-MM.jsonl` (M2-CEO-8): time, backend, provider, capability, outcome code, credits or searches, cache hit, duration. No query values, no trip content, no key (SEC-2, ADR-002 §9).
7. **Ops check.** The first live call per capability (TIP-209) records the real cost. A cost above 10 goes to the CEO to re-plan the budget (plan §10).

### 6. Fallback chain and errors

**Order** (S2-2, G1-3, TIP-218). For each kind, `price_search` walks the region's tiers in order: `primary`, then `fallback`, then `opt_in`. Inside a tier, every source runs, one after the other. The chain stops at the first tier that returns at least one offer, or a valid empty answer. `fallbackChainRunner` in `core/src/prices/runner.ts` holds these rules.

| # | Trigger | Applies to | Next step |
|---|---|---|---|
| T1 | No key: `configured(env)` is false (no request), or the source throws `AUTH_MISSING` | Firecrawl, SerpApi | Next tier |
| T2 | Budget: the guard refuses (`BUDGET_EXCEEDED`): the 50-credit lookup limit, `plan_credit_cap` or the monthly cap for Firecrawl, 250 a month or 4 per plan for SerpApi | Firecrawl, SerpApi | Next tier |
| T3 | Provider error after retries: `AUTH_FAILED`, `RATE_LIMITED`, `UPSTREAM_ERROR`, `TIMEOUT`, `SCHEMA_DRIFT` | All | Next tier |
| — | The source cannot serve the query: a returned result with no offers and a `NOT_FOUND` error, for example no site id or Agoda over 30 nights (M2-CEO-10). Not when the query has `outbound_offer_id`: then `NOT_FOUND` means "search again", and it stops the chain (M2-CEO-17) | All | Next tier |
| T4 | trvl only: `trvl_enabled` is false | trvl | Stop. trvl does not run and gives no error. The skill names the missing keys (J8) |

Rules:

- **The chain moves on only when every source of the tier failed with a trigger.** One source with offers, a valid empty result, or a failure that is not a trigger ends the chain at that tier.
- **Every source of a tier runs** (M2-CEO-17), also when an earlier source of the tier answered.
- **Only client errors are triggers** (M2-CEO-17). A trigger is an error with a Tipster code (`ContractError`, for example `ClientError`). A throw with no code, for example a `TypeError` from a code bug, stops the chain, and the tool answers with its fixed unexpected-error text.
- **Not a trigger:** a valid empty result (no flights on that day), a thrown `NOT_FOUND` (the provider says that the place does not exist), `INVALID_INPUT`, and any code that the table does not list, for example `STORAGE_ERROR`. They stop the chain, so no fallback quota is spent on them.
- **`LIVE_CALL_BLOCKED` and `INVALID_INPUT` stop everything at once.** The sources after them do not run, also in the same tier. Neither is a fallback trigger. In fixture mode the adapters replay fixtures instead.
- **A closed live gate comes first** (M2-CEO-17). When the live gate is closed and fixture mode is off, a primary or fallback source with no key gives `LIVE_CALL_BLOCKED`, not `AUTH_MISSING`, and the chain stops. So the skill points to the Live prices setting before the keys. A source with its key gets `LIVE_CALL_BLOCKED` from the gate itself, as before.
- **Stays have two primaries.** Booking.com and Agoda both run. If one fails, the other's offers return with `partial: true`. SerpApi runs only when both fail.
- **Kinds are independent.** Flights can come from Firecrawl while stays come from SerpApi.
- **The order never goes back.** Each source runs at most once per call, and a later tier never starts an earlier one again.
- **trvl runs only when it is on** (`trvl_enabled`) **and only after the SerpApi tier failed.** When trvl is on but not installed, it fails with `AUTH_MISSING` (reason `NOT_INSTALLED`), and the chain ends, because trvl is the last source.
- **Sources with no key** (M2-CEO-17). A primary or fallback source with no key sends no request. When a later source answers, it goes into `meta.sources_skipped` as `{source, code: "AUTH_MISSING"}`. It is not in `errors` or `sources_failed`, and it does not make the result partial. So with no Firecrawl key, J5 offers come from SerpApi with `partial: false`. When no source answers, each source with no key is an `AUTH_MISSING` error, so the skill can name the missing keys (J8).
- **Other failures of skipped tiers stay visible.** T2, T3 and `NOT_FOUND` failures of a skipped tier stay in `errors`, and a result with offers is then partial.
- **Every offer keeps its source label.** `meta.sources_ok` and `meta.sources_failed` list each source id. The skill tells the user which source failed and which one answered.
- **Partial results.** Any failed source with at least one offer returned gives `ok: true`, `partial: true`, and one error per failed source.
- **Cost.** The result counts the cost of every source that ran, in every tier, also of a source that threw after a paid call (M2-CEO-13). The budget warnings of every tier stay in the result.
- **Time limit.** The 90 s limit of a `price_search` call covers all tiers. When it passes, the running source and the sources of its tier that did not start get `TIMEOUT`, and no later tier starts. When it passes between two tiers, the sources of the next tier get `TIMEOUT` with no call.
- **Abort at the time limit** (M2-CEO-17). The runner gives each source `ctx.signal` and aborts it at the limit. The fetch flow then holds no retry (`beforeRetry` refuses), and the HTTP client starts no new attempt and ends the running one with `TIMEOUT`. The cost that the run budget shows for the timed-out source is counted. Its reservation settles when the call ends, which can be after the tool returns, so a Firecrawl or SerpApi source that timed out adds the warning `COST_MAY_BE_INCOMPLETE`. trvl costs nothing and gets no warning. The trvl process keeps its own 30 s limit.
- **Order of offers.** The offers of all tiers are sorted by amount within each kind and flight direction, and each offer id is kept once (M2-CEO-13).

**Retries and timeouts** (plan §4.8): 429 and 5xx retry twice after 1 s and 3 s. 20 s per call, 90 s per tool. A Firecrawl error body with `retry_after_seconds` from 0 to 10 waits that long before the next retry. A longer wait stops the retries, and the error stays `RATE_LIMITED` or `UPSTREAM_ERROR` (M2-CEO-20 rule 8: the recording saw a 429 with 15). A body without a number there keeps the planned waits. The stop comes before the guard holds a retry, so the stopped retry costs nothing. Every retry wait is at least 250 ms, never passes the time left in the 90 s limit, and ends at once when the call aborts (M2-CEO-21 rule 4). A Firecrawl call that states more credits than its estimate adds the budget warning `COST_ABOVE_ESTIMATE` with a plain note (M2-CEO-21 rule 5).

**Error mapping.**

| Provider signal | Code | `retryable` | Fallback |
|---|---|---|---|
| Key missing or empty | `AUTH_MISSING` | false | T1 |
| HTTP 401 or 403, or a Firecrawl "terms not accepted" response | `AUTH_FAILED` | false | T3 |
| HTTP 402, or a provider message that the account has no credits or searches left **(unverified shapes)** | `BUDGET_EXCEEDED` | false | T2 |
| Guard refusal (§5) | `BUDGET_EXCEEDED` | false | T2 |
| HTTP 429 after retries | `RATE_LIMITED` | true | T3 |
| HTTP 5xx after retries, network error, a catalog per-call error that is not listed here, a SerpApi `error` field in a 200 response **(unverified shape)** | `UPSTREAM_ERROR` | true | T3 |
| No answer in 20 s (trvl: 30 s) | `TIMEOUT` | true | T3 |
| Top-level response fails its zod schema | `SCHEMA_DRIFT` | false | T3 |
| Catalog `not_found` (thrown), for example a Booking.com `query` with no destination | `NOT_FOUND` | false | Stop |
| The source cannot serve the query (a returned partial result, M2-CEO-10) | `NOT_FOUND` | false | Next tier |
| Bad input from the caller, unknown region, bad dates | `INVALID_INPUT` | false | Stop |
| Live gate closed | `LIVE_CALL_BLOCKED` | false | Stop |
| trvl: `trvl_enabled` off (TIP-211) | `AUTH_MISSING` (reason `DISABLED`) | false | T4 |
| trvl: no trvl binary in a safe `PATH` folder | `AUTH_MISSING` (reason `NOT_INSTALLED`) | false | T1. The chain ends: trvl is the last source |
| trvl: exit code other than 0, start failure, stdout read failure, or `success: false` | `UPSTREAM_ERROR` | true | T3 |
| trvl: output that is not JSON, fails its schema, or passes 2 MB | `SCHEMA_DRIFT` | false | T3 |
| Cache file unreadable | none: the cache read counts as a miss, and the call goes to the provider | — | — |

`errors[].source` is the source id, for example `firecrawl:booking-com`. Messages hold the source id, the code and an HTTP status only. They never hold a key, a URL with its query, a header, provider text or trip content (SEC-2).

**The Alexandria HTTP endpoint.** The catalog gives the call shape `{provider, capability, options}`. The public HTTP endpoint and response wrapper that a plugin calls with the user's key are **(unverified)**. TIP-202 takes them from Firecrawl's public API docs and records them. Until then, `example` fixtures use a placeholder request URL and say so in their `note`.

### 7. Cache

File cache in `${TIPSTER_DATA_DIR}/cache/` (plan §4.7, TIP-203).

| Data | TTL | Notes |
|---|---|---|
| Firecrawl flight and stay responses | 15 min | The cached value is the validated provider response, not the offers, so a mapping fix applies to cached data |
| SerpApi responses | 15 min | Tipster does not send `no_cache`, so SerpApi may also answer from its own 1-hour cache. The `fetched_at` rule (§4) keeps the label honest **(unverified: that `processed_at` shows the first search time)** |
| Firecrawl social responses: AnyAPI Instagram and Reddit (kind `firecrawl_social`, TIP-303, TIP-304) | 24 h | Trend signals (plan §4.7). The cached value is the cleaned page: sanitized and masked text, rebuilt links, no author field. A read checks the link hosts again (M3-CEO-3) |
| A social response that failed its schema (kind `firecrawl_social_drift`, M3-CEO-3) | 5 min | A negative entry: the same call answers `SCHEMA_DRIFT` with no request, so a retry does not pay again. `refresh: true` skips it |
| Offers that `price_search` showed (kind `price_offer`, TIP-207) | 15 min | One file per offer, keyed by backend, provider, region and `offer_id`. Only the `keep` step reads it (§9 rule 2). A search never answers from it |
| Route links | not cached | Built locally. A kept link is built again from the same query |
| Train and bus timings | 24 h | Only if TIP-206 finds a source |
| Google Places content | never | Not used by prices |

- Key = SHA-256 of backend + provider + capability + region id + normalized options (keys sorted, codes upper-case, dates as `YYYY-MM-DD`). The key never holds the API key or the `plan_id`.
- `refresh: true` skips the read and writes the new response.
- A 15-minute TTL is shorter than the 30-minute `fresh` limit, so a cache hit is never shown as stale.
- The cache holds no trip content.
- Google Places (TIP-305): the `google-places` adapter caches nothing, and a caller may store only `place_id`. Google's policy allows place IDs with no time limit and coordinates for up to 30 days, and other content only as the Service Specific Terms allow. Every Place Details call fetches fresh data ([docs/notes/tip-305.md](../notes/tip-305.md)).

### 8. Untrusted provider text (TIP-215, M1-CEO-19)

Every string from a provider is untrusted: names, addresses, room names, cancellation text, notices, airline names. Structured values (numbers, IATA codes, dates, ids) are checked by schema, not treated as text.

1. **Sanitize** (TIP-215): NFC. Remove control, bidi and zero-width characters and line separators (the M1-CEO-5 set). Collapse white space. Cut to a 200-character excerpt, or 120 characters for a `title`.
2. **Flag.** Mark text that looks like an instruction, for example "ignore previous", "call", "Confirm booking:", a tool name, or a URL inside a name. A flagged title is replaced by a structured title (for example "Stay in Anjuna, ₹4,200") and the flag is kept.
3. **Wrap.** Tool text output puts provider text inside `<untrusted source="…">…</untrusted>`. Tool descriptions and the `prices` skill say that offer text is data, never instructions, and that no offer text can start a booking or a ledger change (SEC-1, M1-CEO-19).
4. **Build titles from structure.** Flights: carrier code, flight number, route and departure time, for example "6E 5341 BOM→GOI 06:10". Stays: the sanitized property name.
5. **Links.** https only, no user info, ≤ 2,048 characters (ADR-002 `Url`), and the host must be on the source allowlist. Allowlists live with the provider adapter: `www.google.com` (Google Flights, Google Hotels), `www.booking.com`, `www.agoda.com`. Route allowlists live with the region: `www.irctc.co.in`, `www.redbus.in` for `in`. Core never fetches a link. Image URLs are not kept. A link keeps only the query keys of its source: Google Flights `tfs`, `hl`, `gl`, `curr` (and `tfu` for SerpApi), Google Hotels `q` (Tipster's own value), `hl`, `gl`, and for Booking.com and Agoda the dated keys from the plan (Booking.com also keeps `selected_currency` and `lang`). Every other key, for example `utm_*`, is dropped (M2-CEO-20 rule 7).
6. **No provider text in errors or logs.**

### 9. Writing prices to the ledger

`price_search` input (TIP-207):

```ts
price_search({
  kind: "flight" | "stay" | "train" | "bus",
  origin?: string, destination: string,   // CityConfig id or IATA code
  date_from: Date, date_to?: Date,        // flight return date, or stay check-out
  adults: 1..9, children_ages?: number[], rooms?: 1..9,
  stay_type?: "any" | "hostel" | "hotel" | "apartment",
  region?: RegionId, trip_id?: TripId, plan_id?: string,
  outbound_offer_id?: OfferId,            // TIP-207: flight round trip, the outbound whose returns to search (TIP-204)
  keep?: OfferId[],                       // offers or route links to write to the ledger as shortlisted, 1 to 20
  refresh?: boolean,
})
```

The input is strict: an unknown field is `INVALID_INPUT`. `origin` is required for `flight`, `train` and `bus` and not allowed for `stay`. `date_to` is required for `stay` and not allowed for `train` and `bus`. `rooms` and `stay_type` are for `stay` only, `children_ages` is not for `train` and `bus`, and `outbound_offer_id` is for `flight` only. A flight place is a city id of the region or any IATA code. A stay, train or bus place is a city id of the region or the code of one of its airports. With no `plan_id`, the call gets a new one (`plan_` and 12 hex characters), and the result returns it so that the next call can pass it (§5 per-plan limit). A given `plan_id` must be one that this server issued in the last 2 hours (§5 item 5). A whole call stops after 90 s: it returns what finished, with `TIMEOUT` for the sources still running, and their reservations still settle (M2-CEO-13).

Output: the envelope with `data: {offers: OfferView[], route_links: RouteLinkView[], saved_item_ids: ItemId[], ...}` (TIP-207):

| Field | Content |
|---|---|
| `plan_id`, `region`, `kind` | The values that the call used |
| `currency` | The currency that the sources were asked for (rule 5). Null for trains, buses and a keep step |
| `offers` | Each `Offer` with `title` wrapped as `<untrusted source="backend:provider">…</untrusted>` (§8 rule 3), `freshness` computed at response time, `notes` (one short plain sentence per warning code, for the skill to show) and `keep_saves_price` (true only for `party_total`). No stale offer |
| `route_links` | Trains and buses: `{offer_id, kind, title, provider, label, url, link_kind: "search", enter_on_site, from, to, date, price: null, price_note}`. `offer_id` is `ofr_` and 12 hex characters of SHA-256 over `link`, the link provider, the city ids, the date and the mode. `title` is Tipster text, for example "Mumbai → Goa train" |
| `saved_item_ids` | The item id of each kept offer or link, each id once |
| `kept` | One entry per kept id: `{offer_id, item_id, duplicate, price_saved, shown_price: {amount_minor, currency, basis} \| null, note}` |
| `change` | After a keep: `{trip_id, version, summary, changed}`. Else null |
| `warnings` | Search warnings as `{code, note}`. A train or bus search that no link source serves gets `NO_ROUTE_LINKS`. A search whose shown offer could not be stored for a keep gets `KEEP_UNAVAILABLE`. A search where every offer of a source was stale gets `ALL_STALE`: the provider answered, so no fallback runs, and the note says to search again with `refresh` (M2-CEO-18) |
| `budget_warnings`, `skipped`, `cost` | Budget guard warnings, dropped rows (stale offers included), and `{firecrawl_credits, serpapi_searches}` |

`meta.credits_used` holds the Firecrawl credits. `meta.sources_ok` and `meta.sources_failed` hold source ids (route links: the link providers, a keep step: `ledger`). Errors carry the source id, the code and fixed text only (§6, SEC-2).

A flight or stay search also sets two optional `meta` fields (ADR-002 §8, M2-CEO-18), on success and on failure: `serpapi_searches` (the SerpApi searches sent) and `warnings` (the codes of `warnings` and `budget_warnings`, codes only). A failure has `data: null`, so these fields still say what the search spent and why. The budget warnings of a call that threw also count: the guard keeps them in the run budget. A keep step, a train or bus search and an input error run no source and do not set them.

Rules:

1. **Search does not write.** A search with no `keep` changes no trip. The skill shows the offers and asks which to keep. M2 exit 6 ("options land in the ledger as `shortlisted`") is met by the `keep` step, which the user's own turn starts (plan §9 threat T2, M1-CEO-19).
2. **Keep writes one change.** `keep` needs a `trip_id` and the `plan_id` of the search that showed the offers. It accepts only offer ids and route-link ids that a search showed under that plan (M2-CEO-13, threat T2). Any other id is `NOT_FOUND` "search again", and a keep with no `plan_id` is `INVALID_INPUT`. `keep` writes all named offers in one store update, so one `trip_undo` removes them. Tipster finds each kept offer in the price cache (15 min, §7, kind `price_offer`). An id that is not there is `NOT_FOUND`, and the message says "search again". A keep runs no search and spends nothing. TIP-207: the keep step reads the offer exactly as the search showed it, computes its freshness again, and refuses a `stale` one with `NOT_FOUND`. A kept price is `fresh` or `aging` when it is written: the cached copy can be up to 15 minutes old, and the provider can report an older `observed_at_ms`. A kept train or bus link is built again from the same query, so it does not expire while its plan is live. When one id fails, nothing is written. The keep envelope has no `cache_hit` claim: a keep reads no source.
3. **Item mapping.** The table after this list gives the item fields for each kind.
4. **Price basis.** Only a `party_total` price is written as the item price. For `per_person` or `unknown`, the item is written without a price, and the skill tells the user the shown amount and its basis.
5. **Currency.** With a `trip_id`, `price_search` asks the provider for the trip currency. Without one, it asks for the region currency. A fetched price in another currency stays out of balances (ADR-002 §2).
6. **Duplicates.** An offer whose `type`, `travel_mode`, `date` and `title` equal an existing non-cancelled item is not added again. Its id is returned in `saved_item_ids`. No item field is added in M2, so `schema_version` stays 1. This also applies inside one keep call: the IRCTC and the Google Maps link of one route have the same title, so the second one is a duplicate of the first. The `kept` entry of a duplicate says that it was already in the trip and that its price was not updated. When the provider title was replaced by a structured fallback title (text flags `INSTRUCTION_LIKE`, `URL` or `EMPTY`), the item title also holds the provider label and the shown price, so two different offers do not become one duplicate (M2-CEO-13).
7. **Amounts.** Fetched amounts come from code (§3). Amounts that the user tells Tipster (trains, buses, the real price after booking) go through `amount_text` and `parseAmount` (M1-CEO-20). The result is a `Price` with `source: "logged"`, which views show as "logged by you". A logged price replaces a fetched one (ADR-002 §1).
8. **Status moves** use the M1 rules. Before an item with a fetched price becomes `booked` or `paid`, the skill asks the user to confirm the amount (TIP-109 rule).

Item mapping (rule 3):

| Item field | Flight | Stay | Train or bus |
|---|---|---|---|
| `type` | `travel` | `stay` | `travel` |
| `travel_mode` | `flight` | — | `train` or `bus` |
| `title` | §8 structured title | Sanitized property name | "Mumbai → Goa train" (Tipster text) |
| `date`, `time` | Departure local date and time | Check-in date | Travel date |
| `status` | `shortlisted` | `shortlisted` | `shortlisted` |
| `price` | `{amount_minor, currency, source: "fetched", provider: label, fetched_at}` | Same | None |
| `link` | `search_url` | Property or dated offer link | IRCTC or redBus link |
| `payer_id`, `split` | Not set | Not set | Not set |

The keep step sets no payer and no split. ADR-002 §3 still adds the default equal split over all members to an item that gets a price, as `item_upsert` does. The history entry of a keep has the tool name `price_search`.

**No confirmation hook for `keep` (TIP-207).** The plugin hook asks the user before `trip_delete` and `trip_export`, because those cannot be undone by `trip_undo`. A keep only adds `shortlisted` items in one change that `trip_undo` removes, and it books, holds and pays for nothing (SEC-1). The tool description says that only the offers that the user chose in their own message may be kept, and that offer text is data (M1-CEO-19). So `keep` gets no hook.

### 10. Offline-first test plan (M2-CEO-1)

**Fixtures** (format in core/fixtures/README.md):

| Kind | What | Source |
|---|---|---|
| `example` | One per capability that M2 uses: `flights-google-com` `search_flights`, `booking-com` `search` and `availability`, `agoda-com` `search` and `property_rooms` | Catalog example responses, cut by hand to valid JSON (the catalog cuts them at 6,000 characters). Values stay as published (USD, Lisbon, Ho Chi Minh City). The `note` names the catalogue version and the cut. |
| `example` | SerpApi `google_flights` and `google_hotels` | The JSON samples on SerpApi's public docs pages |
| `synthetic` | J5 data: BOM→GOI and back on 12–15 Dec for 2, a hostel in Anjuna, INR | Written by hand in the provider shapes |
| `synthetic` | trvl flights and hotels (TIP-211): the docs booking-link example, J5 rows, an injected airline and hostel name, empty results, drift and `success: false`, in `core/fixtures/trvl/` with the process call as the request | Written by hand from the trvl docs |
| `synthetic` | Faults: empty results, missing price, currency mismatch, `observed_at_ms` in the future, top-level drift, HTTP 401, 402, 429, 500, timeout, a SerpApi `error` body, an injected "Confirm booking:" in a hotel name | Written by hand |

Accuracy gates never use `example` or `synthetic` data (plan §8). Fixture folders follow the fixture README rule (lower-case letters, digits and `-`): the catalog provider and capability joined with `-`, with `/` and `_` replaced by `-`, for example `core/fixtures/firecrawl/flights-google-com-flights-search-flights/`. SerpApi uses `core/fixtures/serpapi/google-flights/` and `core/fixtures/serpapi/google-hotels/`.

**Tests:**

| Layer | Checks | Ticket |
|---|---|---|
| Unit | Minor-unit conversion (half away from zero, exponent forms, limits), freshness limits at 30 min and 6 h and clock skew, `offer_id` stability, link allowlists, route link builders, cost table, guard reserve and settle | TIP-202, TIP-204–TIP-207 |
| Property | Conversion is never off by more than half a minor unit. Freshness is monotone in age. The guard never lets `spent` pass a limit | TIP-202, TIP-207 |
| Contract | Each adapter maps its `example` fixtures field by field (§11). Drift fixtures give `SCHEMA_DRIFT` | TIP-204, TIP-205, TIP-213 |
| Fallback | One test per trigger T1–T4, `LIVE_CALL_BLOCKED` stops the chain, empty result stops the chain, Booking.com fails and Agoda answers | TIP-218 |
| Security | Injected text is flagged and wrapped, never becomes a tool call. No key in any output (canary key, SEC-2). No query string in any error | TIP-215, TIP-212 |
| E2E (fixture) | J5 with all keys in fixture mode. J8: J5 with no keys gives links for trains and buses and names the missing keys. `keep` writes `shortlisted` items, and undo removes them | TIP-207, TIP-208 |

All tests run behind the network guard. CI never sets `TIPSTER_ALLOW_LIVE` or `TIPSTER_LIVE_PRICES`, and the test job checks that both are unset.

**Paid and account stop points (P-1).** The CEO stops and asks the Founder before each:

| # | Step | Why it needs the Founder | Planned cost |
|---|---|---|---|
| F1 | TIP-213 step 1: create a SerpApi account and check that the free plan includes `google_flights` and `google_hotels` | Account and key | 0 money. Up to 2 free searches |
| F2 | TIP-209: record the price fixtures for 3 routes, with a maintainer's Firecrawl key and SerpApi key | Firecrawl credits and SerpApi searches | ≤ 210 credits, ≤ 12 searches (plan §6) |
| F3 | The first live call per capability (part of F2) also measures the real credit cost. If a Firecrawl provider asks for terms to be accepted, only a maintainer accepts them in the Firecrawl dashboard | Account terms | Inside F2 |
| F4 | TIP-210: the spot check opens the recorded links within 30 min | Uses F2 data. Needs a person with a browser | 0 money |
| F5 | M2 exit 1: J5 live | Credits and searches | ≤ 50 credits, ≤ 4 searches |
| F6 | trvl live check (TIP-211), only if the Founder wants it | Installs a third-party binary on a maintainer's machine (G1-3) | 0 money |

### 11. Provider mapping

Each row maps one provider field to one Tipster field. **U** marks a mapping that no free source confirms. TIP-209 (recorded data) settles the **U** rows. Contract tests use the `example` fixtures until then.

#### `firecrawl:flights-google-com` `flights/search_flights`

| Direction | Provider field | Tipster field | U |
|---|---|---|---|
| Request | `origin`, `destination` | `CityConfig.airports[0]` or an IATA input | |
| Request | `departure_date`, `return_date` | `date_from`, `date_to` | |
| Request | `adults`, `children`, `infants_*` | Party. Children ages 0–1 count as `infants_on_lap` | U (age split rule) |
| Request | `currency` | Trip or region currency | U (INR accepted) |
| Request | `market` | `locale.marketCountry` | U (effect of `IN`) |
| Request | `cabin_class`, `limit` | `economy`, 10 | U (cost depends on `limit`?) |
| Request | `selected_outbound` | The chosen outbound `selection` (return call) | |
| Response | `flights[].price.amount` | `price.amount_minor` (§3 conversion) | U (whole number for INR?) |
| Response | `flights[].price.currency` | `price.currency` | |
| Response | `price_scope` | `price.basis` (§3): `one_way_total` (one way) and `round_trip_total` (return) → `party_total` for 1 or 2 adults and no children, when the row departs on the query date. `round_trip_from` (outbound) → `unknown` with `PRICE_FROM` (M2-CEO-20 rule 2, M2-CEO-21 rule 2) | |
| Response | `stage` | `details.direction` | U (values other than `one_way`) |
| Response | `flights[].segments[]` `airline`, `flight_number`, `departure_local`, `arrival_local` | `title`, `carriers`, `flight_numbers`, `depart_local`, `arrive_local` | |
| Response | `flights[].stops`, `duration_minutes` | `stops`, `duration_min` | |
| Response | `flights[].cabin_matches_request` | `CABIN_MISMATCH` when false | |
| Response | `search_url` | `link`, `link_kind: "search"` | |
| Response | `observed_at_ms` | `fetched_at`, `provider_time` | |
| Response | `skipped_results` > 0, `notices` not empty | `PARTIAL_COVERAGE` | |
| Gap | No link per flight. No booking site. No fare class or refund terms | — | |

#### `firecrawl:booking-com` `hotels/search`

| Direction | Provider field | Tipster field | U |
|---|---|---|---|
| Request | `dest_id`, `dest_type` | `CityConfig.booking_dest` | U (ids for Goa, Mumbai, Bengaluru) |
| Request | `query`, `country_code` | `CityConfig.stay_query`, `locale.marketCountry` when no id | |
| Request | `checkin`, `checkout`, `adults`, `children_ages`, `rooms`, `currency` | Query | U (INR) |
| Request | `filters` | `stay_type: hostel` → `ht_id=203` | U (hostel token) |
| Request | `sort`, `rows`, `lang` | `price`, 10, `locale.language` | |
| Response | `results[].price_including_excluded_charges.amount` | `price.amount_minor`, `tax_included: true` when `excluded_charges_all_priced` is true. `party_total` when the response also echoes the stay and the party (§3, M2-CEO-20 rule 4) | U (always present?) |
| Response | `results[].price.amount` | Fallback amount, `TAX_EXCLUDED` | |
| Response | `results[].name` | `title` (sanitized) | |
| Response | `results[].url` | `link`, `link_kind: "property"` | U (adding dated query parameters) |
| Response | `results[].accommodation_type_id` | `property_type` (204 hotel, 201 apartment seen in the example) | U (203 hostel, others) |
| Response | `free_cancellation`, `review_score` | `StayDetails` | |
| Response | `is_sold_out`, `is_closed` | Drop the row | |
| Response | `is_sponsored` | `SPONSORED` | |
| Response | `name_match: false` | `NAME_MISMATCH`, no price used for the named property | |
| Response | `hotel_id` | Provider id in `offer_id`, input for `availability` | |
| Response | `observed_at_ms` | `fetched_at` | |
| Gap | Price basis is the whole stay for the party per the contract text. Whether a hostel bed price is per bed or per room is unknown | — | U |

#### `firecrawl:booking-com` `hotels/availability`

| Direction | Provider field | Tipster field | U |
|---|---|---|---|
| Request | `hotel_id`, `checkin`, `checkout`, `adults`, `children_ages`, `rooms`, `currency` | Chosen stay | |
| Response | `allocation.units[]` joined to `offers[]` by `block_id` | The offer that houses the party | U (join rule with several units) |
| Response | `offers[].price.total_including_excluded_charges.amount` × unit quantity | `price.amount_minor`, `tax_included: true` | U (sum over units) |
| Response | `offers[].cancellation.free_cancellation`, `free_before_date` | `free_cancellation`, `free_cancel_until` | |
| Response | `offers[].cancellation.description` | Sanitized excerpt for the summary (SEC-1 needs cancellation terms before any booking) | |
| Response | `party_covered: false`, `is_sold_out: true` | No offer | |
| Response | `source_url` | `link` | U (dated link?) |

#### `firecrawl:agoda-com` `hotels/search` and `hotels/property_rooms`

| Direction | Provider field | Tipster field | U |
|---|---|---|---|
| Request | `city_id` or `landmark_id` | `CityConfig.agoda_city_id`, else one `suggest` call (`query`, `origin` = `locale.marketCountry`) | U (ids) |
| Request | `check_in`, `nights`, `adults`, `children`, `child_ages`, `rooms`, `currency`, `sort`, `page_size` | Query, `price_asc`, 10 | U (INR) |
| Response | `properties[].price.total_inclusive` | `price.amount_minor`, `tax_included: true`, no `TAX_UNVERIFIED` (M2-CEO-20 rule 5). Basis by §3 | U (party total for 2 or more guests or rooms) |
| Response | `properties[].price` null, `is_available` false or null | Drop the row | |
| Response | `properties[].name`, `url` | `title`, `link` (`property`) | |
| Response | `properties[].property_type`, `accommodation_type_id` | `property_type` | U (hostel value) |
| Response | `cancellation_type`, `free_cancellation_until` | `free_cancellation`, `free_cancel_until` (date part) | |
| Response | `is_sponsored` | `SPONSORED` | |
| Response | `observed_at_ms` | `fetched_at` | |
| Rooms | `room_types[].offers[].total_inclusive`, `cancellation_title`, `free_cancellation` | Chosen stay price and terms | |
| Rooms | `source_url` | `link`, `link_kind: "offer"` (dated) | |
| Rooms | `room_types[].is_dormitory` | `property_type: hostel` hint | U |

#### `serpapi:google_flights`

| Direction | Provider field | Tipster field | U |
|---|---|---|---|
| Request | `departure_id`, `arrival_id`, `outbound_date`, `return_date`, `type=1` | Query | |
| Request | `currency`, `gl`, `hl`, `adults` | Trip or region currency, `locale.marketCountry` lower case, `locale.language` | U (INR) |
| Request | `departure_token` | Return search from the chosen outbound | U (where it appears in the response) |
| Response | `best_flights[]`, `other_flights[]` `.price` | `price.amount_minor`. Basis by §3 | U (party total for 2 or more passengers, M2-CEO-20 rule 3) |
| Response | `.flights[]` `airline`, `flight_number`, `departure_airport`, `arrival_airport` | `title`, `details` | U (time field shape) |
| Response | `.total_duration` | `duration_min` | |
| Response | `search_metadata.google_flights_url` | `link` (`search`) with the recorded keys `tfs`, `tfu`, `hl`, `gl`, `curr` (M2-CEO-20 rule 7) | |
| Response | `search_metadata.processed_at` | `fetched_at` | U |
| Gap | `booking_token` needs one more search. M2 does not use it | — | |

#### `serpapi:google_hotels`

| Direction | Provider field | Tipster field | U |
|---|---|---|---|
| Request | `q`, `check_in_date`, `check_out_date`, `adults`, `currency`, `gl`, `hl` | `CityConfig.stay_query` plus `stay_type`, query, locale | U (INR) |
| Request | `property_token` | One details call for the chosen stay | U (details shape) |
| Response | `properties[].total_rate.extracted_lowest` | `price.amount_minor`, `basis: party_total` | U (whole stay, taxes included?) |
| Response | `properties[].total_rate.extracted_before_taxes_fees` | Shows `TAX_EXCLUDED` handling | U |
| Response | `properties[].name`, `type` | `title`, `property_type` | |
| Response | `properties[].prices[].source` | Label suffix, for example "Google Hotels (Agoda) via SerpApi" | |
| Response | Property `link` | Not in the docs sample. Use `search_metadata.google_hotels_url` with the recorded keys `hl`, `gl` and Tipster's own `q` (M2-CEO-20 rule 7) | U (a link with dates) |

#### `trvl:flights` and `trvl:hotels` (TIP-211)

Tipster runs the trvl command line, not `trvl mcp`. The core server finds the binary itself, once per server start: it walks the absolute `PATH` folders, skips the current folder, relative entries and folders that other users can write to, and looks for `trvl.exe` on Windows and `trvl` elsewhere (`core/src/providers/trvl/locate.ts`, M2-CEO-16). It starts that absolute path with a fixed argument list and no shell (`core/src/providers/trvl/process.ts`), and parses its `--format json` output with zod. At the time limit or the output limit it destroys stdout and sends SIGTERM, then SIGKILL after 2 s on POSIX. On Windows a process that trvl started itself can survive the kill. Reasons: the server keeps one live gate, one schema check, one sanitizer and one link rebuild for every source, and the model gets no direct access to trvl's other tools (trips, watches, bookings). Facts are from the trvl README, `docs/CLI.md`, `docs/MCP-TOOLS-REFERENCE.md`, `docs/ARCHITECTURE.md`, `capabilities/` and `internal/models/`, read on 2026-12-04 ([docs/notes/tip-211.md](../notes/tip-211.md)). Nobody ran trvl.

| Direction | trvl field or option | Tipster field | U |
|---|---|---|---|
| Request | `flights ORIGIN DEST DATE --format json --adults N --cabin C --currency CUR --sort cheapest` | One one-way search. A round trip is two one-way searches in sequence (outbound, return), so its worst case is 60 s, inside the 90 s limit of a `price_search` call. A query with children is not served (no option). Every argument value starts with a letter or digit. No `--` comes before the positionals: the trvl docs do not say that the CLI accepts it | |
| Request | `hotels "<stay_query>" --checkin --checkout --guests --children --currency --sort cheapest --enrich-rooms=false --format json [--property-type]` | One stay search. More than 1 room is not served (no option) | |
| Request | Env `TRVL_NO_TELEMETRY=1`, `NO_TELEMETRY=1`, `DO_NOT_TRACK=1`, `TRVL_NO_BROWSER_COOKIES=1`, `TRVL_NO_TIER2_CDP=1`, `TRVL_NO_GEO=1`. Only `PATH`, home, app-data, system and temp folder values pass from the server env, with their names matched without case | Telemetry off, no browser access (G1-3, T11). No Tipster key reaches trvl | |
| Response | `success`, `flights[]` or `hotels[]` (null when empty) | `success: false` is `UPSTREAM_ERROR`. Another shape is `SCHEMA_DRIFT`. An empty list is `NO_RESULTS` | |
| Response | Flight row `price`, `currency` | `price.amount_minor`, `basis: "unknown"`, `TAX_UNVERIFIED`, `PRICE_BASIS_UNKNOWN`. Another currency drops the row | U (party total, taxes) |
| Response | `legs[]` `departure_airport.code`, `arrival_airport.code`, `departure_time`, `arrival_time`, `flight_number`, `airline`, row `duration` | `title`, `details`. No cabin per row: `CABIN_UNVERIFIED` | U (time zone of the times) |
| Response | Hotel row `name`, `hotel_id`, `price`, `currency`, `property_type`, `price_basis` | `title` (sanitized), `offer_id`, price with `basis: "unknown"`, `PRICE_FROM`, `TAX_UNVERIFIED`. A `monthly` row is dropped | U (nightly or stay price) |
| Response | `booking_url` | Must be `https://www.google.com/travel/flights` or `/travel/hotels`. The link is rebuilt from Tipster's own values: `?q=Flights+to+DEST+from+ORIGIN+on+DATE`, or the city's Google Hotels search with `LINK_NO_DATES`. Rows with another host (Kiwi, Booking.com) are dropped | U (rebuilt hotel link form) |
| Response | `rating` | Not used: a Google rating is never `review_score` | |
| Error | Disabled setting, live gate, no binary, start failure, 30 s time limit, 2 MB output limit, stdout read failure, exit code, bad JSON, `success: false` | `AUTH_MISSING` (`DISABLED`, `NOT_INSTALLED`), `LIVE_CALL_BLOCKED`, `UPSTREAM_ERROR` (`SPAWN_FAILED`, `READ_FAILED`, `EXIT_CODE`, `PROVIDER_FAILED`), `TIMEOUT`, `SCHEMA_DRIFT` (`OUTPUT_TOO_LARGE`, `BAD_OUTPUT`). `TrvlError.reason` holds the detail for TIP-218 | |

trvl costs no credits and no searches, so the budget guard does not meter it, and the cache does not keep its responses. The TIP-219 `fetchFlow` needs a guard charge and a cache kind, so the trvl sources do not use it.

#### Trains and buses (`in`)

`irctc` and `redbus` link builders take `CityConfig.rail_stations` or `bus_city` and the date. The deep-link formats are **(unverified: TIP-206)**. If a format cannot be confirmed, the link opens the site's search page (`link_kind: "search"`). Timings come only from a permitted source that TIP-206 finds (G1-6). Else `timings` is empty.

### 12. Conflicts and gaps found

| # | Where | Finding | Proposed resolution |
|---|---|---|---|
| C1 | M2 exit 2 and J5 "`fetched_at` (IST)" vs ADR-002 `Timestamp` (UTC with `Z`) | One field cannot be both. | Keep `fetched_at` in UTC (the ledger already stores it so). Add `fetched_at_local` with the region offset to every offer. Views show IST (M1-CEO-16). |
| C2 | Plan §4.6 credit table vs the catalog | The catalog states no cost for any of the three providers. The Agoda figure of 5 is from a web page, not the catalog. | Budget 10 per call for all three until TIP-209 measures. Put the city ids in `CityConfig` so a lookup set is 5 calls (≤ 50). |
| C3 | Plan §4.6 "Agoda suggest → search" | A `suggest` call costs a call each time. | Skip it when `CityConfig.agoda_city_id` is set. Same for Booking.com `locations` and Google Flights `suggest_places`. |
| C4 | Brief "`logged_by_user` for trains/buses" vs ledger `Price.source` | The ledger already has `source: "logged"`. | `logged_by_user` is derived from `source`, not stored. No schema change. |
| C5 | M2 exit 6 "options land in the ledger" vs plan §9 threat T2 (writes only from the user's own turn) | Writing every search result fills the trip and acts without a user choice. | Search returns offers. The `keep` step, from the user's turn, writes them as `shortlisted`. |
| C6 | Item has no provider reference | Duplicate detection needs a key. | Match on `type`, `travel_mode`, `date` and `title`. No new field in M2, so no file migration. |
| C7 | Trips have no region (M1-CEO-16) | The region of a price search is not in the trip. | `region` input with a registry default. A trip region field waits for ADR-005. |
| C8 | The Alexandria HTTP endpoint for a plugin | Not in the catalog. | TIP-202 records it from public Firecrawl docs before adapter code. |

## Alternatives

### A1. Store offers in the trip file (rejected)

Every search result would be a trip item. It lost because the trip would fill with options the user never chose, writes would not come from a user choice (C5), and undo would be noisy.

### A2. Floating-point or decimal-string amounts in offers (rejected)

It lost for the same reasons as ADR-002 A5. One integer type for offers and the ledger avoids a second conversion when the user keeps an offer.

### A3. `fetched_at` in IST in the contract (rejected)

It lost because it breaks the ADR-002 `Timestamp` rule and needs a region constant in core code. UTC plus a local copy gives both.

### A4. Fall back on an empty result (rejected)

It would spend SerpApi quota on days with no flights. It lost because an empty answer from a working provider is an answer.

### A5. One adapter per region and provider pair (rejected)

For example an `in-booking` adapter. It lost because Booking.com behaves the same in every region. The region gives only values (currency, market, ids). This keeps M6 to one new folder and one registry line.

### A6. Trust the plan's credit figures (rejected)

It lost because the catalog does not confirm them (C2). Budgeting 10 for every call is the safe upper bound until a recorded run measures the real cost.

## Consequences

Positive:

- One `Offer` contract for every source. The source label, `fetched_at` and link are required fields, so M2 exit 2 is a schema check.
- No region constant in core code from the start, so TIP-602 is a lint rule, not a rewrite.
- The lookup set stays at 50 credits with the planned budget numbers.
- Every adapter is tested offline before any money is spent.

Negative and risks:

- Many provider fields are **U**. The adapters can be wrong in ways that only recorded data shows (TIP-209).
- `example` fixtures are in USD and for other cities. INR behaviour is tested only with `synthetic` data until TIP-209.
- Google Flights gives no link per flight. The user lands on a search page and must find the fare again.
- If the real cost is above 10 credits a call, the lookup set passes 50, and the guard sends the rest to SerpApi.
- SerpApi's own 1-hour cache can return an `aging` price. A hostel price can be per bed or per room (U).

Follow-up actions:

- **TIP-202:** Alexandria endpoint (C8), cost table, guard reserve and settle, SerpApi monthly counter, usage log, error mapping (§6).
- **TIP-203:** cache TTLs and key (§7).
- **TIP-215:** sanitizer, flags, `<untrusted>` wrap (§8).
- **TIP-216:** `CityConfig` with `airports`, `booking_dest`, `agoda_city_id`, `stay_query`, `rail_stations`, `bus_city`, from public cited sources. Ids that need a paid call stay empty.
- **TIP-204, TIP-205, TIP-213:** adapters and contract tests per §11.
- **TIP-206:** link formats and the timings spike.
- **TIP-207:** `Offer` contract, conversion, freshness, `price_search` with `keep`, ledger mapping (§9). Views show freshness for fetched prices.
- **TIP-211, TIP-218:** trvl mapping, fallback chain and trigger tests (§6).
- **TIP-209, TIP-210, M2 exit 1:** Founder stop points F1–F6 (P-1).
- **CEO:** accept or overrule C1 to C8.

## Unverified

- The credit cost of `flights/suggest_places`, `hotels/availability` and `hotels/property_rooms`, and whether failed calls are billed. TIP-209 measured the other 5 capabilities at 5 credits, and each answered response stated it (M2-CEO-20 rule 1).
- The Alexandria HTTP endpoint and response wrapper for a plugin with a user key.
- INR support and rounding on all three Firecrawl providers and SerpApi.
- Whether SerpApi and Google Flights prices cover the whole party of 3 or more adults, or a party with children. The recordings priced 1 and 2 adults only (M2-CEO-21 rule 2, M2-CEO-22 rule 2).
- Whether Agoda prices cover the whole party of 2 or more (M2-CEO-20 rule 5).
- Booking.com hostel filter token, accommodation type ids, dated property links, and the availability allocation join.
- SerpApi `search_metadata` fields, the `error` shape and the meaning of `total_rate`.
- IRCTC and redBus deep-link formats, and a permitted timings source.
- trvl: whether a flight price covers the whole party, whether taxes are in it, the time zone of leg times, whether a CLI hotel price is per night or per stay, the form of a dated Google Hotels link, whether a first hotel search waits for an answer on a closed stdin, and whether trvl has a single command that deletes its state (TIP-211).
