import type { AccountState, CompanyRole, UserClaims } from "./types";
import { COMPANY_ROLES } from "./types";

// =====================================================
// Who a sign-in is, and whether it may use the app
// =====================================================
// One read, used by sign-in, by every API route and by the pages: the profile
// (company, role, person), the company's state, the person's state and the
// operator's list. Always the live rows, with the service role — a token keeps
// saying what was true when it was issued, for up to an hour after someone was
// removed or moved.
//
// A read that FAILS is not an answer: it throws, and the caller says "try
// again". It is never taken for "blocked" (a working account locked out by a
// database hiccup) nor for "fine" (a removed account let in).

// biome-ignore lint/suspicious/noExplicitAny: the service-role client, or a test double of it
type Admin = { from: (table: string) => any };

interface ProfileRow {
  company_id: string | null;
  role: string | null;
  employee_id: string | null;
}

const isRole = (value: string | null): value is CompanyRole =>
  (COMPANY_ROLES as readonly string[]).includes(value ?? "");

export class AccountReadError extends Error {
  constructor(what: string, cause?: unknown) {
    super(`Could not read ${what}`);
    this.name = "AccountReadError";
    this.cause = cause;
  }
}

export async function readAccount(admin: Admin, userId: string): Promise<AccountState> {
  const [profileRes, ownerRes] = await Promise.all([
    admin.from("profiles").select("company_id, role, employee_id").eq("id", userId).maybeSingle(),
    admin.from("system_owners").select("user_id").eq("user_id", userId).maybeSingle(),
  ]);
  if (profileRes.error) throw new AccountReadError("the profile", profileRes.error);
  if (ownerRes.error) throw new AccountReadError("the operators' list", ownerRes.error);

  const profile = (profileRes.data ?? null) as ProfileRow | null;
  const claims: UserClaims = {
    company_id: profile?.company_id ?? null,
    role: isRole(profile?.role ?? null) ? (profile?.role as CompanyRole) : null,
    employee_id: profile?.employee_id ?? null,
    is_system_owner: Boolean(ownerRes.data),
  };
  if (!claims.company_id) return { ok: false, reason: "no_company", claims };

  const [companyRes, personRes] = await Promise.all([
    admin.from("companies").select("status, deleted_at").eq("id", claims.company_id).maybeSingle(),
    claims.employee_id
      ? admin
          .from("employees")
          .select("status")
          .eq("company_id", claims.company_id)
          .eq("id", claims.employee_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (companyRes.error) throw new AccountReadError("the company", companyRes.error);
  if (personRes.error) throw new AccountReadError("the person", personRes.error);

  const company = companyRes.data as { status: string; deleted_at: string | null } | null;
  if (!company || company.status !== "active" || company.deleted_at) {
    return { ok: false, reason: "company_inactive", claims };
  }
  if (claims.employee_id) {
    const person = personRes.data as { status: string } | null;
    if (!person) return { ok: false, reason: "person_missing", claims };
    if (person.status !== "active") return { ok: false, reason: "person_inactive", claims };
  }
  return { ok: true, claims };
}
