import type { Metadata } from "next";
import { getTranslations, setRequestLocale } from "next-intl/server";

import { LanguageSwitch } from "@/components/language-switch";
import { APP_CONFIG } from "@/config/app-config";

import { LoginForm } from "./login-form";

export async function generateMetadata({ params }: { params: Promise<{ locale: string }> }): Promise<Metadata> {
  const { locale } = await params;
  const t = await getTranslations({ locale, namespace: "auth" });
  return { title: `${t("signInTitle")} — ${locale === "ar" ? APP_CONFIG.nameAr : APP_CONFIG.name}` };
}

export default async function LoginPage({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  const t = await getTranslations("auth");

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-6 bg-muted/40 p-4">
      <div className="w-full max-w-sm rounded-xl border bg-card p-6 shadow-sm">
        <p className="font-semibold text-primary text-sm">{locale === "ar" ? APP_CONFIG.nameAr : APP_CONFIG.name}</p>
        <h1 className="mt-1 font-bold text-2xl">{t("signInTitle")}</h1>
        <p className="mt-1 text-muted-foreground text-sm">{t("signInBody")}</p>
        <LoginForm />
      </div>
      <LanguageSwitch />
    </main>
  );
}
