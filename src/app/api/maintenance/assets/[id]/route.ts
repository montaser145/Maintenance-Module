import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { hasAnyRole, REGISTRY_ROLES, requireRoles, requireSite } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";
import { assetFields, reasonField } from "@/lib/maintenance/schemas";

// =====================================================
// GET / PATCH /api/maintenance/assets/[id]
// =====================================================
// GET: the asset card — where it is (path), its QR codes, where it has been,
// its downtime, its recent work orders. The running cost total is for
// managers only.
// PATCH: edit details; move it (location_id + reason — the move is kept in the
// history); retire it (retire: true + reason). Its working state
// (operational / degraded / down) changes only through /downtime.

const paramsSchema = z.object({ id: z.string().uuid() });
const patchSchema = z
  .object({
    asset_tag: z.string().trim().min(1).max(60).optional(),
    name: z.string().trim().min(1).max(200).optional(),
    ...assetFields,
    location_id: z.string().uuid().optional(),
    retire: z.literal(true).optional(),
    reason: reasonField.optional(),
  })
  .strict();

export const GET = maintenanceRoute({ paramsSchema }, async ({ admin, db, maint, params }) => {
  if (maint.roles.size === 0) throw maintenanceError("FORBIDDEN");
  const { data: asset, error } = await admin
    .from("cmms_assets")
    .select("*")
    .eq("company_id", maint.companyId)
    .eq("id", params.id)
    .maybeSingle();
  if (error) throw error;
  if (!asset) throw maintenanceError("NOT_FOUND");
  requireSite(maint, asset.site_id);

  const [qrRes, historyRes, downtimeRes, woRes] = await Promise.all([
    admin
      .from("cmms_qr_codes")
      .select("id, qr_token, is_active, created_at, deactivated_at, rotated_from_id")
      .eq("company_id", maint.companyId)
      .eq("asset_id", params.id)
      .order("created_at", { ascending: false }),
    db
      .from("cmms_asset_location_history")
      .select("id, from_location_id, to_location_id, moved_at, moved_by, reason")
      .eq("company_id", maint.companyId)
      .eq("asset_id", params.id)
      .order("moved_at", { ascending: false })
      .limit(50),
    db
      .from("cmms_asset_downtime_logs")
      .select("id, kind, source, started_at, ended_at, reason, work_order_id")
      .eq("company_id", maint.companyId)
      .eq("asset_id", params.id)
      .order("started_at", { ascending: false })
      .limit(50),
    db
      .from("cmms_work_orders")
      .select("id, wo_no, title, priority, status, created_at, closed_at")
      .eq("company_id", maint.companyId)
      .eq("asset_id", params.id)
      .order("created_at", { ascending: false })
      .limit(50),
  ]);
  for (const r of [qrRes, historyRes, downtimeRes, woRes]) if (r.error) throw r.error;

  const managerView = hasAnyRole(maint, REGISTRY_ROLES);
  return successResponse({
    asset: managerView ? asset : { ...asset, cumulative_cost: undefined },
    qr_codes: managerView ? (qrRes.data ?? []) : [],
    location_history: historyRes.data ?? [],
    downtime: downtimeRes.data ?? [],
    work_orders: woRes.data ?? [],
  });
});

export const PATCH = maintenanceRoute(
  { paramsSchema, bodySchema: patchSchema },
  async ({ admin, maint, params, body }) => {
    requireRoles(maint, REGISTRY_ROLES);
    const { reason, retire, ...fields } = body;
    if (Object.keys(fields).length === 0 && !retire) throw maintenanceError("VALIDATION", "Nothing to change");

    const { data: before, error: readError } = await admin
      .from("cmms_assets")
      .select("*")
      .eq("company_id", maint.companyId)
      .eq("id", params.id)
      .maybeSingle();
    if (readError) throw readError;
    if (!before) throw maintenanceError("NOT_FOUND");
    requireSite(maint, before.site_id);
    if (before.operational_status === "retired") throw maintenanceError("INVALID_STATE", "The asset is retired");

    const moving = fields.location_id && fields.location_id !== before.location_id;
    if (moving) {
      if (!reason) throw maintenanceError("VALIDATION", "Moving an asset needs a reason");
      const { data: dest, error } = await admin
        .from("cmms_locations")
        .select("site_id, is_active")
        .eq("company_id", maint.companyId)
        .eq("id", fields.location_id as string)
        .maybeSingle();
      if (error) throw error;
      if (!dest) throw maintenanceError("NOT_FOUND");
      requireSite(maint, dest.site_id);
      if (!dest.is_active) throw maintenanceError("VALIDATION", "That location is switched off");
    }
    if (retire && !reason) throw maintenanceError("VALIDATION", "Retiring an asset needs a reason");

    const change: Record<string, unknown> = { ...fields };
    if (retire) {
      change.operational_status = "retired";
      change.retired_at = new Date().toISOString();
    }
    const { data, error: writeError } = await registryWrite(
      admin,
      maint,
      "cmms_assets",
      retire ? "retired" : moving ? "moved" : "updated",
      change,
      params.id,
      before,
      reason ?? null,
    );
    if (writeError) throwDatabaseError(writeError);

    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse({ asset: data });
  },
);
