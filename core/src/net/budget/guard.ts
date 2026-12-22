// Budget guard (TIP-202, ADR-003 §5, plan §4.6 and §9 T9).
//
// Reserve before the call, settle after it:
// 1. reserve() checks spent + reserved + estimate against every open limit. When one
//    would pass, it refuses with BUDGET_EXCEEDED before any request, and logs the refusal.
// 2. Before each HTTP retry, reserveRetry() holds one more attempt. When a limit refuses
//    it, the client sends no retry and returns the last error (ADR-003 §5 rule 5: every
//    request that left the process counts).
// 3. settle() records the real cost of every attempt that left the process: the credits
//    that the response states for the last attempt, else the estimate. A failed or
//    timed-out attempt also records the estimate. A call that never left the process
//    (no key, live gate closed) costs 0. A second settle of one reservation does nothing.
// 4. Cache hits cost 0 and reserve nothing (recordCacheHit).
//
// Limits: credits per run (50 for a price lookup, trend_run_credit_cap 300 for a trend run)
// and per plan_id (plan_credit_cap 350), and Firecrawl credits per UTC month from the usage log:
// warn at 400 (80%), refuse past 500 (M2-CEO-13 item 2). The plugin settings set the plan, trend run
// and monthly Firecrawl caps (TIP-220, limitsFromSettings). SerpApi: a UTC-month counter from the usage log,
// warn at 200, refuse at 250, at most 4 per plan_id. Google Places: a UTC-month counter per
// SKU from the usage log, warn at 80% of Google's global free cap and refuse past 90% of it
// (M3-CEO-2 rule 1). A Google call needs a plan_id, and each plan_id has a cap per call kind:
// 13 Text Search, 10 rating details and 8 phone details (M3-CEO-2 rule 2). The Google daily cap
// (TIP-319, the google_daily_cap setting) counts requests per Google day (America/Los_Angeles) and per
// quota class, `search` and `details`, from the usage log; it warns at 80% and refuses past the cap.
//
// Process scope (Red Team 2, M2-CEO-7):
// - The monthly Firecrawl, SerpApi and Google counters are shared by every server process that uses
//   the same data folder. Each reserve() reads the current month's usage log
//   (`usage-YYYY-MM.jsonl`, M2-CEO-8 N3) again, so a second Claude session
//   sees the searches that the first one settled. Reservations that have not settled are
//   visible only in their own process. Two processes can each pass the last place at the same
//   time, so the monthly overspend is at most one search per concurrent server process
//   (M2-CEO-8 N1, accepted). The Google daily count follows the same rule.
// - The run caps and the per-plan caps (plan_credit_cap 350, SerpApi 4, Google 13, 10 and 8)
//   live in memory. They count per server process and start at 0 after a restart.
import type { ErrorCode } from "../../contracts/errors.js";
import { ClientError, errorCodeOf, isClientError } from "../clients/errors.js";
import { skuTier, type GoogleSku, type SkuTier } from "../clients/google-places.js";
import { DEFAULT_SETTINGS, type Settings } from "../../settings.js";
import {
  GOOGLE_DAILY_WARN,
  GoogleDailyCapError,
  countGoogleDay,
  googleClassOfKind,
  googleClassOfSku,
  googleDay,
  googleDayMonths,
  suspectCount,
  googleDailyWarnLevel,
  type GoogleClass,
  type GoogleClassCounts,
  type GoogleDayCount,
} from "./google-day.js";
import { USAGE_CAPABILITY, USAGE_NAME, type UsageLog, type UsageReadResult } from "./usage-log.js";

/** Credit limit of one price_search call (ADR-003 §5 rule 2, M2 exit 6). */
export const PRICE_LOOKUP_CREDIT_CAP = 50;

/** Default `trend_run_credit_cap` (plan §4.6). */
export const TREND_RUN_CREDIT_CAP = DEFAULT_SETTINGS.trend_run_credit_cap;

/**
 * Most plan entries that one guard keeps (M2-CEO-18), as the plan registry of `price_search`
 * does. A new plan past it drops the oldest entry. A settle of a dropped plan changes only the
 * monthly and run counters.
 */
export const GUARD_PLAN_MAX = 1_000;

/** The share of the monthly Firecrawl cap that starts a warning (M2-CEO-13). */
export const FIRECRAWL_WARN_RATIO = 0.8;

/**
 * The limits of the guard. Every cap must be a finite number of 0 or more. A cap of 0
 * refuses every call of its kind. The three Google ratios must be more than 0 and at most 1.
 */
