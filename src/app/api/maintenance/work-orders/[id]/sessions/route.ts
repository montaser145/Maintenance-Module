import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { loadWorkOrderFor } from "@/lib/maintenance/access";
import { DISPATCH_ROLES, hasAnyRole } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/work-orders/[id]/sessions
// =====================================================
//   { action: "start", client_event_id? }   the technician starts their own
//       session (they must have accepted the job). client_event_id makes a
//       retried tap return the same session.
//   { action: "stop", end_reason?: "manual" | "shift_end", summary_note?,
//     employee_id? }   stops a running session — their own, or (dispatch
//       roles) someone else's. The work order itself does not change.
//
// Labour pricing: the database prices the session at the company's
// operational hourly rate (the trade's, or the default) and snapshots it on
// the session. Nothing about the rate is returned to the technician.

const paramsSchema = z.object({ id: z.string().uuid() });
const bodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("start"),
      client_event_id: z
        .string()
        .regex(/^[A-Za-z0-9._:-]{8,100}$/)
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("stop"),
      end_reason: z.enum(["manual", "shift_end"]).optional(),
      summary_note: z.string().trim().max(2000).optional(),
      employee_id: z.string().uuid().optional(),
    })
    .strict(),
]);

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body, request }) => {
  const { viewer } = await loadWorkOrderFor(admin, maint, params.id);
  const key = readIdempotencyKey(request);

  if (body.action === "start") {
    if (!maint.employeeId) throw maintenanceError("FORBIDDEN");
    const result = await maintenanceRpc(
      admin,
      "cmms_rpc_labor_session",
      {
        p_work_order_id: params.id,
        p_action: "start",
        p_employee_id: maint.employeeId,
        p_client_event_id: body.client_event_id ?? null,
      },
      maint,
      key,
    );
    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse(result);
  }

  const target = body.employee_id ?? maint.employeeId;
  if (!target) throw maintenanceError("FORBIDDEN");
  if (target !== maint.employeeId && !(viewer === "manager" && hasAnyRole(maint, DISPATCH_ROLES))) {
    throw maintenanceError("FORBIDDEN");
  }
  const result = await maintenanceRpc(
    admin,
    "cmms_rpc_labor_session",
    {
      p_work_order_id: params.id,
      p_action: "stop",
      p_employee_id: target,
      p_end_reason: body.end_reason ?? "manual",
      p_summary_note: body.summary_note ?? null,
    },
    maint,
    key,
  );
  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse(result);
});
