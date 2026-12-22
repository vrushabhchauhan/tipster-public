# Tipster: install guide for testers

Thank you for testing Tipster. This guide installs it from a folder on your computer.

Tipster is a plugin for Claude Code. It is pre-release software. Its main part is a trip ledger for group trips. You add a trip and your friends, record what each person paid, and Tipster shows a checklist and who owes whom. The ledger works offline and needs no API keys.

A current build also has prices, trends, help with a table and a whole-trip planner. They are optional, and most of them need your own keys or accounts. See [Optional: try prices](#optional-try-prices) and [Optional: the other parts](#optional-the-other-parts). The version number is 0.1.0 in every test build so far. Look in the `plugin/skills` folder to see which skills your build has. The folder does not show how new each skill is: a build with no `trip-planner` folder can be older than this guide, and its other parts can do less than this guide says.

## What you need

- Windows, macOS or Linux.
- Claude Code version 2.1.295 or later, signed in to your own Claude account.
- Node.js version 22.19 or later.
- The Tipster files, as one of these:
  - a test build, `tipster-0.1.0-test.zip`, that a maintainer sent you;
  - a copy of the Tipster repository: a Git clone, or a source ZIP.

## Step 1: check Node.js

Open a terminal (on Windows: PowerShell) and run:

```text
node --version
```

The result must be `v22.19.0` or higher. If you get an error or a lower number, install the LTS version from [nodejs.org](https://nodejs.org), then open a new terminal and check again.

## Step 2: check Claude Code

```text
claude --version
```

The result must be `2.1.295` or higher. If it is lower, run `claude update`. If `claude` is not found, install Claude Code from [claude.com/claude-code](https://claude.com/claude-code) and sign in.

## Step 3: put Tipster in a folder

Unzip the file, or put the copy of the repository, in a folder that you keep. Claude Code reads the plugin from this folder. Do not move or delete it while Tipster is installed.

- Windows example: `C:\tipster\tipster-0.1.0-test`
- macOS or Linux example: `~/tipster/tipster-0.1.0-test`

The folder must contain `.claude-plugin` and `plugin`. On macOS and Linux, `.claude-plugin` is a hidden folder: `ls -a` shows it. A test build also contains this guide as `INSTALL.md`.

## Step 4: install the plugin

Run these two commands in a terminal. Use your own folder path.

```text
claude plugin marketplace add "C:\tipster\tipster-0.1.0-test"
claude plugin install tipster@tipster
```

The second command can print a note that some settings are not set. That is normal. The trip ledger needs no settings. Leave the **Live prices** setting off: it is off by default, and the trip ledger does not use it. When **Live prices** is off, Tipster's own server calls no provider and spends nothing, even if you add a key.

## Step 5: try it

Start a new Claude Code session with `claude`, then type these messages one at a time. If Claude Code does not know `/tipster`, type `/tipster:tipster` instead. Nobody has recorded a check of the short form yet.

1. `/tipster Create a trip called Test trip with Asha and Rohan`
2. `Asha paid 4.2k for dinner, split equally`
3. `What is still not booked?`
4. `Who owes whom?` (the expected answer is: Rohan pays Asha ₹2,100)
5. `Undo`
6. `Delete Test trip`

For step 6, Tipster first shows what it will delete and waits. It deletes the trip only after you say `yes`. In the default permission mode, Claude Code then also shows an "Allow?" prompt. In auto mode, bypass mode or dontAsk mode, Claude Code decides that prompt itself and does not show it. Tipster's own question still appears.

Try your own trips too. Amounts can be typed like `4.2k`, `Rs 950`, `₹1,23,456` or `2 lakh`.

## Optional: try prices

Do this part only if your build has prices: the `plugin/skills` folder has a `prices` folder.

In this version, stays, trains and buses cover Mumbai, Goa and Bengaluru only. A flight search takes any IATA airport code, for example `DEL`.

In the messages below, replace the text in angle brackets with dates a few weeks from today. Tipster reads a date with no year as the next time that the date occurs, so a date that passed last week means next year.

Without keys, try `Mumbai se Goa train <date>, hum 2 log`. Tipster shows IRCTC and Google Maps links with no price. For a bus, it shows redBus and Google Maps links. A flight or stay search says that live prices are off.

To try flight and stay prices, use your own keys. A search can spend your Firecrawl credits and your SerpApi searches.

1. Get a key. Firecrawl: <https://www.firecrawl.dev/app/api-keys>. SerpApi: sign up at <https://serpapi.com/users/sign_up>, then copy the key from <https://serpapi.com/manage-api-key>.
2. In Claude Code, type `/plugin configure tipster@tipster`. A settings dialog opens. This dialog is not checked yet (unverified). In a terminal, `claude plugin configure tipster@tipster` shows the settings.
3. Enter the key or keys. Never paste a key into the chat.
4. Turn on **Live prices**. Keep the credit caps at their defaults (500 a month, 350 a plan) or lower them.
5. Start a new Claude Code session.
6. Type `Is Tipster working?`. Check that the result shows `live_calls: true` and `true` for each key that you entered.
7. Type `Mumbai→Goa <first date> to <last date> for 2: flights, a hostel near Anjuna, and trains or buses`.

Tipster never books, holds or pays for a flight, a stay, a train or a bus. It keeps an option in your trip only when you choose it. SerpApi has a fixed limit in Tipster: a warning at 200 and a refusal after 250 searches a month. To stop all spending, turn **Live prices** off and start a new session.

## Optional: the other parts

These parts have offline tests, but no complete live run of any of them is on record. Expect problems, and please report them. They accept 8 cities: Ahmedabad, Bengaluru, Chennai, Delhi, Goa, Hyderabad, Kolkata and Mumbai. Whether District and Swiggy have data for each city is not checked. The prices in a whole-trip plan have the city limits of [Optional: try prices](#optional-try-prices).

The table describes a build that has the `trip-planner` folder. In an older build, the `reservation-check` skill may only give a phone number and a call script, and not book a table.

| Part | Folder in `plugin/skills` | What it needs |
|---|---|---|
| Trending places and events from posts | `trend-scout` | A Firecrawl key, a Google Places key and **Live prices** on |
| Phone number and opening hours of a place | `reservation-check` | A Google Places key and **Live prices** on |
| Call script for a table | `reservation-check` | The same as for the phone number. There is no script when Google has no phone number for the place |
| District events, and booking a free District table | `trend-scout`, `reservation-check` | The District server (see below) |
| Finding a restaurant for a booking in the Swiggy app | `reservation-check` | The Swiggy Dineout server (see below) |
| A plan for a whole trip | `trip-planner` | Nothing to start. It leaves out each part whose key or server is missing |

A Google Places key needs a Google Cloud account with billing. Restrict the key to Places API (New), and set a daily quota and a budget alert, before you use it. One trend run can spend up to 240 Firecrawl credits. The pages `docs/prices.md`, `docs/trends.md` and `docs/reservations.md` in the Tipster repository have more details. They are not in the test build.

To use District or Swiggy, run the command for each one in a terminal. Do not change the names `district` and `swiggy-dineout`, because Tipster knows only these two:

```text
claude mcp add --transport http --scope user district https://mcp-server.district.in/v2/mcp
claude mcp add --transport http --scope user swiggy-dineout https://mcp.swiggy.com/dineout
```

Then start a new Claude Code session, type `/mcp`, and sign in to each server with your own account.

## What Tipster never does

- It never pays and never moves money.
- It never books, holds or pays for a flight, a stay, a train or a bus.
- It books a table only on District, only when the table is free, and only after your two yeses. It never pays for one. The two yeses are rules in the skill text, not a check in code. A hook is built to make Claude Code ask you too, but it may not ask in auto, bypass or dontAsk mode (unverified). The hook also asks before tools of your other MCP servers that have the same names, for example `act` or `execute`.
- It never sends payment links or UPI links.
- It never messages your friends.
- It never reads your email.

## Your data

Tipster keeps trips in local files on your computer. Tipster's own code sends no trip data over the network. A price search sends the search to the price provider: the places, the dates, the number of travellers, the currency and, for a stay, the age of each child, the number of rooms and the stay type. A trend run sends the city, its search words, the place names that it found, and the public ids of those places and of their Instagram locations. A phone lookup sends the place name and the city, or a Google place id. With District or Swiggy connected, Claude Code sends your request (for example the city, the place, the date and the party size) to that service under your own account. What you type in the chat goes through your own Claude account, as with any Claude Code chat.

Two Claude windows can use one trip at the same time. If a save finds the trip busy for more than 2 seconds, Tipster says "trip is busy" and saves nothing: ask again. A lock that a stopped window leaves clears itself after 10 seconds when that program is gone, and after 60 seconds in other cases. If it does not clear, close every Claude window and delete the file `<trip id>.json.lock` in the `trips` folder of the Tipster data folder. Sync folders (for example OneDrive or Dropbox) and network drives are not supported for the data folder.

## Send feedback

Send the maintainer who gave you the build a short message, or open an issue in the repository that you copied, with:

- What you tried, and what you expected.
- What happened. A screenshot helps.
- Your operating system, and the output of `claude --version` and `node --version`.

Do not send API keys, passwords or other private data.

## Uninstall

Uninstalling deletes Tipster's data folder, including your test trips. To keep a trip, ask Tipster to export it first.

```text
claude plugin uninstall tipster@tipster
claude plugin marketplace remove tipster
```

The uninstall does not remove the District and Swiggy Dineout servers. If you added them only for Tipster, remove each one that you added:

```text
claude mcp remove --scope user district
claude mcp remove --scope user swiggy-dineout
```

Then delete the Tipster folder.

## Update to a new test build

The uninstall deletes your trips, so export the trips that you want to keep first. There is no import: an exported trip is a JSON file for your own records. Then uninstall as above, but keep the District and Swiggy Dineout servers. Put the new build in a folder, and install again from Step 4.
