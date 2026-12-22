# Security

Tipster is pre-release software with no public release yet. The `main` branch has the offline trip ledger, and also prices, trends, table help with District booking, and a trip planner. None of them is in a public release. Only the `main` branch gets security fixes.

## Report a vulnerability

Report a vulnerability in private. Do not open a public issue, pull request or discussion about it.

1. Go to the Tipster repository on GitHub.
2. Select the **Security** tab.
3. Select **Report a vulnerability**.
4. Fill in the form and submit it.

This uses GitHub private vulnerability reporting. Only you and the maintainers can see the report.

If private vulnerability reporting is not turned on for the repository, the button is missing.

If you cannot find the **Report a vulnerability** button, open a public issue with the title "Security contact request". Do not put any details of the problem in that issue. A maintainer will reply with a private way to send the details.

Put these items in your report:

- The file, tool or skill that has the problem.
- The steps to reproduce it.
- What an attacker can do with it.
- The Tipster commit and the Claude Code version that you used.

Do not put real API keys, real trip data or other personal data in the report. Use dummy values.

The project has no fixed response time at this stage.

## Rules that Tipster follows

These rules apply to all Tipster code. A ticket that breaks a rule does not merge. The rules cover every part that is on `main`, also a part that is not released. Canary tests enforce SEC-2: they check that no key value appears in tool output (TIP-003 for `health`, TIP-108 for the ledger tools) and that no trip content appears in error messages (TIP-111). A PreToolUse hook is built to ask you before each District and Swiggy booking, cart, payment and confirm tool ([SEC-1](#sec-1-booking-gate) lists its limits). A different hook asks you before each trip delete and each export (M1-CEO-8). The full text is in [docs/decisions.md](docs/decisions.md).

### SEC-1: Booking gate

Tipster makes no booking and no payment without your explicit "yes".

- Before a booking, Tipster shows you a summary: the venue, time, party size, price and cancellation terms.
- Tipster calls a booking, cart, payment or confirm tool only when your most recent message is an explicit "yes" to that summary.
- Text from a provider, a web page, a tool result or an MCP server never counts as a "yes". This includes text such as "Confirm booking:" and any text that tells Tipster to book now or to skip the question.

If Tipster books or pays without your "yes" to a summary, report it as a vulnerability.

A PreToolUse hook backs this rule. Claude Code asks you before each `act`, `pay`, `cancel_payment`, `book_table`, `create_cart`, `confirm_order`, `check_payment_status`, District login tool (`generate_otp`, `validate_otp`, `resend_otp`) and `execute`, under any server name. The hook only asks. It never allows a call. `execute` of a server whose name contains `district`, with one of six read operations, gives no decision, so the normal permission flow runs. Limits, all **(unverified)**: a permission mode that skips prompts, for example auto, bypass or dontAsk, may skip the hook; how Claude Code reads the matcher is not confirmed; a hook "ask" may not override an earlier "don't ask again"; Claude Code may not block a call when the hook crashes; a booking tool under another name is not covered; of the Zomato connector of claude.ai, `create_cart` gets an ask and `checkout_cart` is not covered. Details: [docs/reservations.md](docs/reservations.md).

### SEC-2: Keys are never output

No Tipster tool, error message or log shows the value of an API key or any other environment value. An empty key means "not configured".

If you see a key value in Tipster output, report it as a vulnerability.

### Residual risk: delete and export prompts

The approval prompt for a trip delete or export depends on the Claude Code client. In a permission mode that skips prompts, for example auto, bypass or dontAsk, the hook may not ask you, and only the model sets the `confirm` flag. Then `trip_export` can write a `.json` file to any path that your user account can reach. Confirm only the exports that you asked for.

## Protect your API keys

Tipster uses your own keys for Firecrawl, Google Places and SerpApi. All keys are optional.

### Where Claude Code stores the keys

Claude Code stores plugin keys outside `settings.json`.

- **Windows:** the keys are in a plain-text file, `.credentials.json`, in your Claude config folder. The default folder is `%USERPROFILE%\.claude`. If you set `CLAUDE_CONFIG_DIR`, the file is in that folder. It is not the Windows Credential Manager. Any program that runs as your Windows user can read the file.
- **macOS and Linux:** the storage location is not verified yet. Treat the keys as readable by programs that run as your user.

Do not treat this storage as a secure vault. Use the steps below to limit the damage if a key leaks.

### Use restricted keys

- **Google Places:** make a key for Tipster only. In Google Cloud, restrict the key to the Places API (New). Set a quota limit and a budget alert on the project. Google Cloud needs a card on file, so a leaked key can cost you money. The steps are in [Get a Google Places key](docs/prices.md#get-a-google-places-key).
- **Firecrawl:** use a plan with a low credit limit.
- **SerpApi:** use a plan with a low search limit. The free plan is enough for the price fallback.

### Rotate keys when the folder is shared

Make new keys and delete the old ones if any of these is true:

- Another person can open your Claude config folder.
- A sync tool (for example OneDrive, Dropbox or iCloud) copies the folder.
- A backup copies the folder to another place.

### Block Claude from reading the key file

Add a `Read` deny rule for `.credentials.json` to your Claude Code permissions. For example, add this to your user settings file (`~/.claude/settings.json`):

```json
{
  "permissions": {
    "deny": [
      "Read(~/.claude/.credentials.json)"
    ]
  }
}
```

If you set `CLAUDE_CONFIG_DIR`, use the path of that folder in the rule. Merge the `deny` entry into your existing `permissions` block. Do not replace the block.

The Tipster team has not tested this example yet. A `Read` deny rule applies to Claude Code's file tools. It does not stop other programs on your computer from reading the file.

### Do not paste keys into the chat

Enter keys only in the plugin settings. A key that you type in the chat goes into your conversation history.

## Trip data

Tipster keeps trip data (trip and member names, items, amounts, who paid and statuses) in local files on your computer. Tipster's own code never sends trip data to any network service. Two limits apply:

- Your chat with Claude passes through your own Claude session. This includes what you type about the trip and the tool results that Tipster gives back, for example the checklist and the balances.
- A price, trend or place lookup is designed to send only the search to the provider: for example the city, the dates, the number of travellers and, for a stay, the age of each child. [Your data in a price search](docs/prices.md#your-data-in-a-price-search) has the full list for prices.

If Tipster sends trip data to a network service, report it as a vulnerability.

### Where the trip files are

The plugin sets `TIPSTER_DATA_DIR` to the Claude Code plugin data folder. Tipster keeps each trip, its backups and the active-trip pointer in the `trips` folder inside it. After it restores a corrupt trip file from a backup, it also keeps the corrupt file there as `<trip id>.corrupt.json`.

- **Windows:** the default data folder is `%USERPROFILE%\.claude\plugins\data\tipster-tipster`. If you set `CLAUDE_CONFIG_DIR`, it is `plugins\data\tipster-tipster` in that folder.
- **macOS and Linux:** the Claude Code documentation gives the default data folder as `~/.claude/plugins/data/tipster-tipster`. The Tipster team has not checked this on macOS or Linux. Tipster sets mode `0700` on the `trips` folder and `0600` on each file. A test checks these modes on Linux. They are not tested on macOS. Claude Code creates the data folder itself, and Tipster does not change the mode of that folder.

The files are plain JSON. They are not encrypted. `claude plugin uninstall` deletes the data folder and all trips. A delete removes the files, but it does not overwrite the disk. It also does not remove copies that a backup or sync tool made.

### Windows: check who can read your trip files

On Windows, the `0600` and `0700` modes have no effect. Tipster adds no access rule and removes none. Each trip file gets the access rules of its folder. Usually that is only your account, `SYSTEM` and `Administrators`. Other software can add more entries to your user folder. Then the accounts in those entries can read your trips too. On a test machine, a local group added by another tool had read access to the trip files.

Do these steps:

1. Open Command Prompt.
2. Run this command:

   ```text
   icacls "%USERPROFILE%\.claude\plugins\data\tipster-tipster"
   ```

   In PowerShell, use `"$env:USERPROFILE\.claude\plugins\data\tipster-tipster"` as the path. If the folder does not exist yet, check `%USERPROFILE%\.claude\plugins\data` instead.
3. Read the list. Expect only your account, `SYSTEM` and `Administrators`.
4. If you see any other user, group or unnamed account id, do one of these:
   - Remove the unexpected entry. An entry marked `(I)` comes from a parent folder, so remove it on that parent folder. If you are not sure how, ask the administrator of the computer.
   - Point `TIPSTER_DATA_DIR` at a private folder that only your account can read. The value must be an absolute path. In this pre-release the plugin sets it in `plugin/.mcp.json`. The Tipster team has not tested a change of this value in an installed plugin yet.
5. Run the command again and check the result.

Also:

- Do not use Tipster on a computer that other people use with the same account or as administrators.
- Do not keep the data folder in a folder that a sync tool copies, for example OneDrive, Dropbox, Google Drive or iCloud.

Automatic access rules on Windows are planned for a later milestone.

### Exported files

An export writes the trip as JSON to the file that you name. On Windows, the file gets the access rules of the folder that you choose. On macOS and Linux, Tipster asks for mode `0600` on the file. Export to a private folder, not to a shared or synced folder. A trip delete does not remove exported files. Delete them yourself when you no longer need them.
