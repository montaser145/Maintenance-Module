import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { hasAcceptedAssignment, loadWorkOrderFor } from "@/lib/maintenance/access";
import {
  APPROVER_ROLES,
  DISPATCH_ROLES,
  hasAnyRole,
  type MaintenanceRole,
  QUALITY_ROLES,
} from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/work-orders/[id]/transition
// =====================================================
// { action, expected_version, reason?, options? } — see cmms_rpc_transition_wo.
// Who may:
//   approve, emergency_start, cancel, reopen   maintenance manager / cmms_admin
//                                              (a dispatcher cannot commit or
//                                              undo work on their own)
//   set_priority                               dispatch roles
//   put_on_hold, resume                        dispatch roles, or the LEAD
//                                              technician with an accepted job
//   complete_work                              maintenance manager / cmms_admin,
//                                              or that lead technician
//   verify_approve, verify_reject              quality roles
// Errors: 409 STALE (someone changed it — reload), 409 invalid state,
// 422 missing reason / unfinished checklist. Optional Idempotency-Key header.

const paramsSchema = z.object({ id: z.string().uuid() });
const ACTIONS = [
  "approve",
  "emergency_start",
  "put_on_hold",
  "resume",
  "complete_work",
  "verify_approve",
  "verify_reject",
  "reopen",
  "cancel",
  "set_priority",
] as const;
type Action = (typeof ACTIONS)[number];

const bodySchema = z
  .object({
    action: z.enum(ACTIONS),
    expected_version: z.number().int().positive(),
    reason: z.string().trim().max(1000).nullable().optional(),
    options: z
      .object({
        hold_reason_id: z.string().uuid().optional(),
        note: z.string().trim().max(1000).optional(),
        restore_asset: z.boolean().optional(),
        completion_note: z.string().trim().max(2000).optional(),
        is_temporary_fix: z.boolean().optional(),
        priority: z.enum(["P1", "P2", "P3", "P4"]).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const WHO: Record<Action, { roles: readonly MaintenanceRole[]; leadTechnician: boolean }> = {
  approve: { roles: APPROVER_ROLES, leadTechnician: false },
  emergency_start: { roles: APPROVER_ROLES, leadTechnician: false },
  cancel: { roles: APPROVER_ROLES, leadTechnician: false },
  reopen: { roles: APPROVER_ROLES, leadTechnician: false },
  set_priority: { roles: DISPATCH_ROLES, leadTechnician: false },
  put_on_hold: { roles: DISPATCH_ROLES, leadTechnician: true },
  resume: { roles: DISPATCH_ROLES, leadTechnician: true },
  complete_work: { roles: APPROVER_ROLES, leadTechnician: true },
  verify_approve: { roles: QUALITY_ROLES, leadTechnician: false },
  verify_reject: { roles: QUALITY_ROLES, leadTechnician: false },
};

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body, request }) => {
  const { viewer } = await loadWorkOrderFor(admin, maint, params.id);
  const rule = WHO[body.action];
  const allowed =
    (viewer === "manager" && hasAnyRole(maint, rule.roles)) ||
    (rule.leadTechnician && (await hasAcceptedAssignment(admin, maint, params.id, { leadOnly: true })));
  if (!allowed) throw maintenanceError("FORBIDDEN");

  const result = await maintenanceRpc(
    admin,
    "cmms_rpc_transition_wo",
    {
      p_work_order_id: params.id,
      p_action: body.action,
      p_expected_version: body.expected_version,
      p_reason: body.reason ?? null,
      p_options: body.options ?? {},
    },
    maint,
    readIdempotencyKey(request),
  );

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse(result);
});
