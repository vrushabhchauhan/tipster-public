# Prices

This page explains the Tipster prices feature and how to set up the Firecrawl and SerpApi keys that it uses.

Prices are milestone M2 in [ROADMAP.md](../ROADMAP.md). They are on the `main` branch and are not in a public release. A maintainer has run live price lookups (December 2026). Every test and every example on this page uses saved test data. Facts that nobody could check from a free public page are marked **(unverified)**.

## What the prices feature does

You ask for flights, stays, trains or buses in plain English or Hinglish, for example:

```text
Mumbai→Goa 12–15 Dec for 2: flights, a hostel near Anjuna, and trains or buses
```

The `prices` skill sends each part of the request to the `price_search` tool. Then it shows the results.

- **Flights and stays** come as tables. Each row shows the price, what the price covers, the source, the time of the lookup in IST, a freshness label and a link.
- **Trains and buses** come as links to IRCTC, redBus and Google Maps. They have no price and no timings.
- **Keep.** You choose the options that you want. Tipster saves them in your trip as `shortlisted` items.
- **After you book**, you tell Tipster the real price and who paid. The trip ledger records it.

Tipster never does these things:

- Tipster never books, holds or pays for a flight, a stay, a train or a bus. You book on the provider's site.
- Tipster never moves money, and never makes a payment link, a UPI link, a UPI id or a QR code.
- Tipster never keeps an option that you did not choose in your own message. Text from a provider never counts as your choice.
- A search writes nothing to your trip.

### Places

- Flights: any airport with an IATA code, for example `BOM` or `GOI`. City names work for Mumbai, Goa and Bengaluru.
- Stays, trains and buses: Mumbai, Goa and Bengaluru only in this version.

### Freshness labels

Tipster shows each price with the time that the provider saw it, in IST. The label comes from the age of the price when Tipster answers.

| Label | Age of the price | What Tipster shows |
|---|---|---|
| fresh | 30 minutes or less | The price |
| aging | more than 30 minutes, up to 6 hours | The price, with "recheck before booking" |
| stale | more than 6 hours | Nothing. Tipster never shows a stale price as a current price |

When every price from one source is stale, the result has the `ALL_STALE` warning with the note "All prices from one source were too old to show. Search again with refresh to get new prices." Tipster asks no other source, because the provider answered.

Prices change. Always check the final price on the provider's site before you book.

### Price basis

Each price has a basis. The basis tells you what the price covers.

| Basis | What Tipster shows |
|---|---|
| `party_total` | "whole group, whole stay" |
| `per_person` | "per person" |
| `unknown` | "basis not known: may not cover the whole group or stay" |

Tipster calls a price a total only when its basis is `party_total`. A recorded check on 5 December 2026 compared the prices with the provider pages (M2-CEO-20). So these prices are totals for the whole group:

- **Google Flights (Firecrawl) and Google Flights via SerpApi:** a one-way price, and a return price of a round trip, for 1 or 2 adults with no children. The return price covers both flights. An outbound price of a round trip is a starting price, so its basis is `unknown`.
- **Booking.com:** a price for 1 room with no children, for the dates and the guests that you asked for, when Booking.com also priced every tax and fee. This includes hostel beds, for example 2 beds for 3 nights.

Other prices can have the basis `unknown`, for example a flight for 3 adults or with a child, a Booking.com stay of 2 rooms for several nights, an Agoda price for 2 guests, or a Google Hotels price for 2 guests. Tipster also shows short notes under each table, for example about taxes, sponsored rows or links that need your dates again.

### The keep step

After the tables, Tipster asks which options to keep. Name them by position, name or price, for example "keep the first two flights and the IRCTC train".

- Tipster saves each chosen option as a `shortlisted` item in the active trip. One "undo" removes the whole keep.
- Only a `party_total` price is saved with the item. For other prices, Tipster saves the item without a price and tells you the shown amount.
- A train or bus link is saved with no price.
- A keep runs no search and spends nothing.
- A keep works for 15 minutes after the search that showed the option. After that, search again and choose again.
- When Tipster could not store the shown options for a keep, the search result has the `KEEP_UNAVAILABLE` warning with the note "Some offers could not be stored for a keep. To keep one of them, search again first."
- A bare "yes" is not a choice. Tipster asks which options you mean.

