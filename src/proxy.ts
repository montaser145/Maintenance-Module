import type { NextRequest } from "next/server";

import createIntlMiddleware from "next-intl/middleware";

import { routing } from "@/i18n/routing";
import { stripLocale, updateSession } from "@/lib/supabase/middleware";

// Runs before every request (Next.js "proxy", formerly "middleware"): the
// language in the address, then the session.
const intlMiddleware = createIntlMiddleware(routing);

// Never locale-redirected: /ar/api/… or /ar/manifest.webmanifest would be a 404.
const EXCLUDED_PATHS = ["/api/", "/_next/", "/favicon.ico", "/robots.txt", "/manifest.webmanifest", "/icons/"];

function isExcludedPath(pathname: string): boolean {
  const path = stripLocale(pathname);
  return EXCLUDED_PATHS.some((p) => path.startsWith(p)) || /\.(?:svg|png|jpg|jpeg|gif|webp|ico)$/.test(pathname);
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // API routes and assets: the session only, no locale handling.
  if (isExcludedPath(pathname)) return await updateSession(request);

  // Every page lives under a locale (/ar, /en). A redirect that adds one is
  // returned as it is; the session is handled on the request that follows.
  const intlResponse = intlMiddleware(request);
  if (intlResponse.headers.get("location")) return intlResponse;

  return await updateSession(request, intlResponse);
}

export const config = {
  matcher: ["/((?!_next/static|_next/image|favicon.ico|manifest.webmanifest|.*\\.(?:svg|png|jpg|jpeg|gif|webp)$).*)"],
};
