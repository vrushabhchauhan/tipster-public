# Roadmap

Tipster grows in milestones. Each milestone adds one part of the product and ends with a release. The user journeys (J1 to J8) are in [docs/journeys.md](docs/journeys.md). The rules that the code follows are in [docs/decisions.md](docs/decisions.md).

This roadmap is a plan, not a promise. Scope and order can change.

| Milestone | What it delivers | Release | Status |
|---|---|---|---|
| M0 | Repo and CI skeleton: the Claude Code plugin, the `tipster-core` MCP server with a `health` tool, the bundle, CI with no network access in tests, and ADR-001. | none | Done |
| M1 | Trip ledger, offline, with no keys: trips, members, items, booking statuses, who paid, splits, the itinerary, the checklist, balances and settle-up with the fewest payments. Journeys J2, J3 and J4. | v0.1.0 | Done |
| M2 | Prices: flight and stay prices with the source, the time of the lookup and a booking link. Train and bus routes with IRCTC and redBus links, and a price that the user logs after booking. Price options go into the ledger as `shortlisted`. Journey J5. | v0.2.0 | Done (tagged v0.2.0 in the development repo) |
| M3 | Trends and events: places and events that are popular now, each with at least 2 evidence links, and event listings. Journey J6. | v0.3.0 | In progress |
| M4 | Reservations and call fallback: check whether a place takes online bookings, book only after an explicit "yes" (SEC-1), and record the booking in the ledger. For other places, give the phone number and a call script in English and Hindi. Journey J7. | v0.4.0 | In progress |
| M5 | Full trip planner and public beta: one `/tipster` request gives a complete plan where every item has a status and every fetched price has a time and a link. Journeys J1 and J8. Install guide and demo. | v0.5.0 | In progress |
| M6 | Adapter layer and a second region: no India-specific constant in core code, a guide for adding a region, and one more region. | v1.0.0 | Planned |

## Data providers

Version 0.1.0 calls no data provider and needs no key. The later milestones plan to use these sources, each with the user's own key or account. Each one is planned, subject to each provider's terms:

- Flight and stay prices: a web data service, with a search API as a fallback, and an optional local price tool that is off by default (M2).
- Instagram and Reddit posts for trends, through a web data service (M3).
- Google Places API (New) for place details and phone numbers (M3, M4).
- Event listings and restaurant reservations through the providers' MCP servers, signed in with the user's own accounts (M3, M4).

[README.md](README.md) lists the optional keys and says what a lookup will send.
