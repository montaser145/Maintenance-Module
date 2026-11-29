import { successResponse } from "@/lib/api-utils";
import { loadWorkOrderFor } from "@/lib/maintenance/access";
import { DISPATCH_ROLES, hasAnyRole, OVERRIDE_ROLES } from "@/lib/maintenance/actor";
import { loadTeam } from "@/lib/maintenance/dispatch";
import { rankFor } from "@/lib/maintenance/dispatch-plan";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// GET /api/maintenance/dispatch/candidates?work_order_id=
// =====================================================
// The technicians who may work in the work order's building, best first for
// THIS work order (lib/maintenance/dispatch-plan), each in one of three
// groups the screen shows as they are:
//   fit       assign;
//   warn      a dispatcher may assign, with something to notice (`warnings`:
//             another trade, availability unknown, at a full load);
//   override  unavailable — a maintenance manager only, with a reason
//             (`can_override` says whether the caller is one).
// Also: whether the work order has a lead already (the first assignment is
// the lead; helpers come after), and the company's full load. Read from
// maintenance data alone (lib/maintenance/dispatch); nothing is written.
// Dispatch roles only.

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  const workOrderId = new URL(request.url).searchParams.get("work_order_id");
  if (!workOrderId || !/^[0-9a-f-]{36}$/i.test(workOrderId)) {
    throw maintenanceError("VALIDATION", "work_order_id is required");
  }
  const { wo, viewer } = await loadWorkOrderFor(admin, maint, workOrderId);
  if (viewer !== "manager" || !hasAnyRole(maint, DISPATCH_ROLES)) throw maintenanceError("FORBIDDEN");

  const [team, leadRes] = await Promise.all([
    loadTeam(admin, maint.companyId, { siteId: wo.site_id, tradeId: wo.trade_id }),
    admin
      .from("cmms_wo_assignments")
      .select("employee_id")
      .eq("company_id", maint.companyId)
      .eq("work_order_id", wo.id)
      .eq("assignment_role", "lead")
      .in("status", ["pending", "accepted"])
      .limit(1),
  ]);
  if (leadRes.error) throw leadRes.error;
  const need = { id: wo.id, site_id: wo.site_id, trade_id: wo.trade_id, priority: String(wo.priority ?? "P3") };
  const candidates = rankFor(team.candidates, need, new Set(team.general)).map((e) => ({
    ...e.member,
    tier: e.tier,
    warnings: e.warnings,
  }));
  const response = successResponse({
    work_order_id: wo.id,
    date: team.date,
    candidates,
    lead_employee_id: ((leadRes.data ?? []) as { employee_id: string }[])[0]?.employee_id ?? null,
    max_live_jobs: team.max_live_jobs,
    can_override: hasAnyRole(maint, OVERRIDE_ROLES),
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
