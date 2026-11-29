import type { SupabaseClient } from "@supabase/supabase-js";

import { formatFullName } from "@/lib/employees/identity";
import { normalizeCompanyTimezone } from "@/lib/timezone";

import { FIELD_ROLES, hasFieldRole } from "./field-access";

// =====================================================
// Who can take this work order now
// =====================================================
// Readiness comes from maintenance data alone — there is no attendance,
// leave or shift to read in this product:
//   available    active, certificates valid, no running session, no live job
//   busy         a running session or live jobs (count and top priority shown)
//   unknown      their certificates cannot be read, so their validity is not
//                known. Shown as "availability unknown" and assignable with
//                that warning — never quietly counted as available, never
//                blocked on a guess.
//   unavailable  a certificate has expired — blocked unless a maintenance
//                manager overrides with a reason
// (People who are switched off on the team, or no longer active in the
// company, never appear at all.)
//
// LOAD is the work a person can be doing now: their pending or accepted
// assignments on work orders that are open or in progress. A job on hold,
// waiting for the quality check, closed or cancelled is not load. A company
// sets how many such jobs is a full load (cmms_settings.max_live_jobs, 5 when
// unset); at or above it the person is flagged — a warning, never a block.
//
// TRADE FIT: "exact" — the job's trade is one of theirs (or the job has none);
// "general" — one of their trades is flagged general (cmms_trades.is_general,
// never matched by name); "none" otherwise.
//
// A BACKUP is judged exactly like anyone else: they are offered with a
// readiness only if they are themselves a candidate for this building (an
// active member of the team with a field role, covering the building,
// active in the company) — and then it is THEIR row's readiness, from the same
// certificates, running session and workload. A backup who could
// not be assigned here is shown as such, with why; they are never presented
// as "available" from inputs that were never read for them.

export type Readiness = "available" | "busy" | "unknown" | "unavailable";
export type ReadinessReason =
  | "certificate_expired"
  /** The certificates on file cannot be read (so their dates cannot be checked). */
  | "certificate_unreadable";

export interface ReadinessInput {
  liveJobs: number;
  certificateExpired: boolean;
  /** A work session is running for this person now. */
  sessionRunning?: boolean;
  /** The certificates could not be read: their validity is not known. */
  certificatesUnreadable?: boolean;
}

export function readinessOf(input: ReadinessInput): { level: Readiness; reasons: ReadinessReason[] } {
  if (input.certificateExpired) return { level: "unavailable", reasons: ["certificate_expired"] };
  if (input.certificatesUnreadable) return { level: "unknown", reasons: ["certificate_unreadable"] };
  return { level: input.liveJobs > 0 || input.sessionRunning ? "busy" : "available", reasons: [] };
}

/** YYYY-MM-DD in the company's time zone: "today" for the certificate dates. */
function todayIn(timezone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(new Date());
}

const LEVEL_ORDER: Record<Readiness, number> = {
  available: 0,
  busy: 1,
  unknown: 2,
  unavailable: 3,
};
const PRIORITY_ORDER: Record<string, number> = { P1: 1, P2: 2, P3: 3, P4: 4 };

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** False when the certificates on file are not a list of entries with readable dates. */
export function certificatesReadable(certifications: unknown): boolean {
  if (certifications === null || certifications === undefined) return true;
  if (!Array.isArray(certifications)) return false;
  return certifications.every((c) => {
    if (!c || typeof c !== "object") return false;
    const expires = (c as { expires_on?: unknown }).expires_on;
    // No expiry date: a certificate that does not expire.
    return expires === undefined || expires === null || (typeof expires === "string" && ISO_DATE.test(expires));
  });
}

export function certificateExpired(certifications: unknown, today: string): boolean {
  if (!Array.isArray(certifications)) return false;
  return certifications.some(
    (c) =>
      c &&
      typeof c === "object" &&
      typeof (c as { expires_on?: unknown }).expires_on === "string" &&
      ((c as { expires_on: string }).expires_on as string) < today,
  );
}

/** Why a backup cannot be assigned at this building. */
export type BackupIneligibility = "not_on_team" | "switched_off" | "no_field_role" | "other_building" | "not_active";

