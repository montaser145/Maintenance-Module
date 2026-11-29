import type { SupabaseClient } from "@supabase/supabase-js";

import { ApiError } from "@/lib/api-utils";
import type { Database } from "@/types/database";

import type { MaintenanceActor } from "./actor";
import { throwDatabaseError } from "./errors";

// =====================================================
// Calling the transition functions
// =====================================================
// Only the service role may execute cmms_rpc_*; the route has already run the
// guard (module, role, building scope). Every call carries who acted and, when
// the client sent one, the Idempotency-Key header.

type Fns = Database["public"]["Functions"];
type RpcName = Extract<keyof Fns, `cmms_rpc_${string}`>;

export async function maintenanceRpc<N extends RpcName>(
  admin: SupabaseClient,
  name: N,
  args: Omit<Fns[N]["Args"], "p_company_id" | "p_actor_user_id" | "p_actor_employee_id" | "p_idempotency_key"> &
    (N extends "cmms_rpc_create_work_order" ? { p_site_id: string } : unknown),
  actor: MaintenanceActor,
  idempotencyKey: string | null,
): Promise<Record<string, unknown>> {
  const { data, error } = await admin.rpc(name, {
    ...args,
    p_company_id: actor.companyId,
    p_actor_user_id: actor.userId,
    p_actor_employee_id: actor.employeeId,
    p_idempotency_key: idempotencyKey,
  } as Fns[N]["Args"]);
  if (error) throwDatabaseError(error);
  return (data ?? {}) as Record<string, unknown>;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,200}$/;

/** The optional `Idempotency-Key` header. A malformed one is refused rather than ignored. */
export function readIdempotencyKey(request: Request): string | null {
  const raw = request.headers.get("idempotency-key");
  if (raw === null || raw === "") return null;
  if (!IDEMPOTENCY_KEY.test(raw)) throw new ApiError(400, "Idempotency-Key must be 8–200 of A–Z a–z 0–9 . _ : -");
  return raw;
}

/** Pages that list maintenance data; every mutation refreshes them. */
export const MAINTENANCE_PATHS = [
  "/dashboard",
  "/dashboard/maintenance",
  "/dashboard/maintenance/requests",
  "/dashboard/maintenance/work-orders",
  "/dashboard/maintenance/assets",
  "/dashboard/maintenance/locations",
  "/dashboard/maintenance/dispatch",
  "/dashboard/maintenance/settings",
] as const;

/** Execute a validated registry change together with its audit record. */
export function registryWrite(
  admin: SupabaseClient,
  actor: MaintenanceActor,
  table: string,
  action: string,
  fields: Record<string, unknown>,
  target: string | null = null,
  observed: Record<string, unknown> | null = null,
  reason: string | null = null,
) {
  return admin.rpc("cmms_registry_write", {
    c: actor.companyId,
    actor: actor.userId,
    emp: actor.employeeId,
    company_admin: actor.isCompanyAdmin,
    target_table: table,
    target,
    fields,
    observed,
    action,
    reason,
  });
}
