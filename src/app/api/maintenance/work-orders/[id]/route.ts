import { z } from "zod";

import { successResponse } from "@/lib/api-utils";
import { loadWorkOrderFor } from "@/lib/maintenance/access";
import { hasAnyRole, REGISTRY_ROLES } from "@/lib/maintenance/actor";
import { type LaborCostRow, visibleLaborCosts } from "@/lib/maintenance/dto";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { WORK_ORDER_NAMES } from "@/lib/maintenance/selects";

// =====================================================
// GET /api/maintenance/work-orders/[id]
// =====================================================
// The whole work order: cycles, who is assigned, work sessions, holds, parts
// and outside services, checklists, files, comments, linked requests — and the
// audit trail for maintenance managers / cmms_admin.
// Labour cost lines appear only for those allowed (lib/maintenance/dto):
// maintenance managers and cmms_admin; technicians never.

const paramsSchema = z.object({ id: z.string().uuid() });
const EMP = "employees(first_name, father_name, grandfather_name, last_name, employee_code)";

export const GET = maintenanceRoute({ paramsSchema }, async ({ admin, db, maint, params }) => {
  const { wo, viewer } = await loadWorkOrderFor(admin, maint, params.id);
  const c = maint.companyId;
  const id = params.id;
  const [cycles, assignments, logs, labor, holds, costs, checklists, files, comments, links, audit, names, parent] =
    await Promise.all([
      admin.from("cmms_wo_cycles").select("*").eq("company_id", c).eq("work_order_id", id).order("cycle_no"),
      admin
        .from("cmms_wo_assignments")
        .select(
          `id, employee_id, assignment_role, status, decline_reason, is_override, override_reason, assigned_at, responded_at, ended_at, ${EMP.replace("employees(", "employees!cmms_wo_assignments_employee_fk(")}`,
        )
        .eq("company_id", c)
        .eq("work_order_id", id)
        .order("assigned_at"),
      admin
        .from("cmms_wo_work_logs")
        .select(
          `id, cycle_no, employee_id, started_at, ended_at, duration_minutes, end_reason, summary_note, ${EMP.replace("employees(", "employees!cmms_wo_work_logs_employee_fk(")}`,
        )
        .eq("company_id", c)
        .eq("work_order_id", id)
        .order("started_at"),
      viewer !== "manager" || !hasAnyRole(maint, REGISTRY_ROLES)
        ? { data: [], error: null }
        : db
            .from("cmms_wo_labor_costs")
            .select(
              "work_log_id, hourly_rate_snapshot, rate_source, currency, exchange_rate_snapshot, labor_cost, cmms_wo_work_logs!inner(work_order_id)",
            )
            .eq("company_id", c)
            .eq("cmms_wo_work_logs.work_order_id", id),
      admin.from("cmms_wo_holds").select("*").eq("company_id", c).eq("work_order_id", id).order("started_at"),
      admin.from("cmms_wo_costs").select("*").eq("company_id", c).eq("work_order_id", id).order("created_at"),
      admin.from("cmms_wo_checklists").select("*").eq("company_id", c).eq("work_order_id", id).order("cycle_no"),
      admin
        .from("cmms_attachments")
        .select("id, cycle_no, cost_id, kind, tag, mime_type, size_bytes, created_at")
        .eq("company_id", c)
        .eq("work_order_id", id)
        .order("created_at"),
      admin
        .from("cmms_comments")
        .select(
          `id, body, author_user_id, author_employee_id, created_at, ${EMP.replace("employees(", "employees!cmms_comments_employee_fk(")}`,
        )
        .eq("company_id", c)
        .eq("work_order_id", id)
        .order("created_at"),
      db
        .from("cmms_request_work_orders")
        .select(
          "relation_role, linked_at, cmms_requests!cmms_request_work_orders_request_fk!inner(id, request_no, status, perceived_severity, created_at)",
        )
        .eq("company_id", c)
        .eq("work_order_id", id),
      viewer === "manager" && hasAnyRole(maint, REGISTRY_ROLES)
        ? admin
            .from("cmms_audit_logs")
            .select(
              "id, entity_type, entity_id, action, actor_user_id, actor_employee_id, reason, before, after, created_at",
            )
            .eq("company_id", c)
            .eq("work_order_id", id)
            .order("created_at", { ascending: false })
            .limit(300)
        : Promise.resolve({ data: null, error: null }),
      admin.from("cmms_work_orders").select(WORK_ORDER_NAMES).eq("company_id", c).eq("id", id).maybeSingle(),
      // The parent is read on its own: an embed of cmms_work_orders into itself
      // is ambiguous for PostgREST (parent and children share the one foreign
      // key) and would fail the whole page.
      wo.parent_wo_id
        ? db
            .from("cmms_work_orders")
            .select("id, wo_no, title")
            .eq("company_id", c)
            .eq("id", String(wo.parent_wo_id))
            .maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ]);
  for (const r of [cycles, assignments, logs, labor, holds, costs, checklists, files, comments, links, audit]) {
    if (r.error) throw r.error;
  }
  // Names are for display only: a failed lookup leaves them out rather than
  // taking the whole work order down.
  if (names.error) console.error("[maintenance] work order names:", names.error.message, names.error.code);
  if (parent.error) console.error("[maintenance] parent work order:", parent.error.message, parent.error.code);

  const laborRows = ((labor.data ?? []) as unknown as (LaborCostRow & { cmms_wo_work_logs?: unknown })[]).map(
    ({ cmms_wo_work_logs: _l, ...row }) => row,
  );
  return successResponse({
    work_order: { ...wo, parent_wo_id: parent.data?.id ?? null },
    names: names.error ? null : { ...(names.data ?? {}), parent: parent.error ? null : (parent.data ?? null) },
    viewer,
    cycles: cycles.data ?? [],
    assignments: assignments.data ?? [],
    work_logs: logs.data ?? [],
    labor_costs: viewer === "manager" ? visibleLaborCosts(maint, laborRows) : [],
    holds: holds.data ?? [],
    costs: costs.data ?? [],
    checklists: checklists.data ?? [],
    attachments: files.data ?? [],
    comments: comments.data ?? [],
    requests: links.data ?? [],
    audit: audit.data ?? null,
  });
});