export interface BackupSuggestion {
  employee_id: string;
  name: string;
  /** true: a candidate for this building in their own right — assignable like anyone in the list. */
  eligible: boolean;
  /** Set when not eligible. */
  ineligible: BackupIneligibility | null;
  /** Their own readiness, from the same checks as every candidate; "unavailable" when not eligible. */
  readiness: Readiness;
  reasons: ReadinessReason[];
  trade_match: boolean;
  live_jobs: number;
  working_on: number | null;
}

export type TradeFit = "exact" | "general" | "none";

export interface Candidate {
  employee_id: string;
  name: string;
  code: string | null;
  readiness: Readiness;
  reasons: ReadinessReason[];
  /** trade_fit is not "none". */
  trade_match: boolean;
  trade_fit: TradeFit;
  /** Active jobs (see LOAD above). */
  live_jobs: number;
  /** live_jobs has reached the company's full load. */
  over_cap: boolean;
  top_priority: string | null;
  /** The work order their session is running on now, and its priority. */
  working_on: number | null;
  working_priority: string | null;
  /** Their trades and the buildings they cover (empty = every building). */
  trade_ids: string[];
  scope_site_ids: string[];
  backup: BackupSuggestion | null;
}

export function sortCandidates(list: Candidate[]): Candidate[] {
  return [...list].sort(
    (a, b) =>
      LEVEL_ORDER[a.readiness] - LEVEL_ORDER[b.readiness] ||
      Number(b.trade_match) - Number(a.trade_match) ||
      a.live_jobs - b.live_jobs ||
      a.name.localeCompare(b.name, "ar"),
  );
}

type Admin = SupabaseClient;

/** A full load when the company has not set one (cmms_settings.max_live_jobs). */
export const DEFAULT_MAX_LIVE_JOBS = 5;
/** Work-order states whose assignments count as load. */
const LOAD_STATUSES = ["open", "in_progress"];

export function tradeFitOf(
  tradeIds: readonly string[] | null | undefined,
  tradeId: string | null,
  general: ReadonlySet<string>,
): TradeFit {
  const mine = tradeIds ?? [];
  if (!tradeId || mine.includes(tradeId)) return "exact";
  return mine.some((t) => general.has(t)) ? "general" : "none";
}

export interface Team {
  date: string;
  /** Ids of the trades flagged general. */
  general: string[];
  max_live_jobs: number;
  candidates: Candidate[];
}

interface StaffRow {
  employee_id: string;
  roles: string[] | null;
  scope_site_ids: string[] | null;
  trade_ids: string[] | null;
  certifications: unknown;
  backup_employee_id: string | null;
  is_active?: boolean | null;
}

const coversSite = (s: Pick<StaffRow, "scope_site_ids">, siteId: string) =>
  !s.scope_site_ids?.length || s.scope_site_ids.includes(siteId);

/**
 * Technicians who may work at `siteId`, with their readiness for a job of
 * `tradeId`. Every read is filtered by companyId.
 */
export async function loadCandidates(
  admin: Admin,
  companyId: string,
  siteId: string,
  tradeId: string | null,
  onlyEmployee?: string,
): Promise<{ date: string; candidates: Candidate[] }> {
  const team = await loadTeam(admin, companyId, { siteId, tradeId, onlyEmployee });
  return { date: team.date, candidates: team.candidates };
}

/**
 * The field team with everyone's readiness and load, read once. With a
 * `siteId` only the people covering that building; without, the whole team —
 * the dispatch board then judges each person against each work order in
 * memory (lib/maintenance/dispatch-plan).
 */