export interface BudgetLimits {
  /** `plan_credit_cap`: Firecrawl credits per plan_id, per server process. */
  readonly planCredits: number;
  /** `trend_run_credit_cap`: Firecrawl credits of one trend run ({@link BudgetGuard.openTrendRun}). */
  readonly trendRunCredits: number;
  /** Firecrawl credits per UTC month before a warning (80% of the cap). */
  readonly firecrawlMonthlyWarn: number;
  /** Firecrawl credits per UTC month. The guard refuses a call that would pass it. */
  readonly firecrawlMonthlyMax: number;
  /** SerpApi searches per UTC month before a warning. */
  readonly serpapiMonthlyWarn: number;
  /** SerpApi searches per UTC month. The guard refuses the next one. */
  readonly serpapiMonthlyMax: number;
  /** SerpApi searches per plan_id, per server process. */
  readonly serpapiPerPlan: number;
  /** Google's free cap of Places calls per UTC month for each SKU of a tier (global price list, M3-CEO-2 rule 1). */
  readonly googleMonthly: Readonly<Record<SkuTier, number>>;
  /** Share of a Google free cap that starts a warning. */
  readonly googleWarnRatio: number;
  /** Share of a Google free cap that the guard allows. It refuses a call past `floor(cap × ratio)`. */
  readonly googleRefuseRatio: number;
  /** Google Places calls per plan_id and call kind, per server process (M3-CEO-2 rule 2). */
  readonly googlePerPlan: Readonly<Record<GoogleCallKind, number>>;
  /** Google Places requests per Google day for each quota class (`google_daily_cap`, TIP-319). The guard refuses a call that would pass it. */
  readonly googleDailyCap: number;
  /** Share of the Google daily cap that starts a warning (80%). */
  readonly googleDailyWarnRatio: number;
}

/** Limits that a caller can override. A key with the value undefined keeps the default. */
export type BudgetLimitsInput = Partial<Omit<BudgetLimits, "googleMonthly" | "googlePerPlan">> & {
  readonly googleMonthly?: Partial<Record<SkuTier, number>>;
  readonly googlePerPlan?: Partial<Record<GoogleCallKind, number>>;
};

/**
 * Default limits. Google: the global free caps per SKU and month from Google's pricing page
 * (checked 2026-12-06, M3-CEO-2 rule 1): Essentials 10,000, Pro 5,000, Enterprise and
 * Enterprise + Atmosphere 1,000. Essentials IDs Only has no free cap (unlimited), so the guard
 * uses the Essentials value as a safe limit. The India caps (35,000 Pro, 7,000 Enterprise) apply
 * only to India pricing accounts (unverified for the user), so they are not used. The guard warns
 * at 80% and refuses past 90%: 4,500 Pro and 900 Enterprise calls a month.
 */
export const DEFAULT_LIMITS: BudgetLimits = {
  planCredits: DEFAULT_SETTINGS.plan_credit_cap,
  trendRunCredits: DEFAULT_SETTINGS.trend_run_credit_cap,
  firecrawlMonthlyWarn: firecrawlWarnLevel(DEFAULT_SETTINGS.firecrawl_monthly_credit_cap),
  firecrawlMonthlyMax: DEFAULT_SETTINGS.firecrawl_monthly_credit_cap,
  serpapiMonthlyWarn: 200,
  serpapiMonthlyMax: 250,
  serpapiPerPlan: 4,
  googleMonthly: { essentials_ids: 10_000, essentials: 10_000, pro: 5_000, enterprise: 1_000, enterprise_atmosphere: 1_000 },
  googleWarnRatio: 0.8,
  googleRefuseRatio: 0.9,
  googlePerPlan: { text_search: 13, details_rating: 10, details_phone: 8 },
  googleDailyCap: DEFAULT_SETTINGS.google_daily_cap,
  googleDailyWarnRatio: 0.8,
};

/** The monthly Firecrawl warning level of a cap: 80% of it, rounded up (M2-CEO-14). 400 for 500. */
export function firecrawlWarnLevel(cap: number): number {
  return Math.ceil(cap * FIRECRAWL_WARN_RATIO);
}

/**
 * The limits that the plugin settings set (TIP-220): the plan cap, the trend run cap, the
 * monthly Firecrawl cap with its warning level, and the Google daily cap (TIP-319). Every other
 * limit keeps its default.
 */
export function limitsFromSettings(settings: Settings): BudgetLimitsInput {
  const monthly = settings.firecrawl_monthly_credit_cap;
  return {
    planCredits: settings.plan_credit_cap,
    trendRunCredits: settings.trend_run_credit_cap,
    firecrawlMonthlyMax: monthly,
    firecrawlMonthlyWarn: firecrawlWarnLevel(monthly),
    googleDailyCap: settings.google_daily_cap,
  };
}

/** The Google Places call kinds of plan §4.6. Each one has its own per-plan cap (M3-CEO-2 rule 2). */
export const GOOGLE_CALL_KINDS = ["text_search", "details_rating", "details_phone"] as const;

/** One Google Places call kind. `text_search` needs a Text Search SKU, the others a Place Details SKU. */
export type GoogleCallKind = (typeof GOOGLE_CALL_KINDS)[number];

/** What one call can cost. */
export type Charge =
  | { readonly backend: "firecrawl"; readonly credits: number }
  | { readonly backend: "serpapi" }
  | { readonly backend: "google_places"; readonly sku: GoogleSku; readonly kind: GoogleCallKind };

