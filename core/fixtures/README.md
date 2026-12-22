# Fixtures

Fixtures are saved provider responses. Tests replay them, so no test calls the network.

## Layout

```text
core/fixtures/<provider>/<capability>/<name>.json
```

- `provider`: `firecrawl`, `google-places`, `serpapi` or `trvl`.
- `capability`: lower-case letters, digits and `-`. For example `scrape` or `place-details`.
- `name`: lower-case letters, digits, `.`, `_` and `-`. Start the name with the kind when it helps, for example `synthetic-cafe-page`.

## File format

Each fixture is one JSON object with three parts.

```json
{
  "header": {
    "provider": "firecrawl",
    "capability": "scrape",
    "date": "2026-12-01",
    "kind": "synthetic",
    "note": "Optional. Say where the data came from."
  },
  "request": { "method": "POST", "url": "https://api.firecrawl.dev/v2/scrape", "headers": {}, "body": {} },
  "response": { "status": 200, "headers": {}, "body": {} }
}
```

- `header.provider` and `header.capability` must match the folder.
- `header.date` is an ISO date (`YYYY-MM-DD`): the day of the recording, or the day you wrote the data.
- `header.kind` is one of:
  - `recorded`: a real response, scrubbed. Accuracy gates use this kind only.
  - `example`: a response copied from the provider's documentation.
  - `synthetic`: data written by hand. Use it for harness and error-path tests.
- `request.headers`, `request.body` and `response.headers` are optional. `response.body` can be JSON or a string.

`core/test/support/fixtures.ts` checks every field with zod. A test loads every committed fixture, checks its schema and folder, and checks that the scrubber would not change it.

A `recorded` fixture older than 90 days gets a refresh ticket. The refresh runs only with maintainer approval.

### trvl fixtures

trvl (TIP-211) is a local program, not an HTTP API. A trvl fixture keeps the same `header`, but its `request` is the argument list after the `trvl` command, and its `response` is the exit code and the stdout JSON:

```json
{
  "header": { "provider": "trvl", "capability": "flights", "date": "2026-12-04", "kind": "synthetic", "note": "Say where the data came from." },
  "request": { "command": "trvl", "args": ["flights", "HEL", "BCN", "2027-07-01", "--format", "json"] },
  "response": { "exit_code": 0, "stdout": { "success": true, "flights": [] } }
}
```

`capability` is `flights` or `hotels`. `core/test/support/fixtures.ts` checks the shape (`trvlFixtureSchema`). Tests give the stdout to an injected process runner. No test starts trvl. The scrubber reads a plus sign before a date (`+2027-07-01`) as a phone number, so write the spaces of a Google link as `%20`.

## Record

Record price fixtures with the TIP-209 recorder: `npm run record-prices` in `core/`. The runbook is in [docs/notes/tip-209.md](../../docs/notes/tip-209.md).

- A dry run is the default. It prints every planned call and the worst-case cost, and sends nothing.
- `--spend` needs `--phase ids` or `--phase prices`, the keys in the terminal session, and a typed confirmation of the worst-case cost.
- The recorder writes raw responses only to `core/recordings/`, which git ignores. It writes the scrubbed fixtures with `"kind": "recorded"` to this folder, and one line per fixture to `recorded-manifest.jsonl` (date, route, source, step status, settled cost, catalogue version). It never replaces a fixture: a new file gets `-2`, `-3` and so on.
- `recorded-spend.json` in this folder is the committed spend total of every recording run: step ids and numbers only. The recorder writes each step as "started" with its worst case before it sends, and as "settled" after. Commit it with the fixtures. The fixture test skips it as a provider fixture and runs the scrubber check on it.
- It replaces each high-entropy token with `OPAQUE-REMOVED-<n>`. The same token gets the same placeholder in every fixture of a run, so a round trip still replays.
- The CEO reads the diff of every recorded fixture before it is committed.

