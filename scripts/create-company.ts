// Create a company and its first administrator.
//
//   node scripts/create-company.ts --name "Northwind Logistics" --currency USD \
//        --email admin@example.com [--timezone Asia/Riyadh]
//
// Needs, in the environment (e.g. `node --env-file=.env.local scripts/create-company.ts …`):
//   NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
// The password is asked for (not echoed), or read from ADMIN_PASSWORD — never
// taken from the command line, where it would stay in the shell's history.
//
// This talks to whatever database the environment points at. Check the URL it
// prints before you answer.

import { createClient } from "@supabase/supabase-js";

import {
  DEFAULT_TIMEZONE,
  inputProblems,
  ProvisionError,
  provisionCompany,
} from "../src/lib/operator/provision-company.ts";
import { createInterface } from "node:readline";

function argument(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

function ask(question: string, hidden = false): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolve) => {
    if (hidden) {
      // Print the question once, then swallow what is typed.
      process.stdout.write(question);
      (rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = () => undefined;
      rl.question("", (answer) => {
        rl.close();
        process.stdout.write("\n");
        resolve(answer);
      });
    } else {
      rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      });
    }
  });
}

async function main() {
  if (process.argv.includes("--help") || process.argv.length <= 2) {
    console.log(
      'Usage: node scripts/create-company.ts --name "<company>" --currency <ISO code> --email <admin e-mail> [--timezone <IANA name>]',
    );
    return;
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key)
    throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in the environment");

  const draft = {
    name: argument("name") ?? "",
    currency: (argument("currency") ?? "").toUpperCase(),
    timezone: argument("timezone") ?? DEFAULT_TIMEZONE,
    admin_email: argument("email") ?? "",
  };
  // Everything but the password is checked before anything is asked.
  const early = inputProblems({ ...draft, admin_password: "placeholder-password" });
  if (early.length) throw new ProvisionError("invalid", `Invalid: ${early.join(", ")}`, early);

  console.log(`Database:  ${new URL(url).host}`);
  console.log(`Company:   ${draft.name}  (${draft.currency}, ${draft.timezone})`);
  console.log(`Admin:     ${draft.admin_email}`);
  if ((await ask("Create this company? Type yes to go on: ")) !== "yes") {
    console.log("Nothing was created.");
    return;
  }
  const password =
    process.env.ADMIN_PASSWORD ?? (await ask("Administrator's first password (8+ characters, not shown): ", true));

  const admin = createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
  const made = await provisionCompany(admin, { ...draft, admin_password: password });
  console.log(`Created. Company ${made.company_id}; administrator ${made.admin_email} (${made.admin_user_id}).`);
  console.log("They sign in by e-mail with that password.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
