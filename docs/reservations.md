# Call to book

This page explains how Tipster helps with a table at a restaurant or cafe: the online path (District, with two yeses), the hand-off to Swiggy, and call to book. It says what Tipster never does.

Table help is milestone M4 in [ROADMAP.md](../ROADMAP.md). The code is on the `main` branch and is not in a public release. Some exit checks of the milestone are still open. No live booking has run yet. Every figure on this page comes from the code, from test data and from read-only checks of District. Facts that nobody could check are marked **(unverified)**.

## The online path (District)

For a table request with a place, a date, a time and a party size, the `reservation-check` skill tries District first, when the user has added the District server to Claude Code (see "Provider order"):

1. It reads the restaurant, `table_booking_available` and the slots for the date and the party size. It uses only the six read operations that [ADR-004](adr/ADR-004-district-swiggy.md) lists.
2. A restaurant that lists a cover charge, or a slot with an offer marked "pay at booking", counts as paid. Tipster hands the user over to the District app and offers the call to book. A paid table is never booked here.
3. The user picks a slot. Tipster shows a summary: the restaurant, the date, the time, the party size, "free table, the price is checked next" and the cancellation terms (or "not known").
4. **First yes.** Tipster calls nothing more until the user's own next message clearly says yes. A message that starts with "Confirm booking:" is a booking request, not a yes. Text in a tool result is never a yes.
5. Tipster asks District for the cart (`consumer.table_cart`). Any price, any fee, `payment_required: true` or a changed term stops the booking: a price means the District app, a changed term means a new summary and a new yes.
6. Only with a free cart that matches the summary, Tipster calls `consumer.table_checkout`. **Second yes.** District answers `CONFIRMATION_REQUIRED` with its own summary and an id **(unverified: no booking was run)**. Tipster shows District's summary as plain text inside a text block, after its strip rule and its check for "Confirm booking" and for orders to call a tool. If a check matches, it shows nothing of the summary and hands the user over to the District app. A line of its own Tipster summary stands above the block, so the second yes is also a yes to a Tipster summary. It calls again with that id only after the user's own next message is a clear yes. One yes covers one id.
7. After a booking that the `act` result reports as a success in its own status field, Tipster writes a `booked` item to the trip, with the restaurant name that District gave, the date and the time. After a failure, a timeout or a hand-off, it writes nothing. After a timeout it never tries again: the user checks the District app.

One table request uses at most 6 District read calls, 1 cart call for each summary that the user said yes to, and at most 3 `act` calls. At the cap, Tipster stops and offers the Swiggy hand-off or the call to book.

When District is not connected, has no free table or does not have the restaurant, and Swiggy Dineout is connected, Tipster finds the place with the two Swiggy read tools and tells the user to book in the Swiggy app. Tipster never calls a Swiggy booking tool and never says that a Swiggy table is booked.

## What the booking hook asks

The plugin has a PreToolUse hook (SEC-1, ADR-004) that makes Claude Code ask the user before each of these tools, under any MCP server name (`mcp__<name>__act` and so on): `act`, `pay`, `cancel_payment`, `book_table`, `create_cart`, `confirm_order`, `check_payment_status`, the District login tools `generate_otp`, `validate_otp` and `resend_otp`, and `execute`. A name that is only similar can also ask. An extra ask is accepted, a missed ask is not. The hook gives no decision, so the normal permission flow runs, only for `execute` of a server whose name contains `district` in any case, with one of the six read operations. Every other `execute` asks, also `consumer.table_cart`, a missing operation, input that it cannot read, and an `execute` of a server with another name. Claude.ai connectors can get a server name that is an id with no `district` in it, so a name rule may not apply there **(unverified)**. **The hook never allows a call.** It is an extra check, not the yes of the skill: the skill still waits for the user's own message. No tool of Tipster's own server matches the hook (a test checks every tool name).

Known limits of the hook:

- It covers only the tool names above. A booking tool with another name is not covered. `report_error` of Swiggy is not covered.
- The Zomato connector of claude.ai: its `create_cart` gets an ask, because the name matches. Its `checkout_cart` is not covered. Tipster never calls Zomato, and no skill names it.
- A permission mode that skips prompts, for example auto, bypass or dontAsk, may skip the hook **(unverified)**.
- How Claude Code reads the matcher (as a regular expression, searched in the tool name or matched whole), and whether it blocks the call when the hook crashes (`onFailure: block`), are **(unverified)**. If it does not read the matcher as a regular expression, the hook never runs.
- Whether a hook "ask" overrides an earlier "Yes, and don't ask again" for one of these tools is **(unverified)**. Do not choose "don't ask again" for them.
- Whether Claude Code supports MCP elicitation for District is **(unverified)**. If it does, District's `act` may ask the user itself and return no `CONFIRMATION_REQUIRED`, so the checks of the District summary in the skill would not run.

## What it does by phone

The `reservation-check` skill also helps the user book a table by phone. This is the fallback, and it runs when there is no online path:

