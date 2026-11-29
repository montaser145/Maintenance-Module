import { type CompanyModules, readCompanyModules } from "@/lib/company/modules";

// =====================================================
// Who the field app is for — one rule, used everywhere
// =====================================================
// The field app (/field) is for the people who do the work: an ACTIVE member
// of the maintenance team holding a field role (technician or team lead), in
// a company with the maintenance add-on, signed in with a linked employee
// file. The same rule decides:
//   • the "Maintenance jobs" card on the employees' app home (/m);
//   • opening /field directly (the middleware);
//   • GET /api/maintenance/field/today, the app's own data.
// Before, each of the three asked a slightly different question.
//
// Two answers are kept apart everywhere: "not eligible" (a fact: no card, the
// person's own app instead, a 403) and "could not find out" (a read failed:
// a retriable state — never treated as "not eligible", which would hide a
// technician's jobs for the length of a database hiccup).
//
// No server-only imports: the middleware uses this too.

/** People who do the work. */
export const FIELD_ROLES = ["technician", "team_lead"] as const;

export type FieldIneligibility =
  /** The company does not have the maintenance add-on. */
  | "no_addon"
  /** The account has no employee file linked. */
  | "no_employee"
  /** Not on the maintenance team, or switched off there. */
  | "not_on_team"
  /** On the team, but not as a technician or team lead (a dispatcher, an admin…). */
  | "no_field_role";

export type FieldEligibility =
  | { state: "eligible" }
  | { state: "ineligible"; reason: FieldIneligibility }
  /** A read failed: nothing is known. */
  | { state: "unknown" };

export interface FieldStaffRow {
  roles: readonly string[] | null;
  is_active: boolean | null;
}

export function hasFieldRole(roles: Iterable<string> | null | undefined): boolean {
  for (const role of roles ?? []) if ((FIELD_ROLES as readonly string[]).includes(role)) return true;
  return false;
}

/** The rule itself, from facts already read. */
export function fieldEligibilityOf(input: {
  maintenanceOn: boolean;
  employeeId: string | null | undefined;
  /** The person's maintenance team row, or null when they have none. */
  staff: FieldStaffRow | null;
}): FieldEligibility {
  if (!input.maintenanceOn) return { state: "ineligible", reason: "no_addon" };
  if (!input.employeeId) return { state: "ineligible", reason: "no_employee" };
  if (!input.staff || input.staff.is_active === false) return { state: "ineligible", reason: "not_on_team" };
  if (!hasFieldRole(input.staff.roles)) return { state: "ineligible", reason: "no_field_role" };
  return { state: "eligible" };
}

// biome-ignore lint/suspicious/noExplicitAny: works with the anon, server and service-role clients alike
type AnyClient = { from: (table: string) => any };

/**
 * Read what the rule needs and apply it. Never throws: a failed read is
 * `unknown`. `modules` may be passed when the caller has already read them
 * (one snapshot per request); otherwise they are read here.
 *
 * Works as the employee too (the anon client): row security shows a person
 * their own team row only while the add-on is on.
 */
export async function readFieldEligibility(
  client: AnyClient,
  companyId: string,
  employeeId: string | null | undefined,
  modules?: CompanyModules,
): Promise<FieldEligibility> {
  let known = modules;
  if (!known) {
    const snapshot = await readCompanyModules(client, companyId);
    if (!snapshot.ok) return { state: "unknown" };
    known = snapshot.modules;
  }
  // Decided without a read: no add-on, or nobody to look up.
  if (!known.maintenance || !employeeId) {
    return fieldEligibilityOf({ maintenanceOn: known.maintenance, employeeId, staff: null });
  }
  try {
    const { data, error } = await client
      .from("cmms_staff")
      .select("roles, is_active")
      .eq("company_id", companyId)
      .eq("employee_id", employeeId)
      .maybeSingle();
    if (error) return { state: "unknown" };
    return fieldEligibilityOf({ maintenanceOn: true, employeeId, staff: (data as FieldStaffRow | null) ?? null });
  } catch {
    return { state: "unknown" };
  }
}
