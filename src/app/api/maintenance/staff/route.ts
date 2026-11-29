import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { ADMIN_ROLES, MANAGER_ROLES, requireDelegableScope, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";
import { staffFields } from "@/lib/maintenance/schemas";

// =====================================================
// GET / POST /api/maintenance/staff
// =====================================================
// Who does what in maintenance. Managers read the list (to assign work);
// cmms_admin adds people. An employee is added once; their row is then edited
// (PATCH /staff/[id]). Names come from the people table — never copied here.

const createSchema = z
  .object({
    employee_id: z.string().uuid(),
    roles: staffFields.roles,
    scope_site_ids: staffFields.scope_site_ids.optional(),
    trade_ids: staffFields.trade_ids.optional(),
    skills: staffFields.skills.optional(),
    certifications: staffFields.certifications.optional(),
    backup_employee_id: staffFields.backup_employee_id.optional(),
    notes: staffFields.notes.optional(),
  })
  .strict();

export const GET = maintenanceRoute({}, async ({ admin, maint }) => {
  requireRoles(maint, MANAGER_ROLES);
  const { data, error } = await admin
    .from("cmms_staff")
    .select(
      "id, employee_id, roles, scope_site_ids, trade_ids, skills, certifications, backup_employee_id, is_active, notes, created_at, updated_at, employees!cmms_staff_employee_fk(first_name, father_name, grandfather_name, last_name, employee_code, status)",
    )
    .eq("company_id", maint.companyId)
    .order("created_at");
  if (error) throw error;
  return successResponse({ staff: data ?? [] });
});

export const POST = maintenanceRoute({ bodySchema: createSchema }, async ({ admin, maint, body }) => {
  requireRoles(maint, ADMIN_ROLES);
  requireDelegableScope(maint, body.scope_site_ids ?? []);
  const { data: emp, error: empError } = await admin
    .from("employees")
    .select("id, status")
    .eq("company_id", maint.companyId)
    .eq("id", body.employee_id)
    .maybeSingle();
  if (empError) throw empError;
  if (!emp || emp.status === "terminated") throw maintenanceError("VALIDATION", "Not a current employee");

  const row = {
    company_id: maint.companyId,
    employee_id: body.employee_id,
    roles: [...new Set(body.roles)],
    scope_site_ids: body.scope_site_ids ?? [],
    trade_ids: body.trade_ids ?? [],
    skills: body.skills ?? [],
    certifications: body.certifications ?? [],
    backup_employee_id: body.backup_employee_id ?? null,
    notes: body.notes ?? null,
    created_by: maint.userId,
  };
  const { data, error: writeError } = await registryWrite(admin, maint, "cmms_staff", "added", row);
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ staff: data }, 201);
});
