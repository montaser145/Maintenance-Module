import type { SupabaseClient } from "@supabase/supabase-js";

import { formatFullName } from "@/lib/employees/identity";

import { DISPATCH_ROLES, hasAnyRole, type MaintenanceActor, OVERRIDE_ROLES } from "./actor";
import { type Candidate, DEFAULT_MAX_LIVE_JOBS, loadTeam } from "./dispatch";
import {
  type AssignWarning,
  type Evaluated,
  type PlanItem,
  planAssignments,
  type QueuedWorkOrder,
  queueOrder,
  rankFor,
  suggestFor,
} from "./dispatch-plan";
import { DEFAULT_SLA_WARNING_PERCENT, SLA_FIELDS, type SlaFields } from "./sla";

// =====================================================
// The dispatch board
// =====================================================
// One read of everything the board shows, for the caller's buildings:
//   queue        workable work orders (open, in progress, on hold) that have
//                no lead yet — with who is suggested for each;
//   technicians  the field team with their readiness, load and current jobs;
//   settings     full load, undo window, reminder cooldown, SLA warning share;
//   cursor       the last event id — the screen asks "anything after it?" and
//                reads the board again only when the answer is yes.
// Nothing is written. Every read is filtered by company; work orders also by
// the caller's buildings. Costs are never part of it.

type Admin = SupabaseClient;

/** A page of workable work orders is plenty for one board; beyond it the list view pages. */
export const BOARD_LIMIT = 300;
const WORKABLE = ["open", "in_progress", "on_hold"];
const NOBODY = "00000000-0000-0000-0000-000000000000";
const WO_FIELDS = `id, wo_no, title, priority, status, version, site_id, location_id, asset_id, trade_id, created_at, updated_at, first_assigned_at, first_response_at, work_started_at, work_completed_at, ${SLA_FIELDS}`;

export interface BoardWorkOrder extends SlaFields {
  id: string;
  wo_no: number;
  title: string;
  priority: string;
  status: string;
  version: number;
  site_id: string;
  location_id: string;
  asset_id: string | null;
  trade_id: string | null;
  created_at: string;
  updated_at: string;
  first_assigned_at: string | null;
  first_response_at: string | null;
  work_started_at: string | null;
  location: string | null;
  site: string | null;
  trade: string | null;
  /** On hold: the reason and whether that hold still waits for approval. */
  hold: { reason: string | null; approval_status: string; pauses_sla: boolean } | null;
}

interface AssignmentRow {
  id: string;
  work_order_id: string;
  employee_id: string;
  assignment_role: "lead" | "member";
  status: "pending" | "accepted";
  assigned_at: string;
  responded_at: string | null;
  is_override: boolean;
}

export interface DispatchState {
  now: string;
  cursor: number;
  settings: {
    max_live_jobs: number;
    assignment_undo_seconds: number;
    assignment_reminder_cooldown_minutes: number;
    sla_warning_percent: number;
  };
  workOrders: BoardWorkOrder[];
  truncated: boolean;
  assignments: AssignmentRow[];
  team: Candidate[];
  general: Set<string>;
  /** Names for the ids the board shows. */
  names: { trades: Map<string, string>; sites: Map<string, string>; people: Map<string, string> };
  /** employee → work order → when their running session began. */
  sessions: Map<string, { work_order_id: string; started_at: string }>;
  /** assignment → the last reminder sent for it. */
  reminders: Map<string, string>;
}

const inCallerScope = (actor: MaintenanceActor, member: Pick<Candidate, "scope_site_ids">) =>
  actor.scope === null ||
  member.scope_site_ids.length === 0 ||
  member.scope_site_ids.some((s) => actor.scope?.includes(s));

