"use server";

import { headers } from "next/headers";

import type { SupabaseClient } from "@supabase/supabase-js";

import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

import { AccountReadError, readAccount } from "./account";
import { clientIp } from "./client-ip";
import { normalizeSignIn, resolveCodeSignIn, type SignInFailure, throttleSignIn } from "./sign-in-core";

export type SignInResult = { ok: true } | { ok: false; error: SignInFailure };

const fail = (error: SignInFailure): SignInResult => ({ ok: false, error });

/**
 * Sign in by e-mail, or by company name + employee code. On success the
 * session cookies are set and the caller goes to the app.
 *
 * What it tells a caller who got something wrong is deliberately little:
 * `invalid` covers an unknown company, an unknown code, a person without a
 * sign-in and a wrong password alike. Only someone who proved the password
 * learns that the account itself is blocked.
 */
export async function signIn(input: unknown): Promise<SignInResult> {
  const attempt = normalizeSignIn(input);
  if (!attempt) return fail("invalid");

  // biome-ignore lint/suspicious/noExplicitAny: the helpers below take the client loosely
  const admin = createAdminClient() as unknown as SupabaseClient & any;

  const throttle = await throttleSignIn(admin, attempt, clientIp(await headers()));
  if (throttle === "limited") return fail("tooMany");
  if (throttle === "unknown") return fail("unavailable");

  let email: string;
  if (attempt.mode === "email") {
    email = attempt.email;
  } else {
    const resolved = await resolveCodeSignIn(admin, attempt.company_name, attempt.employee_code);
    if (!resolved.ok) return fail(resolved.reason === "unavailable" ? "unavailable" : "invalid");
    email = resolved.email;
  }

  const supabase = await createClient();
  const { data, error } = await supabase.auth.signInWithPassword({ email, password: attempt.password });
  if (error || !data.user) {
    if (error?.status === 429) return fail("tooMany");
    if (error && (error.status === undefined || error.status >= 500)) return fail("unavailable");
    return fail("invalid");
  }

  // The password was right. May this account use the app?
  try {
    const account = await readAccount(admin, data.user.id);
    if (!account.ok) {
      await supabase.auth.signOut();
      return fail("blocked");
    }
  } catch (e) {
    await supabase.auth.signOut();
    if (!(e instanceof AccountReadError)) console.error("[sign-in] unexpected error", e);
    return fail("unavailable");
  }
  return { ok: true };
}

/** Sign out on the server, so the session cookies are gone before the next page is rendered. */
export async function signOut(): Promise<void> {
  const supabase = await createClient();
  await supabase.auth.signOut();
}