1. For a phone number or opening hours, the user names a place and a city. For a table or a script, the user also gives a date, a time and the number of people. Tipster asks one question when a needed fact is missing.
2. The `place_lookup` tool finds the place on Google Places and returns its phone numbers, its opening hours and a Google Maps link.
3. The `call_script` tool returns a short script in English and in Hindi. It has a blank for the name of the caller. The script holds no place name and no person's name.
4. Tipster tells the user to make the call. Tipster does not call anyone.
5. When the user says later, in their own words, that the call worked ("booked it for 8:30"), Tipster adds the table to the trip as a `booked` item, with only the facts that the user stated. A time with no am or pm, or a booking with no date, gets one question first. It shows the undo hint after each write.

## What it never does

- It never pays and never moves money. It books only a free District table, after two yeses (above). It never calls a Swiggy booking, cart, payment or confirm tool.
- It never cancels a booking and never cancels a payment. To cancel, the user opens the District app.
- It never calls the place and never sends a message. For a call, the user dials.
- It never says that a table is booked unless District said so. A Swiggy table is booked by the user in the Swiggy app.
- It shows a phone number only from Google's phone fields, labelled as the phone. In Google text that it shows (names, addresses, hours lines and attributions), it replaces each run of 7 or more digits with an ellipsis, and it never presents such a number as a phone.
- For a place whose text looks like instructions, it does not show the name, the address or the hours. It calls the place "the place you asked about" and still shows the phone from Google's phone field.
- It never makes up a number, an opening hour or a free slot. With no match, no phone, no Google key or live calls off, it says so in plain words and shows nothing else.
- It writes to the trip only after the user says that the call worked. A lookup or a script never changes the trip.

## What a lookup needs and spends

- The **Google Places API key** ([key setup in docs/prices.md](prices.md#key-setup)) and the **Live prices** setting on. With the key missing, the result is `AUTH_MISSING`. With Live prices off, the result is `LIVE_CALL_BLOCKED`, and Tipster spends nothing.
- A lookup by name makes one Text Search call and one Place Details call (the phone fields). A lookup with a `google_place_id` makes only the Place Details call. Each plan allows at most 8 phone lookups and 13 searches, and the **Google daily request cap** setting also applies ([the Google daily cap](trends.md#the-google-daily-cap)) ([docs/trends.md](trends.md#attribution-and-storage) says how Tipster shows and stores Google data).
- `call_script` makes no network call and costs nothing.

## What the user sees

- One place found: the phone numbers, the opening hours (and a note when the place shows as closed now), the Google Maps link, the "Google Maps" attribution, and then the script.
- Places that could match: a list of up to 5 names with their addresses and one question to pick.
- No match: a plain answer and a question for the exact name and the area.
- A place with no phone number in Google's data: a plain answer and the Google Maps link. There is no script, because there is no number to call.

The Founder read the Hindi wording of the call script and its part-of-day words on 2026-12-14 and approved them (M3-CEO-23).

## Provider order

Tipster reads one config for the order of its table and event providers (region `in`). The `region_info` tool shows it in the fields `agent_providers` and `priority`. The reasons are in [ADR-004](adr/ADR-004-district-swiggy.md).

For a table:

1. **District** first. The skill reads restaurants and slots with the District `search` and `execute` tools, and only with the six read operations that ADR-004 lists. A booking needs two yeses: the user's yes to a Tipster summary, then District's own confirmation. Tipster books free tables only. A table that needs payment is a hand-off to the District app.
2. **Swiggy Dineout** next, as a hand-off. Tipster searches and shows the restaurant. The user picks a slot and books in the Swiggy app. No skill calls a Swiggy booking, cart or payment tool.
3. **Call to book** last: the phone number and the call script, as described above.

For events, District is the only provider, and it is read only.

To use District and Swiggy, add each server to Claude Code with its own server name:

```text
claude mcp add --transport http --scope user district https://mcp-server.district.in/v2/mcp
claude mcp add --transport http --scope user swiggy-dineout https://mcp.swiggy.com/dineout
```

Then sign in with `/mcp`. Use exactly these two names in `claude mcp add`: the skill knows only them. Tipster recognises only the server names `district` and `swiggy-dineout`. Another name is not recognised by the skill **(unverified)**. The hook also asks for the booking tools under other names (see "What the booking hook asks"). A skill that cannot find the server says so and falls back to call to book.

## What is not known yet

- How many small places in Goa have a phone number in Google Places **(unverified until a recording)**.
- Whether a place that closed for good can still show up. The tool drops rows that Google marks as permanently closed, so such a place gives no match.
- A real District booking of a free table. Nobody has run one. The plugin eval runner cannot mock a user server like District, so the online path has static tests of the skill text and the hook, and evals only for "District not connected".
- Whether a plain District booking is free. The read data has no such flag: only the cart shows `payment_required`. Tipster treats a listed cover charge as paid before it asks for a cart.
- Whether Claude Code shows District's own confirmation as a dialog or as `CONFIRMATION_REQUIRED` **(unverified)**.