/** Everything the board and the plan are computed from. */
export async function loadDispatchState(admin: Admin, actor: MaintenanceActor): Promise<DispatchState> {
  const c = actor.companyId;
  let woQuery = admin.from("cmms_work_orders").select(WO_FIELDS).eq("company_id", c).in("status", WORKABLE);
  if (actor.scope) woQuery = woQuery.in("site_id", actor.scope.length ? [...actor.scope] : [NOBODY]);

  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const [woRes, asgRes, team, settingsRes, cursorRes, holdRes, reasonRes, sessionRes, reminderRes, tradeRes, siteRes] =
    await Promise.all([
      woQuery
        .order("priority", { ascending: true })
        .order("created_at", { ascending: true })
        .limit(BOARD_LIMIT + 1),
      admin
        .from("cmms_wo_assignments")
        .select("id, work_order_id, employee_id, assignment_role, status, assigned_at, responded_at, is_override")
        .eq("company_id", c)
        .in("status", ["pending", "accepted"]),
      loadTeam(admin, c),
      admin
        .from("cmms_settings")
        .select("max_live_jobs, assignment_undo_seconds, assignment_reminder_cooldown_minutes, sla_warning_percent")
        .eq("company_id", c)
        .maybeSingle(),
      admin.from("cmms_events").select("id").eq("company_id", c).order("id", { ascending: false }).limit(1),
      admin
        .from("cmms_wo_holds")
        .select("work_order_id, reason_id, approval_status, pauses_sla")
        .eq("company_id", c)
        .is("ended_at", null),
      admin.from("cmms_hold_reasons").select("id, name").eq("company_id", c),
      admin
        .from("cmms_wo_work_logs")
        .select("employee_id, work_order_id, started_at")
        .eq("company_id", c)
        .is("ended_at", null),
      admin
        .from("cmms_events")
        .select("assignment_id, created_at")
        .eq("company_id", c)
        .eq("event_type", "assignment.reminder")
        .gte("created_at", since)
        .order("id", { ascending: true })
        .limit(1000),
      admin.from("cmms_trades").select("id, name").eq("company_id", c),
      admin.from("cmms_locations").select("id, name").eq("company_id", c).eq("level", "building"),
    ]);
  for (const r of [
    woRes,
    asgRes,
    settingsRes,
    cursorRes,
    holdRes,
    reasonRes,
    sessionRes,
    reminderRes,
    tradeRes,
    siteRes,
  ]) {
    if (r.error) throw r.error;
  }

  const trades = new Map(((tradeRes.data ?? []) as { id: string; name: string }[]).map((t) => [t.id, t.name]));
  const sites = new Map(((siteRes.data ?? []) as { id: string; name: string }[]).map((s) => [s.id, s.name]));
  const reasons = new Map(((reasonRes.data ?? []) as { id: string; name: string }[]).map((r) => [r.id, r.name]));
  const holds = new Map(
    (
      (holdRes.data ?? []) as {
        work_order_id: string;
        reason_id: string;
        approval_status: string;
        pauses_sla: boolean;
      }[]
    ).map((h) => [h.work_order_id, h]),
  );

  const rows = (woRes.data ?? []) as unknown as (Omit<BoardWorkOrder, "location" | "site" | "trade" | "hold"> & {
    location_id: string;
  })[];
  const page = rows.slice(0, BOARD_LIMIT);
  // Place names: one read for the locations on this page (never the whole map).
  const locationIds = [...new Set(page.map((w) => w.location_id).filter((id) => !sites.has(id)))];
  const locationNames = new Map(sites);
  if (locationIds.length) {
    const { data, error } = await admin
      .from("cmms_locations")
      .select("id, name")
      .eq("company_id", c)
      .in("id", locationIds.slice(0, BOARD_LIMIT));
    if (error) throw error;
    for (const l of (data ?? []) as { id: string; name: string }[]) locationNames.set(l.id, l.name);
  }
  const workOrders: BoardWorkOrder[] = page.map((w) => {
    const hold = w.status === "on_hold" ? holds.get(w.id) : undefined;
    return {
      ...w,
      location: locationNames.get(w.location_id) ?? null,
      site: sites.get(w.site_id) ?? null,
      trade: w.trade_id ? (trades.get(w.trade_id) ?? null) : null,
      hold: hold
        ? {
            reason: reasons.get(hold.reason_id) ?? null,
            approval_status: hold.approval_status,
            pauses_sla: hold.pauses_sla,
          }
        : null,
    };
  });

  const onBoard = new Set(workOrders.map((w) => w.id));
  const assignments = ((asgRes.data ?? []) as AssignmentRow[]).filter((a) => onBoard.has(a.work_order_id));
  const members = team.candidates.filter((m) => inCallerScope(actor, m));

  // Someone on a job who is no longer on the team still needs a name.
  const people = new Map(members.map((m) => [m.employee_id, m.name]));
  const strangers = [...new Set(assignments.map((a) => a.employee_id).filter((id) => !people.has(id)))];
  if (strangers.length) {
    const { data, error } = await admin
      .from("employees")
      .select("id, first_name, father_name, grandfather_name, last_name")
      .eq("company_id", c)
      .in("id", strangers.slice(0, 200));
    if (error) throw error;
    for (const e of data ?? []) people.set(e.id as string, formatFullName(e));
  }

  const s = (settingsRes.data ?? {}) as Partial<DispatchState["settings"]>;
  const reminders = new Map<string, string>();
  for (const e of (reminderRes.data ?? []) as { assignment_id: string | null; created_at: string }[]) {
    if (e.assignment_id) reminders.set(e.assignment_id, e.created_at);
  }
  return {
    now: new Date().toISOString(),
    cursor: Number(((cursorRes.data ?? []) as { id: number }[])[0]?.id ?? 0),
    settings: {
      max_live_jobs: Number(s.max_live_jobs) || DEFAULT_MAX_LIVE_JOBS,
      assignment_undo_seconds: s.assignment_undo_seconds ?? 10,
      assignment_reminder_cooldown_minutes: s.assignment_reminder_cooldown_minutes ?? 15,
      sla_warning_percent: s.sla_warning_percent ?? DEFAULT_SLA_WARNING_PERCENT,
    },
    workOrders,
    truncated: rows.length > BOARD_LIMIT,
    assignments,
    team: members,
    general: new Set(team.general),
    names: { trades, sites, people },
    sessions: new Map(
      ((sessionRes.data ?? []) as { employee_id: string; work_order_id: string; started_at: string }[]).map((l) => [
        l.employee_id,
        { work_order_id: l.work_order_id, started_at: l.started_at },
      ]),
    ),
    reminders,
  };
}