Record trend fixtures with the TIP-309 recorder: `npm run record-trends` in `core/`. The rules are in [docs/notes/tip-309.md](../../docs/notes/tip-309.md).

- A dry run is the default. `--spend` needs both keys in the terminal session and a typed confirmation of the worst-case cost.
- A fixture keeps only the fields that the readers read, and post texts are masked. The recorder keeps no Google response. A Maps name search holds the Google place id in place of Google's name.
- A Maps row is Google Maps data, so no recorded file keeps its name or its coordinates (M3-CEO-14 ruling 1). Its name is its `place_id`, and its coordinates are the centre of the city box. A row with no Google place id is left out. A replay pairs by place id.
- It writes `trend-manifest.jsonl` (fixtures and resolved place ids) and `trend-spend.json` (the spend total, cap 1,200 credits). Commit both with the fixtures. The fixture test skips the spend total as a provider fixture and runs the scrubber check on it.

For a provider call that no recorder covers, record by hand:

1. Get maintainer approval for the calls and their cost. Stay inside the credit caps in the plugin settings.
2. Run the call outside the test suite. Live calls need a live switch, a `NODE_ENV` other than `test`, and fixture mode off (`src/net/live-gate.ts`). For a recording, the switch is `TIPSTER_ALLOW_LIVE=1`. The other switch is the user's Live prices setting (`TIPSTER_LIVE_PRICES=true`, TIP-220). CI never sets either switch.
3. Save the request and the response in the format above, with `"kind": "recorded"`.
4. For Google Places, keep only what Google's policy allows. If you cannot keep a field, use an `example` or `synthetic` fixture instead.

## Scrub

Scrub every new or changed fixture before you commit it:

```sh
cd core
npm run scrub-fixture -- fixtures/<provider>/<capability>/<name>.json
npm run scrub-fixture -- --check fixtures/<provider>/<capability>/<name>.json
```

The scrubber (`core/scripts/scrub-fixture.ts`) does these steps:

- It replaces with `[REDACTED]` the value of every JSON property, query parameter and header whose name contains `key`, `token`, `secret`, `password`, `auth`, `cookie`, `session`, `credential` or `csrf`, in any letter case. This also matches names such as `x-firecrawl-api-key`, `googleApiKey`, `auth_token`, `sessionid`, `pageToken` and `author`. Over-redaction is the safe failure.
- It replaces `Bearer`, `Basic` and `Token` credentials, JWTs, and keys with a known format: Firecrawl `fc-...`, Google `AIza...`, `sk-...`, GitHub `ghp_...` and AWS `AKIA...`.
- It also decodes URL-encoded text. If the decoded text holds a secret, it writes the decoded form and scrubs it.
- It replaces every email address with `[EMAIL]`, except addresses at reserved example domains (`example.com`, `.test`, `.invalid` and similar).
- It replaces every string that looks like a phone number with `[PHONE]`, including `+` and `00` international numbers. It cannot tell a private number from a business number, so it removes both. Every bare 10-digit number that starts with 6, 7, 8 or 9 is removed as an Indian mobile number. A JSON number under a property named like `phone`, `tel`, `mobile` or `contact` becomes `[PHONE]`. Other numbers, for example prices and counts, do not change.
- It replaces SerpApi search ids (`search_metadata.id`, `search_id`) and every `serpapi.com/searches/` URL (for example `json_endpoint` and `raw_html_file`) with `[REDACTED]`.
- It replaces every IPv4 and IPv6 address with `[IP]`. Clock times such as `06:10:00` do not change.
- It replaces with `[REDACTED]` the text of every property whose name has the word reviewer, author, user or host, for example `user_name`, `hostName` or `reviewer`. Numbers and true or false values stay, for example `userRatingCount`. `hostel` is not the word host.
- It replaces every UUID (8-4-4-4-12 hex digits) with `OPAQUE-REMOVED-` and 10 digits that come from a hash of the UUID. The same UUID gets the same token in every fixture. The 10 digits never meet the small numbers that the price recorder gives to its own tokens. It removes the team id from a dashboard link such as `/app/t/[REDACTED]/settings` (any letter case, doubled or escaped slashes), and it replaces the value of a property named `feedbackRef` with `[REDACTED]`. (TIP-510)
- It replaces with `[PHONE]` the digits of a `wa.me/` link, of a `whatsapp` link with `phone=`, of any `phone=` query value of 10 to 15 digits, and of a `tel:`, `callto:` or `sms:` link (the number only, not the text after it), and a whole URL path segment of 11 to 15 digits that looks like a phone number. A 13-digit segment that starts with 1 is a Unix time in milliseconds, so timestamps, place ids and prices stay. `[PHONE]` can stand for a long numeric id: a reviewer of a recording checks it. (TIP-510)
- The WhatsApp, `phone=`, `tel:`, URL path and team-link rules also match when the separators are escaped, as in JSON text inside a string (`\/`, `\\/`, `\u002f`, `\u0026`). These forms run after all other rules and only remove more. A formatted number in a WhatsApp link goes in full, for example with spaces, dots or dashes. Two or more digits directly after a number in a WhatsApp link go too, and one digit can go or stay. The other rules do not read escapes at all (`\u0026`, `\n`, `\t`, `\r`, `\"`), so a reviewer of a recording looks for them. (TIP-515)
- It scrubs property names as well as values.

