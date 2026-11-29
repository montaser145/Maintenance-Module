"use client";

import { type FormEvent, useState } from "react";

import { Loader2 } from "lucide-react";
import { useTranslations } from "next-intl";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useRouter } from "@/i18n/navigation";
import { signIn } from "@/lib/auth/actions";
import type { SignInFailure } from "@/lib/auth/sign-in-core";

type Mode = "code" | "email";

export function LoginForm() {
  const t = useTranslations("auth");
  const router = useRouter();
  // The maintenance team signs in with a code; an e-mail is the administrator's way in.
  const [mode, setMode] = useState<Mode>("code");
  const [company, setCompany] = useState("");
  const [code, setCode] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<SignInFailure | null>(null);

  const ready =
    password !== "" && (mode === "code" ? company.trim() !== "" && code.trim() !== "" : email.trim() !== "");

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(null);
    try {
      const result = await signIn(
        mode === "code" ? { mode, company_name: company, employee_code: code, password } : { mode, email, password },
      );
      if (!result.ok) {
        setError(result.error);
        return;
      }
      router.replace("/dashboard");
      router.refresh();
    } catch {
      setError("unavailable");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={submit} className="mt-6 flex flex-col gap-4" noValidate>
      <Tabs
        value={mode}
        onValueChange={(v) => {
          setMode(v as Mode);
          setError(null);
        }}
      >
        <TabsList className="w-full">
          <TabsTrigger value="code" className="flex-1">
            {t("byCode")}
          </TabsTrigger>
          <TabsTrigger value="email" className="flex-1">
            {t("byEmail")}
          </TabsTrigger>
        </TabsList>
      </Tabs>

      {mode === "code" ? (
        <>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="login-company">{t("companyName")}</Label>
            <Input
              id="login-company"
              autoComplete="organization"
              value={company}
              onChange={(e) => setCompany(e.target.value)}
              required
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="login-code">{t("employeeCode")}</Label>
            <Input
              id="login-code"
              autoComplete="username"
              autoCapitalize="characters"
              spellCheck={false}
              value={code}
              onChange={(e) => setCode(e.target.value)}
              dir="ltr"
              required
            />
          </div>
        </>
      ) : (
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="login-email">{t("email")}</Label>
          <Input
            id="login-email"
            type="email"
            autoComplete="username"
            inputMode="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
          />
        </div>
      )}

      <div className="flex flex-col gap-1.5">
        <Label htmlFor="login-password">{t("password")}</Label>
        <Input
          id="login-password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          dir="ltr"
          required
        />
      </div>

      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {t(`error.${error}${error === "invalid" ? (mode === "code" ? "Code" : "Email") : ""}`)}
        </p>
      ) : null}

      <Button type="submit" disabled={busy || !ready}>
        {busy ? <Loader2 aria-hidden className="size-4 animate-spin" /> : null}
        {t("signIn")}
      </Button>
    </form>
  );
}