/** Workable work orders with no lead: what waits to be handed out, most urgent first. */
export function queueOf(state: DispatchState): BoardWorkOrder[] {
  const led = new Set(state.assignments.filter((a) => a.assignment_role === "lead").map((a) => a.work_order_id));
  return queueOrder(state.workOrders.filter((w) => !led.has(w.id)) as (BoardWorkOrder & QueuedWorkOrder)[]);
}

const pick = (e: Evaluated | null) =>
  e
    ? {
        employee_id: e.member.employee_id,
        name: e.member.name,
        trade_fit: e.trade_fit,
        warnings: e.warnings,
        live_jobs: e.member.live_jobs,
        working_on: e.member.working_on,
        working_priority: e.member.working_priority,
      }
    : null;

/** The board as the screen reads it. */
export function boardView(state: DispatchState, actor: MaintenanceActor) {
  const queue = queueOf(state);
  const queued = new Set(queue.map((w) => w.id));
  const byWo = new Map<string, AssignmentRow[]>();
  for (const a of state.assignments) byWo.set(a.work_order_id, [...(byWo.get(a.work_order_id) ?? []), a]);
  const cooldown = state.settings.assignment_reminder_cooldown_minutes * 60_000;

  const crewOf = (woId: string) =>
    (byWo.get(woId) ?? []).map((a) => ({
      assignment_id: a.id,
      employee_id: a.employee_id,
      name: state.names.people.get(a.employee_id) ?? null,
      role: a.assignment_role,
      status: a.status,
    }));

  const jobsOf = (employeeId: string) =>
    state.assignments
      .filter((a) => a.employee_id === employeeId)
      .map((a) => {
        const wo = state.workOrders.find((w) => w.id === a.work_order_id) as BoardWorkOrder;
        const session = state.sessions.get(employeeId);
        const reminded = state.reminders.get(a.id) ?? null;
        return {
          assignment_id: a.id,
          role: a.assignment_role,
          status: a.status,
          assigned_at: a.assigned_at,
          is_override: a.is_override,
          reminded_at: reminded,
          // A pending assignment can be reminded again once the cooldown has passed.
          remind_after: reminded ? new Date(new Date(reminded).getTime() + cooldown).toISOString() : null,
          session_started_at: session?.work_order_id === wo.id ? session.started_at : null,
          work_order: wo,
          crew: crewOf(wo.id),
        };
      })
      .sort(
        (x, y) =>
          x.work_order.priority.localeCompare(y.work_order.priority) || x.assigned_at.localeCompare(y.assigned_at),
      );

  return {
    server_now: state.now,
    cursor: state.cursor,
    viewer: { can_assign: hasAnyRole(actor, DISPATCH_ROLES), can_override: hasAnyRole(actor, OVERRIDE_ROLES) },
    settings: state.settings,
    truncated: state.truncated,
    queue: queue.map((wo) => {
      return { ...wo, crew: crewOf(wo.id), suggestion: pick(suggestFor(rankFor(state.team, wo, state.general))) };
    }),
    assigned: state.workOrders.filter((w) => !queued.has(w.id)).map((wo) => ({ ...wo, crew: crewOf(wo.id) })),
    technicians: state.team.map((m) => ({
      employee_id: m.employee_id,
      name: m.name,
      code: m.code,
      trades: m.trade_ids.map((t) => state.names.trades.get(t)).filter(Boolean),
      general: m.trade_ids.some((t) => state.general.has(t)),
      // Empty = every building.
      sites: m.scope_site_ids.map((s) => state.names.sites.get(s)).filter(Boolean),
      readiness: m.readiness,
      reasons: m.reasons,
      // What they are doing now: in a session, or free. null when it cannot be told.
      activity: m.readiness === "available" || m.readiness === "busy" ? (m.working_on ? "working" : "free") : null,
      working_on: m.working_on,
      working_priority: m.working_priority,
      live_jobs: m.live_jobs,
      over_cap: m.over_cap,
      backup: m.backup ? { employee_id: m.backup.employee_id, name: m.backup.name, eligible: m.backup.eligible } : null,
      jobs: jobsOf(m.employee_id),
    })),
  };
}

