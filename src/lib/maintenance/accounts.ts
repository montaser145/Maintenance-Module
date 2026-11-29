import type { SupabaseClient } from "@supabase/supabase-js";

import { INITIAL_PASSWORD_FLAG, internalLoginEmail } from "@/lib/auth/internal-login";
import { normalizeCompanyTimezone } from "@/lib/timezone";

import type { MaintenanceActor, MaintenanceRole } from "./actor";
import { maintenanceError, mapDatabaseError } from "./errors";

// =====================================================
// A new technician with a sign-in, from the maintenance team screen
// =====================================================
// People are added from inside maintenance: the maintenance admin adds a
// person here: name, optionally an employee code and
// an email, and a first password.
//
// ONE credential contract, whatever was typed: the technician signs in on the
// field app with  employee code + company name + password.  (Email sign-in is
// for platform staff only — lib/supabase/auth-actions.) So every account gets
// an employee code — the one typed, or the next one the database gives — and
// the result always carries that code and the company's exact name, which the
// screen shows to hand over. An email, when given, only decides which address
// the sign-in is registered under; without one it is a hidden address
// (lib/auth/internal-login).
//
// ONE resumable operation, known by an operation id (the screen's
// Idempotency-Key; migration 20261124000002):
//   1. cmms_provision_begin   — claims the operation and creates the employee
//                               file, in one transaction;
//   2. Supabase Auth          — the sign-in, stamped with the operation id (it
//                               lives outside the database, so it cannot share
//                               a transaction with anything);
//   3. cmms_provision_finish  — profile + maintenance team row + audit event +
//                               the final result, in one transaction.
// The same id again never makes a second account: it answers the stored
// result when the operation had finished (a lost response, a double click),
// or carries on from where it stopped (a crash, a timeout) — finding the
// sign-in it had already made by its stamp.
//
// When a step is REFUSED (the email is someone else's, a rule says no) the
// operation is undone — the sign-in removed, then the file — and every undo
// call's own result is checked. When a step's outcome is UNKNOWN (a network
// failure: it may have happened) nothing is undone — undoing a step that did
// succeed would delete a live account — and the caller is told the account is
// incomplete and to send the same request again. The same when an undo fails.
// The password is never stored or logged by us, and never reaches the
// database functions; the account is flagged so the app suggests changing it.

export interface NewTechnicianInput {
  first_name: string;
  last_name: string;
  employee_code?: string | null;
  email?: string | null;
  password: string;
  roles: MaintenanceRole[];
  scope_site_ids?: string[];
  trade_ids?: string[];
}

/** What the screen hands to the technician (plus the password it already holds). */
export interface TechnicianAccount {
  employee_id: string;
  /** Always set: what the technician types on the field sign-in. */
  employee_code: string;
  staff_id: string;
  /** The company's exact name, as the field sign-in expects it. */
  company_name: string;
  /** This answer repeats an operation that had already been started or finished. */
  resumed: boolean;
}

type Admin = SupabaseClient;

/** Stamped on the sign-in's app metadata: which provisioning operation made it. */
export const PROVISION_KEY_FLAG = "cmms_provision_key";

interface Stage {
  stage: "employee" | "done";
  employee_id: string;
  employee_code: string | null;
  staff_id?: string;
  resumed?: boolean;
}

type DbError = { code?: string | null; message?: string | null };
type AuthFailure = { message?: string; status?: number };

/** The database said no (a rule, a conflict): the transaction did not happen. */
const refusal = (error: DbError) => mapDatabaseError(error);

/** Auth said no (4xx: the address is taken, the password is not acceptable). */
const authRefused = (error: AuthFailure) =>
  typeof error.status === "number" ? error.status >= 400 && error.status < 500 : isTaken(error);
const isTaken = (error: AuthFailure) => /already|exists|registered/i.test(error.message ?? "");

const incomplete = () =>
  maintenanceError("INCOMPLETE", "The account was not completed. Send the same request again to finish it.");

