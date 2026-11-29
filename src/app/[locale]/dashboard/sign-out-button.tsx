"use client";

import { useState } from "react";

import { LogOut } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useRouter } from "@/i18n/navigation";
import { signOut } from "@/lib/auth/actions";

export function SignOutButton() {
  const t = useTranslations("auth");
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const leave = async () => {
    setBusy(true);
    try {
      await signOut();
    } finally {
      // Signed out or not reachable: either way, leave through the front door.
      router.replace("/auth/login");
      router.refresh();
    }
  };

  return (
    <Button variant="outline" size="sm" onClick={leave} disabled={busy}>
      <LogOut aria-hidden className="rtl:-scale-x-100 size-4" />
      {t("signOut")}
    </Button>
  );
}