export interface PlanRow extends PlanItem {
  wo_no: number;
  title: string;
  priority: string;
  name: string | null;
  /** What a warning refers to: the job that person is on now. */
  working_priority: string | null;
}

/**
 * The plan for the queue (or the listed work orders of it): who would get
 * what, each pick counted against that person for the next. Nothing is saved.
 */
export function planView(state: DispatchState, onlyIds?: readonly string[]) {
  const wanted = onlyIds ? new Set(onlyIds) : null;
  const queue = queueOf(state).filter((w) => !wanted || wanted.has(w.id));
  const items = planAssignments(queue, state.team, state.general, state.settings.max_live_jobs);
  const byId = new Map(queue.map((w) => [w.id, w]));
  const member = new Map(state.team.map((m) => [m.employee_id, m]));
  const rows: PlanRow[] = items.map((item) => {
    const wo = byId.get(item.work_order_id) as BoardWorkOrder;
    const picked = item.employee_id ? member.get(item.employee_id) : undefined;
    return {
      ...item,
      wo_no: wo.wo_no,
      title: wo.title,
      priority: wo.priority,
      name: item.employee_id ? (state.names.people.get(item.employee_id) ?? null) : null,
      working_priority: picked?.working_priority ?? null,
    };
  });
  // The team's load before and after, for the people the plan touches.
  const load = state.team
    .filter((m) => rows.some((r) => r.employee_id === m.employee_id))
    .map((m) => ({
      employee_id: m.employee_id,
      name: m.name,
      before: m.live_jobs,
      after: m.live_jobs + rows.filter((r) => r.employee_id === m.employee_id).length,
      max: state.settings.max_live_jobs,
    }));
  return {
    server_now: state.now,
    items: rows,
    load,
    assignable: rows.filter((r) => r.employee_id).length,
    unassignable: rows.filter((r) => !r.employee_id).length,
    // Listed but no longer waiting (someone assigned them meanwhile).
    skipped: wanted ? [...wanted].filter((id) => !byId.has(id)) : [],
  };
}

export type { AssignWarning };