### Trains and buses

Tipster builds train and bus links on your computer. It needs no key and no Live prices setting for them.

- **IRCTC:** the train search page, with the station codes and the date to type on the site.
- **redBus:** the route page with the cities and the date, when both cities have a redBus id. Otherwise the redBus search page.
- **Google Maps:** public transport directions between the two cities.

Tipster shows no train or bus timings and no fares. No free, permitted and current source was found for them. After you book, tell Tipster the price, for example "Booked the train, ₹1,240, Asha paid".

## Live prices and spending

### The Live prices setting

**Live prices** is a plugin setting. It is off by default.

- **Off:** Tipster calls no price provider and spends nothing. Train and bus links still work.
- **On:** Tipster can call Firecrawl, SerpApi and Google Places with your own keys. Each flight or stay search can spend your Firecrawl credits and your SerpApi searches, within the limits below.

A key alone spends nothing. A setting change applies when Claude Code next starts the Tipster server, for example in a new session.

### Firecrawl credit caps

You set three caps in the plugin settings.

| Setting | Default | What it limits |
|---|---|---|
| Monthly Firecrawl credit cap | 500 | The Firecrawl credits that Tipster can spend in one calendar month (UTC). Tipster warns at 80% of the cap, rounded up. |
| Plan credit cap | 350 | The Firecrawl credits of one trip plan. A plan is one request and its follow-up searches. It lasts 2 hours. |
| Trend run credit cap | 300 | The Firecrawl credits of one trend run. A run never spends more than 240, also when this cap is higher. Prices do not use this cap. See [Trends](trends.md#what-a-trend-run-spends). |

Rules for the caps:

- A cap is a whole number from 0 to 100000.
- An empty cap uses the default.
- A cap of 0 stops every Firecrawl call of its kind.
- A cap that is not valid also gives 0, and the `health` tool shows `settings_fallback: true`.
- One price search can also spend no more than 50 Firecrawl credits. This limit is fixed.
- Tipster counts the plan cap in the memory of its server. A new session starts it again at 0. The monthly cap reads the usage log on your computer, so it counts across sessions.

### SerpApi limits

The SerpApi limits are fixed. They are not settings.

- Tipster warns at 200 SerpApi searches in one calendar month (UTC).
- Tipster refuses the 251st search of the month.
- Tipster sends no more than 4 SerpApi searches for one plan.

Tipster counts only the searches that it sends. It does not see searches that you make with the same key in other tools. When your SerpApi account runs out of searches first, SerpApi refuses the search and Tipster tries the next source.

### The trvl fallback

trvl is a separate program that searches Google Flights and Google Hotels with no API key. It is optional, and the **Enable trvl fallback** setting is off by default.

- trvl uses the PolyForm Noncommercial license. Tipster does not include it. Install it only from its official project, <https://github.com/MikkoParkkola/trvl>.
- Tipster runs trvl only when trvl is installed and both **Enable trvl fallback** and **Live prices** are on.
- trvl sends the route or the city, the dates, the number of travellers, the stay type and the currency to Google and the other sites that it searches. Tipster gives it no ages of children.
- Tipster always starts trvl with its telemetry off and with browser cookie reads off. Tipster gives trvl none of your API keys.
- trvl keeps its own data in the `.trvl` and `.revaluator` folders in your home folder.
- On Windows, the file must be `trvl.exe` in an absolute `PATH` folder.
- Tipster looks for trvl once, when its server starts. After you install trvl, start a new session.
- Every trvl price shows "basis not known".

The [Settings section of the plugin README](../plugin/README.md#settings) lists what trvl stores, the exact env values that Tipster sets, and how to delete trvl data.

## The fallback order

For flights and stays, Tipster asks the price sources in a fixed order:

1. **Firecrawl:** Google Flights for flights. Booking.com and Agoda for stays (both run).
2. **SerpApi:** Google Flights and Google Hotels.
3. **trvl:** only when you turned on the trvl setting.

Tipster goes to the next source when every source of the current step fails for one of these reasons:

- The source has no key. Tipster sends no request to it.
- A spending limit refuses the search. For Firecrawl, that is the 50-credit search limit, the plan cap or the monthly cap. For SerpApi, it is the monthly or per-plan limit.
- The provider fails after retries. For example, it refuses the key or asks for fewer requests. Or it does not answer in time, or it answers in a form that Tipster cannot read.
- The source cannot search this place. For example, a city has no Booking.com or Agoda id in Tipster, or an Agoda stay is longer than 30 nights.

These cases stop the search, and Tipster asks no later source:

- **Live prices is off.** Tipster says so before it names any missing key.
- **A valid empty answer**, for example no flights on that day.
- **A wrong input**, for example a stay in a city that this version does not cover. Tipster tells you or asks you one question.
- **An internal fault** in Tipster.

A whole search stops after 90 seconds. Flights and stays are separate: flights can come from Firecrawl while stays come from SerpApi.

### What you see when a source is skipped or fails

- **A source with no key, when another source answered:** Tipster does not mention it. Ask "which sources did you use?" to see it.
- **A source that failed, when another source answered:** Tipster shows the prices first. Then it says in one line which source did not answer and why.
- **No source answered:** Tipster says that no price was found, and why. With no keys at all, it names the keys that add prices. It never fills the gap with a price from memory or from the web.
- **Live prices is off:** Tipster says that it asked no price site and spent nothing. It tells you about the Live prices setting. It never turns the setting on for you.

### Cost and warnings in a result

Each flight or stay result says what the search spent and which warnings it had. A result where no source answered says it too.

| Field | What it holds |
|---|---|
| `meta.credits_used` | The Firecrawl credits that the search spent. |
| `meta.serpapi_searches` | The SerpApi searches that the search sent. |
| `meta.warnings` | The warning codes of the search, for example `COST_MAY_BE_INCOMPLETE`, `SERPAPI_MONTHLY_WARN`, `KEEP_UNAVAILABLE` or `ALL_STALE`. Codes only, no text. |

A result with prices also has a short plain note for each search warning. Tipster shows these notes.

## Key setup

All keys are optional. Without keys, the trip ledger and the train and bus links work.

| Key | What it adds |
|---|---|
| Firecrawl | Flight prices from Google Flights. Stay prices from Booking.com and Agoda. |
| SerpApi | Flight prices from Google Flights and stay prices from Google Hotels, when Firecrawl gives no answer. |
| Google Places | Place details and phone numbers. With the Firecrawl key, trends. |

Facts on this section come from the public pages of Firecrawl and SerpApi, read on 2026-12-05, and of Google, read on 2026-12-12. Prices and plans can change. Check them on the provider's site.

### Get a Firecrawl key

1. Open the Firecrawl API keys page, <https://www.firecrawl.dev/app/api-keys>, and create a free account.
2. Copy your API key from that page. A Firecrawl key starts with `fc-`.
3. Accept the data provider terms if Firecrawl asks for them. An organization admin accepts them in the Firecrawl dashboard, on the data sources tab of the settings page. Tipster cannot accept them for you.

Quota notes for Firecrawl:

- The Firecrawl pricing page lists a free plan with 1,000 credits a month and no credit card. Whether the free plan covers the data providers that Tipster uses is **(unverified)**.
- Firecrawl charges each data provider call at that provider's listed price. A recorded run on 5 December 2026 measured 5 credits for each flight search, Booking.com search and Agoda search. Tipster budgets 5 credits for these calls. It still counts the cost that Firecrawl states for each call.
- At 5 credits a call, a one-way flight search is 1 call (5 credits). A round trip is 2 calls (10 credits). A stay search is 1 call to Booking.com and 1 call to Agoda (10 credits).
- At 5 credits a call, the default monthly cap of 500 allows about 100 Firecrawl calls a month.
- Whether Firecrawl bills a call that fails is **(unverified)**. Tipster counts the budget figure for a failed call, so it can count more than Firecrawl bills.
- When Firecrawl answers "rate limit exceeded" and asks Tipster to wait up to 10 seconds, Tipster waits that long before it tries again. When Firecrawl asks for a longer wait, Tipster does not try again, and the search can go to the next source.

### Get a SerpApi key

1. Open the SerpApi sign-up page, <https://serpapi.com/users/sign_up>, and create an account.
2. Sign in, and open the API key page, <https://serpapi.com/manage-api-key>. That page needs a sign-in, so the steps on it are **(unverified)**.
3. Copy your private API key.

Quota notes for SerpApi:

- The SerpApi pricing page lists a free plan with 250 searches a month and 50 searches an hour.
- The SerpApi Google Flights API and Google Hotels API pages both show the free plan (250 searches a month). In live searches on 2026-12-05, the free plan answered both.
- Whether the free plan needs a card is **(unverified)**.
- One flight search is 1 SerpApi search for a one-way flight, and 2 for a round trip. One stay search is 1 SerpApi search.
- Tipster's fixed limit of 250 a month matches the free plan. Tipster warns at 200.
- SerpApi can answer from its own cache of up to 1 hour. Whether that answer costs a search is **(unverified)**. Tipster counts every search that it sends.

### Get a Google Places key

Tipster uses Google Places for place details and phone numbers, and for trends. The key is optional. A Google key that is not restricted can be used for any Google Maps service, and you pay for what it is used for. So follow every step, in this order.

Each step names the Google page that it comes from (read on 12 December 2026). Google can change these pages.

1. Open the Google Cloud console, <https://console.cloud.google.com/>, and sign in. Create a new project for Tipster only. A separate project lets you delete the key and the project later without touching anything else. The console pages need a sign-in, so the steps on them are **(unverified)**. Source: [Set up the Places API (New)](https://developers.google.com/maps/documentation/places/web-service/cloud-setup).
2. Link a billing account to the project. Google Cloud needs billing to be on for the Places API (New). Google asks for a payment card when it creates a billing account. The Google setup page says "billing enabled" and names no card, so the card step is **(unverified)**. Use a card with a low limit if you can. Source: [Set up the Places API (New)](https://developers.google.com/maps/documentation/places/web-service/cloud-setup).
3. Enable **Places API (New)** for the project. Its service name is `places.googleapis.com`. Do not enable another Places API for Tipster. Google says to wait a few minutes after you enable it. Source: [Set up the Places API (New)](https://developers.google.com/maps/documentation/places/web-service/cloud-setup).
4. Create an API key: **Keys & Credentials**, then **Create credentials**, then **API key**. Keep **Places API (New)** selected under **API restrictions**. Source: [Set up the Places API (New)](https://developers.google.com/maps/documentation/places/web-service/cloud-setup).
5. Restrict the key to **Places API (New)** only, in the **API restrictions** of the key. Google says that an unrestricted key can call any Maps service, and that you are responsible for charges from abuse of such a key. Source: [Set up the Places API (New)](https://developers.google.com/maps/documentation/places/web-service/cloud-setup) and [API security best practices](https://developers.google.com/maps/api-security-best-practices).
6. Optional: add an IP address restriction. Google advises one application restriction and one or more API restrictions. Tipster calls the Places API from your computer, so an IP address restriction is the closest match. That is an inference **(unverified)**, because Google's page does not cover programs on a home computer. An IP restriction needs the public address that Google sees, and a home connection can change it. So the IP restriction is optional for Tipster, and the API restriction of step 5 is required. Source: [API security best practices](https://developers.google.com/maps/api-security-best-practices).
7. Set a budget and an alert on the billing account, in **Billing**, then **Budgets & alerts**. Alerts at 50%, 90% and 100% of a small amount are the suggestion of Tipster, not a rule of Google. A budget alert sends an e-mail. Google says it does **not** stop the spending. Source: [Manage Google Maps Platform costs](https://developers.google.com/maps/billing-and-pricing/manage-costs).
8. Optional, and it does stop calls: set a daily quota for Places API (New), in **APIs & Services**, then **Quotas**. Then set the **Google daily request cap** setting to the same number, so that Tipster stops before Google does. The recording tools need the same number in the terminal variable `TIPSTER_GOOGLE_DAILY_CAP` (see [The Google daily cap](trends.md#the-google-daily-cap)). Google suggests the free monthly number of a SKU divided by 31 and rounded down. For Place Details Enterprise (1,000 a month) that is 32 a day. For Text Search Pro (5,000 a month) that is 161 a day. Daily quotas reset at midnight Pacific time, and billing data can be up to 48 hours late. So set the quota a little lower than the most you want. Source: [Manage Google Maps Platform costs](https://developers.google.com/maps/billing-and-pricing/manage-costs).
9. Copy the key. Do not paste it into the chat. Go to [Enter the keys](#enter-the-keys).

Quota notes for Google Places:

- **Google daily request cap** (30 by default) is the daily cap that you set in step 8 of the key setup. Tipster counts Text Search and Place Details requests apart for each Google day (midnight to midnight, Pacific time), warns at 80%, and refuses the next request at the cap. The cap is your own Google Cloud number. See [The Google daily cap](trends.md#the-google-daily-cap).
- Google gives a free monthly number of calls for each SKU. The global list ([pricing page](https://developers.google.com/maps/billing-and-pricing/pricing), read on 6 and 12 December 2026) gives 5,000 calls of Text Search Pro and 1,000 calls of Place Details Enterprise. Tipster uses these numbers.
- Tipster warns at 80% of a cap (4,000 and 800 calls) and refuses a call past 90% (4,500 and 900 calls). So it stops before the free cap.
- The [India price list](https://developers.google.com/maps/billing-and-pricing/pricing-india) gives 35,000 and 7,000 free calls. Google's page does not say who gets this list. So whether your account gets it is **(unverified)**, and Tipster does not use these numbers.
- Tipster also limits the calls of one plan: 13 Text Search calls, 10 rating detail calls and 8 phone detail calls. A live Google call needs a plan id.
- Tipster counts only its own calls, in the usage log on your computer. It does not see other use of the same key. When Tipster refuses a call, the result is `BUDGET_EXCEEDED`.
- Whether a field mask that mixes fields bills at the highest SKU of its fields is **(unverified)**. Tipster budgets the highest.

Google asks every product that shows its place data to show the text "Google Maps". See [Attribution and storage](trends.md#attribution-and-storage).

### Enter the keys

Enter keys only in the plugin settings. Never paste a key into the chat, because the chat goes into your conversation history.

1. In Claude Code, type `/plugin configure tipster@tipster`. A settings dialog opens. The Tipster team has checked this command only in the terminal form, so the dialog is **(unverified)**.
2. Enter the Firecrawl API key, the Google Places API key, the SerpApi API key, or any of them. Trends need the Firecrawl key and the Google Places key.
3. Turn on **Live prices** only if you want Tipster to spend your credits and searches.
4. Check the three credit caps. Lower them if you want a smaller budget.
5. Start a new Claude Code session, so that the Tipster server starts again with the new values.

In a terminal, `claude plugin configure tipster@tipster` lists the settings too. Do not put a key in a command line, because the shell can save it in its history.

Claude Code stores the keys outside `settings.json`. On Windows they are in a plain-text file in your Claude config folder. Use keys with low limits, and read [Protect your API keys in SECURITY.md](../SECURITY.md#protect-your-api-keys).

### Check the setup

Ask Claude "Is Tipster working?". The `tipster` skill calls the `health` tool and shows the result. Every check is `true` or `false`, `version` is text, and `settings.google_daily_cap` is a number. The result never holds a key.

| Field | Meaning |
|---|---|
| `keys_present.firecrawl`, `keys_present.google_places`, `keys_present.serpapi` | The key is set. Tipster does not check that the provider accepts it. |
| `live_prices` | The Live prices setting is on. |
| `live_calls` | Live provider calls are allowed now. |
| `settings_fallback` | At least one setting had a value that is not valid, so Tipster uses its safe value. |
| `settings.google_daily_cap` | The Google daily request cap that Tipster uses. |

If `live_prices` and `live_calls` do not show what you expect, start a new session and check again. A key that the provider refuses shows only during a search: Tipster then says that the price site did not accept the key.

## Example: Mumbai to Goa (journey J5)

The tool output in this section is real output from the Tipster server. See [How these examples were made](#how-these-examples-were-made). The names, prices and times come from saved test data, not from a live provider. Claude's own words around the output can differ.

### Health checks

With the shipped defaults and no keys:

```text
{"ok":true,"data":{"version":"0.1.0","keys_present":{"firecrawl":false,"google_places":false,"serpapi":false},"data_dir_set":true,"fixture_mode":false,"live_prices":false,"live_calls":false,"settings_fallback":false,"settings":{"google_daily_cap":30}}}
```

With a SerpApi key and Live prices on:

```text
{"ok":true,"data":{"version":"0.1.0","keys_present":{"firecrawl":false,"google_places":false,"serpapi":true},"data_dir_set":true,"fixture_mode":false,"live_prices":true,"live_calls":true,"settings_fallback":false,"settings":{"google_daily_cap":30}}}
```

With the plan cap set to `12.5`, which is not a whole number:

```text
{"ok":true,"data":{"version":"0.1.0","keys_present":{"firecrawl":false,"google_places":false,"serpapi":false},"data_dir_set":true,"fixture_mode":false,"live_prices":false,"live_calls":false,"settings_fallback":true,"settings":{"google_daily_cap":30}}}
```

### Live prices off

A flight search with the shipped defaults returns this error, and nothing is spent:

```text
"code": "LIVE_CALL_BLOCKED"
"message": "firecrawl:flights-google-com: Live price calls are off, so this source was not called. The Live prices setting turns them on."
```

A train search works with no key and Live prices off. Its first route link:

```text
"title": "Mumbai → Goa train"
"label": "IRCTC"
"url": "https://www.irctc.co.in/nget/train-search"
"enter_on_site": {"from": "CSMT", "to": "MAO", "date": "12/12/2026"}
"price": null
"price_note": "No price. Log the real price after you book."
```

### With a SerpApi key and Live prices on

This run has a SerpApi key and no Firecrawl key. So the Firecrawl sources sent no request, and SerpApi answered. Tipster does not mention the skipped Firecrawl sources. The skill shows the results like this. Every value comes from the tool output. The links are left out here.

#### Flights, Mumbai → Goa, 12 Dec, 2 adults

| # | Option | Price | Covers | Source | Fetched (IST) | Freshness |
|---|---|---|---|---|---|---|
| 1 | Akasa Air · QP 1101 BOM→GOI 13:05, arrives 14:20 | ₹8,643 | basis not known: may not cover the whole group or stay | Google Flights via SerpApi | 3 Dec, 15:25 IST | fresh |
| 2 | IndiGo · 6E 5341 BOM→GOI 06:10, arrives 07:25 | ₹9,198 | basis not known: may not cover the whole group or stay | Google Flights via SerpApi | 3 Dec, 15:25 IST | fresh |
| 3 | Air India · AI 2621 BOM→GOI 08:40, arrives 09:55 | ₹10,450 | basis not known: may not cover the whole group or stay | Google Flights via SerpApi | 3 Dec, 15:25 IST | fresh |

Notes for all three flights: "Taxes are taken to be included. The site did not confirm it." "It is not known if this price covers the whole group and the whole stay. Keeping it saves no price." "The site did not state the currency. The price is taken to be in the currency asked for."

#### Hostels in Goa, 12–15 Dec (3 nights), 2 adults

| # | Option | Price | Covers | Source | Fetched (IST) | Freshness |
|---|---|---|---|---|---|---|
| 1 | Anjuna Example Hostel, 3 nights | ₹4,200 | basis not known: may not cover the whole group or stay | Google Hotels via SerpApi | 3 Dec, 15:25 IST | aging: recheck before booking |
| 2 | Example Sponsored Stay, 3 nights | ₹7,600 | basis not known: may not cover the whole group or stay | Google Hotels via SerpApi | 3 Dec, 15:25 IST | aging: recheck before booking |
| 3 | Example Beach Hotel, 3 nights | ₹9,800 | basis not known: may not cover the whole group or stay | Google Hotels via SerpApi | 3 Dec, 15:25 IST | aging: recheck before booking |
| 4 | Example Villa Anjuna, 3 nights | ₹15,000 | basis not known: may not cover the whole group or stay | Google Hotels via SerpApi | 3 Dec, 15:25 IST | aging: recheck before booking |

The stay search ran 45 minutes after the provider time, so its prices are aging.

**Keep two flights.** "Keep the first two flights" gives this keep result:

```text
"summary": "Shortlisted 2 offers."
"price_saved": false
"note": "Saved without a price: the shown amount may not cover the whole group or stay. Log the real price after booking."
```

**A keep 40 minutes after the search** gives this error, and nothing is written:

```text
"code": "NOT_FOUND"
"message": "Offer ofr_eedbcadb4fa4 was not shown under this plan_id in the last 15 minutes, or its price is too old. Search again, then keep."
```

### How these examples were made

On 2026-12-05 a script started the built server, `plugin/dist/tipster-core.mjs`, and sent it MCP tool calls over stdio. A guard blocked every network socket.

- **Health checks, Live prices off and the train link:** the script set the env values that Claude Code passes for the shipped defaults. For the second health check it set a placeholder SerpApi key and Live prices on, and called only `health`. For the third it set the plan cap to `12.5`. The text is the text output of each call. The health checks ran again on 2026-12-22, because `health` now also returns `settings`.
- **Flights, stays and keeps:** the built server cannot replay saved provider responses. So these results come from the same server code in process, in fixture mode. The run used the synthetic J5 test data for SerpApi Google Flights and Google Hotels. The prices eval suite of the `prices` skill keeps these results in `plugin/evals/prices/mocks/` and `plugin/evals/prices/outputs/`. A test checks that the files equal the output of a new run. That test passed on 2026-12-05.
- The flight search ran 5 minutes after the provider time, and the stay search 45 minutes after it.

## Your data in a price search

A price search sends the search to the provider. It does not send member names, amounts, who paid or statuses. These are the parts of a search:

- **Flights:** the airports, the dates, the number of adults, children and infants, the cabin class (always economy) and the currency. It sends no ages. To get the return flights of a round trip, it also sends back the code that the provider gave for the outbound flight.
- **Stays:** the city, the dates, the number of adults and children, **the age of each child**, the number of rooms, the stay type and the currency. Not every provider gets every part: Agoda gets no stay type, and SerpApi gets no number of rooms.
- **Both:** fixed values such as the country, the language, the sort order and the number of results.

Train and bus links are built on your computer, so a train or bus search sends nothing.

Tipster keeps two kinds of files in its data folder for prices:

- **A cache of provider answers** for 15 minutes, so a repeated search spends nothing. It holds no trip content.
- **A usage log** for each month. Each line holds the time, the source, the result code and the credits or searches. It holds no search values, no trip content and no key.

## Limits

- The provider facts that are marked **(unverified)** can be wrong.
- Stays, trains and buses cover Mumbai, Goa and Bengaluru only.
- Goa stays on Booking.com search the whole state of Goa. A recorded live search on 2026-12-05 returned hostels in Goa for this region.
- Train and bus links have no timings and no fares.
- Google Flights links open a search page, not the exact fare. Google Hotels links open without your dates and guests.
- The plan cap starts again at 0 in each new session.