/**
 * A warning code. No free text. `FIRECRAWL_MONTHLY_WARN`: this UTC month's Firecrawl credits reached
 * the warning level. `USAGE_LOG_CORRUPT`: this month's usage log has lines that the guard
 * cannot read. Each one counts as one SerpApi search this month (Red Team 1).
 * `COST_ABOVE_ESTIMATE`: a Firecrawl call settled more credits than the guard held for it
 * (M2-CEO-21 rule 5). `GOOGLE_DAILY_WARN`: today's Google requests of a quota class reached 80% of
 * the daily cap (TIP-319).
 */
export type BudgetWarning = "FIRECRAWL_MONTHLY_WARN" | "SERPAPI_MONTHLY_WARN" | "GOOGLE_MONTHLY_WARN" | "GOOGLE_DAILY_WARN" | "USAGE_LOG_WRITE_FAILED" | "USAGE_LOG_CORRUPT" | "COST_ABOVE_ESTIMATE";

/** The credit budget of one price_search call or one trend run. */
export class RunBudget {
  /** Credits that settled calls cost. */
  spent = 0;
  /** Credits held by calls that have not settled. */
  reserved = 0;
  /** SerpApi searches that settled calls sent. No cap: the runner reads it to report the cost. */
  searches = 0;
  /**
   * The budget warnings of every metered call of the run, each code once (M2-CEO-18). A thrown
   * error carries no warnings, and a code bug can stop the run after a call that warned, so the
   * guard keeps them here and the runner and the tool report them.
   */
  readonly warnings: BudgetWarning[] = [];

  constructor(readonly cap: number) {}
}

/** One metered call. */
export interface MeteredRequest {
  /** Catalog provider, SerpApi engine, or `places`. Must match {@link USAGE_NAME}. */
  readonly provider: string;
  /** Catalog capability or Places operation. Must match {@link USAGE_CAPABILITY}. */
  readonly capability: string;
  /** The estimate of one attempt. */
  readonly charge: Charge;
  readonly planId?: string;
  readonly run?: RunBudget;
}

/** A held reservation. Pass it to {@link BudgetGuard.settle}. Only the first settle counts. */
export interface Reservation {
  readonly request: MeteredRequest;
  /** The warnings of the reserve and of each granted retry, each code once. */
  readonly warnings: readonly BudgetWarning[];
}

/** How a call ended. */
export interface Settlement {
  readonly outcome: "OK" | ErrorCode;
  /** True when the request may have left the process. */
  readonly sent: boolean;
  /** HTTP attempts that may have left the process. Defaults to 1 when `sent`, else 0. */
  readonly attempts?: number;
  /** Credits that the Firecrawl response states for the last attempt, when it states them. */
  readonly creditsUsed?: number | null;
  readonly durationMs: number;
}

/** What a metered function returns. */
export interface CallOutcome<T> {
  readonly value: T;
  readonly creditsUsed?: number | null;
  /** HTTP attempts that left the process. Defaults to 1. */
  readonly attempts?: number;
}

/** What {@link BudgetGuard.run} gives the metered function. */
export interface AttemptMeter {
  /**
   * Holds one more attempt before an HTTP retry. False when a limit refuses it: then send
   * no retry. Pass it to the client as `HttpDeps.beforeRetry`.
   */
  readonly reserveRetry: () => Promise<boolean>;
}

/** The value of a metered call, its warnings and the credits that the settle recorded. */
export interface MeteredResult<T> {
  readonly value: T;
  readonly warnings: readonly BudgetWarning[];
  /** Firecrawl credits that the settle recorded for this call. 0 for SerpApi and Google Places. */
  readonly credits: number;
}

interface PlanState {
  credits: number;
  reservedCredits: number;
  serpapi: number;
  google: Record<GoogleCallKind, number>;
}

/** The counters of one UTC month: its usage log plus this process's sends that are not in it. */
interface MonthState {
  /** Firecrawl credits. */
  firecrawl: number;
  serpapi: number;
  google: Map<GoogleSku, number>;
  /** The requests of each quota class in the current Google day (TIP-319). */
  googleDay: GoogleClassCounts;
  /** The current Google day, `YYYY-MM-DD`. */
  day: string;
  skipped: number;
}

/** The state of one reservation. */
interface Held {
  /** Attempts held: 1 at reserve, plus 1 per granted retry. */
  units: number;
  settled: boolean;
  /** The same array as `Reservation.warnings`. Granted retries add to it. */
  readonly warnings: BudgetWarning[];
}

/** A settled Firecrawl, SerpApi or Google send of this process in the current month. */
interface Send {
  readonly month: string;
  /** The Google day of the send (TIP-319). */
  readonly day: string;
  readonly credits: number;
  readonly searches: number;
  readonly sku: GoogleSku | null;
  readonly googleCalls: number;
  /** The log sequence number when its usage line was written. Undefined until then, or after a failed write. */
  loggedSeq: number | undefined;
}

