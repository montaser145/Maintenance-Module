import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from "@/lib/auth/internal-login";
import { createTechnicianAccount } from "@/lib/maintenance/accounts";
import { ADMIN_ROLES, requireDelegableScope, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, readIdempotencyKey } from "@/lib/maintenance/rpc";
import { staffFields } from "@/lib/maintenance/schemas";

// =====================================================
// POST /api/maintenance/staff/accounts
// =====================================================
// A new person on the maintenance team WITH a sign-in — the way people are
// added in this product. cmms_admin only. Name + first password, optionally an employee code (else
// the next one is given) and an email, plus their maintenance roles,
// buildings and trades. See lib/maintenance/accounts.
//
// The answer is always the same three things to hand over: the employee code,
// the company's exact name and the password the screen already holds.
//
// Resumable: the screen sends an Idempotency-Key per "new technician" form.
// The same key again never makes a second account — it answers the original
// result (200) or finishes what an interrupted attempt started. 503
// MAINTENANCE_INCOMPLETE means "not finished, send the same request again".
// The audit log records who was added, never the password.

const name = z.string().trim().min(2).max(60);
const bodySchema = z
  .object({
    first_name: name,
    last_name: name,
    employee_code: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9._-]{1,40}$/)
      .nullable()
      .optional(),
    email: z.string().trim().email().max(254).nullable().optional(),
    password: z.string().min(PASSWORD_MIN_LENGTH).max(PASSWORD_MAX_LENGTH),
    roles: staffFields.roles,
    scope_site_ids: staffFields.scope_site_ids.optional(),
    trade_ids: staffFields.trade_ids.optional(),
  })
  .strict();

export const POST = maintenanceRoute({ bodySchema }, async ({ admin, maint, body, request }) => {
  requireRoles(maint, ADMIN_ROLES);
  requireDelegableScope(maint, body.scope_site_ids ?? []);
  // Without a key from the client the operation still runs as one — it just
  // cannot be resumed by a later request.
  const operationId = readIdempotencyKey(request) ?? `srv-${crypto.randomUUID()}`;
  const created = await createTechnicianAccount(admin, maint, body, operationId);
  invalidatePaths([...MAINTENANCE_PATHS, "/dashboard/maintenance/staff"]);
  return successResponse(created, created.resumed ? 200 : 201);
});
