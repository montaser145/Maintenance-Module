import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { loadWorkOrderFor } from "@/lib/maintenance/access";
import { DISPATCH_ROLES, hasAnyRole, OVERRIDE_ROLES } from "@/lib/maintenance/actor";
import { readinessFor } from "@/lib/maintenance/dispatch";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/work-orders/[id]/assignments
// =====================================================
//   assign   { employee_id, expected_version, role?, override_reason? }
//   reassign { employee_id, expected_version, override_reason? }   (the lead)
//   release  { employee_id, expected_version, reason? }
//   undo     { assignment_id }      take back an assignment just made
//   remind   { assignment_id }      nudge a technician who has not answered
//            — dispatchers, maintenance managers, cmms_admin
//   accept   {}  /  decline { reason }  — the assigned technician, for themself
//
// Availability comes from maintenance data alone (lib/maintenance/dispatch).
// Someone unavailable (an expired certificate) is refused unless a
// maintenance manager / cmms_admin overrides WITH a reason — a dispatcher
// cannot. The override and its reason go to the audit log. Someone merely
// busy or of another trade is assignable by a dispatcher (the screen says
// so; no reason is asked).
//
// The first assignment on a work order is its lead: a helper ("member") is
// refused until there is one.
//
// undo and remind answer 200 either way — { undone | reminded: false, reason }
// is an answer the screen shows (the technician accepted first; the cooldown
// has not passed), not an error. The rules live in the database functions.

const paramsSchema = z.object({ id: z.string().uuid() });
const version = z.number().int().positive();
const bodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("assign"),
      employee_id: z.string().uuid(),
      expected_version: version,
      role: z.enum(["lead", "member"]).optional(),
      override_reason: z.string().trim().min(1).max(1000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("reassign"),
      employee_id: z.string().uuid(),
      expected_version: version,
      override_reason: z.string().trim().min(1).max(1000).optional(),
      reason: z.string().trim().max(1000).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("release"),
      employee_id: z.string().uuid(),
      expected_version: version,
      reason: z.string().trim().max(1000).optional(),
    })
    .strict(),
  z.object({ action: z.literal("undo"), assignment_id: z.string().uuid() }).strict(),
  z.object({ action: z.literal("remind"), assignment_id: z.string().uuid() }).strict(),
  z.object({ action: z.literal("accept"), expected_version: version.optional() }).strict(),
  z
    .object({
      action: z.literal("decline"),
      reason: z.string().trim().min(1).max(1000),
      expected_version: version.optional(),
    })
    .strict(),
]);

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body, request }) => {
  const { wo, viewer } = await loadWorkOrderFor(admin, maint, params.id);
  const key = readIdempotencyKey(request);

  if (body.action === "accept" || body.action === "decline") {
    // A technician answers for themself only.
    if (!maint.employeeId) throw maintenanceError("FORBIDDEN");
    const result = await maintenanceRpc(
      admin,
      "cmms_rpc_manage_assignment",
      {
        p_work_order_id: params.id,
        p_action: body.action,
        p_employee_id: maint.employeeId,
        p_expected_version: body.expected_version ?? null,
        p_reason: body.action === "decline" ? body.reason : null,
      },
      maint,
      key,
    );
    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse(result);
  }

  if (viewer !== "manager" || !hasAnyRole(maint, DISPATCH_ROLES)) throw maintenanceError("FORBIDDEN");

  if (body.action === "undo" || body.action === "remind") {
    const result = await maintenanceRpc(
      admin,
      body.action === "undo" ? "cmms_rpc_undo_assignment" : "cmms_rpc_remind_assignment",
      { p_work_order_id: params.id, p_assignment_id: body.assignment_id },
      maint,
      key,
    );
    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse(result);
  }

  if (body.action === "assign" && body.role === "member") {
    const { data: lead, error } = await admin
      .from("cmms_wo_assignments")
      .select("id")
      .eq("company_id", maint.companyId)
      .eq("work_order_id", wo.id)
      .eq("assignment_role", "lead")
      .in("status", ["pending", "accepted"])
      .limit(1);
    if (error) throw error;
    if (!lead?.length) throw maintenanceError("VALIDATION", "Assign a lead first; helpers are added after");
  }

  let isOverride = false;
  if (body.action === "assign" || body.action === "reassign") {
    const candidate = await readinessFor(admin, maint.companyId, wo.site_id, body.employee_id);
    if (!candidate) throw maintenanceError("VALIDATION", "This person is not a technician for this building");
    if (candidate.readiness === "unavailable") {
      if (!body.override_reason) {
        throw maintenanceError(
          "VALIDATION",
          `Unavailable now (${candidate.reasons.join(", ")}); a manager can override with a reason`,
        );
      }
      if (!hasAnyRole(maint, OVERRIDE_ROLES))
        throw maintenanceError("FORBIDDEN", "Only a maintenance manager can override");
      isOverride = true;
    }
  }

  const result = await maintenanceRpc(
    admin,
    "cmms_rpc_manage_assignment",
    {
      p_work_order_id: params.id,
      p_action: body.action,
      p_employee_id: body.employee_id,
      p_expected_version: body.expected_version,
      p_assignment_role: body.action === "assign" ? (body.role ?? "lead") : "lead",
      p_is_override: isOverride,
      p_override_reason: isOverride ? (body as { override_reason?: string }).override_reason : null,
      p_reason: body.action === "release" || body.action === "reassign" ? (body.reason ?? null) : null,
    },
    maint,
    key,
  );
  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse(result);
});
