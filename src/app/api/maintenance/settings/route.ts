import type { SupabaseClient } from "@supabase/supabase-js";
import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { ADMIN_ROLES, hasAnyRole, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { turnstileState } from "@/lib/maintenance/public-gateway";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";

// =====================================================
// GET / PUT /api/maintenance/settings
// =====================================================
// The company's maintenance settings. Anyone with a maintenance role reads
// them; only cmms_admin (the company admin has it) changes them. Labour is
// priced at an operational hourly rate — a default, or one per trade — in the
// maintenance currency, which is the company's own unless one is set here.
//
// For the people who can change the settings, the answer also carries an
// operator check (`checks`), so a misconfiguration is seen here and not
// discovered by a visitor:
//   • turnstile — the human check on public reports needs BOTH its keys; with
//     only one it is off, and this says which key is missing (never a key).

const DEFAULTS = {
  default_hourly_rate: null,
  public_reporting_enabled: true,
  require_wo_approval: false,
  require_quality_verification: true,
  similar_window_hours: 24,
  // Dispatch (1B): a full load, how long "undo" stays possible (the
  // technician's notice waits that long), the reminder cooldown, and the share
  // of an SLA target after which a clock turns to "warning".
  max_live_jobs: 5,
  assignment_undo_seconds: 10,
  assignment_reminder_cooldown_minutes: 15,
  sla_warning_percent: 75,
} as const;

const putSchema = z
  .object({
    default_hourly_rate: z.number().min(0).max(100000).nullable().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .nullable()
      .optional(),
    public_reporting_enabled: z.boolean().optional(),
    require_wo_approval: z.boolean().optional(),
    require_quality_verification: z.boolean().optional(),
    similar_window_hours: z.number().int().min(1).max(168).optional(),
    max_live_jobs: z.number().int().min(1).max(50).optional(),
    assignment_undo_seconds: z.number().int().min(0).max(60).optional(),
    assignment_reminder_cooldown_minutes: z.number().int().min(1).max(240).optional(),
    sla_warning_percent: z.number().int().min(50).max(95).optional(),
  })
  .strict();

/** The company's own currency: what costs are counted in unless the settings name another. */
async function companyCurrency(admin: SupabaseClient, companyId: string): Promise<string> {
  const { data, error } = await admin.from("companies").select("currency").eq("id", companyId).maybeSingle();
  if (error) throw error;
  const currency = (data as { currency?: string | null } | null)?.currency;
  if (!currency) throw maintenanceError("UNAVAILABLE", "The company's currency could not be read; try again");
  return currency;
}

export const GET = maintenanceRoute({}, async ({ admin, maint }) => {
  if (maint.roles.size === 0) throw maintenanceError("FORBIDDEN");
  const canEdit = hasAnyRole(maint, ADMIN_ROLES);
  const [{ data, error }, currency] = await Promise.all([
    admin.from("cmms_settings").select("*").eq("company_id", maint.companyId).maybeSingle(),
    companyCurrency(admin, maint.companyId),
  ]);
  if (error) throw error;
  const settings = data ?? { ...DEFAULTS, currency: null };
  return successResponse({
    settings: { ...settings, currency: settings.currency ?? currency },
    company_currency: currency,
    can_edit: canEdit,
    // Operator checks: only for those who can act on them.
    ...(canEdit ? { checks: { turnstile: turnstileState() } } : {}),
  });
});

export const PUT = maintenanceRoute({ bodySchema: putSchema }, async ({ admin, maint, body }) => {
  requireRoles(maint, ADMIN_ROLES);
  const [{ data: before, error }, currency] = await Promise.all([
    admin.from("cmms_settings").select("*").eq("company_id", maint.companyId).maybeSingle(),
    companyCurrency(admin, maint.companyId),
  ]);
  if (error) throw error;

  const next = { ...DEFAULTS, ...(before ?? {}), ...body };
  next.currency = next.currency ?? currency;

  const row = {
    company_id: maint.companyId,
    labor_rate_mode: "operational",
    default_hourly_rate: next.default_hourly_rate,
    currency: next.currency,
    public_reporting_enabled: next.public_reporting_enabled,
    require_wo_approval: next.require_wo_approval,
    require_quality_verification: next.require_quality_verification,
    similar_window_hours: next.similar_window_hours,
    max_live_jobs: next.max_live_jobs,
    assignment_undo_seconds: next.assignment_undo_seconds,
    assignment_reminder_cooldown_minutes: next.assignment_reminder_cooldown_minutes,
    sla_warning_percent: next.sla_warning_percent,
    updated_by: maint.userId,
  };
  const { data, error: writeError } = await registryWrite(admin, maint, "cmms_settings", "updated", row, null, before);
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ settings: data });
});
