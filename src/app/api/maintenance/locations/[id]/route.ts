import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { REGISTRY_ROLES, requireRoles, requireSite } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";

// =====================================================
// PATCH /api/maintenance/locations/[id]
// =====================================================
// Rename, re-code, describe, switch off. A location never moves in the tree
// (the database refuses it) and is never deleted.

const paramsSchema = z.object({ id: z.string().uuid() });
const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(150).optional(),
    code: z.string().trim().min(1).max(40).nullable().optional(),
    description: z.string().max(1000).nullable().optional(),
    is_active: z.boolean().optional(),
  })
  .strict();

export const PATCH = maintenanceRoute(
  { paramsSchema, bodySchema: patchSchema },
  async ({ admin, maint, params, body }) => {
    requireRoles(maint, REGISTRY_ROLES);
    if (Object.keys(body).length === 0) throw maintenanceError("VALIDATION", "Nothing to change");
    const { data: before, error: readError } = await admin
      .from("cmms_locations")
      .select("*")
      .eq("company_id", maint.companyId)
      .eq("id", params.id)
      .maybeSingle();
    if (readError) throw readError;
    if (!before) throw maintenanceError("NOT_FOUND");
    requireSite(maint, before.site_id);

    const { data, error: writeError } = await registryWrite(
      admin,
      maint,
      "cmms_locations",
      "updated",
      body,
      params.id,
      before,
    );
    if (writeError) throwDatabaseError(writeError);

    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse({ location: data });
  },
);
