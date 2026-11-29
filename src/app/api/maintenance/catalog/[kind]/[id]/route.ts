import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse, validateBody } from "@/lib/api-utils";
import { ADMIN_ROLES, requireRoles } from "@/lib/maintenance/actor";
import { CATALOG_KINDS, CATALOGS, type CatalogKind } from "@/lib/maintenance/catalog";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";

// =====================================================
// PATCH /api/maintenance/catalog/[kind]/[id]
// =====================================================
// Rename, re-price, switch off (is_active: false). No delete: past work orders
// keep pointing at the entry. cmms_admin only.

const paramsSchema = z.object({
  kind: z.enum(CATALOG_KINDS as [CatalogKind, ...CatalogKind[]]),
  id: z.string().uuid(),
});

export const PATCH = maintenanceRoute({ paramsSchema }, async ({ admin, maint, params, request }) => {
  requireRoles(maint, ADMIN_ROLES);
  const def = CATALOGS[params.kind];
  const body = validateBody(def.update as z.ZodTypeAny, await request.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (Object.keys(body).length === 0) throw maintenanceError("VALIDATION", "Nothing to change");

  const { data: before, error: readError } = await admin
    .from(def.table)
    .select("*")
    .eq("company_id", maint.companyId)
    .eq("id", params.id)
    .maybeSingle();
  if (readError) throw readError;
  if (!before) throw maintenanceError("NOT_FOUND");

  const { data, error: writeError } = await registryWrite(
    admin,
    maint,
    def.table,
    `${params.kind}:updated`,
    body,
    params.id,
    before,
  );
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ item: data });
});
