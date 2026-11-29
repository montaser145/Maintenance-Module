import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { DISPATCH_ROLES, FIELD_ROLES, requireRoles, requireSite } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/assets/[id]/downtime
// =====================================================
// { action: "open", kind: "full_outage" | "degraded", reason?, work_order_id? }
// { action: "close" }
// Opens or closes a downtime event and sets the asset's working state —
// separately from any work order. Managers, dispatchers and technicians.

const paramsSchema = z.object({ id: z.string().uuid() });
const bodySchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("open"),
      kind: z.enum(["full_outage", "degraded"]),
      reason: z.string().trim().max(1000).nullable().optional(),
      work_order_id: z.string().uuid().nullable().optional(),
    })
    .strict(),
  z.object({ action: z.literal("close"), reason: z.string().trim().max(1000).nullable().optional() }).strict(),
]);

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body, request }) => {
  requireRoles(maint, [...DISPATCH_ROLES, ...FIELD_ROLES]);
  const { data: asset, error } = await admin
    .from("cmms_assets")
    .select("site_id")
    .eq("company_id", maint.companyId)
    .eq("id", params.id)
    .maybeSingle();
  if (error) throw error;
  if (!asset) throw maintenanceError("NOT_FOUND");
  requireSite(maint, asset.site_id);

  const result = await maintenanceRpc(
    admin,
    "cmms_rpc_asset_downtime",
    {
      p_asset_id: params.id,
      p_action: body.action,
      p_kind: body.action === "open" ? body.kind : undefined,
      p_reason: body.reason ?? null,
      p_work_order_id: body.action === "open" ? (body.work_order_id ?? null) : null,
    },
    maint,
    readIdempotencyKey(request),
  );

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse(result);
});
