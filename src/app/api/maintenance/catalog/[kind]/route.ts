import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse, validateBody } from "@/lib/api-utils";
import { ADMIN_ROLES, requireRoles } from "@/lib/maintenance/actor";
import {
  CATALOG_KINDS,
  CATALOGS,
  type CatalogKind,
  ensureBuiltInHoldReasons,
  newHoldReasonCode,
} from "@/lib/maintenance/catalog";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, registryWrite } from "@/lib/maintenance/rpc";

// =====================================================
// GET / POST /api/maintenance/catalog/[kind]
// =====================================================
// kind: trades | categories | hold-reasons | checklist-templates.
// Read by anyone with a maintenance role (pickers need them); changed by
// cmms_admin only. ?all=1 includes switched-off entries.
// Reading the hold reasons adds any built-in reason the company does not
// have yet, one by one, without touching the ones it has (lib/maintenance/catalog).

const paramsSchema = z.object({ kind: z.enum(CATALOG_KINDS as [CatalogKind, ...CatalogKind[]]) });

export const GET = maintenanceRoute({ paramsSchema }, async ({ admin, maint, params, request }) => {
  if (maint.roles.size === 0) throw maintenanceError("FORBIDDEN");
  const def = CATALOGS[params.kind];
  const all = new URL(request.url).searchParams.get("all") === "1";

  // Each built-in reason the company lacks is added on its own (by its
  // code); the ones it has — renamed, re-flagged or switched off — are left be.
  if (params.kind === "hold-reasons") await ensureBuiltInHoldReasons(admin, maint.companyId);

  let q = admin.from(def.table).select("*").eq("company_id", maint.companyId).order(def.order);
  if (!all) q = q.eq("is_active", true);
  const { data, error } = await q;
  if (error) throw error;
  return successResponse({ items: data ?? [] });
});

export const POST = maintenanceRoute({ paramsSchema }, async ({ admin, maint, params, request }) => {
  requireRoles(maint, ADMIN_ROLES);
  const def = CATALOGS[params.kind];
  const body = validateBody(def.create as z.ZodTypeAny, await request.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  // A hold reason's code is made here when the screen sends only a name.
  const insert = () =>
    registryWrite(admin, maint, def.table, `${params.kind}:created`, {
      ...body,
      ...(params.kind === "hold-reasons" && !body.code ? { code: newHoldReasonCode() } : {}),
    });
  let { data, error } = await insert();
  // A made-up code that happens to exist already: try once more with a new one.
  if (error?.code === "23505" && params.kind === "hold-reasons" && !body.code) ({ data, error } = await insert());
  if (error) throwDatabaseError(error);
  const row = data as { id: string };
  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ item: row }, 201);
});
