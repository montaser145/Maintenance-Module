// =====================================================
// Sign-ins without an e-mail address
// =====================================================
// A sign-in needs an address underneath (Supabase Auth), but a technician
// usually has none. Their account gets an internal address nobody sees and no
// mail can reach (.invalid is reserved: RFC 2606), and they sign in with
// employee code + company name + password.
//
// Pure helpers, shared by sign-in and by account creation. The domain is the
// same as in the HR system this product was copied from, so the account
// functions and their tests stay the same text in both.
// =====================================================

/** Reserved TLD: no mail server exists for it, so nothing is ever delivered. */
export const INTERNAL_LOGIN_DOMAIN = "employees.juthour.invalid";

/** The hidden sign-in address of an employee who has no email. */
export function internalLoginEmail(employeeId: string): string {
  return `${employeeId.trim().toLowerCase()}@${INTERNAL_LOGIN_DOMAIN}`;
}

export function isInternalLoginEmail(email: string | null | undefined): boolean {
  return typeof email === "string" && email.trim().toLowerCase().endsWith(`@${INTERNAL_LOGIN_DOMAIN}`);
}

/** app_metadata key: the account still has the password it was given. Only
 *  the service role can write app_metadata. */
export const INITIAL_PASSWORD_FLAG = "password_is_initial";

export function hasInitialPassword(appMetadata: unknown): boolean {
  return (
    typeof appMetadata === "object" &&
    appMetadata !== null &&
    (appMetadata as Record<string, unknown>)[INITIAL_PASSWORD_FLAG] === true
  );
}

/** The bounds of every password in the app. */
export const PASSWORD_MIN_LENGTH = 8;
export const PASSWORD_MAX_LENGTH = 128;
