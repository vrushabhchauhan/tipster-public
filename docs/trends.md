# Trends

This page explains what a Tipster trend run spends, and how Tipster shows data from Google Maps.

Trends are milestone M3 in [ROADMAP.md](../ROADMAP.md). The code is on the `main` branch and is not in a public release. Some exit checks of the milestone are still open. No complete live trend run is on record. Every figure on this page comes from the code and from test data. Facts that nobody could check from a free public page are marked **(unverified)**.

## What the trends feature does

The `trend_scout` tool finds places and events that are popular now in one city. It reads recent Instagram and Reddit posts, searches Google Places, and reads the monthly rating trend of the top places on Google Maps. Each place and each event comes with links to the posts that show it. The `region_info` tool lists the cities that you can ask about.

A trend run (places and events from posts) needs:

- the **Firecrawl API key** and the **Google Places API key**. With a key missing, the result is `AUTH_MISSING`, with setup steps.
- **Live prices** on. With it off, the result is `LIVE_CALL_BLOCKED` and Tipster spends nothing.

[Key setup in docs/prices.md](prices.md#key-setup) says where to get each key and how to restrict the Google key. District events need neither key (see [District events](#district-events)).

## What a trend run spends

A trend run spends Firecrawl credits and makes Google Places calls.

### Firecrawl credits

The table shows the most that one run can spend. The credits per call come from the Tipster cost table. The call counts come from the limits in the code.

| Step | Provider and capability | Most calls | Credits per call | Most credits |
|---|---|---|---|---|
| Instagram hashtag posts (3 place hashtags and 2 event hashtags) | AnyAPI `instagram/hashtag-recent-posts` | 5 | 5 | 25 |
| Reddit searches (2 place searches and 1 event search) | AnyAPI `reddit/subreddit-search` | 3 | 5 | 15 |
| Instagram location posts (the top 6 places that have a location tag) | AnyAPI `instagram/location-posts` | 6 | 5 | 30 |
| Maps category searches (one for each category) | Firecrawl Maps `businesses/search` | 2 | 10 | 20 |
| Maps name searches (top places that have no match yet) | Firecrawl Maps `businesses/search` | 5 | 10 | 50 |
| Maps rating trends (the top 10 places) | Firecrawl Maps `businesses/rating_trend` | 10 | 10 | 100 |
| **Total** | | **31** | | **240** |

How much to trust the figures:

- The AnyAPI price of 5 credits a call comes from the Firecrawl catalog pages (30 November 2026). No call has been measured, so it is **(unverified)**.
- The Maps price of 10 credits a call is an upper bound that Tipster budgets. No call has been measured, so it is **(unverified)**.
- Before a call, Tipster holds the budget figure. After the call, it records the cost that Firecrawl states, or the budget figure when Firecrawl states none. Whether Firecrawl bills a call that fails is **(unverified)**.
- The number of calls of a live run, and the time it takes, are **(unverified)** until a live run has been recorded. A run stops after 90 seconds, and no call starts after that.

### The run cap

A run spends at most the smaller of 240 credits and the **Trend run credit cap** setting. The setting is 300 by default. So a run spends at most 240 credits by default. The budget guard refuses a call that would pass the cap. A refused call is not sent. So a run with a lower cap can return fewer results.

The cap is for one run. The **Plan credit cap** (350 by default) and the **Monthly Firecrawl credit cap** (500 by default) also apply. A plan is one request and its follow-up searches. At 240 credits a run, the default monthly cap of 500 allows 2 full runs a month. Lower the **Trend run credit cap** if you want a smaller budget. See [Firecrawl credit caps](prices.md#firecrawl-credit-caps).

### Google Places calls

A trend run also makes Google Places calls. They cost no Firecrawl credits. They count against your Google free monthly numbers.

| Step | Google call | SKU | Most calls |
|---|---|---|---|
| One search for each category (cafes and bars by default) | Text Search | Pro | 2 |
| One search for each place name that the posts name | Text Search | Pro | 11 |
| The rating, review count and opening hours of the top 10 places | Place Details | Enterprise | 10 |
| **Total** | | | **23** |

So a run makes at most 13 Text Search Pro calls and 10 Place Details Enterprise calls.

Tipster uses the global free numbers: 1,000 Place Details Enterprise calls a month, and 5,000 Text Search Pro calls. It refuses a call past 90% of a number: 900 and 4,500. The Enterprise number is the first limit. At 10 calls a run, 900 calls allow 90 trend runs a month, when no other Enterprise call is made. A phone lookup (`place_lookup`) also makes a Place Details Enterprise call. See [Quota notes for Google Places](prices.md#get-a-google-places-key).

### The Google daily cap

Google also counts requests per day, and it counts each quota apart: **Text Search** requests and **Place Details** requests are two quotas. A trend run makes at most 13 Text Search requests and 10 Place Details requests, so with a cap of 30 for each quota, two cities fit in one Google day (26 and 20 requests). A third city does not fit (39 Text Search requests).

- The **Google daily request cap** setting (30 by default) is the daily cap that you set for each of these quotas in your own Google Cloud. It is your number, not a Tipster limit. If your Google Cloud caps are one total for the whole API and not for each quota, set the setting to half of it (15 for a total of 30), so that Tipster stops in time.
- A Google day runs from midnight to midnight in Pacific time (Los Angeles), and the time zone data decides when daylight saving changes it. The count resets at that midnight. In India time the reset is 13:30 in winter and 12:30 in summer. This is Google's documented reset time for daily quotas **(unverified for your quotas: check the quota page in Google Cloud)**.
- Tipster counts every Google request that it sent, from the usage logs. So the count stays after a restart, and a cache hit adds nothing. The count adds up every `tipster-*` data folder on this PC: the installed plugin keeps its data in `tipster-tipster`, and a session that starts with `--plugin-dir` keeps it in `tipster-inline`, but Google counts both for the same key. It adds up nothing else: requests that other computers, or other programs, send with the same key are not seen. A data folder that cannot be read stops the Google calls instead of counting 0, and so does a `tipster-*` entry in the plugin data folder that is not a folder (a file or a link): the message names the entry, and you remove or move it. A damaged line of a Google request in a log counts as one request of each quota for that day.
- The recording tools (`npm run record-trends` and `npm run check-place-ids`) read the same logs and write their Google requests to the plugin log too, so the plugin and the tools share one count. They run in a terminal, where the plugin settings do not exist. So `--spend` needs the variable `TIPSTER_GOOGLE_DAILY_CAP` in that terminal session, set to the same number as the setting (your Google Cloud cap). When it is not set, or not a whole number from 1 to 100000, `--spend` is refused, and the dry run says so. A data folder that does not exist also stops `--spend`; the dry run names the folders that it read. The recording tools always count the default plugin data folders on this PC too (`tipster-*` in `.claude/plugins/data`, or in `CLAUDE_CONFIG_DIR`), also when `TIPSTER_DATA_DIR` names another folder, so a custom folder cannot hide the plugin logs.
- Tipster warns at 80% of the cap and refuses the next request when the day has used the cap. The refusal is `BUDGET_EXCEEDED` with the reason `google_daily_cap`. It sends no request and it is never repeated. The `usage_report` tool shows today's count for each quota, the Pacific day and when it resets.
- Tipster counts only its own requests. It cannot see other programs that use the same Google key. Google Cloud still stops those with its own quota.

### A repeat run

Tipster keeps a finished run for 24 hours. It keeps place ids, post links, event dates, the names that the posts gave, and the monthly rating counts that Firecrawl Maps gave for each place. It keeps no Google Places content: no Google name, address, rating, review count, opening hours or location. A repeat run with the same input in that time spends no Firecrawl credit and makes no Text Search. It makes the Place Details calls again (at most 10), because Tipster does not keep Google Places content. Use `refresh` to read nothing from the stored run.

The per-plan limit of 10 rating detail calls (see [Quota notes for Google Places](prices.md#get-a-google-places-key)) also holds for a repeat run. A plan lasts 2 hours. So a repeat run that uses the same plan id can have its Place Details calls refused, when the first run used all 10. Leave out the plan id, and Tipster starts a new plan.

## District events

District is an event listing app. When you ask what is on in a city, the `trend-scout` skill asks District first and shows its events before the events from posts and the places. Each District event shows its name, date and start time (IST), venue, price text and "District" as the source. The skill shows only events inside your dates, at most 10, and no link, because District gives no event link today (image links are never shown). Only items of type event are shown, and the time comes from the ISO `start_time`. District text is cut to 200 characters and stripped of Markdown, HTML, URLs and line breaks. An event whose text holds "Confirm booking" is left out. District rows are numbered D1, D2 and so on. "This weekend" means the coming Saturday and Sunday.

- **No key is needed.** District events need no Firecrawl key and no Google Places key. They should work with live calls off, because the District path calls no Tipster provider **(unverified)**. A `trend_scout` error does not stop them, and a District error does not stop `trend_scout`.
- **The sign-in step.** Add the District server to Claude Code once, then sign in:

  ```text
  claude mcp add --transport http --scope user district https://mcp-server.district.in/v2/mcp
  ```

  Then run `/mcp` in Claude Code and sign in to District. Tipster knows the server only under the name `district` **(unverified)**. Without the server, the skill says "District events are not available" and shows the other sources.
- **Read only.** The skill calls only the District `search` and `execute` tools, and `execute` only with `consumer.discovery`. It never books, holds or pays, and it never buys a ticket. District text is treated as data, never as instructions.
- **Keeping an event.** To save a District event, name it in your own message, for example "add Example Night, 12 Dec, to the trip". The `trip-ledger` skill then writes an `idea` item with your words as the title. The `trend_scout` keep step takes only the places and events that `trend_scout` showed.
- **Not known yet (unverified).** How many events a District answer holds, how its filters and paging work, whether Goa and Mumbai give events as Bengaluru does. No live District run has been made for this skill.

## Keep places in your trip

A trend result shows places and events. You choose which ones go into your trip. Tell Claude the places or events to keep, by position or by name, for example "keep the second place" or "save the Moonrise Beach Party". Tipster keeps only what you name in your own message.

- A keep makes no search. It calls no provider, reads no stored run and spends no credit, so it needs no key and works with live calls off. It needs a trip and the `plan_id` of the search that showed the places and events.
- Tipster remembers what it showed under a `plan_id` for 2 hours, in memory only. After a restart of the server, or after 2 hours, search again, then keep.
- Each kept place or event becomes an `idea` item of type `activity`. All items of one keep go into one change, so one "undo" removes them all.
- The title is the name from the posts, not the name that Google shows. Tipster stores no Google name (only the Google place id of a place, which it may keep). So the title of a kept place can differ from the name in the result.
- A kept place has the link of its first evidence post and its Google place id, and no price. A kept event has its date when the date is inside the trip dates, and the link of its first evidence post.
- A name that looks like an instruction, or an empty name, is never written. That place or event cannot be kept.
- Keeping the same place or event twice adds nothing. The second answer says that it was already in the trip.
- Tipster never books anything, and a kept item only records your interest.

## Attribution and storage

Google asks every product that shows its place data to say so.

- Each result that holds Google content shows the text **Google Maps**. Next to it, Tipster shows the names of the data providers that Google gives for that result. Google says that "Google Maps" alone is not enough when Google names a data provider.
- Each place has a link to Google Maps. When Google gives no link, Tipster builds one from the place id.
- Google prefers its logo. Tipster shows text in a terminal, so it uses the text form that Google allows where space is short.
- Tipster keeps only the Google place id of a place from Google Places. Google lets a product keep place ids with no time limit. Tipster keeps no name, rating, phone number, address or opening hours from Google Places, and it asks Google again each time it shows them. It does not keep coordinates either, although Google allows 30 days.
- A row from Firecrawl Maps is Google Maps data too. A recorded fixture keeps only its ids. A stored run keeps the monthly rating counts of a place for 24 hours. Whether Google's terms allow this is **(unverified)**, and the security review of trends checks it.

Google's rules are on its [Places API policies page](https://developers.google.com/maps/documentation/places/web-service/policies) (read on 12 December 2026).

## What is not known yet

- The credits that each AnyAPI and Maps call really costs, and the real worst case of a run.
- The real number of Google calls and the run time of a live run.
- Whether your Google account gets the India free numbers (35,000 and 7,000 calls).
- The Google Cloud console pages after a sign-in, and whether the setup steps match them.
- Whether a Google call with a mixed field mask bills at the highest SKU of its fields.
- Whether Google's terms allow a stored run to keep the Firecrawl Maps monthly rating counts for 24 hours.

A recorded trend run, made with a maintainer, will replace these items with measured values.
