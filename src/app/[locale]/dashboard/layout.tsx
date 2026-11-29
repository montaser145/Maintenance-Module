import type { ReactNode } from "react";

import type { SupabaseClient } from "@supabase/supabase-js";
import { getTranslations, setRequestLocale } from "next-intl/server";

import { redirect } from "@/i18n/navigation";
import { readAccount } from "@/lib/auth/account";
import type { AccountBlock } from "@/lib/auth/types";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

import { SignOutButton } from "./sign-out-button";

// The signed-in app. The proxy has already turned away anyone without a
// session; this is the second question — may this account use the app? — asked
// of the live rows on every page load. A blocked account, or one that could
// not be checked, gets a page that says so, never the app.
export default async function DashboardLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ locale: string }>;
}) {
  const { locale } = await params;
  setRequestLocale(locale);

  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();
  if (!data.user) redirect({ href: "/auth/login", locale });

  let blocked: AccountBlock | "unverified" | null = null;
  try {
    const account = await readAccount(createAdminClient() as unknown as SupabaseClient, data.user?.id ?? "");
    if (!account.ok) blocked = account.reason;
  } catch (error) {
    console.error("[dashboard] could not check the account", error);
    blocked = "unverified";
  }
  if (!blocked) return children;

  const t = await getTranslations("auth");
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="font-bold text-2xl">{t(blocked === "unverified" ? "unverifiedTitle" : "blockedTitle")}</h1>
      <p className="max-w-md text-muted-foreground text-sm leading-relaxed">
        {t(blocked === "unverified" ? "unverifiedBody" : `blocked.${blocked}`)}
      </p>
      <SignOutButton />
    </main>
  );
}
