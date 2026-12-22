# ADR-002: Trip ledger model, store and tools

- **Status:** Accepted by the CEO (G2), 2026-12-01, after the Ops review (4.2/5) and the CEO rulings L1-1 to L1-9 and C12.
- **Date:** 2026-12-01
- **Ticket:** TIP-101
- **Author:** Architect
- **Decider:** CEO sets "Accepted" at merge (Gate G2)
- **Related:** [docs/journeys.md](../journeys.md) (J2–J4), [ROADMAP.md](../../ROADMAP.md) (M1, tickets TIP-101 to TIP-112), [docs/decisions.md](../decisions.md) (SEC-1 to SEC-3, L1-1 to L1-9, C12). ADR-001. Section numbers with a decimal point (for example §4.4) and sections named "of the plan" or "plan §" refer to the internal version 1 plan, which is not in this repository. Other section numbers refer to this ADR.

## Context

M1 builds the trip ledger first (S1-4). The ledger is a local record of one group trip: its members, its items, the status of each item, who paid, how each cost is split, the balances and the payments that settle them. It must work with no keys, no network and no credits (§5 M1).

Binding inputs:

1. **S1-2.** The user tells Tipster that an item is paid or pending. Tipster never pays.
2. **S1-3.** Each item records who paid and how it is split (equal or custom shares). The checklist shows each person's balance and the fewest payments to settle up. No UPI links, no money movement.
3. **CEO decision (scope revision 1) and L1-6.** Trip data (names, amounts, statuses) is stored only in a local file on the user's computer. Tipster's own code sends trip data to no network service. Tool results reach the user's own Claude session (L1-6).
4. **CEO rulings L1-1 to L1-5.** An item counts in balances when it is `booked` or `paid` and has an amount and a payer (L1-1). Members can be added and renamed, and removed only when unused (L1-2). A same-status `item_status` call is a no-op (L1-3). The trip id matches `^trp_[a-z0-9]{12}$`. `trip_delete` removes the file, the backups and the history. `trip_export` writes JSON to a user path (L1-4). The ledger stores `google_place_id` and the user's own title, never Google names, ratings or other Google content (L1-5).
5. **CEO rulings L1-7 to L1-9.** A cancelled item with an amount and a payer keeps counting at `amount − refunded_amount` (L1-7). File failures use the new error code `STORAGE_ERROR` (L1-8). `trip_create` becomes `trip_upsert`, which also edits the trip name, destination and dates (L1-9).
6. **SEC-1.** Booking tools need an explicit "yes" from the user. Ledger tools are not booking tools, but T2 (§9) applies: ledger writes come only from the user's own chat turn.
7. **SEC-2.** No tool, error or log returns an environment value. The data folder path holds the user's account name (TIP-003 note), so it is an environment value for this rule.

Facts about the current server (checked in this worktree, 2026-12-01):

- `core/src/index.ts` builds one `McpServer` (SDK v2) on stdio and registers one tool, `health`. Tools use `registerTool` with a zod `inputSchema` and `outputSchema`, and return the result as JSON text and as `structuredContent` (`core/src/tools/health.ts`).
- `startServer()` installs a process-wide network guard unless the live gate is open (`core/src/net/guard.ts`, `live-gate.ts`, TIP-004). The gate opens only with a live switch (the Live prices setting `TIPSTER_LIVE_PRICES=true`, or the developer switch `TIPSTER_ALLOW_LIVE=1`), a `NODE_ENV` other than `test`, and fixture mode off (TIP-220). ESLint blocks global `fetch`, `node:http`, `node:net` and similar modules in `core/src/**`.
- `health` returns `{ ok, data }`, not the full §4.8 envelope (TIP-003 note). The ledger tools use the full envelope.
- `plugin/.mcp.json` sets `TIPSTER_DATA_DIR` to `${CLAUDE_PLUGIN_DATA}`. TIP-002 check 6 confirmed the path and that `claude plugin uninstall` deletes that folder. `--keep-data` keeps it.
- The server writes no logs. The only stderr output is one fixed line from the entry stub on a start failure (TIP-003).

## Decision

Store each trip as one schema-versioned JSON file under `${TIPSTER_DATA_DIR}/trips/`. Keep money as integer minor units in one currency per trip. Make every ledger operation a pure function over a `Trip` value, and expose the ledger through 10 MCP tools that return the §4.8 envelope. Compute balances from `booked` and `paid` items, plus cancelled items that money was already spent on, less any refund. Settle up with an exact zero-sum-group search for up to 12 non-zero members.

### 1. Data model

All types are zod schemas in `core/src/contracts/trip.ts` (TIP-102). Types come from `z.infer`. Objects are strict: unknown keys fail validation.

#### Common formats

| Name | Format |
|---|---|
| `TripId` | `^trp_[a-z0-9]{12}$`. Generated from `crypto` random values. Checked before any file access. |
| `MemberId` | `^mem_[a-z0-9]{8}$`. Generated. Unique within a trip. |
| `ItemId` | `^itm_[a-z0-9]{12}$`. Generated. Unique within a trip. |
| `Text120` | String, 1 to 120 characters after trim, no control characters (U+0000–U+001F, U+007F–U+009F). Stored as given (TIP-102, TIP-111 point 5). |
| `Notes` | String, 0 to 500 characters. No control characters except line feed (U+000A). |
| `Date` | `YYYY-MM-DD`, a real calendar date. A local date at the destination. No time zone. |
| `Time` | `HH:MM`, 24-hour, local time at the destination. No time zone. |
| `Timestamp` | ISO 8601 in UTC with `Z`, for example `2026-12-01T08:35:00.000Z`. Views show it in the region time zone (IST for `in`). |
| `Currency` | `^[A-Z]{3}$`, an ISO 4217 code with 2 minor-unit digits (see §2). |
| `AmountMinor` | Integer, 1 to 10,000,000,000 (₹10 crore in paise). Never a float, never 0, never negative. |
| `Url` | `https:` only, at most 2,048 characters. |
| `GooglePlaceId` | 1 to 300 characters of `[A-Za-z0-9_-]`. Google documents no fixed format **(unverified)**. |

#### Trip (the file content)

