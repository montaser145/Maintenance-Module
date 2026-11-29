import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { loadWorkOrderFor } from "@/lib/maintenance/access";
import { throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/work-orders/[id]/comments
// =====================================================
// The conversation on a work order between the people on it: managers of the
// building and the technicians assigned. Comments are never edited.

const paramsSchema = z.object({ id: z.string().uuid() });
const bodySchema = z.object({ body: z.string().trim().min(1).max(4000) }).strict();

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body }) => {
  await loadWorkOrderFor(admin, maint, params.id);
  const { data, error } = await admin
    .from("cmms_comments")
    .insert({
      company_id: maint.companyId,
      work_order_id: params.id,
      author_user_id: maint.userId,
      author_employee_id: maint.employeeId,
      body: body.body,
    })
    .select("id, body, author_user_id, author_employee_id, created_at")
    .single();
  if (error) throwDatabaseError(error);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ comment: data }, 201);
});
