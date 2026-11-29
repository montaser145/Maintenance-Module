import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { ADMIN_ROLES, requireDelegableScope, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";
import { staffFields } from "@/lib/maintenance/schemas";

// =====================================================
// PATCH /api/maintenance/staff/[id]
// =====================================================
// Change roles, buildings, trades, certificates, backup, or switch someone off
// (is_active: false). cmms_admin only. Their history stays.

const paramsSchema = z.object({ id: z.string().uuid() });
const patchSchema = z
  .object({
    roles: staffFields.roles.optional(),
    scope_site_ids: staffFields.scope_site_ids.optional(),
    trade_ids: staffFields.trade_ids.optional(),
    skills: staffFields.skills.optional(),
    certifications: staffFields.certifications.optional(),
    backup_employee_id: staffFields.backup_employee_id.optional(),
    notes: staffFields.notes.optional(),
    is_active: z.boolean().optional(),
  })
  .strict();

export const PATCH = maintenanceRoute(
  { paramsSchema, bodySchema: patchSchema },
  async ({ admin, maint, params, body }) => {
    requireRoles(maint, ADMIN_ROLES);
    if (Object.keys(body).length === 0) throw maintenanceError("VALIDATION", "Nothing to change");
    const { data: before, error: readError } = await admin
      .from("cmms_staff")
      .select("*")
      .eq("company_id", maint.companyId)
      .eq("id", params.id)
      .maybeSingle();
    if (readError) throw readError;
    if (!before) throw maintenanceError("NOT_FOUND");

    requireDelegableScope(maint, before.scope_site_ids);
    requireDelegableScope(maint, body.scope_site_ids ?? before.scope_site_ids);
    if (
      before.employee_id === maint.employeeId &&
      maint.scope !== null &&
      body.roles?.some((role) => !maint.roles.has(role))
    )
      throw maintenanceError("FORBIDDEN");
    const change = { ...body, ...(body.roles ? { roles: [...new Set(body.roles)] } : {}) };
    const { data, error: writeError } = await registryWrite(
      admin,
      maint,
      "cmms_staff",
      "updated",
      change,
      params.id,
      before,
    );
    if (writeError) throwDatabaseError(writeError);

    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse({ staff: data });
  },
);
