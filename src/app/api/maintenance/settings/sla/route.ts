import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { ADMIN_ROLES, hasAnyRole, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// GET / PUT /api/maintenance/settings/sla
// =====================================================
// The SLA rules and the working calendar.
//   policies  one rule per priority: how long to respond, how long to restore,
//             and whether the time counts round the clock ("24x7") or only in
//             working hours ("business_hours"). A priority the company never
//             saved shows its default (is_default).
//   hours     the working week, one window per weekday (0 = Sunday), in the
//             company's time zone. Empty = no calendar: every rule runs 24/7.
//   closures  whole days with no working time.
// Anyone with a maintenance role reads them; cmms_admin changes them. PUT
// takes any of the three parts — a part left out is not touched; `hours` and
// `closures` each replace their whole list. Work orders already running keep
// the rule they started with. The database validates and audits the change.

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const putSchema = z
  .object({
    policies: z
      .array(
        z
          .object({
            priority: z.enum(["P1", "P2", "P3", "P4"]),
            response_minutes: z.number().int().min(1).max(525600),
            restoration_minutes: z.number().int().min(1).max(525600),
            calendar: z.enum(["24x7", "business_hours"]),
          })
          .strict()
          .refine((p) => p.response_minutes <= p.restoration_minutes, {
            message: "The response target cannot be longer than the restoration target",
          }),
      )
      .min(1)
      .max(4)
      .optional(),
    hours: z
      .array(
        z
          .object({
            weekday: z.number().int().min(0).max(6),
            opens: hhmm,
            closes: z.union([hhmm, z.literal("24:00")]),
          })
          .strict()
          .refine((h) => h.opens < h.closes, { message: "A working day must open before it closes" }),
      )
      .max(7)
      .optional(),
    closures: z
      .array(
        z
          .object({
            closed_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            note: z.string().trim().max(200).nullable().optional(),
          })
          .strict(),
      )
      .max(366)
      .optional(),
  })
  .strict()
  .refine((b) => b.policies || b.hours || b.closures, { message: "Nothing to save" });

export const GET = maintenanceRoute({}, async ({ admin, maint }) => {
  if (maint.roles.size === 0) throw maintenanceError("FORBIDDEN");
  const { data, error } = await admin.rpc("cmms_sla_config", { p_company_id: maint.companyId });
  if (error) throwDatabaseError(error);
  return successResponse({ ...(data as Record<string, unknown>), can_edit: hasAnyRole(maint, ADMIN_ROLES) });
});

export const PUT = maintenanceRoute({ bodySchema: putSchema }, async ({ admin, maint, body, request }) => {
  requireRoles(maint, ADMIN_ROLES);
  const saved = await maintenanceRpc(
    admin,
    "cmms_rpc_save_sla_config",
    { p_policies: body.policies ?? null, p_hours: body.hours ?? null, p_closures: body.closures ?? null },
    maint,
    readIdempotencyKey(request),
  );
  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ ...saved, can_edit: true });
});
