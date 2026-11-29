import { successResponse } from "@/lib/api-utils";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// GET /api/maintenance/me
// =====================================================
// Who the caller is in maintenance: roles and the buildings they cover — plus
// the company's display name (printed on QR labels). The screens shape
// themselves from this; every route still checks for itself. 403 when the
// company's access is switched off.
//
// `can_see_salary_labor` and `hr_enabled` are part of the answer the screens
// were written against. Both are always false here: there is no payroll and
// no HR.

export const GET = maintenanceRoute({}, async ({ admin, maint }) => {
  const { data: company, error } = await admin.from("companies").select("name").eq("id", maint.companyId).maybeSingle();
  if (error) throw error;
  return successResponse({
    employee_id: maint.employeeId,
    roles: [...maint.roles].sort(),
    scope: maint.scope,
    is_company_admin: maint.isCompanyAdmin,
    can_see_salary_labor: maint.canPayroll,
    company_name: company?.name ?? null,
    hr_enabled: maint.modules.hr,
  });
});
