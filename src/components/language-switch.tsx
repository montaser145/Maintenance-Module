"use client";

import { useLocale } from "next-intl";

import { Link, usePathname } from "@/i18n/navigation";

/** The same page in the other language. */
export function LanguageSwitch() {
  const locale = useLocale();
  const pathname = usePathname();
  const other = locale === "ar" ? "en" : "ar";
  return (
    <Link
      href={pathname}
      locale={other}
      lang={other}
      className="text-muted-foreground text-sm underline-offset-4 hover:underline"
    >
      {other === "ar" ? "العربية" : "English"}
    </Link>
  );
}