/** A read of one month's usage log that concurrent callers share (Red Team 8). */
interface SharedRead {
  /** The months that it reads: the current UTC month first, then the month of the Pacific date when it differs. */
  readonly months: readonly string[];
  /** The reads of those months, in the same order. */
  readonly result: Promise<[UsageReadResult, ...UsageReadResult[]]>;
  /** The log sequence number at the start of the read. */
  readonly startSeq: number;
}

/** What the guard needs from a usage log: read a month, append a line. A recorder can route lines to two logs (TIP-319). */
export type UsageStore = Pick<UsageLog, "read" | "append">;

/** Options of a {@link BudgetGuard}. */
export interface BudgetGuardOptions {
  readonly usage: UsageStore;
  readonly limits?: BudgetLimitsInput;
  /** The wall clock. Defaults to `new Date()`. */
  readonly now?: () => Date;
  /** A monotonic clock in milliseconds for durations. Defaults to `performance.now()`. */
  readonly clock?: () => number;
}

const PLAN_ID = /^[A-Za-z0-9_-]{1,64}$/;

function bump<K>(map: Map<K, number>, key: K, delta: number): void {
  map.set(key, (map.get(key) ?? 0) + delta);
}

function sourceOf(request: MeteredRequest): string {
  return `${request.charge.backend}:${request.provider}`;
}

/** Adds `code` to `warnings` once. */
function warn(warnings: BudgetWarning[], code: BudgetWarning): void {
  if (!warnings.includes(code)) {
    warnings.push(code);
  }
}

/** Adds each code to the warnings of `run`, once. The warnings of the reserve, the retries and the settle stay visible (M2-CEO-18). */
function keepWarnings(run: RunBudget | undefined, codes: readonly BudgetWarning[]): void {
  if (run !== undefined) {
    for (const code of codes) {
      warn(run.warnings, code);
    }
  }
}

function monthOf(date: Date): string {
  return date.toISOString().slice(0, 7);
}

