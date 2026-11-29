import type { NextRequest } from "next/server";

import type { SupabaseClient } from "@supabase/supabase-js";

// What a sign-in is in its company. What someone does in maintenance
// (technician, dispatcher, …) is not here: it is their row in cmms_staff
// (lib/maintenance/actor).
export const COMPANY_ROLES = ["company_admin", "admin", "employee"] as const;
export type CompanyRole = (typeof COMPANY_ROLES)[number];

/** Who is asking, read from the live profile on every request — never from the token. */
export interface UserClaims {
  /** null: a sign-in that belongs to no company (no profile, or the operator). */
  company_id: string | null;
  role: CompanyRole | null;
  /** The person this sign-in is; null for an administrator who is not on the team. */
  employee_id: string | null;
  /** The operator: sees every company. */
  is_system_owner: boolean;
}

/**
 * Why a signed-in account cannot use the app:
 *   no_company        no profile, or a profile with no company;
 *   company_inactive  the company is suspended, cancelled or removed;
 *   person_inactive   the person behind the sign-in is no longer active;
 *   person_missing    the profile points at a person who is not there.
 */
export type AccountBlock = "no_company" | "company_inactive" | "person_inactive" | "person_missing";

export type AccountState = { ok: true; claims: UserClaims } | { ok: false; reason: AccountBlock; claims: UserClaims };

/** What a route handler receives once the caller has been checked. */
export interface AuthContext<TBody = unknown, TParams = Record<string, string>> {
  /**
   * The caller's own client: the anon key plus their session, so row security
   * applies. It can only read. Used where a route wants the database itself to
   * decide what this caller may see.
   */
  db: SupabaseClient;
  /** The service-role client. Row security does not apply to it: filter every query by company. */
  admin: SupabaseClient;
  claims: UserClaims & { company_id: string };
  /** auth.users.id */
  userId: string;
  /** For the audit trail. */
  actor: { ip: string | null; userAgent: string | null };
  body: TBody;
  params: TParams;
  request: NextRequest;
}