| Field | Type | Rule |
|---|---|---|
| `schema_version` | integer | `1` for this ADR. |
| `id` | `TripId` | Equals the file name stem. A mismatch is corruption. |
| `version` | integer ≥ 1 | Plus 1 on every save, including undo. |
| `name` | `Text120` | For example "Goa trip". |
| `destination` | `Text120`, optional | User text. Not a Google name. Optional since M1-CEO-24. |
| `start`, `end` | `Date`, optional | `end` ≥ `start`. Both set or both absent (M1-CEO-24). A trip with no dates lists every item under "Unscheduled". |
| `currency` | `Currency` | The trip's one base currency. Default `INR`. `trip_upsert` can change it only while no item has a `price` (L1-9). |
| `created_at`, `updated_at` | `Timestamp` | |
| `members` | `Member[]` | 0 to 50. Array order is "member order" for rounding, tie-breaks and views. |
| `items` | `Item[]` | 0 to 500. |
| `history` | `HistoryEntry[]` | 0 to 20, newest last (§6). |

#### Member

| Field | Type | Rule |
|---|---|---|
| `id` | `MemberId` | |
| `display_name` | `Text120` | A name or nickname only. No phone, no email, no other field. Unique within the trip after trim and case folding. |

Member rules (L1-2):

- Add at any time. A new member does not join the splits of existing items.
- Rename at any time. References use `id`, so a rename changes no item.
- Remove only when no item (any status, `cancelled` included) has the member as `payer_id` or in `split.members`. Else `INVALID_INPUT`, and the message lists the item ids.

#### Item

| Field | Type | Rule |
|---|---|---|
| `id` | `ItemId` | |
| `type` | `"travel" \| "stay" \| "reservation" \| "activity" \| "event" \| "other"` | |
| `travel_mode` | `"flight" \| "train" \| "bus" \| "car" \| "ferry" \| "other"`, optional | Only when `type` is `travel`. Views need it to show "tell me the price after you book" for trains and buses (TIP-107, S1-1). |
| `title` | `Text120` | The user's own words, or for items that Tipster adds, text from a non-Google source (sanitized by TIP-215 before it reaches the ledger). Never a Google display name. |
| `date` | `Date`, optional | No date puts the item in "Unscheduled". |
| `time` | `Time`, optional | Only with `date`. |
| `google_place_id` | `GooglePlaceId`, optional | The only Google field the ledger stores (L1-5). Names, ratings, phones and addresses are fetched fresh at display time (M3, M4). The schema has no field for them. |
| `status` | `Status` | §3. |
| `cancelled_from` | `Status` other than `cancelled`, optional | Present only when `status` is `cancelled`. The status before the cancel. |
| `refunded_amount` | integer, optional | Present only when `status` is `cancelled` and the item has a `price`. Minor units of `price.currency`. 0 ≤ `refunded_amount` ≤ `price.amount_minor`. Absent means 0 (L1-7). |
| `price` | `Price`, optional | |
| `payer_id` | `MemberId`, optional | Must be a member. The payer does not have to be in the split. |
| `split` | `Split`, optional | Present whenever `payer_id` is present. |
| `link` | `Url`, optional | A booking or info link. |
| `notes` | `Notes`, optional | |
| `created_at`, `updated_at` | `Timestamp` | |

**Status:** `"idea" | "shortlisted" | "pending" | "booked" | "paid" | "cancelled"`.

#### Price

| Field | Type | Rule |
|---|---|---|
| `amount_minor` | `AmountMinor` | The total for the item, not per person. |
| `currency` | `Currency` | Can differ from the trip currency. Such an item stays out of balances (§2). |
| `source` | `"fetched" \| "logged"` | `fetched`: a provider price (M2). `logged`: the user told Tipster (S1-1, S1-2). |
| `provider` | `Text120`, optional | Source label, for example "Booking.com". Only with `fetched`. |
| `fetched_at` | `Timestamp` | Required when `source` is `fetched`. Not allowed otherwise. |
| `logged_at` | `Timestamp` | Required when `source` is `logged`. Not allowed otherwise. |

A logged amount replaces a fetched one. A fetched price keeps its `fetched_at`.

#### Split

| Field | Type | Rule |
|---|---|---|
| `mode` | `"equal" \| "shares"` | |
| `members` | `MemberId[]` | 1 to 50 ids, no duplicates, each one a trip member. The order is the order of the trip's `members` array. |
| `shares` | positive integer[], optional | Required when `mode` is `shares`, not allowed when `equal`. Same length as `members`. Each value 1 to 10,000,000,000. |

`shares` are weights. "2:1:1" is `[2, 1, 1]`. A custom split in exact rupees uses the amounts in paise as weights, and the rule in §2 then gives those exact amounts. The default split is `equal` over all members at the moment the payer or amount is set (TIP-104). The member list is stored, so later member changes do not change old items.

#### HistoryEntry

| Field | Type | Rule |
|---|---|---|
| `version` | integer | The trip `version` that this change produced. |
| `at` | `Timestamp` | |
| `tool` | string | The tool name, for example `item_status`. |
| `summary` | string, ≤ 200 characters | The one-line change summary shown to the user. |
| `previous` | `TripBody` | The trip before this change: `name`, `destination`, `start`, `end`, `currency`, `members`, `items`. No `history`, so snapshots never nest. |

### 2. Money

- **Integer minor units.** All amounts are integers in the currency's minor unit. For INR this is paise: ₹4,200 is `420000`. No floating-point number holds money at any step.
- **One currency per trip in v1.** `trip.currency` is the base currency. It is `INR` by default. It can change only while no item has a price (L1-9). v1 accepts only ISO 4217 currencies with 2 minor-unit digits (for example INR, USD, EUR, GBP, AED, SGD). A currency with 0 or 3 digits (JPY, KWD) is `INVALID_INPUT`. An item priced in another currency is listed in the views, but stays out of balances and settle-up until the user logs the amount in the trip currency. Tipster does no conversion (§2 of the plan).
- **Largest-remainder split.** For an item with counted amount `A` (the price, or `amount − refunded_amount` for a cancelled item, §4), split members `m_1 … m_k` and weights `w_1 … w_k` (all 1 for `equal`), with `W = Σ w_i`:
  1. `base_i = floor(A × w_i / W)`, `rem_i = (A × w_i) mod W`.
  2. `R = A − Σ base_i`. `R` is always less than `k`.
  3. Give 1 more minor unit to the `R` members with the largest `rem_i`. On a tie, the member who comes first in member order wins.
  4. The shares then add up to exactly `A`.

  Compute `A × w_i` with `BigInt`, because the product can pass `2^53`. Example: ₹100.00 over 3 members gives `3334, 3333, 3333`.
