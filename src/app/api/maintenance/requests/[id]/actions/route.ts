import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { loadRequestFor, workSite } from "@/lib/maintenance/access";
import { DISPATCH_ROLES, inScope, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";
import { reasonField } from "@/lib/maintenance/schemas";

// =====================================================
// POST /api/maintenance/requests/[id]/actions
// =====================================================
//   { action: "review",  expected_version }
//   { action: "reject",  expected_version, reason }
//   { action: "convert", expected_version, work_orders: [ { title, priority,
//       description?, trade_id?, location_id?, asset_id? } ] }   (1–10)
//   { action: "link",    expected_version, work_order_id, relation_role? }
// Dispatchers, maintenance managers, cmms_admin — for requests and work
// orders in their buildings. Optional Idempotency-Key header.

const paramsSchema = z.object({ id: z.string().uuid() });
const version = z.number().int().positive();
const woInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    priority: z.enum(["P1", "P2", "P3", "P4"]),
    description: z.string().trim().max(4000).nullable().optional(),
    trade_id: z.string().uuid().nullable().optional(),
    site_id: z.string().uuid().optional(),
    location_id: z.string().uuid().optional(),
    asset_id: z.string().uuid().nullable().optional(),
  })
  .strict();
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("review"), expected_version: version }).strict(),
  z.object({ action: z.literal("reject"), expected_version: version, reason: reasonField }).strict(),
  z
    .object({ action: z.literal("convert"), expected_version: version, work_orders: z.array(woInput).min(1).max(10) })
    .strict(),
  z
    .object({
      action: z.literal("link"),
      expected_version: version,
      work_order_id: z.string().uuid(),
      relation_role: z.enum(["primary", "secondary"]).optional(),
    })
    .strict(),
]);

export const POST = maintenanceRoute({ paramsSchema, bodySchema }, async ({ admin, maint, params, body, request }) => {
  requireRoles(maint, DISPATCH_ROLES);
  const { req, viewer } = await loadRequestFor(admin, maint, params.id);
  if (viewer !== "manager") throw maintenanceError("NOT_FOUND");
  const key = readIdempotencyKey(request);

  let result: Record<string, unknown>;
  if (body.action === "review" || body.action === "reject") {
    result = await maintenanceRpc(
      admin,
      "cmms_rpc_transition_request",
      {
        p_request_id: params.id,
        p_action: body.action,
        p_expected_version: body.expected_version,
        p_reason: body.action === "reject" ? body.reason : null,
      },
      maint,
      key,
    );
  } else if (body.action === "convert") {
    // A work order placed somewhere else must still be in the caller's buildings.
    const orders = [];
    for (const wo of body.work_orders) {
      const asset = "asset_id" in wo ? wo.asset_id : wo.location_id ? null : (req.asset_id as string | null);
      const location = wo.location_id ?? (asset ? null : (req.location_id as string | null));
      const site = await workSite(admin, maint, asset ?? null, location, wo.site_id);
      orders.push({ ...wo, site_id: site });
    }
    result = await maintenanceRpc(
      admin,
      "cmms_rpc_convert_request",
      { p_request_id: params.id, p_expected_version: body.expected_version, p_work_orders: orders },
      maint,
      key,
    );
  } else {
    const { data: wo, error } = await admin
      .from("cmms_work_orders")
      .select("site_id")
      .eq("company_id", maint.companyId)
      .eq("id", body.work_order_id)
      .maybeSingle();
    if (error) throw error;
    if (!wo || !inScope(maint, wo.site_id)) throw maintenanceError("NOT_FOUND");
    result = await maintenanceRpc(
      admin,
      "cmms_rpc_link_request",
      {
        p_request_id: params.id,
        p_expected_version: body.expected_version,
        p_work_order_id: body.work_order_id,
        p_relation_role: body.relation_role ?? "primary",
      },
      maint,
      key,
    );
  }

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse(result);
});
