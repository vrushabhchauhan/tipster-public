// Server-issued plan ids for `price_search` (M2-CEO-13 items 2 and 3).
//
// The server owns plan ids: a search with no plan_id gets a new one, and a given plan_id must be
// one that this server process issued in the last 2 hours. So a caller cannot name a new plan
// id to reset the per-plan budget (ADR-003 §5). The monthly caps of the budget guard bound a
// caller that leaves the plan_id out on each call.
//
// Each plan also holds the ids of the offers and route links that a search showed under it. A
// keep step takes only those ids (ADR-003 §9 rule 2). The registry lives in memory: after a
// server restart, every plan id is unknown and the user searches again.
//
// The memory has a limit (TIP-212): at most PLAN_MAX live plans, and at most SHOWN_MAX shown ids
// per plan. Past a limit, the oldest plan or the oldest shown id goes first. A dropped plan id is
// unknown (`INVALID_INPUT`), and a dropped shown id gives "search again" (`NOT_FOUND`), as after
// the TTL.

/** How long a plan id stays valid after the server issued it: 2 hours. */
export const PLAN_TTL_MS = 2 * 60 * 60_000;

/** Most live plans in one server process. A new plan past it drops the oldest plan. */
export const PLAN_MAX = 1_000;

/** Most shown ids per plan. A new id past it drops the id that was shown first. */
export const SHOWN_MAX = 500;

interface Plan {
  readonly issuedAt: number;
  readonly shown: Set<string>;
}

/** The plan ids that one server process issued, and the ids shown under each one. */
export class PlanRegistry {
  private readonly plans = new Map<string, Plan>();

  /** @param newId Makes a new plan id that matches the plan id pattern. */
  constructor(private readonly newId: () => string) {}

  /** Issues a new plan id at `now`. Plans that expired are dropped first. */
  issue(now: Date): string {
    this.prune(now);
    const id = this.newId();
    this.plans.set(id, { issuedAt: now.getTime(), shown: new Set() });
    // A Map keeps the order of its keys, so the first key is the oldest plan.
    for (const oldest of this.plans.keys()) {
      if (this.plans.size <= PLAN_MAX) {
        break;
      }
      this.plans.delete(oldest);
    }
    return id;
  }

  /** True when this registry issued `id` and it has not expired at `now`. */
  isLive(id: string, now: Date): boolean {
    this.prune(now);
    return this.plans.has(id);
  }

  /**
   * Records ids that a search showed under the plan `id`. An id shown again counts as new. Past
   * {@link SHOWN_MAX}, the ids shown first are dropped. Does nothing for an unknown plan.
   */
  show(id: string, shownIds: readonly string[]): void {
    const plan = this.plans.get(id);
    if (plan === undefined) {
      return;
    }
    for (const shownId of shownIds) {
      plan.shown.delete(shownId);
      plan.shown.add(shownId);
    }
    // A Set keeps the order of its values, so the first value was shown first.
    for (const oldest of plan.shown) {
      if (plan.shown.size <= SHOWN_MAX) {
        break;
      }
      plan.shown.delete(oldest);
    }
  }

  /** True when a search showed `shownId` under the plan `id`. */
  wasShown(id: string, shownId: string): boolean {
    return this.plans.get(id)?.shown.has(shownId) === true;
  }

  private prune(now: Date): void {
    for (const [id, plan] of this.plans) {
      if (now.getTime() - plan.issuedAt >= PLAN_TTL_MS) {
        this.plans.delete(id);
      }
    }
  }
}