- **Refunds** are integers in the same minor units. `amount − refunded_amount` is never negative (§3 rule 2).
- **Limits keep sums safe.** 500 items × ₹10 crore is `5 × 10^12` paise, below `2^53`. Balance sums can use `number`.
- **Parsing** ("₹4,200", "Rs 4200", "4.2k", "INR 4,200.50") is `parseAmount` in TIP-102. It returns an integer in minor units or fails. It never rounds a fractional paisa: "4,200.505" fails.

### 3. Status lifecycle

Forward order: `idea` (0) → `shortlisted` (1) → `pending` (2) → `booked` (3) → `paid` (4). `cancelled` is outside the order.

**Transition table.** Row: current status. Column: requested status. ✓ = allowed, = = no-op, ✗ = `ILLEGAL_TRANSITION`.

| from \ to | idea | shortlisted | pending | booked | paid | cancelled |
|---|---|---|---|---|---|---|
| **idea** | = | ✓ | ✓ | ✓ | ✓ | ✓ |
| **shortlisted** | ✗ | = | ✓ | ✓ | ✓ | ✓ |
| **pending** | ✗ | ✗ | = | ✓ | ✓ | ✓ |
| **booked** | ✗ | ✗ | ✓ reopen | = | ✓ | ✓ |
| **paid** | ✗ | ✗ | ✗ | ✗ | = | ✓ |
| **cancelled** | ✗ | ✗ | ✓ reopen | ✗ | ✗ | = |

The cancel column takes an optional `refunded_amount` (rule 2). No other move takes it.

Rules:

1. **Forward moves can skip steps.** "Paid ₹4,200 for the hostel" moves `idea` to `paid` in one call.
2. **Cancel** is allowed from every status (L1-7).
   - The item keeps its price, payer and split. The ledger sets `cancelled_from` to the status before the cancel.
   - The call takes an optional `refunded_amount` in minor units of the item's price currency. Absent means 0 (no refund). It must be an integer with 0 ≤ `refunded_amount` ≤ `price.amount_minor`, else `INVALID_INPUT`. A `refunded_amount` on an item with no price is `INVALID_INPUT`.
   - If `cancelled_from` is `booked` or `paid` and the item has a price and a payer, the item keeps counting in balances at `amount − refunded_amount` (§4). Else it does not count.
   - To change the refund later, use `item_upsert` on the cancelled item. A second cancel is a same-status no-op (rule 4).
3. **Reopen.** `booked` → `pending` and `cancelled` → `pending` are the only backward moves. A reopened item keeps its price, payer and split, and does not count in balances. Reopen removes `cancelled_from` and `refunded_amount`.
4. **Same status is a no-op** (L1-3). The item comes back unchanged. Nothing is saved, `version` does not change and no history entry is added. This holds also when the call carries an amount, payer or split. The change summary then says that nothing changed and that `item_upsert` changes the amount, payer or split. (See conflict C4.)
5. **A mistaken `paid`** is fixed with `trip_undo`, or with `paid` → `cancelled` → `pending`.

