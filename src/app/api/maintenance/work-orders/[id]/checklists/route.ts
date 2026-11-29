import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { hasAcceptedAssignment, loadWorkOrderFor } from "@/lib/maintenance/access";
import { DISPATCH_ROLES, hasAnyRole } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS } from "@/lib/maintenance/rpc";

// =====================================================
// POST / PATCH /api/maintenance/work-orders/[id]/checklists
// =====================================================
// POST  { template_id }   add a checklist template to the current cycle
//                         (dispatch roles). The template's items are copied,
//                         so editing the template later changes nothing here.
// PATCH { checklist_id, item_id, done, note? }   tick an item — the technician
//                         working the job, or dispatch roles. Only on the
//                         current cycle of an open work order. A tick made on
//                         a stale copy is refused (409 STALE) instead of
//                         silently overwriting someone else's.

const paramsSchema = z.object({ id: z.string().uuid() });
const expected_version = z.number().int().positive();
const postSchema = z.object({ expected_version, template_id: z.string().uuid() }).strict();
const patchSchema = z
  .object({
    checklist_id: z.string().uuid(),
    item_id: z.string().min(1).max(40),
    expected_version,
    done: z.boolean().optional(),
    note: z.string().trim().max(500).nullable().optional(),
  })
  .strict()
  .refine((b) => b.done !== undefined || "note" in b);

const CLOSED = ["closed", "cancelled", "pending_verification"];

export const POST = maintenanceRoute(
  { paramsSchema, bodySchema: postSchema },
  async ({ admin, maint, params, body }) => {
    const { wo, viewer } = await loadWorkOrderFor(admin, maint, params.id);
    if (viewer !== "manager" || !hasAnyRole(maint, DISPATCH_ROLES)) throw maintenanceError("FORBIDDEN");
    if (CLOSED.includes(wo.status)) throw maintenanceError("INVALID_STATE", `The work order is ${wo.status}`);
    const { data, error } = await admin.rpc("cmms_change_checklist", {
      c: maint.companyId,
      w: params.id,
      actor: maint.userId,
      emp: maint.employeeId,
      input: body,
    });
    if (error) throwDatabaseError(error);
    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse({ checklist: data }, 201);
  },
);

export const PATCH = maintenanceRoute(
  { paramsSchema, bodySchema: patchSchema },
  async ({ admin, maint, params, body }) => {
    const { wo, viewer } = await loadWorkOrderFor(admin, maint, params.id);
    const may =
      (viewer === "manager" && hasAnyRole(maint, DISPATCH_ROLES)) ||
      (await hasAcceptedAssignment(admin, maint, params.id));
    if (!may) throw maintenanceError("FORBIDDEN");
    if (CLOSED.includes(wo.status)) throw maintenanceError("INVALID_STATE", `The work order is ${wo.status}`);

    const { data, error } = await admin.rpc("cmms_change_checklist", {
      c: maint.companyId,
      w: params.id,
      actor: maint.userId,
      emp: maint.employeeId,
      input: body,
    });
    if (error) throwDatabaseError(error);
    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse({ checklist: data });
  },
);
