import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { hasAnyRole, isCurrentEmployee, MANAGER_ROLES } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, readIdempotencyKey, registryWrite } from "@/lib/maintenance/rpc";
import { REQUEST_NAMES } from "@/lib/maintenance/selects";

// =====================================================
// GET / POST /api/maintenance/requests
// =====================================================
// GET: managers see the requests of their buildings (filters: status,
//   severity, site_id, page); anyone else sees the requests they sent themselves.
// POST: any current employee may report a fault from inside the company
//   (no maintenance role needed). The location comes from the asset when one
//   is given. A similar open request nearby is flagged, never merged.

const PAGE = 50;

const NOBODY = "00000000-0000-0000-0000-000000000000";

const createSchema = z
  .object({
    location_id: z.string().uuid().optional(),
    asset_id: z.string().uuid().optional(),
    trade_id: z.string().uuid().nullable().optional(),
    description: z.string().trim().max(2000).nullable().optional(),
    perceived_severity: z.enum(["low", "medium", "high", "safety"]),
  })
  .strict()
  .refine((b) => b.location_id || b.asset_id, { message: "Pick a location or an asset" });

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  const sp = new URL(request.url).searchParams;
  const page = Math.max(1, Number(sp.get("page")) || 1);
  let q = admin
    .from("cmms_requests")
    .select(
      `id, request_no, source, location_id, asset_id, site_id, trade_id, description, perceived_severity, status, possible_duplicate_of, reporter_employee_id, reporter_name, created_at, updated_at, version, ${REQUEST_NAMES}`,
      { count: "exact" },
    )
    .eq("company_id", maint.companyId)
    .order("created_at", { ascending: false })
    .range((page - 1) * PAGE, page * PAGE - 1);

  if (hasAnyRole(maint, MANAGER_ROLES) && sp.get("mine") !== "1") {
    if (maint.scope) q = q.in("site_id", maint.scope.length ? [...maint.scope] : [NOBODY]);
    const siteId = sp.get("site_id");
    if (siteId) q = q.eq("site_id", siteId);
  } else {
    if (!maint.employeeId) throw maintenanceError("FORBIDDEN");
    q = q.eq("reporter_employee_id", maint.employeeId);
  }
  const status = sp.get("status");
  if (status) q = q.in("status", status.split(",").slice(0, 5));
  const severity = sp.get("severity");
  if (severity) q = q.in("perceived_severity", severity.split(",").slice(0, 4));

  const { data, error, count } = await q;
  if (error) throw error;
  return successResponse({ requests: data ?? [], total: count ?? 0, page, page_size: PAGE });
});

export const POST = maintenanceRoute({ bodySchema: createSchema }, async ({ admin, maint, body, request }) => {
  if (!(await isCurrentEmployee(admin, maint))) throw maintenanceError("FORBIDDEN");

  let locationId = body.location_id ?? null;
  if (body.asset_id) {
    const { data: asset, error } = await admin
      .from("cmms_assets")
      .select("location_id, operational_status")
      .eq("company_id", maint.companyId)
      .eq("id", body.asset_id)
      .maybeSingle();
    if (error) throw error;
    if (!asset || asset.operational_status === "retired") throw maintenanceError("NOT_FOUND");
    locationId = locationId ?? asset.location_id;
  }
  const { data: loc, error: locError } = await admin
    .from("cmms_locations")
    .select("id, is_active")
    .eq("company_id", maint.companyId)
    .eq("id", locationId as string)
    .maybeSingle();
  if (locError) throw locError;
  if (!loc?.is_active) throw maintenanceError("NOT_FOUND");

  // A similar open request at the same place in the last day: flagged for triage.
  const since = new Date(Date.now() - 24 * 3600_000).toISOString();
  let similar = admin
    .from("cmms_requests")
    .select("id")
    .eq("company_id", maint.companyId)
    .eq("location_id", locationId as string)
    .in("status", ["new", "under_review", "in_progress"])
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(1);
  if (body.trade_id) similar = similar.eq("trade_id", body.trade_id);
  const { data: dup, error } = await similar;
  if (error) throw error;

  const row = {
    company_id: maint.companyId,
    source: "staff",
    location_id: locationId as string,
    asset_id: body.asset_id ?? null,
    trade_id: body.trade_id ?? null,
    description: body.description ?? null,
    perceived_severity: body.perceived_severity,
    reporter_employee_id: maint.employeeId,
    possible_duplicate_of: dup?.[0]?.id ?? null,
    created_by: maint.userId,
  };
  const key = readIdempotencyKey(request);
  const { data, error: writeError } = key
    ? await admin.rpc("cmms_create_once", {
        c: maint.companyId,
        actor: maint.userId,
        emp: maint.employeeId,
        k: key,
        kind: "request",
        fields: row,
        intent: body,
      })
    : await registryWrite(admin, maint, "cmms_requests", "created", row);
  if (writeError) throwDatabaseError(writeError);

  invalidatePaths(MAINTENANCE_PATHS);
  const { id, request_no, status, version, possible_duplicate_of, created_at } = data;
  return successResponse({ request: { id, request_no, status, version, possible_duplicate_of, created_at } }, 201);
});
