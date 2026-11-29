import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { REGISTRY_ROLES, requireRoles, requireSite } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";
import { assetFields } from "@/lib/maintenance/schemas";

// =====================================================
// GET / POST /api/maintenance/assets
// =====================================================
// The asset register of the caller's buildings, with filters:
//   location_id (that location and everything under it), category_id,
//   status (operational | degraded | down | retired | all — retired assets are
//   left out unless asked for), criticality,
//   warranty (active | expired), q (tag, name, serial), page (50 a page).
// Managers and cmms_admin add assets.

const PAGE = 50;
const NOBODY = "00000000-0000-0000-0000-000000000000";

const createSchema = z
  .object({
    asset_tag: z.string().trim().min(1).max(60),
    name: z.string().trim().min(1).max(200),
    location_id: z.string().uuid(),
    ...assetFields,
  })
  .strict();

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  if (maint.roles.size === 0) throw maintenanceError("FORBIDDEN");
  const sp = new URL(request.url).searchParams;
  const page = Math.max(1, Number(sp.get("page")) || 1);

  const locationId = sp.get("location_id");
  const source = locationId
    ? admin.rpc("cmms_assets_under", { c: maint.companyId, root: locationId }, { count: "exact" })
    : admin.from("cmms_assets");
  let q = source
    .select(
      "id, asset_tag, name, category_id, location_id, site_id, manufacturer, model, serial_no, warranty_ends_on, criticality, operational_status, created_at",
      { count: "exact" },
    )
    .eq("company_id", maint.companyId)
    .order("asset_tag")
    .range((page - 1) * PAGE, page * PAGE - 1);
  if (maint.scope) q = q.in("site_id", maint.scope.length ? [...maint.scope] : [NOBODY]);

  const categoryId = sp.get("category_id");
  if (categoryId) q = q.eq("category_id", categoryId);
  const status = sp.get("status");
  // Retired assets stay out of the register unless asked for: by their own
  // status, or with status=all (every state, retired included).
  if (status && ["operational", "degraded", "down", "retired"].includes(status)) q = q.eq("operational_status", status);
  else if (status !== "all") q = q.neq("operational_status", "retired");
  const criticality = sp.get("criticality");
  if (criticality && ["low", "medium", "high", "critical"].includes(criticality)) q = q.eq("criticality", criticality);
  const today = new Date().toISOString().slice(0, 10);
  if (sp.get("warranty") === "active") q = q.gte("warranty_ends_on", today);
  if (sp.get("warranty") === "expired") q = q.lt("warranty_ends_on", today);
  const text = sp.get("q")?.trim();
  if (text) {
    const safe = text.replace(/[%,()]/g, " ").slice(0, 60);
    q = q.or(`asset_tag.ilike.%${safe}%,name.ilike.%${safe}%,serial_no.ilike.%${safe}%`);
  }

  const { data, error, count } = await q;
  if (error) throw error;
  return successResponse({ assets: data ?? [], total: count ?? 0, page, page_size: PAGE });
});

export const POST = maintenanceRoute({ bodySchema: createSchema }, async ({ admin, maint, body }) => {
  requireRoles(maint, REGISTRY_ROLES);
  const { data: loc, error: locError } = await admin
    .from("cmms_locations")
    .select("site_id, is_active")
    .eq("company_id", maint.companyId)
    .eq("id", body.location_id)
    .maybeSingle();
  if (locError) throw locError;
  if (!loc) throw maintenanceError("NOT_FOUND");
  requireSite(maint, loc.site_id);
  if (!loc.is_active) throw maintenanceError("VALIDATION", "This location is switched off");

  const { data, error: writeError } = await registryWrite(admin, maint, "cmms_assets", "created", {
    ...body,
    created_by: maint.userId,
  });
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ asset: data }, 201);
});
