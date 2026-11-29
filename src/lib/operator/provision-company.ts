// =====================================================
// A new company and its first administrator
// =====================================================
// The operator's job, done from scripts/create-company.ts — there is no
// self-service sign-up. One call makes:
//   1. the company (maintenance is switched on by a database trigger);
//   2. a sign-in for its administrator (Supabase Auth);
//   3. the profile that says the sign-in is that company's administrator.
// The administrator then adds the team from inside the app.
//
// Auth lives outside the database, so the three cannot share a transaction.
// When a later step fails, the earlier ones are undone here — and when an
// undo itself fails, the error says exactly what was left behind.
//
// No imports from the app (and none of its path aliases), and only TypeScript
// that can be erased (no parameter properties, no enums): the script runs
// this file directly with Node, which strips types and nothing more.

export interface NewCompanyInput {
  name: string;
  /** ISO 4217, e.g. "USD", "SAR", "ILS". */
  currency: string;
  /** IANA name, e.g. "Asia/Riyadh". Default: Asia/Hebron. */
  timezone?: string;
  admin_email: string;
  admin_password: string;
}

export interface NewCompany {
  company_id: string;
  company_name: string;
  admin_user_id: string;
  admin_email: string;
}

export type InputProblem = "name" | "currency" | "timezone" | "email" | "password";

export class ProvisionError extends Error {
  kind: "invalid" | "name_taken" | "email_taken" | "failed";
  problems: InputProblem[];

  constructor(kind: ProvisionError["kind"], message: string, problems: InputProblem[] = []) {
    super(message);
    this.name = "ProvisionError";
    this.kind = kind;
    this.problems = problems;
  }
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const DEFAULT_TIMEZONE = "Asia/Hebron";

function isTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** What is wrong with the input; empty when nothing is. */
export function inputProblems(input: NewCompanyInput): InputProblem[] {
  const problems: InputProblem[] = [];
  const name = input.name?.trim() ?? "";
  if (name.length < 2 || name.length > 120) problems.push("name");
  if (!/^[A-Z]{3}$/.test(input.currency ?? "")) problems.push("currency");
  if (input.timezone !== undefined && !isTimezone(input.timezone)) problems.push("timezone");
  const email = input.admin_email?.trim() ?? "";
  if (email.length > 255 || !EMAIL.test(email)) problems.push("email");
  const password = input.admin_password ?? "";
  if (password.length < 8 || password.length > 128) problems.push("password");
  return problems;
}

type Failure = { code?: string | null; message?: string | null; status?: number } | null;
// biome-ignore lint/suspicious/noExplicitAny: the service-role client, or a test double of it
type Admin = { from: (table: string) => any; auth: { admin: any } };

export async function provisionCompany(admin: Admin, input: NewCompanyInput): Promise<NewCompany> {
  const problems = inputProblems(input);
  if (problems.length) throw new ProvisionError("invalid", `Invalid: ${problems.join(", ")}`, problems);

  const name = input.name.trim();
  const email = input.admin_email.trim().toLowerCase();

  // 1. The company.
  const company = await admin
    .from("companies")
    .insert({ name, currency: input.currency, timezone: input.timezone ?? DEFAULT_TIMEZONE })
    .select("id, name")
    .single();
  if (company.error || !company.data) {
    const error = company.error as Failure;
    if (error?.code === "23505") throw new ProvisionError("name_taken", `A company named "${name}" already exists`);
    throw new ProvisionError("failed", `The company was not created: ${error?.message ?? "no answer"}`);
  }
  const companyId = company.data.id as string;

  const undoCompany = async (): Promise<string> => {
    const removed = await admin.from("companies").delete().eq("id", companyId);
    return removed.error ? ` The company ${companyId} could NOT be removed again: ${removed.error.message}.` : "";
  };

  // 2. The sign-in. Already confirmed (the operator vouches for the address),
  //    and flagged so the app suggests choosing a new password.
  const account = await admin.auth.admin.createUser({
    email,
    password: input.admin_password,
    email_confirm: true,
    app_metadata: { password_is_initial: true },
  });
  if (account.error || !account.data?.user) {
    const error = account.error as Failure;
    const left = await undoCompany();
    if (/already|exists|registered/i.test(error?.message ?? "")) {
      throw new ProvisionError("email_taken", `A sign-in for ${email} already exists.${left}`);
    }
    throw new ProvisionError("failed", `The sign-in was not created: ${error?.message ?? "no answer"}.${left}`);
  }
  const userId = account.data.user.id as string;

  // 3. The profile: this sign-in is that company's administrator.
  const profile = await admin.from("profiles").insert({ id: userId, company_id: companyId, role: "company_admin" });
  if (profile.error) {
    const removedUser = await admin.auth.admin.deleteUser(userId);
    const leftUser = removedUser.error
      ? ` The sign-in ${userId} could NOT be removed again: ${removedUser.error.message}.`
      : "";
    // The company goes only when the sign-in went: a profile-less sign-in is harmless, a company-less one too.
    const leftCompany = await undoCompany();
    throw new ProvisionError(
      "failed",
      `The profile was not created: ${profile.error.message}.${leftUser}${leftCompany}`,
    );
  }

  return {
    company_id: companyId,
    company_name: company.data.name as string,
    admin_user_id: userId,
    admin_email: email,
  };
}
