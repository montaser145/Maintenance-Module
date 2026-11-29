// What to tell someone whose sign-in failed. Supabase answers a wrong e-mail
// and a wrong password the same way on purpose (it must not reveal which
// accounts exist) — so does this.

export type SignInErrorKey =
  | "error.invalid"
  | "error.tooMany"
  | "error.unconfirmed"
  | "error.network"
  | "error.generic";

export function signInErrorKey(error: { status?: number; code?: string; message?: string }): SignInErrorKey {
  const code = error.code ?? "";
  const message = (error.message ?? "").toLowerCase();
  if (error.status === 429 || code === "over_request_rate_limit") return "error.tooMany";
  if (code === "email_not_confirmed" || message.includes("not confirmed")) return "error.unconfirmed";
  if (code === "invalid_credentials" || message.includes("invalid login")) return "error.invalid";
  if (error.status === 0 || message.includes("fetch") || message.includes("network")) return "error.network";
  if (error.status === 400) return "error.invalid";
  return "error.generic";
}