export async function loadTeam(
  admin: Admin,
  companyId: string,
  options: { siteId?: string | null; tradeId?: string | null; onlyEmployee?: string } = {},
): Promise<Team> {
  const siteId = options.siteId ?? null;
  const tradeId = options.tradeId ?? null;
  const { onlyEmployee } = options;
  let staffQuery = admin
    .from("cmms_staff")
    .select("employee_id, roles, scope_site_ids, trade_ids, certifications, backup_employee_id")
    .eq("company_id", companyId)
    .eq("is_active", true)
    .overlaps("roles", [...FIELD_ROLES]);
  if (onlyEmployee) staffQuery = staffQuery.eq("employee_id", onlyEmployee);
  const [staffRes, companyRes] = await Promise.all([
    staffQuery,
    admin.from("companies").select("timezone").eq("id", companyId).maybeSingle(),
  ]);
  if (staffRes.error) throw staffRes.error;
  if (companyRes.error) throw companyRes.error;
  // The candidate set: active, a field role, covering this building.
  const staff = ((staffRes.data ?? []) as StaffRow[]).filter((s) => !siteId || coversSite(s, siteId));
  const staffOf = new Map(staff.map((s) => [s.employee_id, s]));
  const ids = staff.map((s) => s.employee_id);
  if (ids.length === 0) return { date: "", general: [], max_live_jobs: DEFAULT_MAX_LIVE_JOBS, candidates: [] };
  // Backups who are not in the set themselves: only their name and WHY they
  // are not is needed. Backups in the set are already being evaluated in full.
  const outsideBackupIds = [
    ...new Set(
      staff.map((s) => s.backup_employee_id).filter((x): x is string => Boolean(x) && !staffOf.has(x as string)),
    ),
  ];
  const allIds = [...new Set([...ids, ...outsideBackupIds])];

  const today = todayIn(normalizeCompanyTimezone(companyRes.data?.timezone));
  const [empRes, liveRes, runningRes, outsideRes, generalRes, capRes] = await Promise.all([
    admin
      .from("employees")
      .select("id, first_name, father_name, grandfather_name, last_name, employee_code, status")
      .eq("company_id", companyId)
      .in("id", allIds),
    admin
      .from("cmms_wo_assignments")
      .select("employee_id, work_order_id, cmms_work_orders!inner(priority, status)")
      .eq("company_id", companyId)
      .in("employee_id", ids)
      .in("status", ["pending", "accepted"]),
    admin
      .from("cmms_wo_work_logs")
      .select("employee_id, cmms_work_orders!inner(wo_no, priority)")
      .eq("company_id", companyId)
      .in("employee_id", ids)
      .is("ended_at", null),
    outsideBackupIds.length
      ? admin
          .from("cmms_staff")
          .select("employee_id, roles, scope_site_ids, is_active")
          .eq("company_id", companyId)
          .in("employee_id", outsideBackupIds)
      : Promise.resolve({ data: [], error: null }),
    admin.from("cmms_trades").select("id").eq("company_id", companyId).eq("is_general", true),
    admin.from("cmms_settings").select("max_live_jobs").eq("company_id", companyId).maybeSingle(),
  ]);
  if (empRes.error) throw empRes.error;
  if (liveRes.error) throw liveRes.error;
  if (runningRes.error) throw runningRes.error;
  if (outsideRes.error) throw outsideRes.error;
  if (generalRes.error) throw generalRes.error;
  if (capRes.error) throw capRes.error;
  const general = new Set(((generalRes.data ?? []) as { id: string }[]).map((t) => t.id));
  const maxLiveJobs =
    Number((capRes.data as { max_live_jobs?: number } | null)?.max_live_jobs) || DEFAULT_MAX_LIVE_JOBS;

  // Only people who are active in the company can be given work.
  type Person = { name: string; code: string | null };
  const people = new Map<string, Person>(
    ((empRes.data ?? []) as Record<string, string | null>[])
      .filter((e) => e.status === "active")
      .map((e) => [
        e.id as string,
        {
          name: formatFullName({
            first_name: e.first_name,
            father_name: e.father_name,
            grandfather_name: e.grandfather_name,
            last_name: e.last_name,
          }),
          code: e.employee_code,
        },
      ]),
  );
  const load = new Map<string, { count: number; top: string | null }>();
  for (const row of (liveRes.data ?? []) as unknown as {
    employee_id: string;
    cmms_work_orders: { priority: string; status: string } | null;
  }[]) {
    const wo = row.cmms_work_orders;
    // Load is work that can be done now: not on hold, not waiting for quality.
    if (!wo || !LOAD_STATUSES.includes(wo.status)) continue;
    const cur = load.get(row.employee_id) ?? { count: 0, top: null };
    cur.count += 1;
    if (!cur.top || PRIORITY_ORDER[wo.priority] < PRIORITY_ORDER[cur.top]) cur.top = wo.priority;
    load.set(row.employee_id, cur);
  }
  const runningRows = (runningRes.data ?? []) as unknown as {
    employee_id: string;
    cmms_work_orders: { wo_no: number; priority?: string } | null;
  }[];
  const running = new Map(runningRows.map((r) => [r.employee_id, r.cmms_work_orders?.wo_no ?? null]));
  const runningPriority = new Map(runningRows.map((r) => [r.employee_id, r.cmms_work_orders?.priority ?? null]));

  /** One person of the candidate set, by the one set of checks — primaries and backups alike. */
  const levelOf = (id: string) => {
    const row = staffOf.get(id);
    return readinessOf({
      liveJobs: load.get(id)?.count ?? 0,
      certificateExpired: certificateExpired(row?.certifications, today),
      certificatesUnreadable: !certificatesReadable(row?.certifications),
      sessionRunning: running.has(id),
    });
  };
  const tradeFit = (id: string) => tradeFitOf(staffOf.get(id)?.trade_ids, tradeId, general);
  const tradeMatch = (id: string) => tradeFit(id) !== "none";

  const outside = new Map(((outsideRes.data ?? []) as StaffRow[]).map((row) => [row.employee_id, row]));
  const backupOf = (id: string): BackupSuggestion | null => {
    const person = people.get(id);
    const inSet = staffOf.has(id);
    if (inSet && person) {
      const r = levelOf(id);
      return {
        employee_id: id,
        name: person.name,
        eligible: true,
        ineligible: null,
        readiness: r.level,
        reasons: r.reasons,
        trade_match: tradeMatch(id),
        live_jobs: load.get(id)?.count ?? 0,
        working_on: running.get(id) ?? null,
      };
    }
    // Not assignable here. Say who and why; no readiness is made up for them.
    const row = outside.get(id);
    const ineligible: BackupIneligibility = !person
      ? "not_active"
      : !row
        ? "not_on_team"
        : row.is_active === false
          ? "switched_off"
          : !hasFieldRole(row.roles)
            ? "no_field_role"
            : "other_building";
    return {
      employee_id: id,
      name: person?.name ?? "",
      eligible: false,
      ineligible,
      readiness: "unavailable",
      reasons: [],
      trade_match: false,
      live_jobs: 0,
      working_on: null,
    };
  };

  const candidates: Candidate[] = [];
  for (const s of staff) {
    const person = people.get(s.employee_id);
    if (!person) continue;
    const r = levelOf(s.employee_id);
    candidates.push({
      employee_id: s.employee_id,
      name: person.name,
      code: person.code,
      readiness: r.level,
      reasons: r.reasons,
      trade_match: tradeMatch(s.employee_id),
      trade_fit: tradeFit(s.employee_id),
      live_jobs: load.get(s.employee_id)?.count ?? 0,
      over_cap: (load.get(s.employee_id)?.count ?? 0) >= maxLiveJobs,
      top_priority: load.get(s.employee_id)?.top ?? null,
      working_on: running.get(s.employee_id) ?? null,
      working_priority: runningPriority.get(s.employee_id) ?? null,
      trade_ids: s.trade_ids ?? [],
      scope_site_ids: s.scope_site_ids ?? [],
      // Offered when this person cannot take the job — or it cannot be told.
      backup:
        (r.level === "unavailable" || r.level === "unknown") && s.backup_employee_id
          ? backupOf(s.backup_employee_id)
          : null,
    });
  }
  return { date: today, general: [...general], max_live_jobs: maxLiveJobs, candidates: sortCandidates(candidates) };
}

/** Readiness of one technician, for the assignment check. */
export async function readinessFor(
  admin: Admin,
  companyId: string,
  siteId: string,
  employeeId: string,
): Promise<Candidate | null> {
  const { candidates } = await loadCandidates(admin, companyId, siteId, null, employeeId);
  return candidates.find((c) => c.employee_id === employeeId) ?? null;
}
