# Roadmap

Tipster grows in milestones. Each milestone adds one part of the product and is planned to end with a release. No public release exists yet. The user journeys (J1 to J8) are in [docs/journeys.md](docs/journeys.md). The rules that the code follows are in [docs/decisions.md](docs/decisions.md).

This roadmap is a plan, not a promise. Scope and order can change.

"Done" means that every exit check of the milestone has passed. "Built, checks open" means that the code is on `main` and that some exit checks have not run or have not passed. "In progress" means that some of the work of the milestone is not on `main`. [What is still open](#what-is-still-open) lists the open checks and the open work.

| Milestone | What it delivers | Release | Status |
|---|---|---|---|
| M0 | Repo and CI skeleton: the Claude Code plugin, the `tipster-core` MCP server with a `health` tool, the bundle, CI with no network access in tests, and ADR-001. | none | Done |
| M1 | Trip ledger, offline, with no keys: trips, members, items, booking statuses, who paid, splits, the itinerary, the checklist, balances and settle-up with the fewest payments. Journeys J2, J3 and J4. | v0.1.0 | Built, checks open |
| M2 | Prices: flight and stay prices with the source, the time of the lookup and a booking link. Train and bus routes with IRCTC and redBus links, and a price that the user logs after booking. Price options go into the ledger as `shortlisted`. Journey J5. | v0.2.0 | Done (tagged v0.2.0 in the development repo) |
| M3 | Trends and events: places and events that are popular now, each with at least 2 evidence links, and event listings. Journey J6. | v0.3.0 | Built, checks open |
| M4 | Reservations and call fallback: check whether a place takes online bookings, book only after an explicit "yes" (SEC-1), and record the booking in the ledger. For other places, give the phone number and a call script in English and Hindi. Journey J7. | v0.4.0 | Built, checks open |
| M5 | Full trip planner and public beta: one `/tipster` request gives a complete plan where every item has a status and every fetched price has a time and a link. Journeys J1 and J8. Install guide and demo. | v0.5.0 | In progress |
| M6 | Adapter layer and a second region: no India-specific constant in core code, a guide for adding a region, and one more region. | v1.0.0 | Planned |

## What is still open

- **M1:** the chat eval has not run against a model (its cases were judged by reading), and no `v0.1.0` tag exists. Tests cover the ledger itself.
- **M3:** no trend run on real data is recorded, so nobody has measured how good the places are or how often the event dates are right. The journey test runs on synthetic data for one city, Goa. District event reads worked with a maintainer's account.
- **M4:** District restaurant and slot reads worked with a maintainer's account. The full table journey has not run live, no District table was booked through Tipster, and nobody has measured how often the online booking check is right.
- **M5:** the `trip-planner` skill has offline tests. It has no recorded live run. The demo and the public beta release are open.

## Data providers

The trip ledger calls no data provider and needs no key. The code for prices, trends and reservations uses these sources, each with the user's own key or account. Tipster's own provider calls are off until the user turns on the **Live prices** setting. Each source is subject to the provider's terms:

- Flight and stay prices: a web data service (Firecrawl), with a search API (SerpApi) as a fallback, and an optional local price tool (trvl) that is off by default (M2).
- Instagram and Reddit posts and Google Maps rating trends, through the same web data service (M3).
- Google Places API (New) for place search, place details and phone numbers (M3, M4).
- Event listings and restaurant tables through the District and Swiggy Dineout MCP servers, which the user adds and signs in to (M3, M4).

[README.md](README.md) lists the optional keys and says what a lookup sends.
