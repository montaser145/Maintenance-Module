import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { REGISTRY_ROLES, requireRoles, requireSite } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";

// =====================================================
// GET / POST /api/maintenance/qr
// =====================================================
// GET ?location_id= | ?asset_id= | ?site_id=  — codes for printing labels.
// POST { location_id } | { asset_id } — a new code (one live code per target;
// a second is refused — rotate the existing one instead).
// Managers and cmms_admin only. The token is random (32 bytes) and is the only
// thing the printed label carries.

const NOBODY = "00000000-0000-0000-0000-000000000000";
const createSchema = z.union([
  z.object({ location_id: z.string().uuid() }).strict(),
  z.object({ asset_id: z.string().uuid() }).strict(),
]);

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  requireRoles(maint, REGISTRY_ROLES);
  const sp = new URL(request.url).searchParams;
  let q = admin
    .from("cmms_qr_codes")
    .select("id, qr_token, location_id, asset_id, site_id, is_active, created_at, deactivated_at, rotated_from_id", {
      count: "exact",
    })
    .eq("company_id", maint.companyId)
    .order("created_at", { ascending: false })
    .order("id");
  if (maint.scope) q = q.in("site_id", maint.scope.length ? [...maint.scope] : [NOBODY]);
  const locationId = sp.get("location_id");
  const assetId = sp.get("asset_id");
  const siteId = sp.get("site_id");
  if (locationId) q = q.eq("location_id", locationId);
  if (assetId) q = q.eq("asset_id", assetId);
  if (siteId) q = q.eq("site_id", siteId);
  if (sp.get("all") !== "1") q = q.eq("is_active", true);
  const page = Number(new URL(request.url).searchParams.get("page") ?? 1);
  if (!Number.isSafeInteger(page) || page < 1) throw maintenanceError("VALIDATION", "Invalid page");
  const size = 500;
  const { data, error, count } = await q.range((page - 1) * size, page * size - 1);
  if (error) throw error;
  return successResponse({ qr_codes: data ?? [], total: count ?? 0 });
});

export const POST = maintenanceRoute({ bodySchema: createSchema }, async ({ admin, maint, body }) => {
  requireRoles(maint, REGISTRY_ROLES);
  const target =
    "location_id" in body
      ? await admin
          .from("cmms_locations")
          .select("site_id, is_active")
          .eq("company_id", maint.companyId)
          .eq("id", body.location_id)
          .maybeSingle()
      : await admin
          .from("cmms_assets")
          .select("site_id, operational_status")
          .eq("company_id", maint.companyId)
          .eq("id", body.asset_id)
          .maybeSingle();
  if (target.error) throw target.error;
  if (!target.data) throw maintenanceError("NOT_FOUND");
  requireSite(maint, target.data.site_id);

  const { data, error: writeError } = await registryWrite(admin, maint, "cmms_qr_codes", "created", {
    ...body,
    created_by: maint.userId,
  });
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ qr_code: data }, 201);
});