CI runs `--check` on every JSON file in `core/fixtures/` (the `checks` job).

The scrubber is idempotent: a second run changes nothing. If a value does not settle in 10 passes, the scrubber writes the last pass and exits with code 1.

`--check` exits with code 1 when:

- a file needs scrubbing, or
- a value does not settle, or
- a high-entropy token of 32 or more characters is left. A token is suspect when its entropy is at least 3.5 bits per character and it has at least 20% digits, or upper case, lower case and digits together. The allow-list has one entry: Google place ids that start with `ChIJ`. Add an entry to `ALLOWED_TOKENS` in the script only after a review.

The messages name the file and a JSON path only. They never print a value. Without `--check`, a high-entropy token gives a warning only.

`--check` is a gate, not proof. The scrubber finds known patterns only. A human reads every recorded fixture before it is committed, and removes any other personal data by hand, for example names of private people or addresses of homes.

## Tag

Set the header before you commit: provider, capability, date and kind. Add a `note` that says where the data came from.

## Replay

Every test file runs behind the test network guard (`core/test/support/net.ts`). It is an undici `MockAgent` with net connect disabled. A request that no interceptor matches fails with `LIVE_CALL_BLOCKED`.

To replay a fixture in a test:

```ts
import { fetch } from "undici";
import { loadFixture, replayFixture } from "./support/fixtures.js";

const fixture = loadFixture("firecrawl", "scrape", "synthetic-cafe-page");
replayFixture(fixture); // one matching request: same method, origin, path and query
const response = await fetch(fixture.request.url, { method: "POST" });
```

Each `replayFixture` call answers one request. Call it again to answer a second request.

`synthetic-cafe-page.json` is the example fixture. `core/test/fixtures.test.ts` replays it.

## Ledger fixtures

`core/fixtures/ledger/` holds trip files for the ledger tests, not provider responses. Each file is one JSON object with a `header` (`kind`, `date`, `note`) and a `trip` that passes `tripSchema`.

- `kind` must be `synthetic`. Trip fixtures are written by hand with fictional names (ADR-002 §9).
- `goa-4-friends.json` is the J2 trip of TIP-107: Asha, Rohan, Meera and Kabir, the J2 items (Flights and Anjuna hostel), 3 pending items and 2 idea items. It gives the exact J4 balances.
- `core/test/fixtures.test.ts` checks each file against the schema and runs the scrubber check on it.