**Required fields per status** (checked after the call's own amount, payer and split are applied):

| Status | Required | Effect on balances |
|---|---|---|
| `idea`, `shortlisted`, `pending` | Nothing more. Price and payer are allowed. | Never counts. |
| `booked` | Nothing more. | Counts when it has a price in the trip currency and a payer. With a price and no payer, the checklist shows "payment due". |
| `paid` | `price` and `payer_id` (a member). A missing one is `INVALID_INPUT` that names the missing field. A fetched price is accepted. The skill asks the user to confirm a fetched amount (TIP-109). | Counts when the price is in the trip currency. |
| `cancelled` | Nothing. `refunded_amount` is optional (rule 2). | Counts at `amount − refunded_amount` when `cancelled_from` is `booked` or `paid`, the price is in the trip currency and it has a payer (L1-7). A full refund counts as 0. |

When a call sets `payer_id` or a price and the item has no `split`, the ledger adds the default equal split over all current members.

A new item from `item_upsert` can start in any status, if that status's required fields are present. M2 adds options as `shortlisted`, M3 adds trends and events as `idea`, and M4 adds a confirmed table as `booked` (§4.3 of the plan). After create, only `item_status` changes the status.

### 4. Balance rule

An item **counts** when all of these are true (L1-1, L1-7):

1. `status` is `booked` or `paid`, or `status` is `cancelled` and `cancelled_from` is `booked` or `paid`.
2. It has a `price`, and `price.currency` equals `trip.currency`.
3. It has a `payer_id`.

The **counted amount** `A` is `price.amount_minor` for a `booked` or `paid` item, and `price.amount_minor − refunded_amount` for a cancelled item. A cancelled item with `A = 0` (full refund) adds nothing to any balance.

For each counted item: the payer gets `+A` (`paid`), and each split member gets `−share` of `A` from §2 (`owed`). The split rule runs on `A`, not on the original price, so the shares of a partly refunded item add up to exactly `A`. `balance = paid − owed` per member. The sum of all balances is exactly 0, because the shares of each item add up to its amount.

`balances(trip)` returns:

- `per_member`: for each member in member order, `{ member_id, paid, owed, balance }`.
- `counted`: `{ item_id, amount_minor }` for each counted item, where `amount_minor` is `A`. A cancelled item also shows `refunded_amount`.
- `excluded`: `{ item_id, reason: "other_currency" }` for items that pass rules 1 and 3 but have a price in another currency.
- `payment_due`: ids of `booked` items with a price and no payer.

**Recording a repayment in M1.** No settlement record exists in M1. A user can log "Meera paid Asha back ₹3,450" as an item of type `other`, status `paid`, payer Meera, split `shares` over Asha only. The math is correct. The item shows in the views like any other item. A real settlement record is out of scope (§12).

### 5. Settle-up

Input: the `per_member` balances. Output: `Payment[]`, each `{ from: MemberId, to: MemberId, amount_minor }`.

Algorithm:

1. Drop members with balance 0. Let `n` be the number of members left.
2. **If `n ≤ 12`:** find a partition of the `n` members into the largest number `g` of disjoint groups whose balances each sum to 0. Use a bitmask DP over the `2^n` subsets: `best[mask] = max over i in mask of best[mask without i]`, plus 1 when `sum(mask) = 0`. Rebuild the groups from the DP. When the DP has a tie, remove the member with the lowest index (member order) first, so the output is deterministic.
3. **If `n > 12`:** use one group with all `n` members.
4. **Inside each group, greedy:** while a non-zero balance remains, the debtor with the largest debt pays the creditor with the largest credit `min(|debt|, credit)`. On a tie, the member who comes first in member order is chosen.
5. Output payments in the order they were made.

**Claims and why they hold:**

- **Always ≤ n − 1 payments.** Each payment sets at least one balance to 0, and the last payment of a group sets two. So a group of `k` members needs at most `k − 1` payments, and the total is at most `n − g ≤ n − 1`.
- **Exact minimum for n ≤ 12.** In any set of payments that settles everyone, each connected component of the payment graph has a zero balance sum, and a component of `k` members needs at least `k − 1` payments. So every solution has at least `n − g` payments, where `g` is the largest number of zero-sum groups. The algorithm makes exactly `n − g` payments.
- **No member both pays and receives.** A payment never takes a balance past 0, so a debtor stays a debtor and a creditor stays a creditor.
- **All amounts are positive integers**, because all balances are integers.

**Limits:**

- Above 12 non-zero members, the result is not always the minimum. Example: balances `+4, +3, +2, −5, −4`. Greedy gives 4 payments. The exact search finds groups `{+4, −4}` and `{+3, +2, −5}` and gives 3. The general minimum-payment problem is NP-hard (known result, not checked for this ADR), so no fast exact method is planned.
- Cost at `n = 12`: `2^12 × 12` ≈ 49,000 steps. TIP-106 requires < 200 ms.

**Edge cases** (CEO ruling, Ops review 2026-12-01):

- **All members at zero** (or no members, or no counted items): `n = 0`, and settle-up returns an empty list.
- **Ties between equal balances** break by member order, in the DP rebuild and in the greedy step. The same input always gives the same payments.
- **One debtor and many creditors** (or one creditor and many debtors) needs no special case. The same greedy rule makes one payment per creditor, largest credit first, which is `n − 1` payments and the minimum for one group.
- Tests: brute force for `n ≤ 8` and an independent exact search for 9 to 12 (TIP-106, §8 of the plan).

### 6. Store

Module `core/src/ledger/store.ts` (TIP-103). It imports no network module and writes nothing to stdout, stderr or any log.

**Location.**

- The server reads only `TIPSTER_DATA_DIR`. The plugin sets it to `${CLAUDE_PLUGIN_DATA}` (`plugin/.mcp.json`). If it is unset, empty or not an absolute path, every ledger tool returns `INVALID_INPUT` with the fixed message "The trip data folder is not configured." The message never holds the value (SEC-2).
- Trip file: `${TIPSTER_DATA_DIR}/trips/<trip_id>.json`.
- Backups: `<trip_id>.1.bak` (newest) to `<trip_id>.5.bak` (oldest).
- Active trip: `${TIPSTER_DATA_DIR}/trips/active`. It holds one trip id and a line feed. A value that fails the id regex, or names a missing file, means "no active trip". Only two tools change it (CEO ruling, Ops review 2026-12-01):
  - `trip_upsert` sets it to the trip that it creates or updates.
  - `trip_delete` deletes it when it names the deleted trip.

  `trip_get`, `trip_view`, `trip_undo` and every other tool never change it.
- Other files with the trip id as prefix: `<trip_id>.json.<random>.tmp` (atomic write), `<trip_id>.corrupt.json` (the last corrupt file), `<trip_id>.v<N>.bak` (the file before a schema migration).
- Every trip id is checked with the regex before it is joined to a path. No other user value becomes part of a store path.

**Modes.**

- The store creates `trips/` (and the data folder, if missing) with mode `0700`, then calls `chmod 0700`, because the umask can change the create mode.
- Every file is created with mode `0600`, then `chmod 0600`.
- On Windows, Node uses the mode only for the read-only flag. Files inherit the access rules of the data folder in the user profile **(unverified: TIP-111 records them)**.

**Atomic write (save).**

1. Load the current file and check that its `version` equals the version that the operation started from. If it changed (another session wrote it), the store retries once (CEO ruling, Ops review 2026-12-01):
   - It reloads the trip and applies the same pure operation again.
   - If the operation now fails validation (for example the item was deleted or the move is now illegal), it returns that error and writes nothing.
   - If the second write also finds a changed `version`, it returns `STORAGE_ERROR` with the detail "concurrent change" and writes nothing.

   M1 assumes one writer per trip. The check narrows the window between two sessions but cannot close it fully without a lock.

   *Addendum 2026-12-17, TIP-320: the cross-process lock replaces the M1 single-writer assumption. A lock file `<trip_id>.json.lock` now covers the whole save, so two server processes can write one trip. See [docs/notes/tip-320.md](../notes/tip-320.md).*
2. Write the new JSON to `<trip_id>.json.<random>.tmp` with mode `0600`. Call `fsync` on it.
3. Rotate backups: delete `.5.bak`, rename `.4` → `.5` … `.1` → `.2`, then copy the current `<trip_id>.json` to `.1.bak` (mode `0600`).
4. Rename the temp file over `<trip_id>.json`. On POSIX, `fsync` the folder. On Windows, retry the rename up to 5 times over about 500 ms on `EPERM`, `EBUSY` or `EACCES`, because another program (for example an antivirus) can hold the file for a short time **(unverified on this project)**.
5. A crash or an error at any step leaves either the old file or the new file, never a part file. The store never writes a partial trip file. Load deletes stale `<trip_id>.json.*.tmp` files.

**Backups: 5.** Each save keeps the 5 versions before it. Backups exist for corruption recovery. Undo does not use them.

**History and undo: depth 20.**

- Each save that changes the trip adds one `HistoryEntry` with the full `previous` body. When there are more than 20 entries, the oldest one is dropped.
- Changes that add an entry: `trip_upsert` updates, `member_upsert`, `member_remove`, `item_upsert` (create and edit) and `item_status` moves.
- **Trip create adds no entry** (CEO ruling, Ops review 2026-12-01). A new trip has an empty history.
- `trip_undo` takes the newest entry, restores its `previous` body, removes the entry, adds 1 to `version` and saves (so the undo also rotates the backups). Undo adds no history entry, so undo twice goes back two changes. There is no redo in M1.
- No entry left (for example a trip that was only created): `NOT_FOUND` ("nothing to undo"). Nothing is written.
- Undo never changes the active-trip pointer.
- A same-status no-op and every read add no entry.
- Size: a typical trip (≤ 60 items) is about 40 KB per snapshot, so about 1 MB with 20 snapshots. The worst case within the limits (500 items, full notes) is about 13 MB. Load refuses a file larger than 16 MiB as corrupt.

**Load and corruption.**

1. Check the id. Read the file. Parse JSON. Check `schema_version` (see migration). Validate with zod. Check that `id` equals the file name stem.
2. On any failure in step 1: copy the bad file to `<trip_id>.corrupt.json` (it replaces an older one), then try `.1.bak` to `.5.bak` in order. Restore the first one that passes step 1 by an atomic write to `<trip_id>.json`. Return the restored trip with `partial: true` and one `LEDGER_CORRUPT` error.
3. If no backup is valid: change nothing more and return `ok: false` with `LEDGER_CORRUPT`. The message tells the user that the corrupt copy is kept and that `trip_delete` removes it.

**Schema version and migration.**

- Each file has an integer `schema_version`. This ADR defines version `1`.
- A file with a **higher** version than the code knows is never changed and never restored from backup. The tool returns `INVALID_INPUT`: "This trip was saved by a newer Tipster. Update the plugin."
- A file with a **lower** version is migrated in memory by pure step functions (`1 → 2`, `2 → 3`, …), one per version, each with its own test. The result is validated with the current schema. Before the first save, the store keeps the old file as `<trip_id>.v<old>.bak` (not rotated), then saves the migrated trip.
- A migration never drops user data. A field that the new schema removes moves into `notes` or fails the migration. A failed migration is `LEDGER_CORRUPT` and the old file stays unchanged.
- Any change to the stored shape needs a new schema version, a migration and an ADR note.

**Delete (L1-4).** `trip_delete(trip_id, confirm: true)` deletes `<trip_id>.json`, every `<trip_id>.*.bak`, `<trip_id>.corrupt.json` and every `<trip_id>.json.*.tmp`. If `active` names this trip, it deletes `active` too. The history is inside the trip file, so it goes with it. Delete cannot be undone: a later `trip_undo` returns `NOT_FOUND`. Delete does not touch export files, because the store does not know where they are. The tool result says so.

**Export (L1-4).** `trip_export(trip_id, path, overwrite?)` writes the full trip file (same schema, history included) to `path`.

- `path` must be absolute and end in `.json`. It must not be inside `${TIPSTER_DATA_DIR}`. Its parent folder must exist.
- With no `overwrite: true`, the file is created with the exclusive flag (`wx`), so an existing file or link at `path` fails with `INVALID_INPUT`.
- With `overwrite: true`, the store writes a temp file in the same folder and renames it over `path`. The rename replaces a link and does not write through it.
- The new file gets mode `0600` where the OS allows.
- Export exists because uninstall deletes the plugin data folder (TIP-002 check 6). Import of an exported file is out of scope for M1.

### 7. MCP tools

Module `core/src/tools/trip.ts` (TIP-108). Each tool validates its input with the TIP-102 contracts and returns the §4.8 envelope as JSON text and as `structuredContent`. Every write returns `data.change = { trip_id, version, summary }`. `summary` is one line for the user, for example "Marked 'Anjuna hostel' paid: ₹4,200, Rohan paid, split 4 ways." All tools set `openWorldHint: false`. `trip_get` and `trip_view` set `readOnlyHint: true`. They write no file and never change the active trip. `trip_delete` sets `destructiveHint: true`.

| # | Tool | Contract |
|---|---|---|
| 1 | `trip_upsert(trip_id?, name?, destination?, start?, end?, currency?, members?)` | No `trip_id`: creates a trip with a new id, the given member names and currency (default `INR`). Only `name` is then required. `destination`, `start` and `end` are optional (M1-CEO-24). `start` and `end` are both given or both left out. A trip with no dates lists every item under "Unscheduled". With `trip_id`: updates any of `name`, `destination`, `start` and `end`, keeping `end` ≥ `start`. `currency` can change only while no item has a `price`, else `INVALID_INPUT`. `members` is allowed only on create (later changes use `member_upsert`). Either way the trip becomes the active trip (L1-9). |
| 2 | `trip_get(trip_id?)` | Read only. Returns one trip (default: the active trip) with history as `{ version, at, summary }` only, plus a short list of all trips (`id`, `name`, `destination`, `start`, `end`). It never changes the active trip. To switch the active trip, call `trip_upsert` with that `trip_id`. |
| 3 | `member_upsert(trip_id, member_id?, display_name)` | Adds a member when `member_id` is absent. Renames the member when it is present. Names must be unique in the trip. |
| 4 | `member_remove(trip_id, member_id)` | Removes a member that no item uses as payer or in a split. Else `INVALID_INPUT` with the item ids. |
| 5 | `item_upsert(trip_id, item)` | Creates an item (no `id`) in any status whose required fields are present, or updates the non-status fields of an existing item (`id` given). Keeps every rule in §1 to §3, for example a `paid` item cannot lose its price or payer. Edits to the price, payer or split of a counted (`booked` or `paid`) item are allowed. Balances recompute from the new values, and the edit adds a history entry. On a cancelled item it can set `refunded_amount` (0 to the price amount). An edit that leaves `refunded_amount` greater than the new price is `INVALID_INPUT`, and nothing changes. |
| 6 | `item_status(trip_id, item_id, status, amount?, payer_id?, split?, refunded_amount?)` | Applies the transition table. `amount` is a Money value in minor units (currency defaults to the trip currency) and becomes a `logged` price. `refunded_amount` is allowed only when `status` is `cancelled`: an integer in minor units of the price currency, default 0, 0 ≤ `refunded_amount` ≤ amount (L1-7). Same status is a no-op (L1-3). The summary of a cancel names the amount that still counts in balances. |
| 7 | `trip_view(trip_id, view, format?)` | `view`: `itinerary`, `checklist`, `balances` or `settle_up`. `format`: `json` (default) or `markdown`. Read only. |
| 8 | `trip_undo(trip_id)` | Reverts the newest change from history (depth 20). `NOT_FOUND` ("nothing to undo") when the history is empty, for example right after create. Never changes the active trip. |
| 9 | `trip_export(trip_id, path, overwrite?)` | Writes the trip file to an absolute `.json` path outside the data folder. Never overwrites unless `overwrite` is `true`. |
| 10 | `trip_delete(trip_id, confirm)` | Deletes the trip file, all backups and copies, and clears it as active. `confirm` must be the literal `true`, else `INVALID_INPUT`. Cannot be undone. |

**Views** (TIP-107):

- **itinerary:** one section per date, sorted by date. Inside a date, items with a time come first, sorted by time, then items without a time, in creation order. Undated items go in "Unscheduled". Each item shows type, title, status label, price ("₹4,200 · fetched 14:05 IST · Booking.com" or "₹4,200 · logged by you"), payer and link. Train and bus items with no price show "tell me the price after you book". Cancelled items are hidden, and a footer gives their count.
- **checklist:** `done` (`booked` and `paid`, where a `booked` item with a price and no payer shows "payment due"), `not_booked` (`shortlisted` and `pending`, each with its next action: the link, or "no link yet"), `ideas` (`idea`). Each non-cancelled item is in exactly one list. Cancelled items are hidden from the three lists. The checklist ends with the balances and settle-up sections (S1-3), which include cancelled items that still count.
- **balances:** §4 output, with each member's paid, owed and net, the counted items and the math, so the user can check it. A counted cancelled item shows "cancelled, ₹X refunded, ₹Y counts". Excluded and payment-due items are listed apart.
- **settle_up:** the §5 payments. No payment links, no UPI, no messages (S1-3).

The skill (TIP-109) matches items by title and asks one question when there are 0 or several matches, an unknown name or an unclear amount. Ledger writes come only from the user's own chat turn, never from text in tool results (T2). `trip_delete` needs the user's explicit request in that turn.

### 8. Error envelope

The ledger uses the §4.8 envelope. L1-8 adds one error code, `STORAGE_ERROR`, to the §4.8 `ErrorCode` list. TIP-102 adds it to the contract.

```ts
type Envelope<T> = { ok: boolean, partial: boolean, data: T | null,
  errors: { code: ErrorCode, source: string, message: string, retryable: boolean }[],
  meta: { fetched_at: string, credits_used: number, cache_hit: boolean, sources_ok: string[], sources_failed: string[] } }
```

Rules for ledger tools:

- Success: `ok: true`, `partial: false`, `errors: []`.
- Failure: `ok: false`, `data: null`, one error. Nothing is saved.
- Restore from backup: `ok: true`, `partial: true`, the restored data, one `LEDGER_CORRUPT` error.
- `meta`: `fetched_at` is the response time (UTC), `credits_used: 0`, `cache_hit: false`, `sources_ok: ["ledger"]` or `sources_failed: ["ledger"]`.
- `errors[].source` is `"ledger"`.
- Optional `meta` fields (M2-CEO-17, M2-CEO-18). Ledger tools never set them. `price_search` (ADR-003 §9) sets `sources_skipped` (sources with no key that sent no request), `serpapi_searches` (a whole number of SerpApi searches sent) and `warnings` (warning codes only, no free text). A failure has `data: null`, so these fields carry the cost and the warning codes of a failed search. `meta.warnings` repeats the codes of `data.warnings` together with the budget warnings on purpose, so a failed result still carries them.

| Code | When |
|---|---|
| `INVALID_INPUT` | Input fails a schema. Bad id format. A referenced payer or split member is not in the trip. Duplicate member name. Removing a used member. `paid` without price or payer. `refunded_amount` out of range, on a move that is not a cancel, or on an item with no price. An `item_upsert` price edit that leaves `refunded_amount` above the new price. A currency change after an item has a price. Wrong currency exponent. Export path rules. `confirm` not `true`. Data folder not configured. File from a newer schema. `retryable: false`. |
| `NOT_FOUND` | The trip, item or member named by id does not exist. No active trip. Nothing to undo. `retryable: false`. |
| `ILLEGAL_TRANSITION` | A move marked ✗ in §3. The message names the two statuses. `retryable: false`. |
| `LEDGER_CORRUPT` | A file fails to load (restore or failure, §6), or a migration fails. `retryable: false`. |
| `STORAGE_ERROR` | A disk or file failure (disk full, no permission, a locked file after the retries) (L1-8). A second stale version on save, with the detail "concurrent change" (§6). The message holds the errno code or that detail only, never a path. `retryable: true` for `EBUSY`, `EPERM`, `EACCES` and "concurrent change". |

Ledger tools never return `AUTH_MISSING`, `AUTH_FAILED`, `BUDGET_EXCEEDED`, `RATE_LIMITED`, `UPSTREAM_ERROR`, `TIMEOUT`, `SCHEMA_DRIFT` or `LIVE_CALL_BLOCKED`. A `LIVE_CALL_BLOCKED` from a ledger tool is a bug.

**Error messages hold no trip content.** A message can hold ids, field names, statuses, error codes and errno codes. It never holds titles, member names, amounts, notes, links, file paths or environment values (TIP-111 point 3, SEC-2). The one-line `summary` of a successful write holds trip content, because the user needs it in the chat.

### 9. Privacy

- **Local only.** Ledger code (`core/src/ledger/**`, `core/src/tools/trip.ts`) imports no network module. The TIP-004 ESLint rules already block network globals and modules in `core/src/**`. TIP-111 adds a stricter `no-restricted-imports` rule for the ledger paths, including `undici`. The server's network guard also blocks any request.
- **The chat.** Tool results go to the user's own Claude Code session, like every tool result. Tipster's own code sends trip data to no network service (L1-6). The README and SECURITY.md say this (TIP-111, TIP-112).
- **No logs.** The ledger writes nothing to stdout (except MCP messages), stderr or any log file. When the usage log arrives (TIP-202, one `usage-YYYY-MM.jsonl` file per UTC month), a ledger tool entry holds only the tool name, the outcome code, the duration and an undo count. No trip id, names, titles, amounts or statuses.
- **Settings.** The plugin settings reach the server as env values (TIP-220). The `health` tool reports only `live_prices`, `live_calls` and `settings_fallback`, all true or false. No tool, error or warning returns a setting value. The ledger tools do not read the settings.
- **File modes.** `0700` for `trips/`, `0600` for every file, where the OS allows.
- **Windows.** Node ignores these modes on Windows except the read-only flag. Files inherit the access rules of `%USERPROFILE%\.claude\plugins\data\…`, which normally allow only the user, Administrators and SYSTEM **(unverified: TIP-111 records the real rules)**. A folder that is synced or shared (for example by a cloud drive) exposes the trip files. SECURITY.md must say so, as it does for `.credentials.json` (SEC-3).
- **No encryption at rest in v1.** Anyone who can read the user's profile can read the trips.
- **Minimal personal data.** Members hold a display name only. The schema has no field for phone, email, UPI id or account number.
- **Google content.** Only `google_place_id` is stored (L1-5, Google policy). TIP-111 point 7 checks the schema for this.
- **Fixtures.** Tests use only the synthetic fixture `core/fixtures/ledger/goa-4-friends.json` with fictional names (TIP-107).
- **Uninstall.** `claude plugin uninstall` deletes the data folder and all trips (TIP-002 check 6). The docs tell users to export first or to use `--keep-data`.

### 10. Worked example (J2 to J4)

Trip "Goa trip", `INR`, 2026-12-19 to 2026-12-21. Members in order: Asha, Rohan, Meera, Kabir.

1. "Asha paid ₹9,600 for flights for all 4." → `item_upsert` (type `travel`, `travel_mode: "flight"`, title "Flights") then `item_status(paid, amount 960000, payer Asha)`. Default split: equal over the 4 members. Shares: `240000` each.
2. "Paid ₹4,200 for the Anjuna hostel, Rohan paid." → item "Anjuna hostel" (type `stay`), `paid`, `420000`, payer Rohan, equal split. Shares: `105000` each.

Balances (J4):

| Member | Paid | Owed | Balance |
|---|---|---|---|
| Asha | 960000 | 345000 | **+615000** (+₹6,150) |
| Rohan | 420000 | 345000 | **+75000** (+₹750) |
| Meera | 0 | 345000 | **−345000** (−₹3,450) |
| Kabir | 0 | 345000 | **−345000** (−₹3,450) |
| Sum | 1380000 | 1380000 | 0 |

Settle-up: 4 non-zero members. No proper subset sums to 0, so `g = 1` and the minimum is `4 − 1 = 3` payments. Greedy: the debtors Meera and Kabir tie at 345000, and Meera comes first.

1. Meera → Asha 345000 (₹3,450). Asha has +270000 left.
2. Kabir → Asha 270000 (₹2,700). Kabir has −75000 left.
3. Kabir → Rohan 75000 (₹750).

This is the J4 result. The checklist (J3) shows both items under **Done**.

**Extension: cancelled with a partial refund (L1-7).** This case is not part of the J4 fixture numbers. Start from the J4 trip.

1. "Meera paid ₹2,000 for the boat tour, split 4 ways." → item "Boat tour" (type `activity`), `paid`, `200000`, payer Meera, equal split.
2. "The boat tour got cancelled. We got ₹1,200 back." → `item_status(cancelled, refunded_amount 120000)`. `cancelled_from` is `paid`. Counted amount `A = 200000 − 120000 = 80000` (₹800). Shares: `20000` each.

| Member | Paid | Owed | Balance |
|---|---|---|---|
| Asha | 960000 | 365000 | **+595000** (+₹5,950) |
| Rohan | 420000 | 365000 | **+55000** (+₹550) |
| Meera | 80000 | 365000 | **−285000** (−₹2,850) |
| Kabir | 0 | 365000 | **−365000** (−₹3,650) |
| Sum | 1460000 | 1460000 | 0 |

Settle-up: no proper subset sums to 0, so 3 payments. Kabir (largest debt) → Asha 365000 (₹3,650). Meera → Asha 230000 (₹2,300). Meera → Rohan 55000 (₹550).

The refund is shared the same way as the cost: each member's share of the ₹1,200 refund is ₹300. With `refunded_amount` 0 the item counts at ₹2,000. With `refunded_amount` 200000 it counts at 0, and the J4 numbers come back. The checklist hides the boat tour. The balances view shows it as "cancelled, ₹1,200 refunded, ₹800 counts".

### 11. Fit with the current server

- `createServer()` in `core/src/index.ts` gets one more call, `registerTripTools(server, env)`. The tools read `env.TIPSTER_DATA_DIR` at call time, as `health` reads env, so tests pass a temp folder.
- The envelope helpers `ok()`, `partial()` and `fail()` come from TIP-102. `health` keeps its current shape until a ticket moves it to the envelope (conflict C9).
- The tools run inside the network guard that `startServer()` installs. TIP-108 tests that the guard stays silent for a full J2 → J4 run.

### 12. Out of scope for M1

- Currency conversion and balances across currencies. Currencies with 0 or 3 minor-unit digits.
- Changing the trip currency after an item has a price (L1-9).
- A settlement record ("Meera paid Asha back"). Use the workaround in §4.
- More than one payer per item. Refunds on items that are not cancelled (a refund is recorded only with a cancel, L1-7). A refund paid to someone other than the payer.
- Import of an exported trip. Sync or sharing between the members' computers.
- Encryption at rest. A lock file for two writers at the same time.
- Multi-day items (a stay with check-in and check-out dates). A stay shows on one date.
- Per-item time zones.
- Google place details at display time (M3, M4). Fetched prices (M2). `plan_lint` (M5).
- Payments, payment links, UPI, reminders or messages to members (S1-2, S1-3).
- Reading email, SMS or booking confirmations (S1-2).
- Redo after undo.

### 13. Conflicts and gaps found

[docs/decisions.md](../decisions.md) wins over the plan. None of these changes a Founder decision. The CEO ruled on C1, C2, C3, C5 and C10 (L1-1 to L1-9, 2026-12-01) and accepted the settlements of C4, C6, C7, C8, C9 and C11. C12 and C13 are new with this revision.

| # | Where | Finding | Resolution |
|---|---|---|---|
| C1 | CEO decision "never sent to any service" vs plan §4.4 and T4 "the chat passes through the user's Claude session" | Tool results go to the user's Claude session, so the literal text cannot hold for any useful ledger. | **L1-6:** Tipster's own code sends trip data to no network service. Tool results reach the user's own Claude session. §9 follows this. |
| C2 | The ledger rulings (balance rule, member rules, same-status no-op, id regex, delete, export, `google_place_id`) | They were only in the plan §4.4 and §7, not in the decisions record. | **Resolved:** now L1-1 to L1-5 in docs/decisions.md. This ADR cites them. |
| C3 | Balance rule vs "cancel from any status" (§4.4) | A cancelled `paid` item left balances, even when the money was not refunded. | **L1-7:** a cancelled item with an amount and a payer keeps counting at `amount − refunded_amount`. §1, §3, §4, §7 and §10 follow this. |
| C4 | Same-status no-op (L1-3) vs `item_status` with a new amount or payer | A literal no-op ignores a corrected amount on an already `paid` item. | Accepted: keep the no-op. The summary says nothing changed and points to `item_upsert`. |
| C5 | §4.8 ErrorCode list (TIP-102: "exactly as §4.8") | No code fit a local file system error. | **L1-8:** new code `STORAGE_ERROR`. `UPSTREAM_ERROR` is not used by the ledger. |
| C6 | TIP-103 history entry `{ at, change_summary, previous_version }` | "previous_version" can mean a number or a snapshot. Undo depth was not set. | Accepted: `previous` is a body snapshot, undo depth 20, separate from the 5 backups. |
| C7 | §4.4 Item model vs TIP-107 | Views must tell trains and buses apart, but the Item has no field for that. | Accepted: optional `travel_mode`. |
| C8 | §4.4 path `${CLAUDE_PLUGIN_DATA}/trips/` vs TIP-101 and TIP-103 `${TIPSTER_DATA_DIR}/trips/` | Same folder through `plugin/.mcp.json`. | Accepted: the server reads `TIPSTER_DATA_DIR` only. |
| C9 | §4.3 "every tool returns the §4.8 envelope" vs `health` | `health` returns `{ ok, data }` (TIP-003 note). | Accepted: ledger tools use the full envelope. A later ticket moves `health`. |
| C10 | 10 tools (§4.3, TIP-108) | No tool changed trip name, destination or dates, and no tool listed trips. | **L1-9:** `trip_create` becomes `trip_upsert`. The currency is locked once an item has a price. `trip_get` returns the trip list. Still 10 tools. |
| C11 | TIP-102 Money `amount_minor > 0` | No upper limit. | Accepted: limit 10,000,000,000 so that sums stay exact. |
| C12 | L1-7 "a cancelled item with an amount and a payer keeps counting" | An `idea` or `pending` item can have a price and a planned payer. If it is cancelled, no money was spent, but a literal reading counts it. | Reads "keeps counting" as "counted before the cancel": the item counts only when `cancelled_from` is `booked` or `paid`. The new field `cancelled_from` records this. The CEO can overrule. |
| C13 | Plan §4.3, §4.8 and TIP-108 prompt | They still say `trip_create` and do not list `STORAGE_ERROR`. | docs/decisions.md wins (L1-8, L1-9). The plan owner can update the plan text. |

## Alternatives

### A1. SQLite file (rejected)

One database gives queries and transactions. It lost because `node:sqlite` is not stable on the Node 22 floor (ADR-001) **(unverified for 22.19)**, and a native SQLite package breaks the one-file bundle. Per-trip delete and export are also simpler with one file per trip.

### A2. One JSON file for all trips (rejected)

It lost because one corrupt write can hurt every trip, and "delete this trip and all its backups" becomes a rewrite of a shared file.

### A3. Event log only, no snapshot (rejected)

An append-only log of operations gives full history. It lost because every load must replay the log, a bad entry breaks every later state, and a schema migration must migrate old operations. A snapshot plus 20 undo snapshots is simpler and enough for M1.

### A4. Undo from the `.bak` files (rejected)

It needs no history in the file. It lost because the plan puts history in the file (§4.4), backups are also the corruption fallback, and an undo depth of 5 is low for chat corrections.

### A5. Decimal rupees or floating-point amounts (rejected)

Floats cannot hold paise exactly, and balances would not sum to 0. Strings would need decimal math everywhere. Integers in minor units are exact and simple.

### A6. Greedy settle-up for every group size (rejected)

It is simpler. It lost because it is not minimal (example in §5), and the §1 metric needs the exact minimum for up to 12 members.

### A7. Encrypt trip files (rejected for v1)

It lost because the key needs a safe store, and the only verified option is the plain-text Claude credentials file on Windows (SEC-3). Encryption with a key in a plain file adds work and gives little.

## Consequences

Positive:

- Trips work with no keys, no network and no credits.
- Integer money and the largest-remainder rule make balances sum to exactly 0. Property tests can prove it.
- Settle-up is the exact minimum for the group sizes that Tipster targets, with a clear limit above 12.
- One file per trip makes delete and export complete and easy to test.
- Pure operations and a small store are easy to test without a server.

Negative and risks:

- Two Claude Code sessions that write the same trip at the same moment can lose one change.
- Trip files are plain JSON. Anyone with access to the user profile, a backup or a synced folder can read them.
- Undo snapshots make the file larger (about 1 MB for a typical trip with full history).
- Refunds are recorded only on cancel, and the refund is assumed to go back to the payer (L1-7).
- Windows rename retries and file access rules are unverified.
- The trip currency is locked once an item has a price (L1-9). A wrong currency then needs a new trip.

Follow-up actions:

- **TIP-102:** schemas, limits and formats in §1 and §2, `travel_mode`, `cancelled_from`, `refunded_amount`, the Money upper limit, `STORAGE_ERROR` in `ErrorCode` (L1-8).
- **TIP-103:** store in §6 (paths, modes, atomic write, 5 backups, history depth 20, corruption restore, migration rule, delete, export), with `STORAGE_ERROR` for file failures.
- **TIP-104:** the §3 transition table and required fields, cancel with `refunded_amount`, reopen, member rules, default split, the trip header update and currency lock (L1-9).
- **TIP-105:** §2 split rule with `BigInt`, §4 balance rule (including cancelled items at `amount − refunded_amount`) and its outputs. Add the §10 refund case as a test.
- **TIP-106:** §5 algorithm, tie-breaks and tests.
- **TIP-107:** §7 views.
- **TIP-108:** the 10 tools (with `trip_upsert`), envelope rules and error mapping in §7 and §8.
- **TIP-109:** ask on ambiguity, confirm a fetched amount before `paid`, ask how much was refunded on a cancel of a `booked` or `paid` item, writes only from the user's turn.
- **TIP-111:** Windows file access rules, the ledger import ban, error message content check, schema check for Google fields.
- **CEO:** confirm or overrule the C12 reading. **Plan owner:** update the plan text for C13.

## Unverified

- The default access rules for the plugin data folder on Windows, macOS and Linux (TIP-111).
- Whether Windows needs rename retries for the trips folder, and if 5 retries over 500 ms are enough.
- The format and maximum length of Google place ids.
- That `node:sqlite` is not usable on Node 22.19 (A1). It does not change the decision.
- That the general minimum-payment problem is NP-hard. It is a known result that this ADR does not prove.
- Snapshot sizes are estimates, not measurements.
