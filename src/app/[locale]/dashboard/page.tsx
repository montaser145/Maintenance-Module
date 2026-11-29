import { getTranslations, setRequestLocale } from "next-intl/server";

import { LanguageSwitch } from "@/components/language-switch";
import { APP_CONFIG } from "@/config/app-config";
import { createClient } from "@/lib/supabase/server";

import { SignOutButton } from "./sign-out-button";

// Placeholder: proves the skeleton end to end (sign in → a protected page →
// sign out). The maintenance screens replace it.
export default async function DashboardPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations("app");
  const supabase = await createClient();
  const { data } = await supabase.auth.getUser();

  return (
    <main className="mx-auto flex min-h-dvh max-w-2xl flex-col gap-6 p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <p className="font-semibold text-primary">{locale === "ar" ? APP_CONFIG.nameAr : APP_CONFIG.name}</p>
        <div className="flex items-center gap-4">
          <LanguageSwitch />
          <SignOutButton />
        </div>
      </header>
      <section className="rounded-xl border bg-card p-6">
        <h1 className="font-bold text-2xl">{t("signedInTitle")}</h1>
        <p className="mt-2 text-muted-foreground text-sm">
          {t("signedInAs")}{" "}
          <bdi dir="ltr" className="font-medium text-foreground">
            {data.user?.email ?? "—"}
          </bdi>
        </p>
        <p className="mt-4 text-muted-foreground text-sm leading-relaxed">{t("skeletonNote")}</p>
      </section>
    </main>
  );
}
