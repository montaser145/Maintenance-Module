import { type Candidate, type TradeFit, tradeFitOf } from "./dispatch";

// =====================================================
// Who should take this work order — and a whole queue
// =====================================================
// No reads here. The team is read once (lib/maintenance/dispatch → loadTeam)
// and each person is judged here against each work order.
//
// Three groups, the same on the board, in the picker and on the server:
//   fit       nothing stands in the way: assign.
//   warn      assignable by a dispatcher, with something to notice: another
//             trade, availability unknown, already at a full load. No reason
//             is asked for.
//   override  unavailable (an expired certificate): a maintenance manager
//             only, with a written reason. Never suggested.
//
// Inside a group, best first:
//   1. not in the middle of a job as urgent as this one, or more urgent
//      (someone on a P1 is not pulled off it for another P1);
//   2. trade: exact, then general, then none;
//   3. free now before in the middle of a (less urgent) job;
//   4. lighter load;
//   5. name.
// Someone in the middle of a job as urgent as this one is still suggested when
// nobody better is left — and that is said beside the suggestion.

export type AssignTier = "fit" | "warn" | "override";
export type AssignWarning = "trade_mismatch" | "availability_unknown" | "over_cap" | "working_on_urgent";

const PRIORITY_RANK: Record<string, number> = { P1: 1, P2: 2, P3: 3, P4: 4 };
const TIER_RANK: Record<AssignTier, number> = { fit: 0, warn: 1, override: 2 };
const FIT_RANK: Record<TradeFit, number> = { exact: 0, general: 1, none: 2 };

export interface WorkOrderNeed {
  id: string;
  site_id: string;
  trade_id: string | null;
  priority: string;
}

export interface Evaluated {
  member: Candidate;
  trade_fit: TradeFit;
  tier: AssignTier;
  warnings: AssignWarning[];
}

export function coversSite(member: Pick<Candidate, "scope_site_ids">, siteId: string): boolean {
  return member.scope_site_ids.length === 0 || member.scope_site_ids.includes(siteId);
}

/** One person against one work order. `general`: ids of the trades flagged general. */
export function evaluate(member: Candidate, wo: WorkOrderNeed, general: ReadonlySet<string>): Evaluated {
  const tradeFit = tradeFitOf(member.trade_ids, wo.trade_id, general);
  const warnings: AssignWarning[] = [];
  if (tradeFit === "none") warnings.push("trade_mismatch");
  if (member.readiness === "unknown") warnings.push("availability_unknown");
  if (member.over_cap) warnings.push("over_cap");
  if (member.working_priority && (PRIORITY_RANK[member.working_priority] ?? 9) <= (PRIORITY_RANK[wo.priority] ?? 9)) {
    warnings.push("working_on_urgent");
  }
  const tier: AssignTier =
    member.readiness === "unavailable"
      ? "override"
      : warnings.some((w) => w === "trade_mismatch" || w === "availability_unknown" || w === "over_cap")
        ? "warn"
        : "fit";
  return { member, trade_fit: tradeFit, tier, warnings };
}

function compare(a: Evaluated, b: Evaluated): number {
  const urgent = (e: Evaluated) => Number(e.warnings.includes("working_on_urgent"));
  const busyNow = (e: Evaluated) => Number(e.member.working_on !== null);
  return (
    TIER_RANK[a.tier] - TIER_RANK[b.tier] ||
    urgent(a) - urgent(b) ||
    FIT_RANK[a.trade_fit] - FIT_RANK[b.trade_fit] ||
    busyNow(a) - busyNow(b) ||
    a.member.live_jobs - b.member.live_jobs ||
    a.member.name.localeCompare(b.member.name, "ar")
  );
}

/** Everyone who covers the work order's building, best first. */
export function rankFor(team: readonly Candidate[], wo: WorkOrderNeed, general: ReadonlySet<string>): Evaluated[] {
  return team
    .filter((m) => coversSite(m, wo.site_id))
    .map((m) => evaluate(m, wo, general))
    .sort(compare);
}

/** The best person nothing stands in the way of, or nobody. A warning on them travels with them. */
export function suggestFor(ranked: readonly Evaluated[]): Evaluated | null {
  return ranked.find((e) => e.tier === "fit") ?? null;
}

// ── a whole queue ──────────────────────────────────────────────────────────
// "Suggest for all" / "assign the suggested": the work orders are taken most
// urgent first, and every pick counts against that person for the next one —
// so ten jobs are spread, not all handed to whoever was free at the start.
// Nobody is planned above a full load. Nothing is written here: the plan is
// shown, and applied only after it is confirmed (each item then carries the
// version it was planned on, so a work order someone changed meanwhile is
// refused on its own and the rest go through).

export interface QueuedWorkOrder extends WorkOrderNeed {
  version: number;
  response_due_at?: string | null;
  created_at?: string | null;
}

export interface PlanItem {
  work_order_id: string;
  expected_version: number;
  /** null: nobody suitable is left. */
  employee_id: string | null;
  trade_fit: TradeFit | null;
  warnings: AssignWarning[];
  /** That person's load once this job is theirs. */
  load_after: number | null;
  /** Why nobody: no one fits the trade and is available, or everyone who does is at a full load. */
  none_reason: "no_one_fits" | "all_at_full_load" | null;
}

/** Most urgent first: priority, then the earliest response due, then the oldest. */
export function queueOrder<T extends QueuedWorkOrder>(queue: readonly T[]): T[] {
  return [...queue].sort(
    (a, b) =>
      (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
      (a.response_due_at ?? "9999").localeCompare(b.response_due_at ?? "9999") ||
      (a.created_at ?? "").localeCompare(b.created_at ?? "") ||
      a.id.localeCompare(b.id),
  );
}

export function planAssignments(
  queue: readonly QueuedWorkOrder[],
  team: readonly Candidate[],
  general: ReadonlySet<string>,
  maxLiveJobs: number,
): PlanItem[] {
  const planned = new Map<string, number>();
  const items: PlanItem[] = [];
  for (const wo of queueOrder(queue)) {
    // The team as it would stand after the picks made so far.
    const projected = team.map((m) => {
      const extra = planned.get(m.employee_id) ?? 0;
      if (extra === 0) return m;
      const live = m.live_jobs + extra;
      // Someone already handed a job in this plan is no longer "free now".
      return { ...m, live_jobs: live, over_cap: live >= maxLiveJobs, working_on: m.working_on ?? -1 };
    });
    const ranked = rankFor(projected, wo, general);
    const pick = ranked.find((e) => e.tier === "fit") ?? null;
    if (!pick) {
      const atFullLoad = ranked.some(
        (e) => e.tier === "warn" && e.warnings.length === 1 && e.warnings[0] === "over_cap",
      );
      items.push({
        work_order_id: wo.id,
        expected_version: wo.version,
        employee_id: null,
        trade_fit: null,
        warnings: [],
        load_after: null,
        none_reason: atFullLoad ? "all_at_full_load" : "no_one_fits",
      });
      continue;
    }
    const id = pick.member.employee_id;
    planned.set(id, (planned.get(id) ?? 0) + 1);
    items.push({
      work_order_id: wo.id,
      expected_version: wo.version,
      employee_id: id,
      trade_fit: pick.trade_fit,
      warnings: pick.warnings,
      load_after: pick.member.live_jobs + 1,
      none_reason: null,
    });
  }
  return items;
}
