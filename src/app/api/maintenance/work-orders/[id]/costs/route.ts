import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { hasAcceptedAssignment, loadWorkOrderFor } from "@/lib/maintenance/access";
import { DISPATCH_ROLES, hasAnyRole, REGISTRY_ROLES } from "@/lib/maintenance/actor";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, readIdempotencyKey, registryWrite } from "@/lib/maintenance/rpc";

// =====================================================
// POST / PATCH /api/maintenance/work-orders/[id]/costs
// =====================================================
// Parts, outside services (a contractor's invoice) and other expenses.
// POST  — the technician working the job or dispatch roles record a line:
//         "estimated" when a part is requested, "actual" when it is fitted.
//         A closed work order still takes a late invoice — from a manager.
// PATCH { cost_id, stage: "actual" | "approved", quantity?, unit_cost? }
//         — the technician turns their estimate into the actual fitted part;
//         approving is for maintenance managers / cmms_admin only. An approved
//         line is no longer edited.
// Labour is NOT entered here: it comes from the work sessions.

const paramsSchema = z.object({ id: z.string().uuid() });
const postSchema = z
  .object({
    kind: z.enum(["part", "external_service", "other_expense"]),
    description: z.string().trim().min(1).max(300),
    part_no: z.string().trim().max(80).nullable().optional(),
    vendor_name: z.string().trim().max(150).nullable().optional(),
    invoice_no: z.string().trim().max(80).nullable().optional(),
    quantity: z.number().positive().max(100000),
    unit_cost: z.number().min(0).max(10000000).nullable().optional(),
    currency: z
      .string()
      .regex(/^[A-Z]{3}$/)
      .optional(),
    exchange_rate: z.number().positive().max(100000).optional(),
    stage: z.enum(["estimated", "actual"]),
  })
  .strict();
const patchSchema = z
  .object({
    cost_id: z.string().uuid(),
    stage: z.enum(["actual", "approved"]),
    quantity: z.number().positive().max(100000).optional(),
    unit_cost: z.number().min(0).max(10000000).optional(),
  })
  .strict();

export const POST = maintenanceRoute(
  { paramsSchema, bodySchema: postSchema },
  async ({ admin, maint, params, body, request }) => {
    const { wo, viewer } = await loadWorkOrderFor(admin, maint, params.id);
    const manager = viewer === "manager" && hasAnyRole(maint, DISPATCH_ROLES);
    const working = await hasAcceptedAssignment(admin, maint, params.id);
    if (!manager && !working) throw maintenanceError("FORBIDDEN");
    if (wo.status === "cancelled") throw maintenanceError("INVALID_STATE", "The work order is cancelled");
    if (wo.status === "closed" && !(viewer === "manager" && hasAnyRole(maint, REGISTRY_ROLES))) {
      throw maintenanceError("INVALID_STATE", "The work order is closed; a manager can add a late invoice");
    }

    const [settingsRes, companyRes] = await Promise.all([
      admin.from("cmms_settings").select("currency").eq("company_id", maint.companyId).maybeSingle(),
      admin.from("companies").select("currency").eq("id", maint.companyId).maybeSingle(),
    ]);
    if (settingsRes.error) throw settingsRes.error;
    if (companyRes.error) throw companyRes.error;
    // The maintenance currency when one is set, else the company's own.
    const home = (settingsRes.data?.currency ?? companyRes.data?.currency) as string | null;
    if (!home) throw maintenanceError("UNAVAILABLE", "The company's currency could not be read; try again");
    const currency = body.currency ?? home;
    if (currency !== home && !body.exchange_rate) {
      throw maintenanceError("VALIDATION", `A cost in ${currency} needs its exchange rate to ${home}`);
    }

    const row = {
      company_id: maint.companyId,
      work_order_id: params.id,
      cycle_no: wo.current_cycle_no,
      kind: body.kind,
      description: body.description,
      part_no: body.part_no ?? null,
      vendor_name: body.vendor_name ?? null,
      invoice_no: body.invoice_no ?? null,
      quantity: body.quantity,
      unit_cost: body.unit_cost ?? null,
      currency,
      exchange_rate_snapshot: currency === home ? 1 : (body.exchange_rate as number),
      stage: body.stage,
      requested_by: body.stage === "estimated" ? maint.userId : null,
      recorded_by: body.stage === "actual" ? maint.userId : null,
    };
    const { data, error: writeError } = request.headers.has("Idempotency-Key")
      ? await admin.rpc("cmms_create_once", {
          c: maint.companyId,
          actor: maint.userId,
          emp: maint.employeeId,
          k: readIdempotencyKey(request),
          kind: "cost",
          fields: row,
          intent: { work_order_id: params.id, ...body },
        })
      : await registryWrite(admin, maint, "cmms_wo_costs", `cost_${body.stage}`, row);
    if (writeError) throwDatabaseError(writeError);

    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse({ cost: data }, 201);
  },
);

export const PATCH = maintenanceRoute(
  { paramsSchema, bodySchema: patchSchema },
  async ({ admin, maint, params, body }) => {
    const { viewer } = await loadWorkOrderFor(admin, maint, params.id);
    const { data: cost, error } = await admin
      .from("cmms_wo_costs")
      .select("*")
      .eq("company_id", maint.companyId)
      .eq("work_order_id", params.id)
      .eq("id", body.cost_id)
      .maybeSingle();
    if (error) throw error;
    if (!cost) throw maintenanceError("NOT_FOUND");
    if (cost.stage === "approved" || cost.stage === "finalized") {
      throw maintenanceError("INVALID_STATE", "An approved cost line is no longer edited");
    }

    if (body.stage === "approved") {
      if (viewer !== "manager" || !hasAnyRole(maint, REGISTRY_ROLES)) throw maintenanceError("FORBIDDEN");
    } else {
      const manager = viewer === "manager" && hasAnyRole(maint, DISPATCH_ROLES);
      if (!manager && !(await hasAcceptedAssignment(admin, maint, params.id))) throw maintenanceError("FORBIDDEN");
    }

    const change: Record<string, unknown> = { stage: body.stage };
    if (body.quantity !== undefined) change.quantity = body.quantity;
    if (body.unit_cost !== undefined) change.unit_cost = body.unit_cost;
    if (body.stage === "actual") change.recorded_by = maint.userId;
    if (body.stage === "approved") {
      change.approved_by = maint.userId;
      change.approved_at = new Date().toISOString();
      if ((body.unit_cost ?? cost.unit_cost) === null) {
        throw maintenanceError("VALIDATION", "Approving a cost needs its unit cost");
      }
    }
    const { data, error: writeError } = await registryWrite(
      admin,
      maint,
      "cmms_wo_costs",
      `cost_${body.stage}`,
      change,
      body.cost_id,
      { stage: cost.stage, work_order_id: params.id },
    );
    if (writeError) throwDatabaseError(writeError);
    invalidatePaths(MAINTENANCE_PATHS);
    return successResponse({ cost: data });
  },
);
