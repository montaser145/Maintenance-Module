import { successResponse } from "@/lib/api-utils";
import { maintenanceError } from "@/lib/maintenance/errors";
import { hasFieldRole } from "@/lib/maintenance/field-access";
import { missingRequiredLabels, nextStep } from "@/lib/maintenance/next-step";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { WORK_ORDER_NAMES } from "@/lib/maintenance/selects";
import { normalizeCompanyTimezone } from "@/lib/timezone";

// =====================================================
// GET /api/maintenance/field/today   — the field app's home
// =====================================================
// The signed-in technician's own day: the job their session is running on,
// jobs waiting for them to accept, their other open jobs (most urgent first),
// how many they finished today, and the next step on the job in focus.
// A job waiting for their answer carries `reminded_at` when the dispatcher has
// nudged them about it (a recorded reminder, not a guess).
// Only their own assignments are read, whatever other roles they hold; every
// read is filtered by company. Costs and pay are never part of it.

const OPEN = ["pending_approval", "open", "in_progress", "on_hold", "pending_verification"];
const PRIORITY_RANK: Record<string, number> = { P1: 1, P2: 2, P3: 3, P4: 4 };
const STATUS_RANK: Record<string, number> = {
  in_progress: 1,
  open: 2,
  on_hold: 3,
  pending_approval: 4,
  pending_verification: 5,
};
const WO_FIELDS =
  "id, wo_no, title, priority, status, current_cycle_no, asset_id, location_id, site_id, work_completed_at, updated_at";

interface WoRow {
  id: string;
  wo_no: number;
  title: string;
  priority: string;
  status: string;
  current_cycle_no: number;
  asset_id: string | null;
  work_completed_at: string | null;
  updated_at: string;
  location: { name: string } | null;
  asset: { name: string; asset_tag: string } | null;
  trade: { name: string } | null;
}