/** True for a finite number of 0 or more. */
function isCap(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function invalidLimits(): ClientError {
  return new ClientError("INVALID_INPUT", "budget", { sent: false });
}

/** A copy of `value` without the keys whose value is undefined. */
function defined<T extends object>(value: T | undefined): Partial<T> {
  return Object.fromEntries(Object.entries(value ?? {}).filter(([, entry]) => entry !== undefined)) as Partial<T>;
}

/**
 * The defaults with the given limits on top. A key with the value undefined keeps the default.
 *
 * @throws ClientError `INVALID_INPUT` for a cap that is not a finite number of 0 or more, or a
 *   warning ratio outside (0, 1].
 */
function mergeLimits(input: BudgetLimitsInput | undefined): BudgetLimits {
  const { googleMonthly, googlePerPlan, ...rest } = input ?? {};
  const limits: BudgetLimits = {
    ...DEFAULT_LIMITS,
    ...defined(rest),
    googleMonthly: { ...DEFAULT_LIMITS.googleMonthly, ...defined(googleMonthly) },
    googlePerPlan: { ...DEFAULT_LIMITS.googlePerPlan, ...defined(googlePerPlan) },
  };
  const caps = [
    limits.planCredits,
    limits.trendRunCredits,
    limits.firecrawlMonthlyWarn,
    limits.firecrawlMonthlyMax,
    limits.serpapiMonthlyWarn,
    limits.serpapiMonthlyMax,
    limits.serpapiPerPlan,
    limits.googleDailyCap,
    ...Object.values(limits.googlePerPlan),
    ...Object.values(limits.googleMonthly),
  ];
  const ratios = [limits.googleWarnRatio, limits.googleRefuseRatio, limits.googleDailyWarnRatio];
  if (!caps.every(isCap) || !ratios.every((ratio) => isCap(ratio) && ratio > 0 && ratio <= 1)) {
    throw invalidLimits();
  }
  return limits;
}

/** Attempts to charge: `settlement.attempts` when it is a whole number of 0 or more, at least 1 when sent. */
function chargedAttempts(settlement: Settlement): number {
  const given = settlement.attempts;
  const attempts = given !== undefined && Number.isSafeInteger(given) && given >= 0 ? given : 0;
  return settlement.sent ? Math.max(1, attempts) : attempts;
}

/** Reserves and records the cost of every provider call. One guard per server process. */
export class BudgetGuard {
  readonly limits: BudgetLimits;
  private readonly usage: UsageStore;
  private readonly now: () => Date;
  private readonly clock: () => number;
  private readonly plans = new Map<string, PlanState>();
  private readonly held = new WeakMap<Reservation, Held>();
  /** Settled sends of this process. A read counts those that its file text can miss. */
  private readonly sends = new Set<Send>();
  /** Counts the usage lines that this guard has written. */
  private logSeq = 0;
  private sharedRead: SharedRead | undefined;
  private reservedFirecrawl = 0;
  private reservedSerpapi = 0;
  private readonly reservedGoogle = new Map<GoogleSku, number>();
  private readonly reservedGoogleDay: Record<GoogleClass, number> = { search: 0, details: 0 };

  /**
   * @throws ClientError `INVALID_INPUT` for a bad limit (see {@link BudgetLimits}).
   */
  constructor(options: BudgetGuardOptions) {
    this.usage = options.usage;
    this.limits = mergeLimits(options.limits);
    this.now = options.now ?? (() => new Date());
    this.clock = options.clock ?? (() => performance.now());
  }

  /**
   * A new run budget with `cap` credits. Defaults to {@link PRICE_LOOKUP_CREDIT_CAP}.
   * A cap of 0 refuses every Firecrawl call that costs credits.
   *
   * @throws ClientError `INVALID_INPUT` when `cap` is not a finite number of 0 or more.
   */
  openRun(cap: number = PRICE_LOOKUP_CREDIT_CAP): RunBudget {
    if (!isCap(cap)) {
      throw invalidLimits();
    }
    return new RunBudget(cap);
  }

  /** A new run budget for one trend run, with the `trendRunCredits` limit. */
  openTrendRun(): RunBudget {
    return new RunBudget(this.limits.trendRunCredits);
  }

  /** Firecrawl credits that settled calls of `planId` cost in this server process. */
  planCredits(planId: string): number {
    return this.plans.get(planId)?.credits ?? 0;
  }

  /**
   * The Google Places calls of each call kind that `planId` has reserved in this server process,
   * retries included (M3-CEO-2 rule 2). Read only: it makes no plan entry. `place_lookup` reads
   * it to refuse a name lookup before a billed search (TIP-402, M4-CEO-1 item 21).
   */
  googlePlanCalls(planId: string): Readonly<Record<GoogleCallKind, number>> {
    const google = this.plans.get(planId)?.google;
    return google === undefined ? { text_search: 0, details_rating: 0, details_phone: 0 } : { ...google };
  }

  /**
   * Firecrawl credits spent this UTC month: its usage log, plus the sends of this process that
   * are not in the file.
   */
  async firecrawlThisMonth(): Promise<number> {
    return (await this.month()).firecrawl;
  }

  /**
   * SerpApi searches sent this UTC month: its usage log, plus 1 for each line that cannot be
   * read, plus the sends of this process that are not in the file.
   */
  async serpapiThisMonth(): Promise<number> {
    return (await this.month()).serpapi;
  }

  /** Google Places calls of `sku` sent this UTC month. */
  async googleThisMonth(sku: GoogleSku): Promise<number> {
    return (await this.month()).google.get(sku) ?? 0;
  }

  /**
   * The Google Places requests of each quota class in the current Google day (America/Los_Angeles):
   * the usage log, plus the sends of this process that are not in it (TIP-319).
   */
  async googleToday(): Promise<GoogleDayCount> {
    const { day, googleDay: counts } = await this.month();
    return { day, counts };
  }

  /**
   * Reads this month's usage log again, checks every open limit and holds the estimate of one attempt.
   *
   * @throws ClientError `INVALID_INPUT` for a bad name, plan id or estimate,
   *   `STORAGE_ERROR` when the usage log exists but cannot be read, or `BUDGET_EXCEEDED`
   *   when a limit would pass (a {@link GoogleDailyCapError} for the Google daily cap).
   *   None of them sends a request.
   */
  async reserve(request: MeteredRequest): Promise<Reservation> {
    this.check(request);
    const month = await this.month();
    const warnings: BudgetWarning[] = month.skipped > 0 ? ["USAGE_LOG_CORRUPT"] : [];
    const refusal = this.hold(request, month, warnings);
    if (refusal !== undefined) {
      await this.log(request, { outcome: "BUDGET_EXCEEDED", attempts: 0, credits: 0, cacheHit: false, durationMs: 0, at: this.now() });
      throw refusal;
    }
    const reservation: Reservation = { request, warnings };
    this.held.set(reservation, { units: 1, settled: false, warnings });
    return reservation;
  }

  /**
   * Holds one more attempt of `reservation` before an HTTP retry. It reads the usage log
   * again and checks every limit as {@link reserve} does. A refusal adds no usage line: the
   * settle line records the attempts that were sent.
   *
   * @returns false when a limit refuses, the usage log cannot be read, or the reservation is
   *   settled or unknown. Then the caller must not send the retry.
   */
  async reserveRetry(reservation: Reservation): Promise<boolean> {
    const held = this.held.get(reservation);
    if (held === undefined || held.settled) {
      return false;
    }
    let month: MonthState;
    try {
      month = await this.month();
    } catch {
      return false;
    }
    if (month.skipped > 0) {
      warn(held.warnings, "USAGE_LOG_CORRUPT");
    }
    // settle() can run while this call waits for the read. TypeScript does not see that.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- changed during the await
    if (held.settled || this.hold(reservation.request, month, held.warnings) !== undefined) {
      return false;
    }
    held.units += 1;
    return true;
  }

  /**
   * Releases the reservation, records the real cost and appends one usage line.
   * It counts in memory first and never throws: a failed write returns
   * `USAGE_LOG_WRITE_FAILED`, and the counters in memory still count the call (Red Team 7).
   * Only the first settle of a reservation counts. A later one, or a reservation from
   * another guard, changes nothing and returns no warning (Red Team 4).
   */
  async settle(reservation: Reservation, settlement: Settlement): Promise<BudgetWarning[]> {
    return (await this.settleCredits(reservation, settlement)).warnings;
  }

  /** {@link settle}, and the Firecrawl credits and SerpApi searches that it recorded (0 for a settle that does nothing). */
  private async settleCredits(reservation: Reservation, settlement: Settlement): Promise<{ warnings: BudgetWarning[]; credits: number; searches: number }> {
    const held = this.held.get(reservation);
    if (held === undefined || held.settled) {
      return { warnings: [], credits: 0, searches: 0 };
    }
    held.settled = true;
    const at = this.now();
    const { request } = reservation;
    const charge = request.charge;
    // No new entry: a plan that was dropped while its call ran must not get a negative hold.
    const plan = request.planId === undefined ? undefined : this.plans.get(request.planId);
    const attempts = chargedAttempts(settlement);
    const extra = attempts - held.units;
    let credits = 0;
    let above = false;
    let send: Send;
    if (charge.backend === "firecrawl") {
      if (attempts > 0) {
        const stated = settlement.creditsUsed;
        const last = settlement.outcome === "OK" && typeof stated === "number" && Number.isFinite(stated) && stated >= 0 ? Math.ceil(stated) : charge.credits;
        credits = (attempts - 1) * charge.credits + last;
        // The stated cost of the call is above the estimate that the guard held (M2-CEO-21 rule 5).
        above = last > charge.credits;
      }
      this.reservedFirecrawl -= charge.credits * held.units;
      if (request.run !== undefined) {
        request.run.reserved -= charge.credits * held.units;
        request.run.spent += credits;
      }
      if (plan !== undefined) {
        plan.reservedCredits -= charge.credits * held.units;
        plan.credits += credits;
      }
      send = { month: monthOf(at), day: googleDay(at), credits, searches: 0, sku: null, googleCalls: 0, loggedSeq: undefined };
    } else if (charge.backend === "serpapi") {
      this.reservedSerpapi -= held.units;
      if (request.run !== undefined) {
        request.run.searches += attempts;
      }
      if (plan !== undefined) {
        plan.serpapi += extra;
      }
      send = { month: monthOf(at), day: googleDay(at), credits: 0, searches: attempts, sku: null, googleCalls: 0, loggedSeq: undefined };
    } else {
      bump(this.reservedGoogle, charge.sku, -held.units);
      this.reservedGoogleDay[googleClassOfKind(charge.kind)] -= held.units;
      if (plan !== undefined) {
        plan.google[charge.kind] += extra;
      }
      send = { month: monthOf(at), day: googleDay(at), credits: 0, searches: 0, sku: charge.sku, googleCalls: attempts, loggedSeq: undefined };
    }
    // The send counts in memory before the write, and after a failed write (Red Team 7).
    if (attempts > 0) {
      this.sends.add(send);
    }
    const written = await this.log(request, { outcome: settlement.outcome, attempts, credits, cacheHit: false, durationMs: settlement.durationMs, at });
    if (written) {
      this.logSeq += 1;
      send.loggedSeq = this.logSeq;
    }
    const warnings: BudgetWarning[] = written ? [] : ["USAGE_LOG_WRITE_FAILED"];
    if (above) {
      warnings.push("COST_ABOVE_ESTIMATE");
    }
    return { warnings, credits, searches: charge.backend === "serpapi" ? attempts : 0 };
  }

  /**
   * Reserves, runs `call`, settles and returns its value with the warnings and the settled credits.
   * `call` gets an {@link AttemptMeter} for its HTTP retries.
   * An error from `call` passes through after it is settled.
   * `onSettled` gets the credits and the SerpApi searches that the settle recorded, on success and on failure. It is not
   * called when {@link reserve} refuses, because nothing settles then.
   */
  async run<T>(
    request: MeteredRequest,
    call: (meter: AttemptMeter) => Promise<CallOutcome<T>>,
    onSettled?: (credits: number, searches: number) => void,
  ): Promise<MeteredResult<T>> {
    const reservation = await this.reserve(request);
    const meter: AttemptMeter = { reserveRetry: () => this.reserveRetry(reservation) };
    const started = this.clock();
    let outcome: CallOutcome<T>;
    try {
      outcome = await call(meter);
    } catch (error: unknown) {
      const client = isClientError(error);
      const failed = await this.settleCredits(reservation, {
        outcome: errorCodeOf(error),
        // An error that is not a ClientError may come after the request left: count it.
        sent: client ? error.sent : true,
        attempts: client ? error.attempts : undefined,
        durationMs: this.clock() - started,
      });
      onSettled?.(failed.credits, failed.searches);
      keepWarnings(request.run, [...reservation.warnings, ...failed.warnings]);
      throw error;
    }
    const settled = await this.settleCredits(reservation, {
      outcome: "OK",
      sent: true,
      attempts: outcome.attempts,
      creditsUsed: outcome.creditsUsed,
      durationMs: this.clock() - started,
    });
    onSettled?.(settled.credits, settled.searches);
    const warnings = [...reservation.warnings, ...settled.warnings];
    keepWarnings(request.run, warnings);
    return { value: outcome.value, warnings, credits: settled.credits };
  }

  /** Logs a cache hit: cost 0, nothing reserved (ADR-003 §5 rule 4). Returns false when the write failed. */
  async recordCacheHit(request: MeteredRequest): Promise<boolean> {
    this.check(request);
    return this.log(request, { outcome: "OK", attempts: 0, credits: 0, cacheHit: true, durationMs: 0, at: this.now() });
  }

  private check(request: MeteredRequest): void {
    const charge = request.charge;
    const badCredits = charge.backend === "firecrawl" && (!Number.isSafeInteger(charge.credits) || charge.credits < 0);
    if (
      !USAGE_NAME.test(request.provider) ||
      !USAGE_CAPABILITY.test(request.capability) ||
      (request.planId !== undefined && !PLAN_ID.test(request.planId)) ||
      badCredits ||
      (charge.backend === "google_places" && !this.validGoogle(request, charge))
    ) {
      throw new ClientError("INVALID_INPUT", charge.backend, { sent: false });
    }
  }

  /**
   * True when a Google call has a plan_id (M3-CEO-2 rule 2) and a known call kind that fits its
   * SKU: `text_search` with a Text Search SKU, the details kinds with a Place Details SKU.
   */
  private validGoogle(request: MeteredRequest, charge: Extract<Charge, { backend: "google_places" }>): boolean {
    const known = (GOOGLE_CALL_KINDS as readonly string[]).includes(charge.kind);
    const search = charge.sku.startsWith("text_search_");
    return request.planId !== undefined && known && (charge.kind === "text_search") === search;
  }

  /**
   * Checks every open limit for one more attempt of `request` and holds it when none would
   * pass. Synchronous, so two reservations of this process cannot both take the last place.
   *
   * @returns undefined when it holds the attempt, else the error that refuses it: a
   *   {@link GoogleDailyCapError} when only the Google daily cap would pass, else `BUDGET_EXCEEDED`.
   */
  private hold(request: MeteredRequest, month: MonthState, warnings: BudgetWarning[]): ClientError | undefined {
    const plan = request.planId === undefined ? undefined : this.plan(request.planId);
    const charge = request.charge;
    const refused = (): ClientError => new ClientError("BUDGET_EXCEEDED", sourceOf(request), { sent: false });
    if (charge.backend === "firecrawl") {
      const run = request.run;
      const total = month.firecrawl + this.reservedFirecrawl + charge.credits;
      if (
        total > this.limits.firecrawlMonthlyMax ||
        (run !== undefined && run.spent + run.reserved + charge.credits > run.cap) ||
        (plan !== undefined && plan.credits + plan.reservedCredits + charge.credits > this.limits.planCredits)
      ) {
        return refused();
      }
      this.reservedFirecrawl += charge.credits;
      // A monthly cap of 0 refuses every call that costs credits, so it gives no warning.
      if (this.limits.firecrawlMonthlyMax > 0 && total >= this.limits.firecrawlMonthlyWarn) {
        warn(warnings, "FIRECRAWL_MONTHLY_WARN");
      }
      if (run !== undefined) {
        run.reserved += charge.credits;
      }
      if (plan !== undefined) {
        plan.reservedCredits += charge.credits;
      }
      return undefined;
    }
    if (charge.backend === "serpapi") {
      const total = month.serpapi + this.reservedSerpapi + 1;
      if (total > this.limits.serpapiMonthlyMax || (plan !== undefined && plan.serpapi + 1 > this.limits.serpapiPerPlan)) {
        return refused();
      }
      this.reservedSerpapi += 1;
      if (plan !== undefined) {
        plan.serpapi += 1;
      }
      if (total >= this.limits.serpapiMonthlyWarn) {
        warn(warnings, "SERPAPI_MONTHLY_WARN");
      }
      return undefined;
    }
    const cap = this.limits.googleMonthly[skuTier(charge.sku)];
    const total = (month.google.get(charge.sku) ?? 0) + (this.reservedGoogle.get(charge.sku) ?? 0) + 1;
    // check() refuses a Google call with no plan_id, so the plan entry exists here.
    const googlePlan = this.plan(String(request.planId));
    if (total > Math.floor(cap * this.limits.googleRefuseRatio) || googlePlan.google[charge.kind] + 1 > this.limits.googlePerPlan[charge.kind]) {
      return refused();
    }
    // The daily check runs after the monthly and per-plan checks (TIP-319 item 4).
    const quotaClass = googleClassOfKind(charge.kind);
    const dayTotal = month.googleDay[quotaClass] + this.reservedGoogleDay[quotaClass] + 1;
    if (dayTotal > this.limits.googleDailyCap) {
      return new GoogleDailyCapError(sourceOf(request), quotaClass, dayTotal - 1, this.limits.googleDailyCap);
    }
    bump(this.reservedGoogle, charge.sku, 1);
    this.reservedGoogleDay[quotaClass] += 1;
    googlePlan.google[charge.kind] += 1;
    if (total >= cap * this.limits.googleWarnRatio) {
      warn(warnings, "GOOGLE_MONTHLY_WARN");
    }
    if (dayTotal >= googleDailyWarnLevel(this.limits.googleDailyCap, this.limits.googleDailyWarnRatio)) {
      warn(warnings, GOOGLE_DAILY_WARN);
    }
    return undefined;
  }

  private plan(planId: string): PlanState {
    let state = this.plans.get(planId);
    if (state === undefined) {
      state = { credits: 0, reservedCredits: 0, serpapi: 0, google: { text_search: 0, details_rating: 0, details_phone: 0 } };
      this.plans.set(planId, state);
      // A Map keeps the order of its keys, so the first key is the oldest plan (M2-CEO-18).
      for (const oldest of this.plans.keys()) {
        if (this.plans.size <= GUARD_PLAN_MAX) {
          break;
        }
        this.plans.delete(oldest);
      }
    }
    return state;
  }

  /**
   * The counters of the current UTC month and of the current Google day. Every call reads the usage
   * log again (Red Team 2), so the sends that another server process settled count. The Google day
   * can start in the previous UTC month, so a call in the first hours of a month also reads that
   * month's file (TIP-319). Calls that overlap share one read (Red Team 8). A send of this process
   * counts from memory when its line was not written before the read started: a line written during
   * the read can count twice, but never zero times. Each line of the current month's file that cannot
   * be read counts as one SerpApi search (Red Team 1).
   *
   * @throws ClientError `STORAGE_ERROR` when a usage log exists but cannot be read, so no
   *   call runs with an unknown count.
   */
  private async month(): Promise<MonthState> {
    const at = this.now();
    const month = monthOf(at);
    const day = googleDay(at);
    for (const send of this.sends) {
      if (send.month !== month && send.day !== day) {
        this.sends.delete(send);
      }
    }
    const [first, ...earlier] = googleDayMonths(at);
    const months = [first, ...earlier];
    let shared = this.sharedRead;
    if (shared?.months.join() !== months.join()) {
      const current: SharedRead = { months, result: Promise.all([this.usage.read(first), ...earlier.map((name) => this.usage.read(name))]), startSeq: this.logSeq };
      const clear = (): void => {
        // A read of a new month can replace this one while it is in flight.
        if (this.sharedRead === current) {
          this.sharedRead = undefined;
        }
      };
      current.result.then(clear, clear);
      this.sharedRead = current;
      shared = current;
    }
    let reads: [UsageReadResult, ...UsageReadResult[]];
    try {
      reads = await shared.result;
    } catch {
      throw new ClientError("STORAGE_ERROR", "usage", { sent: false });
    }
    // The first file is the current UTC month's. A corrupt line of the previous month's file is not counted.
    const [read] = reads;
    const state: MonthState = { firecrawl: 0, serpapi: read.skipped, google: new Map(), googleDay: countGoogleDay(
        reads.flatMap((item) => [...item.records, ...(item.others ?? [])]),
        day,
        suspectCount(reads.flatMap((item) => item.damaged ?? []), at),
      ),
      day, skipped: read.skipped };
    for (const record of read.records) {
      if (!record.sent || !record.ts.startsWith(month)) {
        continue;
      }
      state.firecrawl += record.credits;
      state.serpapi += record.searches;
      if (record.google_sku !== null) {
        bump(state.google, record.google_sku as GoogleSku, record.google_calls);
      }
    }
    const today = { ...state.googleDay };
    for (const send of this.sends) {
      if (send.loggedSeq !== undefined && send.loggedSeq <= shared.startSeq) {
        continue;
      }
      if (send.month === month) {
        state.firecrawl += send.credits;
        state.serpapi += send.searches;
        if (send.sku !== null) {
          bump(state.google, send.sku, send.googleCalls);
        }
      }
      if (send.sku !== null && send.day === day) {
        today[googleClassOfSku(send.sku)] += send.googleCalls;
      }
    }
    return { ...state, googleDay: today };
  }

  private async log(
    request: MeteredRequest,
    entry: { outcome: "OK" | ErrorCode; attempts: number; credits: number; cacheHit: boolean; durationMs: number; at: Date },
  ): Promise<boolean> {
    const charge = request.charge;
    try {
      await this.usage.append({
        v: 1,
        ts: entry.at.toISOString(),
        backend: charge.backend,
        provider: request.provider,
        capability: request.capability,
        outcome: entry.outcome,
        sent: entry.attempts > 0,
        attempts: entry.attempts,
        cache_hit: entry.cacheHit,
        credits: entry.credits,
        searches: charge.backend === "serpapi" ? entry.attempts : 0,
        google_sku: charge.backend === "google_places" ? charge.sku : null,
        google_calls: charge.backend === "google_places" ? entry.attempts : 0,
        duration_ms: Math.max(0, Math.round(entry.durationMs)),
      });
      return true;
    } catch {
      return false;
    }
  }
}
