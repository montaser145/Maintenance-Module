import type { SupabaseClient } from "@supabase/supabase-js";

import type { AuthContext, CompanyRole } from "@/lib/auth/types";
import { type CompanyModules, readCompanyModules } from "@/lib/company/modules";

import { maintenanceError } from "./errors";
import { FIELD_ROLES as FIELD_APP_ROLES } from "./field-access";

// =====================================================
// The maintenance guard
// =====================================================
// Every internal maintenance route starts here, before anything is read or a
// transition function is called with the service role:
//   1. the company's access is switched on (the operator's switch);
//   2. who the caller is in maintenance: their roles and the buildings they
//      cover (cmms_staff), from the live profile's employee_id;
//   3. the route then asks for the roles it needs (`requireRoles`) and checks
//      each record's building against the caller's scope (`requireSite`).
// The database's row security mirrors these rules as a backstop.

export const MAINTENANCE_ROLES = [
  "requester",
  "technician",
  "team_lead",
  "dispatcher",
  "maintenance_manager",
  "quality_approver",
  "cmms_admin",
] as const;
export type MaintenanceRole = (typeof MAINTENANCE_ROLES)[number];

/** See everything in their buildings. */
export const MANAGER_ROLES: readonly MaintenanceRole[] = [
  "maintenance_manager",
  "cmms_admin",
  "dispatcher",
  "quality_approver",
  "team_lead",
];
/** Settings, staff, catalogues. */
export const ADMIN_ROLES: readonly MaintenanceRole[] = ["cmms_admin"];
/** Build the site map and asset register. */
export const REGISTRY_ROLES: readonly MaintenanceRole[] = ["maintenance_manager", "cmms_admin"];
/** Triage requests, create, assign and steer work orders. */
export const DISPATCH_ROLES: readonly MaintenanceRole[] = ["maintenance_manager", "cmms_admin", "dispatcher"];
/** Approve or reject finished work. */
export const QUALITY_ROLES: readonly MaintenanceRole[] = ["maintenance_manager", "cmms_admin", "quality_approver"];
/**
 * Decisions that commit the company: approve a work order, start one as an
 * emergency, cancel or reopen it, decide a hold. A dispatcher triages and
 * assigns but does not take these.
 */
export const APPROVER_ROLES: readonly MaintenanceRole[] = ["maintenance_manager", "cmms_admin"];
/** Assign outside the availability rules. */
export const OVERRIDE_ROLES: readonly MaintenanceRole[] = ["maintenance_manager", "cmms_admin"];
/** People who do the work (the field app is theirs — lib/maintenance/field-access). */
export const FIELD_ROLES: readonly MaintenanceRole[] = FIELD_APP_ROLES;

export interface MaintenanceActor {
  companyId: string;
  userId: string;
  employeeId: string | null;
  role: CompanyRole | null;
  roles: ReadonlySet<MaintenanceRole>;
  /** Building ids the caller covers; null = every building. */
  scope: readonly string[] | null;
  /** company_admin / admin: maintenance manager + admin without a staff row. */
  isCompanyAdmin: boolean;
  /** May see labour priced from salaries. Always false: there is no payroll in this product. */
  canPayroll: false;
  /** The company's switches as read once for this request (`hr` is always false here). */
  modules: CompanyModules;
}

type Admin = SupabaseClient;

/**
 * The company's module switches, read once. A read that FAILS is neither
 * "off" nor "on": it answers 503 (retriable), never 403 "not enabled" and
 * never the data.
 */
export async function loadCompanyModules(admin: Admin, companyId: string): Promise<CompanyModules> {
  const snapshot = await readCompanyModules(admin, companyId);
  if (!snapshot.ok) throw maintenanceError("UNAVAILABLE", "Could not check the company's modules; try again");
  return snapshot.modules;
}

// biome-ignore lint/suspicious/noExplicitAny: any route body/params shape
export async function loadMaintenanceActor(ctx: AuthContext<any, any>): Promise<MaintenanceActor> {
  const admin = ctx.admin;
  const companyId = ctx.claims.company_id;
  // One read of the company's switches for the whole request (a failed read
  // throws — a retriable 503 — rather than being taken for "off" or "on").
  const modules = await loadCompanyModules(admin, companyId);
  if (!modules.maintenance) throw maintenanceError("NOT_ENABLED");

  const role = ctx.claims.role;
  const isCompanyAdmin = role === "company_admin" || role === "admin";
  // From the live profile (lib/auth/account), never the token.
  const employeeId = ctx.claims.employee_id;

  const roles = new Set<MaintenanceRole>();
  let scope: string[] | null = isCompanyAdmin ? null : [];
  if (employeeId) {
    const [staffRes, empRes] = await Promise.all([
      admin
        .from("cmms_staff")
        .select("roles, scope_site_ids, is_active")
        .eq("company_id", companyId)
        .eq("employee_id", employeeId)
        .maybeSingle(),
      admin.from("employees").select("status").eq("company_id", companyId).eq("id", employeeId).maybeSingle(),
    ]);
    if (staffRes.error) throw staffRes.error;
    if (empRes.error) throw empRes.error;
    const staff = staffRes.data;
    if (empRes.data?.status !== "active") throw maintenanceError("FORBIDDEN");
    if (staff?.is_active) {
      for (const r of staff.roles ?? []) roles.add(r as MaintenanceRole);
      if (!isCompanyAdmin) scope = staff.scope_site_ids?.length ? staff.scope_site_ids : null;
    }
  }
  if (isCompanyAdmin) {
    roles.add("maintenance_manager");
    roles.add("cmms_admin");
  }

  return {
    companyId,
    userId: ctx.userId,
    employeeId,
    role,
    roles,
    scope,
    isCompanyAdmin,
    canPayroll: false,
    modules,
  };
}

export function hasAnyRole(actor: MaintenanceActor, roles: readonly MaintenanceRole[]): boolean {
  return roles.some((r) => actor.roles.has(r));
}

export function requireRoles(actor: MaintenanceActor, roles: readonly MaintenanceRole[]): void {
  if (!hasAnyRole(actor, roles)) throw maintenanceError("FORBIDDEN");
}

export function inScope(actor: MaintenanceActor, siteId: string | null | undefined): boolean {
  if (actor.scope === null) return true;
  return Boolean(siteId) && actor.scope.includes(siteId as string);
}

/**
 * A record outside the caller's buildings answers "not found" — the same as a
 * record that does not exist, so ids cannot be probed across buildings.
 */
export function requireSite(actor: MaintenanceActor, siteId: string | null | undefined): void {
  if (!inScope(actor, siteId)) throw maintenanceError("NOT_FOUND");
}

/** A current employee (not terminated) — needed to raise an internal request without a maintenance role. */
export async function isCurrentEmployee(admin: Admin, actor: MaintenanceActor): Promise<boolean> {
  if (!actor.employeeId) return false;
  const { data, error } = await admin
    .from("employees")
    .select("status")
    .eq("company_id", actor.companyId)
    .eq("id", actor.employeeId)
    .maybeSingle();
  if (error) throw error;
  return data?.status === "active";
}

/** Both the existing grant and its replacement must fit inside the delegator's scope. */
export function requireDelegableScope(actor: MaintenanceActor, sites: readonly string[]) {
  if (actor.scope !== null && (!sites.length || sites.some((site) => !actor.scope?.includes(site)))) {
    throw maintenanceError("FORBIDDEN");
  }
}