export const GET = maintenanceRoute({}, async ({ admin, maint }) => {
  // The field app's one eligibility rule (lib/maintenance/field-access): a
  // technician or team lead on the team. The actor was loaded by reads that
  // throw when they fail, so reaching here means the answer is a fact — a 403
  // is "not eligible", never "could not find out" (that is a 5xx).
  if (!maint.employeeId || !hasFieldRole(maint.roles)) throw maintenanceError("FORBIDDEN");
  const c = maint.companyId;
  const me = maint.employeeId;

  const [assignRes, runningRes, empRes, companyRes] = await Promise.all([
    admin.rpc("cmms_field_queue", { c, employee: me }),
    admin
      .from("cmms_wo_work_logs")
      .select("id, work_order_id, started_at")
      .eq("company_id", c)
      .eq("employee_id", me)
      .is("ended_at", null)
      .limit(1)
      .maybeSingle(),
    admin.from("employees").select("first_name, last_name").eq("company_id", c).eq("id", me).maybeSingle(),
    admin.from("companies").select("name, timezone").eq("id", c).maybeSingle(),
  ]);
  for (const r of [assignRes, runningRes, empRes, companyRes]) if (r.error) throw r.error;

  const mine = new Map(
    (
      (assignRes.data ?? []) as {
        work_order_id: string;
        status: "pending" | "accepted";
        assignment_role: "lead" | "member";
        assigned_at: string;
      }[]
    ).map((a) => [
      a.work_order_id as string,
      { status: a.status as "pending" | "accepted", role: a.assignment_role as "lead" | "member", at: a.assigned_at },
    ]),
  );
  const running = runningRes.data ?? null;
  const ids = [...new Set([...mine.keys(), ...(running ? [running.work_order_id as string] : [])])];

  // Finished today: the company's local date of work_completed_at.
  const tz = normalizeCompanyTimezone(companyRes.data?.timezone);
  const [woRes, doneRes] = await Promise.all([
    ids.length
      ? admin.from("cmms_work_orders").select(`${WO_FIELDS}, ${WORK_ORDER_NAMES}`).eq("company_id", c).in("id", ids)
      : Promise.resolve({ data: [], error: null }),
    admin.rpc("cmms_done_today", { c, employee: me, zone: tz }),
  ]);
  if (woRes.error) throw woRes.error;
  if (doneRes.error) throw doneRes.error;

  const doneToday = Number(doneRes.data);
  const rows = ((woRes.data ?? []) as unknown as WoRow[]).filter((w) => OPEN.includes(w.status));

  // Reminders about the assignments still waiting for an answer: the latest
  // one per work order, sent after that assignment was made.
  const waiting = rows.filter((w) => mine.get(w.id)?.status === "pending");
  const reminded = new Map<string, string>();
  if (waiting.length) {
    const { data: nudges, error: nudgeError } = await admin
      .from("cmms_events")
      .select("work_order_id, created_at")
      .eq("company_id", c)
      .eq("employee_id", me)
      .eq("event_type", "assignment.reminder")
      .in(
        "work_order_id",
        waiting.map((w) => w.id),
      )
      .order("id", { ascending: true });
    if (nudgeError) throw nudgeError;
    for (const n of (nudges ?? []) as { work_order_id: string; created_at: string }[]) {
      if (n.created_at >= (mine.get(n.work_order_id)?.at ?? "")) reminded.set(n.work_order_id, n.created_at);
    }
  }
  const shape = (w: WoRow) => ({
    id: w.id,
    wo_no: w.wo_no,
    title: w.title,
    priority: w.priority,
    status: w.status,
    location: w.location?.name ?? null,
    asset: w.asset,
    trade: w.trade?.name ?? null,
    assigned_at: mine.get(w.id)?.at ?? null,
    reminded_at: reminded.get(w.id) ?? null,
    my_role: mine.get(w.id)?.role ?? null,
    updated_at: w.updated_at,
  });
  const byUrgency = (a: WoRow, b: WoRow) =>
    (PRIORITY_RANK[a.priority] ?? 9) - (PRIORITY_RANK[b.priority] ?? 9) ||
    (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9) ||
    a.updated_at.localeCompare(b.updated_at);

  const pending = rows.filter((w) => mine.get(w.id)?.status === "pending").sort(byUrgency);
  const active = rows.filter((w) => mine.get(w.id)?.status === "accepted" && w.id !== running?.work_order_id);
  active.sort(byUrgency);
  const runningWo = running ? rows.find((w) => w.id === running.work_order_id) : undefined;

  // The job in focus: the running one, else the most urgent accepted one.
  const focus = runningWo ?? active.find((w) => w.status === "in_progress" || w.status === "open");
  let focusStep = null;
  if (focus) {
    const [lists, photos, asset] = await Promise.all([
      admin
        .from("cmms_wo_checklists")
        .select("cycle_no, items")
        .eq("company_id", c)
        .eq("work_order_id", focus.id)
        .eq("cycle_no", focus.current_cycle_no),
      admin
        .from("cmms_attachments")
        .select("id", { count: "exact", head: true })
        .eq("company_id", c)
        .eq("work_order_id", focus.id)
        .eq("cycle_no", focus.current_cycle_no)
        .eq("tag", "after"),
      focus.asset_id
        ? admin
            .from("cmms_assets")
            .select("operational_status")
            .eq("company_id", c)
            .eq("id", focus.asset_id)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
    if (lists.error) throw lists.error;
    if (photos.error) throw photos.error;
    if (asset.error) throw asset.error;
    const m = mine.get(focus.id);
    const status = (asset.data as { operational_status?: string } | null)?.operational_status;
    focusStep = {
      work_order_id: focus.id,
      ...nextStep({
        status: focus.status,
        mine: m ? { status: m.status, role: m.role } : null,
        sessionHere: running?.work_order_id === focus.id,
        sessionElsewhere: Boolean(running) && running?.work_order_id !== focus.id,
        missingRequired: missingRequiredLabels(
          (lists.data ?? []) as { cycle_no: number; items: { label: string; required: boolean; done?: boolean }[] }[],
          focus.current_cycle_no,
        ),
        afterPhotos: photos.count ?? 0,
        assetDown: status === "down" || status === "degraded",
      }),
    };
  }

  return successResponse({
    employee: empRes.data ? { first_name: empRes.data.first_name, last_name: empRes.data.last_name } : null,
    company_name: companyRes.data?.name ?? null,
    running: running && runningWo ? { work_order: shape(runningWo), started_at: running.started_at } : null,
    pending: pending.map(shape),
    active: active.map(shape),
    done_today: doneToday,
    focus: focusStep,
  });
});
