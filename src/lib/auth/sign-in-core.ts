import { PASSWORD_MAX_LENGTH } from "./internal-login";
import { createHash } from "node:crypto";

// =====================================================
// Signing in — everything but the session itself
// =====================================================
// Two ways in, one result (an address to hand to Supabase Auth with the
// password):
//   email  an administrator's own address;
//   code   company name + employee code — how the maintenance team signs in.
//          Most of them have no e-mail: their account sits under a hidden
//          address (lib/auth/internal-login) found through their profile.
//
// The code path runs before anyone is authenticated, with the service role.
// So it answers ONE thing whatever went wrong — unknown company, unknown code,
// a person with no sign-in, a wrong password all look the same from outside —
// and it is throttled, per address and per identity, before any lookup.

export type SignInInput =
  | { mode: "email"; email: string; password: string }
  | { mode: "code"; company_name: string; employee_code: string; password: string };

/** Message keys under `auth.error`. */
export type SignInFailure = "invalid" | "tooMany" | "blocked" | "unavailable";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_FIELD = 200;

/** The input, trimmed and bounded — or null when it cannot be a sign-in at all. */
export function normalizeSignIn(input: unknown): SignInInput | null {
  if (typeof input !== "object" || input === null) return null;
  const raw = input as Record<string, unknown>;
  const password = raw.password;
  if (typeof password !== "string" || password.length < 1 || password.length > PASSWORD_MAX_LENGTH) return null;
  const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

  if (raw.mode === "email") {
    const email = text(raw.email).toLowerCase();
    return email.length <= 255 && EMAIL.test(email) ? { mode: "email", email, password } : null;
  }
  if (raw.mode === "code") {
    const company = text(raw.company_name);
    const code = text(raw.employee_code);
    if (!company || !code || company.length > MAX_FIELD || code.length > MAX_FIELD) return null;
    return { mode: "code", company_name: company, employee_code: code, password };
  }
  return null;
}

// ── throttling ─────────────────────────────────────────────────────────────
// Counted in the database (cmms_rate_limit_hit), so it holds across server
// instances and restarts. Two buckets per attempt: the caller's address, and
// the identity being tried — so neither one address guessing many accounts
// nor many addresses guessing one account gets far.

export const SIGN_IN_WINDOW_SECONDS = 600;
export const SIGN_IN_MAX_PER_ADDRESS = 30;
export const SIGN_IN_MAX_PER_IDENTITY = 10;

/** Never the address or the name itself: a short digest of it. */
const digest = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 32);

export function signInBuckets(input: SignInInput, ip: string | null): { bucket: string; max: number }[] {
  const identity =
    input.mode === "email"
      ? `e:${input.email}`
      : `c:${input.company_name.toLowerCase()}|${input.employee_code.toLowerCase()}`;
  return [
    ...(ip ? [{ bucket: `signin:ip:${digest(ip)}`, max: SIGN_IN_MAX_PER_ADDRESS }] : []),
    { bucket: `signin:id:${digest(identity)}`, max: SIGN_IN_MAX_PER_IDENTITY },
  ];
}

// biome-ignore lint/suspicious/noExplicitAny: the service-role client, or a test double of it
type Admin = { rpc: (fn: string, args: Record<string, unknown>) => any; auth: any };

/** "allowed" | "limited" | "unknown" (the count could not be taken). */
export async function throttleSignIn(admin: Admin, input: SignInInput, ip: string | null) {
  let limited = false;
  for (const { bucket, max } of signInBuckets(input, ip)) {
    const { data, error } = await admin.rpc("cmms_rate_limit_hit", {
      p_bucket: bucket,
      p_window_seconds: SIGN_IN_WINDOW_SECONDS,
      p_max: max,
    });
    if (error) return "unknown" as const;
    if (data !== true) limited = true;
  }
  return limited ? ("limited" as const) : ("allowed" as const);
}

// ── the address behind a sign-in ───────────────────────────────────────────

export type Resolved = { ok: true; email: string } | { ok: false; reason: "not_found" | "unavailable" };

const notFound: Resolved = { ok: false, reason: "not_found" };
const unavailable: Resolved = { ok: false, reason: "unavailable" };

/**
 * Company name + employee code → the address their account is registered
 * under. `not_found` for every way of not being there; `unavailable` when a
 * read failed (so the caller says "try again", not "wrong details").
 *
 * The match is done in the database (core_sign_in_user): exact, whatever the
 * letter case — what was typed is compared, never used as a pattern.
 */
export async function resolveCodeSignIn(admin: Admin, companyName: string, employeeCode: string): Promise<Resolved> {
  const found = await admin.rpc("core_sign_in_user", { p_company_name: companyName, p_employee_code: employeeCode });
  if (found.error) return unavailable;
  if (typeof found.data !== "string" || !found.data) return notFound;

  const account = await admin.auth.admin.getUserById(found.data);
  if (account.error) return account.error.status === 404 ? notFound : unavailable;
  const email = account.data?.user?.email;
  return email ? { ok: true, email } : notFound;
}
