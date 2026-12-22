# Contributing to Tipster

Tipster is pre-release software. The `main` branch has the offline trip ledger, prices, trends, table help and a trip planner. [README.md](README.md#status-pre-release) says what has run live and what has not. The plan for version 1 is in [ROADMAP.md](ROADMAP.md). The rules that the code follows are in [docs/decisions.md](docs/decisions.md), and the user journeys are in [docs/journeys.md](docs/journeys.md). Read them before you start work.

To report a security problem, do not open an issue. Follow [SECURITY.md](SECURITY.md).

## Before you start

- Open an issue that describes the change. Wait for a maintainer to agree before you write code.
- Keep each change to one ticket.
- Tipster uses the MIT License. See [LICENSE](LICENSE). Your contribution uses the same license.

## Tests first

Write the test before the code.

1. Write a test that shows the new behaviour or the bug.
2. Run it and see it fail.
3. Write the code.
4. Run the test and see it pass.

A change to `core/` without a test does not merge. The test tools are vitest, fast-check and undici `MockAgent`. `core/package.json` pins the exact versions, and [ADR-001](docs/adr/ADR-001-language-runtime.md) explains the choice.

## Fixtures only

Tests use fixtures, not live services. Each fixture has one of three kinds:

| Kind | What it is |
|---|---|
| recorded | A real provider response, recorded once and replayed offline |
| example | A response copied from the provider's public docs |
| synthetic | A response written by hand for the test |

Accuracy checks use only recorded fixtures.

Before you commit a fixture, remove these items from it:

- API keys, in headers, query strings and bodies.
- Trip data: names, amounts, payers and statuses from a real trip.
- Any other personal data.

## No live network calls in tests or CI

- Tests and CI must never call a live service.
- A network guard blocks live calls in tests.
- Do not record or refresh a fixture with a paid key. Only the Founder approves a recording run, because it spends credits.

## No real keys in commits

- Never commit a real API key, token or password.
- Use dummy values in tests and examples, for example `DUMMY-FIRECRAWL-KEY`.
- Keep local secrets in `.env`. Git ignores `.env` and `.env.*`.
- If you commit a key by mistake, tell a maintainer and rotate the key at once. Removing the commit is not enough.

## Tickets and branches

Every change has a ticket ID in the form `TIP-NNN`, for example `TIP-103`.

1. Make a branch from `main` with the name `tip-NNN`, for example `tip-103`.
2. Do the work on that branch. Write the tests first.
3. Do not merge your own branch.

The change then goes through these steps in order:

1. **Code review.** A reviewer checks correctness and quality. You fix the findings.
2. **QA.** A tester checks the change against the ticket's acceptance criteria.
3. **Red Team.** A security reviewer checks for leaked secrets, injection and terms-of-service risk.
4. **Merge.** A maintainer merges the branch to `main` after all three steps pass and all CI checks are green (PROC-1).

## Commit messages

- Write the first line in the imperative mood, for example "Add settle-up tests". Keep it to about 72 characters or fewer.
- Put the ticket ID in the first line or the body, for example "(TIP-103)".
- In the body, explain what changed and why.
- If an AI agent wrote or co-wrote the commit, end the message with a `Co-Authored-By:` trailer for it. Put a blank line before the trailer. Example:

  ```text
  Add settle-up tests (TIP-106)

  Check that settle-up uses at most n-1 payments for groups of up to 12.

  Co-Authored-By: <agent or person name> <email>
  ```

## Plugin check

If you change `plugin/` or `.claude-plugin/`, run the plugin check. It needs the `claude` CLI on your `PATH`.

```text
node scripts/validate-plugin.mjs
```

## Architecture decisions

Record each architecture decision as an ADR in `docs/adr/`. Copy [docs/adr/0000-template.md](docs/adr/0000-template.md) and give the file the next number.

## Docs style

- Write plain English.
- Use short sentences and the active voice.
- Use no marketing adjectives.
- Do not claim that a feature works before it works. Mark unchecked facts as "unverified".
- Do not put personal names or email addresses in docs.
