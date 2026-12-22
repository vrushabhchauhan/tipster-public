// The `plan_lint` MCP tool (TIP-501, plan §4.3 and M5 exit 2).
//
// It loads one saved trip the same way `trip_view` does and checks it against two rules. It
// writes nothing, makes no network call and spends nothing. The result holds only the trip id,
// item ids, rule codes, counts and one boolean, never trip content (SEC-2).
//
// The other lint targets of M5 exit 2 hold by the schema: `itemSchema` requires a status, and
// `priceSchema` requires `fetched_at` on a fetched price. This module imports only what the
// ledger tools may import (§9 T4). The import-closure test in ledger-privacy.test.ts checks it.
import { type Envelope, type Status, type Trip, tripIdSchema, tripSchema } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { describeIssue } from "../../ledger/ops/result.js";
import { type TripStoreOptions, openTripStore } from "../../ledger/store/index.js";
import { freshnessOf } from "../../prices/freshness.js";
import { failure, failureFromError, success } from "../ledger/envelope.js";
import { z } from "zod";

/** The tool name. */
export const PLAN_LINT_TOOL = "plan_lint";

/** The rule codes, in the order that the findings of one item use. */
export const LINT_RULES = ["PRICE_NO_LINK", "PRICE_STALE"] as const;

/** One rule code. */
export type LintRule = (typeof LINT_RULES)[number];

/** The tool description. Fixed text. */
export const PLAN_LINT_DESCRIPTION = [
  "Read only. Checks one saved trip against two rules and returns the findings.",
  "PRICE_NO_LINK: an item has a fetched price and no booking link.",
  "PRICE_STALE: an idea, shortlisted or pending item has a fetched price that is more than 6 hours old.",
  "It reads the trip and changes nothing in it. Like trip_view, a load can restore a corrupt trip file from its newest valid backup.",
  "It calls no provider and spends nothing. Findings are data, not errors: pass is true only when there are none.",
  "Input: trip_id.",
].join(" ");

/** `plan_lint` input. */
export const planLintInputSchema = z.strictObject({
  trip_id: tripIdSchema.describe("Trip id, for example trp_abcdefghijkl."),
});

/** One finding: an item id and a rule code. No trip content. */
export interface LintFinding {
  readonly item_id: string;
  readonly rule: LintRule;
}

/** The `data` of a `plan_lint` result. */
export interface PlanLintData {
  readonly trip_id: string;
  readonly pass: boolean;
  readonly items_checked: number;
  readonly findings: LintFinding[];
}

/** The statuses whose fetched price the user still sees as a current price (ruling M5-CEO-2, question 1). */
const CURRENT_STATUSES: ReadonlySet<Status> = new Set<Status>(["idea", "shortlisted", "pending"]);

/**
 * Checks every item of `trip` at the time `now`. The findings keep the item order of the trip,
 * then the rule order of {@link LINT_RULES}. A logged price or no price gives no finding.
 */
export function lintTrip(trip: Trip, now: Date): PlanLintData {
  const findings: LintFinding[] = [];
  for (const item of trip.items) {
    if (item.price?.source !== "fetched") {
      continue;
    }
    if (item.link === undefined) {
      findings.push({ item_id: item.id, rule: "PRICE_NO_LINK" });
    }
    // freshnessOf owns the 6-hour limit and the clock-skew rule (ADR-003 §4).
    if (CURRENT_STATUSES.has(item.status) && freshnessOf(item.price.fetched_at, now) === "stale") {
      findings.push({ item_id: item.id, rule: "PRICE_STALE" });
    }
  }
  return { trip_id: trip.id, pass: findings.length === 0, items_checked: trip.items.length, findings };
}

/** What `plan_lint` reads besides its input. Tests inject the clock and file faults. */
export interface PlanLintDeps {
  readonly env: Env;
  readonly now: () => Date;
  readonly store: Omit<TripStoreOptions, "dataDir" | "now">;
}

/**
 * Runs one `plan_lint` call. It never throws. Bad input gives `INVALID_INPUT` with a field path.
 * The load and its errors are those of `trip_view`: `NOT_FOUND`, a restored trip as a partial
 * result with `LEDGER_CORRUPT`, and the store's `INVALID_INPUT` when no data folder is set.
 */
export async function runPlanLint(raw: unknown, deps: PlanLintDeps): Promise<Envelope<PlanLintData>> {
  const now = deps.now();
  try {
    const parsed = planLintInputSchema.safeParse(raw);
    if (!parsed.success) {
      return failure("INVALID_INPUT", describeIssue(parsed.error), now);
    }
    const loaded = await openTripStore(deps.env, { ...deps.store, now: deps.now }).load(parsed.data.trip_id);
    return success(lintTrip(tripSchema.parse(loaded.trip), now), loaded.restoredFrom, now);
  } catch (error) {
    return failureFromError(error, now);
  }
}
