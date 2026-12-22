# Tipster: install guide for testers

Thank you for testing Tipster. This guide takes about 10 minutes.

Tipster is a plugin for Claude Code. Version 0.1.0 has one feature: a trip ledger for group trips. You add a trip and your friends, record what each person paid, and Tipster shows a checklist and who owes whom. It works offline. It needs no API keys.

A newer test build can also have prices, which are in development for v0.2.0. They are optional. See [Optional: try prices](#optional-try-prices).

## What you need

- Windows, macOS or Linux.
- Claude Code version 2.1.295 or later, signed in to your own Claude account.
- Node.js version 22.19 or later.
- The file `tipster-0.1.0-test.zip`, sent to you by the project owner.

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

## Step 3: unzip Tipster

Unzip the file to a folder that you keep. Do not delete this folder while Tipster is installed.

- Windows example: `C:\tipster\tipster-0.1.0-test`
- macOS or Linux example: `~/tipster/tipster-0.1.0-test`

The folder must contain `INSTALL.md`, `.claude-plugin` and `plugin`.

## Step 4: install the plugin

Run these two commands. Use your own folder path.

```text
claude plugin marketplace add "C:\tipster\tipster-0.1.0-test"
claude plugin install tipster@tipster
```

The second command can print a note that some settings are not set. That is normal. The trip ledger needs no settings. Leave the **Live prices** setting off: it is off by default, and the trip ledger does not use it. When **Live prices** is off, Tipster calls no price provider and spends nothing, even if you add a key.

## Step 5: try it

Start Claude Code with `claude`, then type these messages one at a time:

1. `/tipster Create a trip called Test trip with Asha and Rohan`
2. `Asha paid 4.2k for dinner, split equally`
3. `What is still not booked?`
4. `Who owes whom?` (the expected answer is: Rohan pays Asha ₹2,100)
5. `Undo`
6. `Delete Test trip`

For step 6, Tipster first shows what it will delete and waits. It deletes the trip only after you say `yes`. In the default permission mode, Claude Code then also shows an "Allow?" prompt. In auto mode, bypass mode or dontAsk mode, Claude Code decides that prompt itself and does not show it. Tipster's own question still appears.

Try your own trips too. Amounts can be typed like `4.2k`, `Rs 950`, `₹1,23,456` or `2 lakh`.

## Optional: try prices

Do this part only if your test build has prices: the `plugin/skills` folder in the unzipped folder has a `prices` folder.

Without keys, try `Mumbai se Goa train 12 Dec, hum 2 log`. Tipster shows IRCTC, redBus and Google Maps links with no price. A flight or stay search says that live prices are off.

To try flight and stay prices, use your own keys. A search can spend your Firecrawl credits and your SerpApi searches.

1. Get a key. Firecrawl: <https://www.firecrawl.dev/app/api-keys>. SerpApi: sign up at <https://serpapi.com/users/sign_up>, then copy the key from <https://serpapi.com/manage-api-key>.
2. In Claude Code, type `/plugin configure tipster@tipster`. A settings dialog opens. This dialog is not checked yet (unverified). In a terminal, `claude plugin configure tipster@tipster` shows the settings.
3. Enter the key or keys. Never paste a key into the chat.
4. Turn on **Live prices**. Keep the credit caps at their defaults (500 a month, 350 a plan) or lower them.
5. Start a new Claude Code session.
6. Type `Is Tipster working?`. Check that the result shows `live_calls: true` and `true` for each key that you entered.
7. Type `Mumbai→Goa 12–15 Dec for 2: flights, a hostel near Anjuna, and trains or buses`.

Tipster never books, holds or pays. It keeps an option in your trip only when you choose it. SerpApi has a fixed limit in Tipster: a warning at 200 and a refusal after 250 searches a month. To stop all spending, turn **Live prices** off and start a new session.

## What Tipster never does

- It never pays and never moves money.
- It never books, holds or pays for a flight, a stay, a train or a bus.
- It never sends payment links or UPI links.
- It never messages your friends.
- It never reads your email.

## Your data

Tipster keeps trips in a local file on your computer. Tipster's own code sends no trip data over the network. A price search sends only the places, the dates, the number of travellers, the stay type and the currency to the price provider. What you type in the chat goes through your own Claude account, as with any Claude Code chat.

Two Claude windows can use one trip at the same time. If a save finds the trip busy for more than 2 seconds, Tipster says "trip is busy" and saves nothing: ask again. A lock that a stopped window leaves clears itself after 10 seconds when that program is gone, and after 60 seconds in other cases. If it does not clear, close every Claude window and delete the file `<trip id>.json.lock` in the `trips` folder of the Tipster data folder. Sync folders (for example OneDrive or Dropbox) and network drives are not supported for the data folder.

## Send feedback

Send the project owner a short message with:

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

Then delete the unzipped folder.

## Update to a new test build

Uninstall as above, unzip the new build, and install again from Step 4.
