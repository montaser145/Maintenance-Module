import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { NOT_THEIRS, workSite } from "@/lib/maintenance/access";
import {
  DISPATCH_ROLES,
  FIELD_ROLES,
  hasAnyRole,
  MANAGER_ROLES,
  requireRoles,
  requireSite,
} from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";
import { WORK_ORDER_NAMES, WORK_ORDER_PEOPLE } from "@/lib/maintenance/selects";
import { SLA_FIELDS } from "@/lib/maintenance/sla";

// =====================================================
// GET / POST /api/maintenance/work-orders
// =====================================================
// GET: managers — the work orders of their buildings; a technician (or
//   anyone with ?mine=1) — the ones they are or were assigned to.
//   Filters: status (comma list), priority, site_id, asset_id, open=1,
//   q (title, or the number: 31 / WO-00031),
//   sort (newest | oldest | priority | updated), page (50 a page).
//   Each row carries its SLA due dates and verdicts, and `server_now` travels
//   with the page, so the list shows the right clock (lib/maintenance/sla).
// POST: dispatchers / managers create a work order by hand, or a follow-up
//   of another (parent_wo_id). Optional Idempotency-Key header.

const PAGE = 50;
const NOBODY = "00000000-0000-0000-0000-000000000000";
const LIST_FIELDS = `id, wo_no, title, origin, location_id, asset_id, site_id, trade_id, priority, status, financial_status, version, current_cycle_no, reopen_count, is_temporary_fix, first_assigned_at, first_response_at, work_started_at, work_completed_at, closed_at, created_at, updated_at, ${SLA_FIELDS}`;

const createSchema = z
  .object({
    title: z.string().trim().min(1).max(200),
    priority: z.enum(["P1", "P2", "P3", "P4"]),
    site_id: z.string().uuid().optional(),
    location_id: z.string().uuid().optional(),
    asset_id: z.string().uuid().optional(),
    trade_id: z.string().uuid().nullable().optional(),
    description: z.string().trim().max(4000).nullable().optional(),
    parent_wo_id: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((b) => b.location_id || b.asset_id, { message: "Pick a location or an asset" });

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  const sp = new URL(request.url).searchParams;
  const page = Math.max(1, Number(sp.get("page")) || 1);
  const sort = sp.get("sort") ?? "newest";
  const manager = hasAnyRole(maint, MANAGER_ROLES) && sp.get("mine") !== "1";

  let q = admin
    .from("cmms_work_orders")
    .select(
      `${LIST_FIELDS}, ${WORK_ORDER_NAMES}, ${WORK_ORDER_PEOPLE}${manager ? "" : ",mine:cmms_wo_assignments!cmms_wo_assignments_wo_fk!inner()"}`,
      { count: "exact" },
    )
    .eq("company_id", maint.companyId);
  if (manager) {
    if (maint.scope) q = q.in("site_id", maint.scope.length ? [...maint.scope] : [NOBODY]);
  } else {
    if (!maint.employeeId || !hasAnyRole(maint, FIELD_ROLES)) throw maintenanceError("FORBIDDEN");
    q = q
      .eq("mine.company_id", maint.companyId)
      .eq("mine.employee_id", maint.employeeId)
      .not("mine.status", "in", NOT_THEIRS);
  }
  const status = sp.get("status");
  if (status) q = q.in("status", status.split(",").slice(0, 7));
  if (sp.get("open") === "1") q = q.not("status", "in", "(closed,cancelled)");
  const priority = sp.get("priority");
  if (priority) q = q.in("priority", priority.split(",").slice(0, 4));
  const siteId = sp.get("site_id");
  if (siteId) q = q.eq("site_id", siteId);
  const assetId = sp.get("asset_id");
  if (assetId) q = q.eq("asset_id", assetId);
  const text = sp.get("q")?.trim();
  if (text) {
    const n = Number(text.replace(/^WO-?/i, ""));
    q =
      Number.isInteger(n) && n > 0
        ? q.eq("wo_no", n)
        : q.ilike("title", `%${text.replace(/[%_,()]/g, " ").slice(0, 80)}%`);
  }

  if (sort === "oldest") q = q.order("created_at", { ascending: true });
  else if (sort === "priority") q = q.order("priority", { ascending: true }).order("created_at", { ascending: true });
  else if (sort === "updated") q = q.order("updated_at", { ascending: false });
  else q = q.order("created_at", { ascending: false });

  const { data, error, count } = await q.order("id").range((page - 1) * PAGE, page * PAGE - 1);
  if (error) throw error;
  return successResponse({
    work_orders: data ?? [],
    total: count ?? 0,
    page,
    page_size: PAGE,
    server_now: new Date().toISOString(),
  });
});

export const POST = maintenanceRoute({ bodySchema: createSchema }, async ({ admin, maint, body, request }) => {
  requireRoles(maint, DISPATCH_ROLES);
  // The place must be in the caller's buildings (asset → its location).
  const site = await workSite(admin, maint, body.asset_id ?? null, body.location_id ?? null, body.site_id);
  if (body.parent_wo_id) {
    const { data: parent, error } = await admin
      .from("cmms_work_orders")
      .select("site_id")
      .eq("company_id", maint.companyId)
      .eq("id", body.parent_wo_id)
      .maybeSingle();
    if (error) throw error;
    if (!parent) throw maintenanceError("NOT_FOUND");
    requireSite(maint, parent.site_id);
  }

  const result = await maintenanceRpc(
    admin,
    "cmms_rpc_create_work_order",
    {
      p_site_id: site,
      p_title: body.title,
      p_priority: body.priority,
      p_location_id: body.location_id ?? null,
      p_asset_id: body.asset_id ?? null,
      p_trade_id: body.trade_id ?? null,
      p_description: body.description ?? null,
      p_parent_wo_id: body.parent_wo_id ?? null,
    },
    maint,
    readIdempotencyKey(request),
  );

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse(result, 201);
});
