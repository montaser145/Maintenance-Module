import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { REGISTRY_ROLES, requireRoles, requireSite } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";
import { reasonField } from "@/lib/maintenance/schemas";

// =====================================================
// POST /api/maintenance/qr/[id]
// =====================================================
// { action: "deactivate", reason }  the printed label stops working at once
//                                    (the public page answers 410).
// { action: "rotate", reason }      the old label stops working and a new
//                                    code replaces it (rotated_from_id).
// A deactivated code never comes back. Managers and cmms_admin only.

const paramsSchema = z.object({ id: z.string().uuid() });
const bodySchema = z.object({ action: z.enum(["deactivate", "rotate"]), reason: reasonField }).strict();

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body }) => {
  requireRoles(maint, REGISTRY_ROLES);
  const { data: qr, error } = await admin
    .from("cmms_qr_codes")
    .select("id, location_id, asset_id, site_id, is_active")
    .eq("company_id", maint.companyId)
    .eq("id", params.id)
    .maybeSingle();
  if (error) throw error;
  if (!qr) throw maintenanceError("NOT_FOUND");
  requireSite(maint, qr.site_id);
  if (!qr.is_active) throw maintenanceError("INVALID_STATE", "This code is already deactivated");

  const { data, error: writeError } = await registryWrite(
    admin,
    maint,
    "cmms_qr_codes",
    body.action === "rotate" ? "rotated" : "deactivated",
    { is_active: false, deactivated_by: maint.userId, deactivated_at: new Date().toISOString() },
    params.id,
    { is_active: true },
    body.reason,
  );
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ deactivated_id: params.id, qr_code: body.action === "rotate" ? data : null });
});
