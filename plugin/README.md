# Tipster

Tipster is a Claude Code plugin for group trip planning in India. It keeps a shared trip ledger, compares prices, finds trends and checks reservations.

It has six skills: `/tipster:tipster`, the router and `tipster-core` health check, `/tipster:trip-ledger`, the shared trip ledger (members, payments, booking status, checklist and who owes whom), `/tipster:prices`, flight and stay prices and train and bus links, `/tipster:trend-scout`, trending places and events in a city, `/tipster:reservation-check`, the phone number, the hours and a call script (English and Hindi) for booking a table by phone ([docs/reservations.md](../docs/reservations.md)), and `/tipster:trip-planner`, which plans a whole trip by calling the other skills ([Plan a trip](../README.md#plan-a-trip)). v0.1.0 ships only the offline trip ledger. Prices are in development for v0.2.0, and [docs/prices.md](../docs/prices.md) explains them. Trends are in development, and so is the call to book. Online booking checks are planned.

## Requirements

- Claude Code 2.1.295 or later.
- Node.js 22.19 or later. The native Claude Code installer does not install Node.js. Run `node --version` to check it.

## Install

Tipster has no published release yet. From a local clone, run these commands in Claude Code:

```text
/plugin marketplace add <path to the tipster clone>
/plugin install tipster@tipster
```

## Settings

Claude Code asks for these values when you enable the plugin. All API keys are optional. They are stored by Claude Code outside `settings.json`. On Windows this is a plain-text file in your Claude config folder, so use a restricted key.

| Setting | Default |
|---|---|
| Firecrawl API key | none |
| Google Places API key | none |
| SerpApi API key | none |
| Live prices | false |
| Monthly Firecrawl credit cap | 500 |
| Trend run credit cap | 300 |
| Plan credit cap | 350 |
| Google daily request cap | 30 |
| Enable trvl fallback | false |
| Default home city | none |
| Default currency | INR |

[Key setup in docs/prices.md](../docs/prices.md#key-setup) says where to get the Firecrawl, Google Places and SerpApi keys, how to restrict the Google key, how to enter the keys and how to check them with the `health` tool. [docs/trends.md](../docs/trends.md) says what a trend run spends.

**Live prices** is off by default. Then Tipster makes no provider call and spends nothing. When you turn it on, Tipster can call Firecrawl, SerpApi and Google Places with your own keys. It spends your Firecrawl credits within the three credit caps. The SerpApi limits are fixed and are not settings: Tipster warns at 200 and refuses at 250 searches a month.

**Google daily request cap** is the most Google Places requests that Tipster sends in one Google day (midnight to midnight, Pacific time) for each quota: Text Search and Place Details are counted apart, as Google counts them. Set it to the daily cap that you set in your own Google Cloud. Tipster warns at 80% and stops at the cap. It adds up every Tipster data folder on this PC. The recording tools always count the default plugin data folders too, also when `TIPSTER_DATA_DIR` names another folder. The recording tools (`npm run record-trends`, `npm run check-place-ids`) need the same number in the terminal variable `TIPSTER_GOOGLE_DAILY_CAP` for `--spend`. See [The Google daily cap](../docs/trends.md#the-google-daily-cap).

**Enable trvl fallback** is off by default. trvl is a separate program under the PolyForm Noncommercial license. Tipster does not include it. Install trvl only from its official project, <https://github.com/MikkoParkkola/trvl>. If you install it and turn on both this setting and **Live prices**, Tipster runs `trvl` as the last fallback for flight and hotel prices. trvl answers with no API key. It sends the route, the dates and the number of travellers to Google and the other sites that it searches. Tipster asks only for headline prices, and shows each trvl price as "price basis unknown".

What trvl stores, and what Tipster turns off:

- trvl keeps its state in the `.trvl` folder in your home folder: saved trips, preferences, search history, price watches, a provider health log, cached cookies and provider tokens, a random install id and its date. A random machine id is in `.revaluator/machine-id`.
- By default, trvl reads the cookies of your installed browsers for the sites that it searches. On macOS this asks for Keychain access. Tipster always starts trvl with `TRVL_NO_BROWSER_COOKIES=1` and `TRVL_NO_TIER2_CDP=1`, so trvl reads no browser cookie store and no cookie cache, and starts no browser. This can give fewer results.
- A released trvl build sends one heartbeat a day to `telemetry.revaluator.ai`: the trvl version, the platform, the install id and the machine id. Tipster always starts trvl with `TRVL_NO_TELEMETRY=1`, `NO_TELEMETRY=1` and `DO_NOT_TRACK=1`, so trvl sends no heartbeat when Tipster runs it. When you run trvl yourself, set one of these values.
- Tipster gives trvl none of your API keys. Only these env values reach trvl: `PATH`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `SYSTEMROOT`, `TEMP`, `TMP` and `TMPDIR` (the program path, and the home, app-data, system and temp folders), plus the fixed flags `TRVL_NO_TELEMETRY=1`, `NO_TELEMETRY=1`, `DO_NOT_TRACK=1`, `TRVL_NO_BROWSER_COOKIES=1`, `TRVL_NO_TIER2_CDP=1` and `TRVL_NO_GEO=1`.
- Tipster finds trvl itself, once when its server starts. It looks only in absolute `PATH` folders. It never looks in the current folder or a relative folder, and on Linux and macOS it skips a folder or a file that other users can write to. On Windows the file must be `trvl.exe`. If you install trvl during a session, start a new session.
- trvl can rename or drop these env flags in a new release. Check them in the trvl README each time you update trvl.
- To delete what trvl keeps, delete the `.trvl` and `.revaluator` folders in your home folder. trvl has no single delete command (unverified).

Sources: the trvl README and `docs/ARCHITECTURE.md`, read on 2026-12-04. Tipster did not run trvl to check them.

A cap is a whole number from 0 to 100000. An empty cap uses the default. A cap of 0 stops every Firecrawl call of its kind. A cap that is not valid also gives 0, and the `health` tool shows `settings_fallback: true`. The `health` tool also shows `live_calls: true` when live calls are allowed now. A change applies when Claude Code next starts the Tipster server, for example in a new session.
