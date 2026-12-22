// The `plan_begin` and `plan_lint` MCP tools of the trip-planner module (TIP-501, plan §4.3).
//
// `plan_begin` issues a plan id from the one plan registry of the server, the registry that
// `price_search`, `place_lookup` and `trend_scout` check (M2-CEO-13, M4-CEO-1 item 1). It needs no
// data folder and no key, and it never builds the budget guard. A caller can call it again for a
// new plan with a fresh per-plan cap. That adds no path: the plan tools already issue a new plan
// when plan_id is left out, and the monthly caps of the budget guard bound such a caller
// (ruling M5-CEO-2, question 6).
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { type Envelope, envelopeError, fail, ok } from "../../contracts/index.js";
import type { Env } from "../../env.js";
import { describeIssue } from "../../ledger/ops/result.js";
import { toolResult } from "../ledger/envelope.js";
import type { TripToolOptions } from "../ledger/index.js";
import { advertised } from "../ledger/schemas.js";
import { PLAN_TTL_MS, type PlanRegistry } from "../prices/plans.js";
import { PLAN_LINT_DESCRIPTION, PLAN_LINT_TOOL, planLintInputSchema, runPlanLint } from "./lint.js";
import { z } from "zod";

/** The tool name. */
export const PLAN_BEGIN_TOOL = "plan_begin";

/** The `source` of every `plan_begin` error, and the one entry of `sources_ok` or `sources_failed`. */
export const PLAN_SOURCE = "plan";

/** The tool description. Fixed text. */
export const PLAN_BEGIN_DESCRIPTION = [
  "Starts a plan and returns its plan_id, expires_at and credit_cap.",
  "Pass the plan_id to price_search, place_lookup and trend_scout, so that their calls count against one plan.",
  "The plan has a credit cap and lives 2 hours.",
  "This tool calls no provider and spends nothing.",
  "Input: none.",
].join(" ");

/** `plan_begin` input: no fields. */
export const planBeginInputSchema = z.strictObject({});

/** The `data` of a `plan_begin` result. */
export interface PlanBeginData {
  readonly plan_id: string;
  readonly expires_at: string;
  readonly credit_cap: number;
}

/** What `plan_begin` reads besides its input. */
export interface PlanBeginDeps {
  /** The one plan registry of the server. */
  readonly plans: PlanRegistry;
  /** `plan_credit_cap` from the plugin settings. */
  readonly creditCap: number;
  readonly now: () => Date;
}

/** Runs one `plan_begin` call. Any field gives `INVALID_INPUT` with a field path. */
export function runPlanBegin(raw: unknown, deps: PlanBeginDeps): Envelope<PlanBeginData> {
  const now = deps.now();
  // Only a missing argument counts as {}. A null gives INVALID_INPUT, as in call_script.
  const parsed = planBeginInputSchema.safeParse(raw === undefined ? {} : raw);
  if (!parsed.success) {
    const error = envelopeError("INVALID_INPUT", describeIssue(parsed.error), { source: PLAN_SOURCE });
    return fail(error, { now, sources_failed: [PLAN_SOURCE] });
  }
  const data: PlanBeginData = {
    plan_id: deps.plans.issue(now),
    expires_at: new Date(now.getTime() + PLAN_TTL_MS).toISOString(),
    credit_cap: deps.creditCap,
  };
  return ok(data, { now, sources_ok: [PLAN_SOURCE] });
}

/**
 * Registers `plan_begin` and `plan_lint`. `plan_lint` reads `env.TIPSTER_DATA_DIR` at call time,
 * with the clock and the store options of the ledger tools.
 */
export function registerPlanTools(server: McpServer, env: Env, begin: PlanBeginDeps, tripOptions: TripToolOptions = {}): void {
  server.registerTool(
    PLAN_BEGIN_TOOL,
    {
      title: "Begin a plan",
      description: PLAN_BEGIN_DESCRIPTION,
      inputSchema: advertised(planBeginInputSchema),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    (args): CallToolResult => toolResult(runPlanBegin(args, begin)),
  );
  const lint = { env, now: tripOptions.now ?? (() => new Date()), store: tripOptions.store ?? {} };
  server.registerTool(
    PLAN_LINT_TOOL,
    {
      title: "Lint a trip plan",
      description: PLAN_LINT_DESCRIPTION,
      inputSchema: advertised(planLintInputSchema),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args): Promise<CallToolResult> => toolResult(await runPlanLint(args, lint)),
  );
}
