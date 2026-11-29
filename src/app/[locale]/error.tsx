"use client";

import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";

export default function ErrorPage({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const t = useTranslations("app");
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="font-bold text-2xl">{t("errorTitle")}</h1>
      <p className="max-w-md text-muted-foreground text-sm">{t("errorBody")}</p>
      <Button onClick={reset}>{t("tryAgain")}</Button>
    </main>
  );
}
