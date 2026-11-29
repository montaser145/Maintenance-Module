"use client";

import { useState } from "react";

import { LogOut } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { useRouter } from "@/i18n/navigation";
import { getSupabaseClient } from "@/lib/supabase/client";

export function SignOutButton() {
  const t = useTranslations("auth");
  const router = useRouter();
  const [busy, setBusy] = useState(false);

  const signOut = async () => {
    setBusy(true);
    try {
      await getSupabaseClient().auth.signOut();
    } finally {
      // Signed out or not reachable: either way, leave through the front door.
      router.replace("/auth/login");
      router.refresh();
    }
  };

  return (
    <Button variant="outline" size="sm" onClick={signOut} disabled={busy}>
      <LogOut aria-hidden className="rtl:-scale-x-100 size-4" />
      {t("signOut")}
    </Button>
  );
}
