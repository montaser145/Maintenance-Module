import { successResponse } from "@/lib/api-utils";
import { requireSite } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { isTokenShape } from "@/lib/maintenance/public-gateway";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// GET /api/maintenance/field/lookup?token=… | ?tag=…   — the field scanner
// =====================================================
// What a scanned label (its token) or a typed asset tag points to, for a
// signed-in maintenance person: the asset or place, its state, and the open
// work orders on it — the caller's own marked. A label of another company,
// a retired label, or a place outside the caller's buildings all answer the
// same "not found", so nothing is learnt about them. Reads only.

const OPEN = ["pending_approval", "open", "in_progress", "on_hold", "pending_verification"];

export const GET = maintenanceRoute({}, async ({ admin, db, maint, request }) => {
  if (maint.roles.size === 0) throw maintenanceError("FORBIDDEN");
  const c = maint.companyId;
  const sp = new URL(request.url).searchParams;
  const token = sp.get("token")?.trim() ?? "";
  const tag = sp.get("tag")?.trim() ?? "";

  let assetId: string | null = null;
  let locationId: string | null = null;
  let siteId: string | null = null;

  if (token) {
    if (!isTokenShape(token)) throw maintenanceError("NOT_FOUND");
    const { data, error } = await admin
      .from("cmms_qr_codes")
      .select("asset_id, location_id, site_id, is_active")
      .eq("company_id", c)
      .eq("qr_token", token)
      .maybeSingle();
    if (error) throw error;
    if (!data?.is_active) throw maintenanceError("NOT_FOUND");
    ({ asset_id: assetId, location_id: locationId, site_id: siteId } = data);
  } else if (tag && tag.length <= 60) {
    const { data, error } = await admin
      .from("cmms_assets")
      .select("id, site_id")
      .eq("company_id", c)
      .eq("asset_tag", tag)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw maintenanceError("NOT_FOUND");
    assetId = data.id;
    siteId = data.site_id;
  } else {
    throw maintenanceError("VALIDATION", "token or tag is required");
  }
  if (!assetId) requireSite(maint, siteId);

  let target: Record<string, unknown>;
  if (assetId) {
    const { data, error } = await admin
      .from("cmms_assets")
      .select(
        "id, name, asset_tag, site_id, operational_status, location_id, category:cmms_asset_categories!cmms_assets_category_fk(name), location:cmms_locations!cmms_assets_location_fk(name)",
      )
      .eq("company_id", c)
      .eq("id", assetId)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw maintenanceError("NOT_FOUND");
    requireSite(maint, data.site_id);
    target = { kind: "asset", ...data };
  } else {
    const { data, error } = await admin
      .from("cmms_locations")
      .select("id, name, level")
      .eq("company_id", c)
      .eq("id", locationId as string)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw maintenanceError("NOT_FOUND");
    target = { kind: "location", ...data };
  }

  let q = db
    .from("cmms_work_orders")
    .select("id, wo_no, title, priority, status, updated_at", { count: "exact" })
    .eq("company_id", c)
    .in("status", OPEN)
    .order("updated_at", { ascending: false })
    .limit(10);
  q = assetId ? q.eq("asset_id", assetId) : q.eq("location_id", locationId as string);
  let countQuery = admin
    .from("cmms_work_orders")
    .select("id", { count: "exact", head: true })
    .eq("company_id", c)
    .in("status", OPEN);
  countQuery = assetId ? countQuery.eq("asset_id", assetId) : countQuery.eq("location_id", locationId as string);
  const [wos, total] = await Promise.all([q, countQuery]);
  if (wos.error) throw wos.error;
  if (total.error) throw total.error;
  const orderIds = (wos.data ?? []).map((w) => w.id);
  const mine =
    maint.employeeId && orderIds.length
      ? await admin
          .from("cmms_wo_assignments")
          .select("work_order_id")
          .eq("company_id", c)
          .eq("employee_id", maint.employeeId)
          .in("work_order_id", orderIds)
          .in("status", ["pending", "accepted"])
      : { data: [], error: null };
  if (mine.error) throw mine.error;
  const myIds = new Set((mine.data ?? []).map((r) => r.work_order_id as string));

  return successResponse({
    target,
    has_other_open_work_order: (total.count ?? 0) > (wos.count ?? 0),
    open_work_orders: (wos.data ?? []).map((w) => ({ ...w, mine: myIds.has(w.id) })),
    // Where a new fault report goes (POST /api/maintenance/requests).
    report: { location_id: assetId ? (target.location_id as string) : locationId, asset_id: assetId },
  });
});
