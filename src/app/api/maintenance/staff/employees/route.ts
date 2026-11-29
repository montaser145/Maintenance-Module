import { successResponse } from "@/lib/api-utils";
import { ADMIN_ROLES, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// GET /api/maintenance/staff/employees
// =====================================================
// The company's people, for the "add to the maintenance team" and "backup"
// pickers. cmms_admin only (the person who adds staff). Names and code — no
// contact details. The list is small enough to search in the browser.

const MAX = 3000;

export const GET = maintenanceRoute({}, async ({ admin, maint }) => {
  requireRoles(maint, ADMIN_ROLES);
  const { data, error } = await admin
    .from("employees")
    .select("id, first_name, father_name, last_name, employee_code")
    .eq("company_id", maint.companyId)
    .eq("status", "active")
    .order("first_name")
    .limit(MAX);
  if (error) throw error;
  return successResponse({ employees: data ?? [] });
});
