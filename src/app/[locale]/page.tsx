import { setRequestLocale } from "next-intl/server";

import { redirect } from "@/i18n/navigation";

// The app has no public home page: /ar goes to the dashboard, and the
// proxy sends anyone who is not signed in to the sign-in page from there.
export default async function Home({ params }: { params: Promise<{ locale: string }> }) {
  const { locale } = await params;
  setRequestLocale(locale);
  redirect({ href: "/dashboard", locale });
}
