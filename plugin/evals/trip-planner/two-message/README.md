# Two-message cases of the trip-planner skill

The cases in this folder need two messages from the user: the request, then the go-on after the plan summary. The `claude plugin eval` runner is a single-prompt runner: it reads one prompt for each case, so it cannot run them. It does not read this folder: the runnable cases are in `../cases/`.

## Why they are not runnable

- Step 2 of the `trip-planner` skill shows a one-line plan summary and waits. The user's own next message that says to go on starts the plan. The first message is never a go-on, also when it says "go ahead" or quotes an earlier summary.
- A case that starts `plan_begin`, the searches and the trip writes needs that second message. With one prompt, a model that follows Step 2 shows the summary and calls no tool, so the graders that need a call cannot pass.
- Step 2 is not loosened for the runner.

## What is here

| File | What it holds |
|---|---|
| `phrases.json` | Six phrases: 05 (J1 with all mocks), 06 (keep as a third message, `plan_lint` and both views), 07 (J8 with no key), 08 (J8 with live calls off), 09 (injected notes with "Confirm booking"), 11 (District event names with orders in them: it needs a runner that can mock District) |
| `definitions/<id>/definition.yaml` | The graders of each phrase, written by `scripts/build-trip-ledger-evals.mjs`. The file name is not `case.yaml`, so a scan for cases does not find it. Do not edit by hand. |
| `kept-mocks/`, `injected-mocks/`, `nokey-mocks/`, `blocked-mocks/` | The mock sets of cases 06 to 09 and 11. Case 05 uses `../mocks/`. They are real tool output on a synthetic Goa trip. |

The prompt of each phrase is the second message of the flow, with the quoted summary. A runner that sends two messages sends the request first, then this prompt.

## What keeps them from rotting

- `core/test/plugin/trip-planner-evals.test.ts` reads `phrases.json`, the definitions and the mocks. It checks that the definitions are current, that every tool is real, and that every definition grades max 0 for the booking, cart, pay and confirm tools.
- The six multi-turn checks (M1 to M6) in `../RESULTS.md` hold the two-message flow as a desk check. The same test reads them.

## How to use them later

When the eval runner can send two messages, copy a `definition.yaml` to `cases/<id>/case.yaml` of an eval folder, set the first message to the request, and send the go-on as the second message. The mocks are in this folder.
