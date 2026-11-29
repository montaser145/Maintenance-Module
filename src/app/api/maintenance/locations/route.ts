import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { REGISTRY_ROLES, requireRoles, requireSite } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";

// =====================================================
// GET / POST /api/maintenance/locations
// =====================================================
// The site map: building → floor → zone → space. Anyone with a maintenance
// role reads the buildings they cover (a requester picks a location); managers
// and cmms_admin add to it. A new building widens nobody's scope: a manager
// limited to some buildings cannot add one (only someone covering all can).

const createSchema = z
  .object({
    level: z.enum(["building", "floor", "zone", "space"]),
    parent_id: z.string().uuid().nullable(),
    name: z.string().trim().min(1).max(150),
    code: z.string().trim().min(1).max(40).nullable().optional(),
    description: z.string().max(1000).nullable().optional(),
  })
  .strict();

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  if (maint.roles.size === 0) throw maintenanceError("FORBIDDEN");
  const all = new URL(request.url).searchParams.get("all") === "1";
  let q = admin
    .from("cmms_locations")
    .select("id, parent_id, site_id, level, code, name, description, is_active", { count: "exact" })
    .eq("company_id", maint.companyId)
    .order("name")
    .order("id");
  if (!all) q = q.eq("is_active", true);
  if (maint.scope)
    q = q.in("site_id", maint.scope.length ? [...maint.scope] : ["00000000-0000-0000-0000-000000000000"]);
  const page = Number(new URL(request.url).searchParams.get("page") ?? 1);
  if (!Number.isSafeInteger(page) || page < 1) throw maintenanceError("VALIDATION", "Invalid page");
  const size = 1000;
  const { data, error, count } = await q.range((page - 1) * size, page * size - 1);
  if (error) throw error;
  return successResponse({ locations: data ?? [], total: count ?? 0 });
});

export const POST = maintenanceRoute({ bodySchema: createSchema }, async ({ admin, maint, body }) => {
  requireRoles(maint, REGISTRY_ROLES);
  if (body.level === "building") {
    if (body.parent_id) throw maintenanceError("VALIDATION", "A building has no parent");
    if (maint.scope !== null) throw maintenanceError("FORBIDDEN");
  } else {
    if (!body.parent_id) throw maintenanceError("VALIDATION", "Pick where this location sits");
    const { data: parent, error } = await admin
      .from("cmms_locations")
      .select("site_id")
      .eq("company_id", maint.companyId)
      .eq("id", body.parent_id)
      .maybeSingle();
    if (error) throw error;
    if (!parent) throw maintenanceError("NOT_FOUND");
    requireSite(maint, parent.site_id);
  }

  const { data, error: writeError } = await registryWrite(admin, maint, "cmms_locations", "created", {
    ...body,
    created_by: maint.userId,
  });
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ location: data }, 201);
});
