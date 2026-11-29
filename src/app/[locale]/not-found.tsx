import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Link } from "@/i18n/navigation";

export default function NotFound() {
  const t = useTranslations("app");
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 p-6 text-center">
      <h1 className="font-bold text-2xl">{t("notFoundTitle")}</h1>
      <p className="max-w-md text-muted-foreground text-sm">{t("notFoundBody")}</p>
      <Button asChild>
        <Link href="/dashboard">{t("backHome")}</Link>
      </Button>
    </main>
  );
}
