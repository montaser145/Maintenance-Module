import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { loadWorkOrderFor } from "@/lib/maintenance/access";
import { APPROVER_ROLES, hasAnyRole } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/work-orders/[id]/holds/[holdId]
// =====================================================
// { decision: "approve" } | { decision: "reject", reason }
// For holds whose reason needs approval. Rejecting means only that the time
// on hold will NOT stop the SLA clock (1B); the work order stays on hold until
// someone resumes it. Maintenance managers and cmms_admin.

const paramsSchema = z.object({ id: z.string().uuid(), holdId: z.string().uuid() });
const bodySchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approve") }).strict(),
  z.object({ decision: z.literal("reject"), reason: z.string().trim().min(1).max(1000) }).strict(),
]);

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body, request }) => {
  const { viewer } = await loadWorkOrderFor(admin, maint, params.id);
  if (viewer !== "manager" || !hasAnyRole(maint, APPROVER_ROLES)) throw maintenanceError("FORBIDDEN");
  const { data: hold, error } = await admin
    .from("cmms_wo_holds")
    .select("id")
    .eq("company_id", maint.companyId)
    .eq("work_order_id", params.id)
    .eq("id", params.holdId)
    .maybeSingle();
  if (error) throw error;
  if (!hold) throw maintenanceError("NOT_FOUND");

  const result = await maintenanceRpc(
    admin,
    "cmms_rpc_decide_hold",
    {
      p_hold_id: params.holdId,
      p_decision: body.decision,
      p_reason: body.decision === "reject" ? body.reason : null,
    },
    maint,
    readIdempotencyKey(request),
  );
  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse(result);
});
