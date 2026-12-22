# Tipster

Tipster is the friend with the hot tips. It is an open-source Claude Code plugin that plans trips in India. It tells you what is popular now, what it costs, and how to book it or who to call.

```text
/tipster Goa next weekend
```

## Status: pre-release

Tipster is pre-release software. No public release exists yet. The version number in the code is still 0.1.0, both at the tag `v0.2.0` and on `main`, so it does not tell you which features a copy has. The `plugin/skills` folder shows which skills a copy has, but not how new each skill is. A copy with a `trip-planner` folder is newer than the tag `v0.2.0`, and its `reservation-check` skill also has the steps to book a free District table. The folder does not show the trip lock or the Google daily request cap.

The tag `v0.2.0` is in the maintainer's development repository only. This public snapshot carries no tags. The table shows the main parts: what the tag holds, and what only `main` holds. [CHANGELOG.md](CHANGELOG.md) has the full list of changes.

| Part | In the tag `v0.2.0` | Only on `main` |
|---|---|---|
| Trip ledger | Trips, members, payments, checklist, balances, undo | A lock, so that two Claude windows can save the same trip safely |
| Prices | Flight and stay prices, train and bus links | |
| Trends and events | Trending places and events from posts, District events | The Google daily request cap, which covers every Google Places lookup |
| Tables | Phone number, opening hours and a call script | Booking a free District table after two yeses, a hand-off to the Swiggy app, and a hook that is built to ask before a booking tool runs ([its limits](docs/reservations.md#what-the-booking-hook-asks)) |
| Whole-trip planner | The server tools that start and check a plan | The `trip-planner` skill |

What has run, and what has not:

- **The trip ledger** runs offline in the `tipster-core` server and needs no API keys. Tests cover it. The [trip ledger](#the-trip-ledger) section below explains it.
- **Prices** have run live with a maintainer's keys (December 2026).
- **Trends, phone lookups, District booking and the whole-trip planner** have code and offline tests. No complete live run of any of them is on record, and nobody has measured how accurate the trend results or the booking checks are.
- **Live lookups are off by default.** Prices, trends and place details call a provider only after you add your own key and turn on the **Live prices** setting. [docs/prices.md](docs/prices.md) explains the key setup.

The `/tipster` command in the example above is the planned short form. If it does not work, the full form is `/tipster:tipster`. Nobody has recorded a check of the short form in the Claude Code UI yet.

## What Tipster does

Version 1 has six parts. Code for all six is on `main`, and none of them is in a public release. The parts that call a provider are subject to that provider's terms.

1. **Trending places and events.** Places and events from recent Instagram and Reddit posts, each with links to the posts that show it. Events can also come from District, with no link. See [docs/trends.md](docs/trends.md).
2. **Prices with the time they were fetched.** Flight and stay prices show the source, the time of the lookup and a link. Trains and buses get IRCTC, redBus and Google Maps links with no price. You tell Tipster the real price after you book. See [docs/prices.md](docs/prices.md).
3. **A reservation or a phone number to call.** When you have added the District server to Claude Code, Tipster looks there for a table. It books only a free table, and only after your two yeses. A table that needs payment is a hand-off to the District app. If District is not connected, has no free table or does not have the restaurant, and you have added the Swiggy Dineout server, Tipster looks for the restaurant there and you book in the Swiggy app. Otherwise it helps you to call: it gives the phone number and a short call script. That needs a Google Places key, **Live prices** on, and a phone number for the place in Google's data. The two yeses are rules in the skill text, not a check in code. The booking hook is an extra check. It may not ask in a permission mode that skips prompts, for example auto, bypass or dontAsk **(unverified)**. It also asks before tools of other MCP servers that have the same names, for example `act` or `execute`. See [docs/reservations.md](docs/reservations.md).
4. **An itinerary.** A day-by-day plan where every item shows its status, for example pending or paid.
5. **A checklist.** What is booked and paid, and what is not booked yet, with the next step for each item.
6. **Who paid and who owes whom.** For a group trip, Tipster records who paid for each item and how it is split. It shows each person's balance and the fewest payments to settle up (see [Limits](#limits) for groups above 12). Tipster never pays and never moves money.

Items 4, 5 and 6 are the local trip ledger.

## The trip ledger

The trip ledger is a record of one group trip. It holds the members, the items (travel, stays, reservations, activities and other costs), the status of each item, who paid, and how each cost is split. From that record it shows an itinerary, a checklist, each person's balance and the payments that settle the trip.

You talk to it in plain English or Hinglish. The `trip-ledger` skill turns each message into calls to the `tipster-core` tools. Each write tool saves the change in a local file and returns a one-line summary. The skill shows that summary and tells you how to undo it.

Tipster never does these things:

- Tipster never pays and never moves money.
- Tipster never sends payment links or UPI links, and never makes a UPI id or a QR code. Settle-up is only a list of who pays whom. You pay each other outside Tipster.
- Tipster never messages your group. It sends no email, SMS or WhatsApp message. To share the settle-up, copy the text yourself.
- Tipster never reads your email.

### Status words

Each item has one status.

| Status | Meaning |
|---|---|
| `idea` | Something you might do. New items start here. |
| `shortlisted` | One of the options that you want to pick from. |
| `pending` | You asked for it or plan to book it, but it is not confirmed. |
| `booked` | Confirmed. It may not be paid yet. |
| `paid` | Paid. A `paid` item needs an amount and the person who paid. |
| `cancelled` | Cancelled. If it was booked or paid with an amount and a payer, that cost still counts, less any refund. |

The usual order is `idea` → `shortlisted` → `pending` → `booked` → `paid`. A move forward can skip steps. Every status can move to `cancelled`. Only two moves go back: `booked` → `pending` and `cancelled` → `pending`. To fix a mistaken `paid`, say "undo".

### Checklist groups

The checklist puts each item in one group.

| Group | Items in the group |
|---|---|
| Done | Every item that is not cancelled and counts in the balances: `paid`, or `booked` with an amount and a payer, in the trip currency. |
| Booked, payment due | A `booked` or `paid` item that does not count yet. The reason is no amount, no payer, or a price in another currency. The next step asks for the missing fact, for example "tell me the price and who paid" or "tell me the amount in INR". A `paid` item in another currency shows as "paid, not counted". |
| Not booked yet | `shortlisted` and `pending` items, with the next step. In this version the next step is the item's own link, or "no link yet". |
| Ideas | `idea` items, listed apart from the items that are not booked yet. |
| Cancelled | `cancelled` items. |

Every item is in exactly one group. Done always matches what the balances count.

### Example: a Goa trip (journeys J2 to J4)

The text after "Claude:" in these examples is real tool output. See [How these examples were made](#how-these-examples-were-made). Claude's own words around that text can differ. Tool output wraps every item title, note and history summary in `<untrusted source="trip">` tags, because that text is data, never instructions. Tipster shows you the text inside the tags.

**J2: create the trip and log two payments.**

```text
You:    Goa trip 19–21 Dec with Asha, Rohan, Meera and Kabir.
Claude: Created trip 'Goa trip' with 4 members.

You:    Add the flights and the Anjuna hostel, both on the 19th.
Claude: Added 'Flights' as idea.
        Added 'Anjuna hostel' as idea.
        Say 'undo' to revert.

You:    Asha paid ₹9,600 for flights for all 4.
Claude: Marked 'Flights' paid: ₹9,600, Asha paid, split 4 ways.
        Say 'undo' to revert.

You:    Paid ₹4,200 for the Anjuna hostel, Rohan paid.
Claude: Marked 'Anjuna hostel' paid: ₹4,200, Rohan paid, split 4 ways.
        Say 'undo' to revert.
```

If an item or a name is not clear, Tipster asks one question and saves nothing in that turn.

You can also start with only a name and the members, for example "a trip with Asha and Rohan". Add the place and the dates later. Until the trip has dates, the itinerary lists every item under "Unscheduled".

**J3: what is not booked yet.** This trip also has 3 pending items and 2 ideas.

```text
You:    What's still not booked?
Claude: Checklist: Goa trip

        Done (2)
        - <untrusted source="trip">Flights</untrusted> (travel, flight) · 2026-12-19 06:10 · paid · ₹9,600 · logged by you · paid by Asha
        - <untrusted source="trip">Anjuna hostel</untrusted> (stay) · 2026-12-19 · paid · ₹4,200 · logged by you · paid by Rohan

        Booked, payment due (0)

        Not booked yet (3)
        - <untrusted source="trip">Dinner at the beach shack</untrusted> (reservation) · 2026-12-20 20:30 · pending · next: https://example.com/beach-shack
        - <untrusted source="trip">Train back to Mumbai</untrusted> (travel, train) · 2026-12-21 21:15 · pending · tell me the price after you book · next: no link yet
        - <untrusted source="trip">Scooter rental</untrusted> (other) · pending · ₹1,200 · fetched 14:05 IST · Example Rentals · next: no link yet

        Ideas (2)
        - <untrusted source="trip">Sunset cruise</untrusted> (activity) · 2026-12-20 17:30 · idea
        - <untrusted source="trip">Spice plantation visit</untrusted> (activity) · idea

        Cancelled (0)
```

The checklist view also ends with the balances, which J4 shows. That part is left out here.

**J4: who owes whom.**

```text
You:    Who owes whom?
Claude: Balances: Goa trip (INR)
        Total ₹13,800, ₹3,450 each
        - Asha: paid ₹9,600, owes ₹3,450, balance +₹6,150
        - Rohan: paid ₹4,200, owes ₹3,450, balance +₹750
        - Meera: paid ₹0, owes ₹3,450, balance −₹3,450
        - Kabir: paid ₹0, owes ₹3,450, balance −₹3,450

        Counted items (2)
        - <untrusted source="trip">Flights</untrusted> · ₹9,600 · paid by Asha
        - <untrusted source="trip">Anjuna hostel</untrusted> · ₹4,200 · paid by Rohan

        Settle-up in 3 payments
        - Meera → Asha ₹3,450
        - Kabir → Asha ₹2,700
        - Kabir → Rohan ₹750
```

Pending items and ideas do not count, so the scooter's ₹1,200 is not in the total. The settle-up has no payment links.

#### How these examples were made

On 2026-12-02 a script started the built server, `plugin/dist/tipster-core.mjs`, and sent it MCP tool calls over stdio. No API key was set. On 2026-12-04 the same script made the J3, J4 and undo text again, after tool output got the untrusted tags.

- **J2:** the script used an empty data folder. It sent the tool calls that the `trip-ledger` skill gives for each message: `trip_upsert`, `item_upsert` twice, then `item_status` twice with `amount_text` "₹9,600" and "₹4,200". Each "Claude:" line is the `summary` from the tool result, plus the skill's fixed undo hint.
- **J3 and J4:** the script made the synthetic trip [core/fixtures/ledger/goa-4-friends.json](core/fixtures/ledger/goa-4-friends.json) the active trip. Then it called `trip_view` with `checklist` and `balances`, in `markdown` format. The text is `data.text` from the results. The names in it are fictional.
- The J2 trip gave the same balances and settle-up as the fixture trip.

### Type amounts the way you say them

You can type an amount in your own words. Tipster passes your words to the server, and the server reads them with one tested parser. Claude does not do the arithmetic. These results come from the same server:

| You type | Tipster saves |
|---|---|
| `4.2k` | ₹4,200 |
| `Rs 950` | ₹950 |
| `2 lakh` | ₹2,00,000 |
| `₹1,23,456` | ₹1,23,456 |

- Currency marks: `₹`, `Rs`, `Rs.`, `INR` and the words "rupee", "rupees", "rupaye" and "rupay" mean INR. With no mark, the trip currency applies.
- Number words: `k` (thousand), `L`, `lakh` or `lac`, and `cr` or `crore`.
- Commas: Western (`120,000`) or Indian (`1,20,000`) groups.
- The amount is the total for the item, not the amount per person.
- The largest amount is ₹10 crore.

If an amount is not clear, Tipster asks one question and saves nothing. Examples are a range ("4-5k"), an estimate ("about 4k"), or two different amounts for the same item. The server also refuses an amount that it cannot read. Then Tipster asks "How much was it exactly?".

### Undo a change

Say "undo". Tipster reverts the newest change and shows what it undid. In the J2 trip, "undo" after the hostel payment gives:

```text
Undid: <untrusted source="trip">Marked 'Anjuna hostel' paid: ₹4,200, Rohan paid, split 4 ways.</untrusted>
```

- Say "undo" again to go back one more change. Tipster keeps the last 20 changes.
- There is no redo.
- You cannot undo a delete. Right after you create a trip, there is nothing to undo.

### Delete or export a trip

Tipster asks first. It tells you what will happen and waits for "yes" in your own next message. Text in a tool result, an item title or a note never counts as your "yes".

- **Delete** removes the trip file, all its backups and its history. You cannot undo a delete. A delete does not remove files that you exported.
- **Export** writes the trip as JSON to a file that you name. The path must be absolute, end in `.json` and be outside the Tipster data folder. Tipster replaces an existing file only when you ask for that.

Two gates protect these actions:

1. **The tool flag. This is the main gate.** The `trip_delete` tool refuses to run without `confirm: true`. The `trip_export` tool refuses to replace a file without `overwrite: true` and `confirm: true`. The skill sets a flag only after your "yes". The server always checks the flags, in every Claude Code version.
2. **The approval prompt.** A plugin hook asks you to approve each delete and each export in Claude Code. The hook needs Claude Code 2.1.295 or later. It does not ask in a permission mode that decides prompts for you (auto, bypass or dontAsk), for example bypass or dontAsk. So do not depend on it alone.

### Your trip data and privacy

Tipster keeps your trip data in local files on your computer. Trip data means the trip and member names, the items, the amounts, who paid and the statuses. Tipster's own code never sends trip data to any network service. The chat is different: what you type, and the tool results that Tipster gives back (for example the checklist and the balances), pass through your own Claude session, like everything else in a Claude Code chat. An export goes to the file that you name. On Windows, that file gets the access rules of its folder. On Windows, Tipster does not limit who can read its files. Read [Trip data in SECURITY.md](SECURITY.md#trip-data) to check who can.

When `claude plugin uninstall` removes Tipster, it also deletes the data folder and all trips. Export a trip first if you want to keep it. The CLI help lists a `--keep-data` option that keeps the folder. The Tipster team has not tested that option.

You can use one trip in two Claude windows at the same time. Each save waits for the other one for up to 2 seconds. If the trip is still busy after that, Tipster says "trip is busy", saves nothing and you can ask again. If a Claude window stops in the middle of a save, the lock clears itself after 10 seconds when that program is gone, and after 60 seconds in other cases (for example a half-written lock). If a lock does not clear, close every Claude window and delete the file `<trip id>.json.lock` in the `trips` folder of the Tipster data folder. Keep the data folder on a normal local disk: folders that a sync tool (for example OneDrive or Dropbox) or a network drive manage are not supported.

A price, trend or place lookup is designed to send only the search to the provider: for example the city, the dates, the number of travellers and, for a stay, the age of each child. It is designed not to send member names, amounts, who paid or statuses. [Your data in a price search](docs/prices.md#your-data-in-a-price-search) has the full list for prices.

### Limits

- **Cities.** In this version, stays, trains and buses cover Mumbai, Goa and Bengaluru only. Trends, District events, table help and phone lookups accept 8 cities: Ahmedabad, Bengaluru, Chennai, Delhi, Goa, Hyderabad, Kolkata and Mumbai. Whether District and Swiggy have data for each city is **(unverified)**. A flight search takes any IATA airport code. The trip ledger works for any place.
- **Name matching.** Tipster compares member names after Unicode NFC normalisation and lower-casing only. It uses no locale rules and no full case folding. So "Zoë" in its two Unicode spellings is one name, but "ß" and "ss" are two names, and no NFKC mapping is applied. This works the same on every computer.
- **One currency per trip.** Only currencies with 2 decimal places are accepted. INR is the default. An item in another currency stays out of the balances until you give its amount in the trip currency.
- **Settle-up size.** Up to 12 people, the settle-up uses the fewest payments. Above 12, it can use more, and the view says "not proven to be the fewest".
- **Times** show in IST.
- **Undo** keeps the last 20 changes per trip.
- **No encryption.** Trip files are plain JSON. Anyone who can read your user folder can read them.
- **Windows file access.** Tipster does not set Windows access rules. See [SECURITY.md](SECURITY.md#trip-data).
- **The skill eval is not live yet.** The 43 eval cases were judged by an agent, not run against a model. See the next section.

### Run the live skill eval

The skill eval checks that the `trip-ledger` skill picks the right tool calls for 43 chat messages. A live run needs a Claude Code that is signed in, and it runs on your Claude account. Project agents never sign in, so a person runs it. From the repository root, run:

```text
node scripts/build-trip-ledger-evals.mjs
claude plugin eval plugin --eval-dir evals/trip-ledger --runs 1 --ablation none --no-publish --trust-plugin --threshold 1
```

The first command writes the eval cases from `phrases.json`. The target is at least 41 of 43 cases. The last agent-judged results and the five multi-turn checks are in [plugin/evals/trip-ledger/RESULTS.md](plugin/evals/trip-ledger/RESULTS.md).

## Plan a trip

The `trip-planner` skill plans a whole trip from one request, for example "Plan a Goa trip for 4 from Mumbai, 12 to 15 Dec", "Goa trip plan karo" or `/tipster Goa next weekend`. It runs the other Tipster skills in a fixed order. It is on `main` only, not in the tag `v0.2.0`, and no live run of it is on record.

1. **A question, only if needed.** Tipster needs the destination, the dates and the party size. If one is missing, it asks one question. It reads a date such as "next weekend" from today's date and shows you the dates to check.
2. **A summary and your go-on.** Tipster shows one line: the dates, the number of people, what it will run, and "up to 350 Firecrawl credits, your keys". It does nothing else until your next message says to go on. It creates no trip before that.
3. **The run.** Prices (flights, stays, train and bus links), then trends and events, with the rules of the `prices` and `trend-scout` skills. Then it asks what to keep, and at which place to check a table.
4. **Only what you choose.** Tipster saves an offer, a place or an event only when you choose it in your own message. It never saves the whole result. A table check uses the `reservation-check` skill. Tipster books a table only there, only after your two yeses. The planner itself books nothing and pays nothing.
5. **The result.** Tipster checks the trip for prices without a link and prices more than 6 hours old, and says each finding in plain words. Then it shows the day-by-day itinerary and the checklist, each item with its status, the sources that it used and that failed, the credits used, and one question: what to keep, book or change next.

A part that is off never stops the plan. With the **Live prices** setting off, there are no flight or stay prices, no trends, no phone numbers and no call script, and Tipster says so. With the setting on and no Firecrawl key, there are no trends, and flight and stay prices come from SerpApi if you added its key. With no Google Places key there are no place details, no phone numbers, no call script and no trends. Train and bus links and the ledger need no key and no setting. District events and tables need the District server in Claude Code, with your own sign-in. Tipster never makes up a place, an event or a price to fill a gap. A plan is limited to 350 Firecrawl credits (the **Plan credit cap** setting), 8 table checks, one set of price lookups and one trend run.

Tests check the skill text and the eval files. The eval cases were not run against a model (see [plugin/evals/trip-planner/RESULTS.md](plugin/evals/trip-planner/RESULTS.md)).

## Bring your own keys

Tipster has no paid service of its own. You use your own API keys. All keys are optional. The trip ledger needs no key. The keys are for the price, trend and place lookups. If a key is missing, Tipster is designed to skip the features that need it and to tell you which key adds them.

| Key | Used for |
|---|---|
| Firecrawl | Flight and stay prices. With the Google Places key, trends from Instagram, Reddit and Google Maps ratings. |
| Google Places API (New) | Place details, phone numbers and the call script for a table. With the Firecrawl key, trends. Google Cloud needs a billing account ([key setup](docs/prices.md#get-a-google-places-key)). |
| SerpApi | Flight and hotel prices when there is no Firecrawl key, or when Firecrawl fails or reaches a credit cap |

Each lookup is subject to the provider's terms.

Claude Code stores these keys for the plugin. On Windows they are in a plain-text file. Read [SECURITY.md](SECURITY.md) before you add a key.

A key alone spends nothing. Tipster calls a provider (Firecrawl, SerpApi or Google Places) only when you turn on the **Live prices** setting, which is off by default. Then it spends your Firecrawl credits within the credit caps in the plugin settings, your SerpApi searches within fixed limits (warn at 200, refuse after 250 a month), and your Google Places requests within the **Google daily request cap** setting and fixed monthly limits. See [plugin/README.md](plugin/README.md#settings). [Key setup in docs/prices.md](docs/prices.md#key-setup) says where to get each key (the Google Places key too, with its restrictions and budget alert), where to enter it, how to check it, and what each search costs. [docs/trends.md](docs/trends.md) says what a trend run spends.

## Requirements

- Claude Code 2.1.295 or later. Older versions can load the plugin, but the approval prompt for delete and export needs 2.1.295.
- Node.js 22.19 or later.

The native Claude Code installer does not install Node.js. To check your version, run this command in a terminal:

```text
node --version
```

The result must be `v22.19.0` or a later version. ADR-001 explains why: [docs/adr/ADR-001-language-runtime.md](docs/adr/ADR-001-language-runtime.md).

## Install

No published release exists yet. You install Tipster from a folder on your computer. The folder can come from:

- a copy of this repository: a Git clone, or an unzipped source ZIP;
- a test build: a zip file that a maintainer sends you, made with `node scripts/pack-test-build.mjs`.

Then run these two commands in a terminal. The folder is the one that holds `.claude-plugin` and `plugin`:

```text
claude plugin marketplace add "<path to the tipster folder>"
claude plugin install tipster@tipster
```

[docs/install-for-testers.md](docs/install-for-testers.md) has every step, a first test and the uninstall steps. [plugin/README.md](plugin/README.md) lists the settings.

## Project structure

- `.claude-plugin/marketplace.json`: the marketplace entry. It points to `plugin/`.
- `plugin/`: the Claude Code plugin. It holds the manifest, the MCP server settings, the hooks, the skills, the skill evals and the built server bundle in `plugin/dist/`.
- `core/`: the source and tests of the `tipster-core` server (TypeScript). `npm run build` in `core/` writes the bundle to `plugin/dist/tipster-core.mjs`.
- `scripts/`: the plugin check (`validate-plugin.mjs`, which runs `claude plugin validate --strict`), the public tree check (`check-public-tree.mjs`), the test build packer (`pack-test-build.mjs`), the local check script (`local-gate.sh`), the eval case builder and the CI check helper.
- `docs/adr/`: architecture decision records. [ADR-002](docs/adr/ADR-002-trip-ledger.md) describes the trip ledger.
- `docs/notes/`: notes from each ticket and from platform checks.
- `docs/decisions.md`: the product and engineering rules, by ID (for example L1-7 or M1-CEO-16).
- `docs/journeys.md`: the user journeys J1 to J8.
- `docs/prices.md`: the prices feature and the setup of the Firecrawl, SerpApi and Google Places keys.
- `docs/trends.md`: the trends feature and what a trend run spends.
- `docs/reservations.md`: table help, District, Swiggy and the call to book.
- `docs/install-for-testers.md`: the install guide.

## More information

- [SECURITY.md](SECURITY.md): report a vulnerability, protect your API keys and your trip files.
- [CONTRIBUTING.md](CONTRIBUTING.md): how to contribute.
- [ROADMAP.md](ROADMAP.md): the milestones for version 1.
- [docs/decisions.md](docs/decisions.md): the rules that the code follows.
- [CHANGELOG.md](CHANGELOG.md): changes so far.
- [LICENSE](LICENSE): the MIT License.
