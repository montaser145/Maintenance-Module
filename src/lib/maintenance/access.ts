import type { SupabaseClient } from "@supabase/supabase-js";

import { FIELD_ROLES, hasAnyRole, inScope, MANAGER_ROLES, type MaintenanceActor, requireSite } from "./actor";
import { maintenanceError } from "./errors";

// =====================================================
// Reading one request / work order — who may
// =====================================================
//   managers            any in their buildings
//   technicians         work orders they are or were assigned to (not
//                       declined, and not an assignment that was undone before
//                       they were told), and the requests linked to those
//   anyone else         requests they sent themselves
// Anything else answers 404, as if it did not exist.

type Admin = SupabaseClient;

export type WorkOrderRow = {
  id: string;
  site_id: string;
  status: string;
  version: number;
  current_cycle_no: number;
  asset_id: string | null;
  trade_id: string | null;
  [k: string]: unknown;
};

export type WorkOrderViewer = "manager" | "technician";

/**
 * Assignments that give a technician no view of the work order: one they
 * declined, and one taken back ("undo") before they were ever told about it.
 * Every "is / was this theirs?" filter uses this list (PostgREST `not.in`).
 */
export const NOT_THEIRS = "(declined,undone)";

export async function isAssigned(admin: Admin, actor: MaintenanceActor, workOrderId: string): Promise<boolean> {
  if (!actor.employeeId || !hasAnyRole(actor, FIELD_ROLES)) return false;
  const { data, error } = await admin
    .from("cmms_wo_assignments")
    .select("id")
    .eq("company_id", actor.companyId)
    .eq("work_order_id", workOrderId)
    .eq("employee_id", actor.employeeId)
    .not("status", "in", NOT_THEIRS)
    .limit(1);
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

/** Load a work order the caller may see, and how they see it. */
export async function loadWorkOrderFor(
  admin: Admin,
  actor: MaintenanceActor,
  workOrderId: string,
): Promise<{ wo: WorkOrderRow; viewer: WorkOrderViewer }> {
  const { data, error } = await admin
    .from("cmms_work_orders")
    .select("*")
    .eq("company_id", actor.companyId)
    .eq("id", workOrderId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw maintenanceError("NOT_FOUND");
  const wo = data as unknown as WorkOrderRow;
  if (hasAnyRole(actor, MANAGER_ROLES) && inScope(actor, wo.site_id)) return { wo, viewer: "manager" };
  if (await isAssigned(admin, actor, workOrderId)) return { wo, viewer: "technician" };
  throw maintenanceError("NOT_FOUND");
}

export type RequestRow = {
  id: string;
  site_id: string;
  status: string;
  version: number;
  reporter_employee_id: string | null;
  [k: string]: unknown;
};

export async function loadRequestFor(
  admin: Admin,
  actor: MaintenanceActor,
  requestId: string,
): Promise<{ req: RequestRow; viewer: "manager" | "technician" | "reporter" }> {
  const { data, error } = await admin
    .from("cmms_requests")
    .select("*")
    .eq("company_id", actor.companyId)
    .eq("id", requestId)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw maintenanceError("NOT_FOUND");
  const req = data as unknown as RequestRow;
  if (hasAnyRole(actor, MANAGER_ROLES) && inScope(actor, req.site_id)) return { req, viewer: "manager" };
  if (actor.employeeId && req.reporter_employee_id === actor.employeeId) return { req, viewer: "reporter" };
  if (actor.employeeId && hasAnyRole(actor, FIELD_ROLES)) {
    const { data: links, error: linkError } = await admin
      .from("cmms_request_work_orders")
      .select(
        "cmms_work_orders!cmms_request_work_orders_wo_fk!inner(cmms_wo_assignments!cmms_wo_assignments_wo_fk!inner())",
      )
      .eq("company_id", actor.companyId)
      .eq("request_id", requestId)
      .eq("cmms_work_orders.cmms_wo_assignments.employee_id", actor.employeeId)
      .not("cmms_work_orders.cmms_wo_assignments.status", "in", NOT_THEIRS)
      .limit(1);
    if (linkError) throw linkError;
    if (links?.length) return { req, viewer: "technician" };
  }
  throw maintenanceError("NOT_FOUND");
}

/**
 * The caller is working this job: an accepted (live) assignment on it.
 * `leadOnly`: and they are its lead — the one who may hold or complete it.
 */
export async function hasAcceptedAssignment(
  admin: Admin,
  actor: MaintenanceActor,
  workOrderId: string,
  options: { leadOnly?: boolean } = {},
): Promise<boolean> {
  if (!actor.employeeId) return false;
  let q = admin
    .from("cmms_wo_assignments")
    .select("id")
    .eq("company_id", actor.companyId)
    .eq("work_order_id", workOrderId)
    .eq("employee_id", actor.employeeId)
    .eq("status", "accepted");
  if (options.leadOnly) q = q.eq("assignment_role", "lead");
  const { data, error } = await q.limit(1);
  if (error) throw error;
  return (data?.length ?? 0) > 0;
}

export async function workSite(
  admin: Admin,
  actor: MaintenanceActor,
  asset: string | null,
  location: string | null,
  explicit?: string,
) {
  let site: string | undefined;
  for (const [table, id] of [
    ["cmms_assets", asset],
    ["cmms_locations", location],
  ] as const) {
    if (!id) continue;
    const { data, error } = await admin
      .from(table)
      .select("site_id")
      .eq("company_id", actor.companyId)
      .eq("id", id)
      .maybeSingle();
    if (error) throw error;
    if (!data) throw maintenanceError("NOT_FOUND");
    requireSite(actor, data.site_id);
    if ((site && site !== data.site_id) || (explicit && explicit !== data.site_id))
      throw maintenanceError("VALIDATION", "Asset, location and building must agree");
    site = data.site_id;
  }
  if (!site) throw maintenanceError("VALIDATION", "Missing work site");
  return site;
}