export async function createTechnicianAccount(
  admin: Admin,
  ctx: MaintenanceActor,
  input: NewTechnicianInput,
  operationId: string,
): Promise<TechnicianAccount> {
  const code = input.employee_code?.trim() || null;
  const email = input.email?.trim().toLowerCase() || null;
  const actor = { c: ctx.companyId, actor: ctx.userId, emp: ctx.employeeId };

  const { data: company, error: companyError } = await admin
    .from("companies")
    .select("name, timezone")
    .eq("id", ctx.companyId)
    .maybeSingle();
  if (companyError) throw companyError;
  const companyName = (company?.name as string | null | undefined)?.trim();
  // The company name is one of the three things the technician signs in with.
  if (!companyName) throw maintenanceError("VALIDATION", "The company has no name to sign in with");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: normalizeCompanyTimezone(company?.timezone) }).format(
    new Date(),
  );

  const account = (stage: Stage): TechnicianAccount => ({
    employee_id: stage.employee_id,
    employee_code: stage.employee_code as string,
    staff_id: stage.staff_id as string,
    company_name: companyName,
    resumed: Boolean(stage.resumed),
  });

  // ── 1. Begin, or pick the operation up where it stopped ──────────────────
  // The password is not part of what the database sees or hashes.
  const begun = await admin.rpc("cmms_provision_begin", {
    ...actor,
    company_admin: ctx.isCompanyAdmin,
    k: operationId,
    p_person: {
      first_name: input.first_name.trim(),
      last_name: input.last_name.trim(),
      employee_code: code,
      email,
      roles: [...new Set(input.roles)].sort(),
      scope_site_ids: [...(input.scope_site_ids ?? [])].sort(),
      trade_ids: [...(input.trade_ids ?? [])].sort(),
    },
    p_today: today,
  });
  if (begun.error) throw refusal(begun.error) ?? begun.error;
  const stage = begun.data as Stage;
  // Already finished (a lost response, a second click): the original result.
  if (stage.stage === "done") return account({ ...stage, resumed: true });
  if (!stage.employee_code) throw incomplete();

  const signInEmail = email ?? internalLoginEmail(stage.employee_id);

  /** The sign-in an earlier attempt of THIS operation made, if any. */
  const ownSignIn = async (): Promise<string | null> => {
    const found = await admin.rpc("cmms_provision_user", {
      c: ctx.companyId,
      actor: ctx.userId,
      k: operationId,
      p_email: signInEmail,
    });
    if (found.error) throw incomplete();
    return (found.data as string | null) ?? null;
  };

  /**
   * Undo a refused operation: the sign-in first (so none is left pointing at
   * a deleted file), then the file and the operation. Each call's result is
   * checked; if either cannot be done the operation is kept and the caller is
   * told it is incomplete — a retry then finishes or undoes it.
   */
  const undo = async (userId: string | null, reason: string): Promise<void> => {
    if (userId) {
      const removed = await admin.auth.admin.deleteUser(userId);
      const gone = !removed.error || (removed.error as AuthFailure).status === 404;
      if (!gone) {
        console.error("[provision] could not remove the sign-in while undoing", { operationId });
        throw incomplete();
      }
    }
    const aborted = await admin.rpc("cmms_provision_abort", { ...actor, k: operationId, p_reason: reason });
    if (aborted.error) {
      console.error("[provision] could not undo the employee file", { operationId, code: aborted.error.code });
      throw incomplete();
    }
  };

  // ── 2. The sign-in ────────────────────────────────────────────────────────
  let userId = stage.resumed ? await ownSignIn() : null;
  if (!userId) {
    const created = await admin.auth.admin.createUser({
      email: signInEmail,
      password: input.password,
      email_confirm: true,
      app_metadata: { [INITIAL_PASSWORD_FLAG]: true, [PROVISION_KEY_FLAG]: operationId },
      user_metadata: { company_id: ctx.companyId, role: "employee" },
    });
    userId = created.data?.user?.id ?? null;
    if (created.error || !userId) {
      const failure = (created.error ?? {}) as AuthFailure;
      if (isTaken(failure)) {
        // Ours, from an attempt whose answer never arrived? Then carry on.
        userId = await ownSignIn();
        if (!userId) {
          await undo(null, "email already has an account");
          throw maintenanceError("CONFLICT", "This email already has an account");
        }
      } else if (authRefused(failure)) {
        await undo(null, "sign-in refused");
        throw maintenanceError("VALIDATION", failure.message ?? "The sign-in could not be created");
      } else {
        // Unknown outcome: it may exist. Keep everything; a retry resumes.
        throw incomplete();
      }
    }
  }

  // Defensive re-assert of the password and the confirmed address;
  // on a resumed operation it also makes the password the one just typed.
  const reasserted = await admin.auth.admin.updateUserById(userId, { password: input.password, email_confirm: true });
  if (reasserted.error) {
    const failure = reasserted.error as AuthFailure;
    if (!authRefused(failure)) throw incomplete();
    await undo(userId, "password refused");
    throw maintenanceError("VALIDATION", failure.message ?? "The password was not accepted");
  }

  // ── 3. Profile + team row + audit event, all or nothing ──────────────────
  const finished = await admin.rpc("cmms_provision_finish", {
    ...actor,
    company_admin: ctx.isCompanyAdmin,
    k: operationId,
    p_user: userId,
    p_staff: {
      roles: [...new Set(input.roles)],
      scope_site_ids: input.scope_site_ids ?? [],
      trade_ids: input.trade_ids ?? [],
    },
  });
  if (finished.error) {
    const refused = refusal(finished.error);
    // Not a refusal → the outcome is unknown (it may have been committed):
    // nothing is undone, the same request again answers what really happened.
    if (!refused) throw incomplete();
    await undo(userId, "team row refused");
    throw refused;
  }

  return account({ ...(finished.data as Stage), resumed: Boolean(stage.resumed) });
}
