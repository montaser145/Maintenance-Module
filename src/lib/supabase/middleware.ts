import { type NextRequest, NextResponse } from "next/server";

import { createServerClient } from "@supabase/ssr";

/** Strip the locale prefix: /ar/dashboard → /dashboard. */
export function stripLocale(pathname: string): string {
  return pathname.replace(/^\/(ar|en)(\/|$)/, "/");
}

/** The locale an address asks for; Arabic when it names none. */
export function localeOf(pathname: string): string {
  return pathname.match(/^\/(ar|en)(\/|$)/)?.[1] ?? "ar";
}

/** Pages only a signed-in person may open. */
export function isProtectedPath(pathname: string): boolean {
  const path = stripLocale(pathname);
  return path === "/dashboard" || path.startsWith("/dashboard/");
}

/** Pages a signed-in person has no use for. */
export function isSignInPath(pathname: string): boolean {
  return stripLocale(pathname).replace(/\/$/, "") === "/auth/login";
}

/**
 * Refreshes the Supabase session on every request and keeps signed-out people
 * out of the app (and signed-in people out of the sign-in page). Who may do
 * WHAT is decided again by each API route — this is only the front door.
 */
export async function updateSession(request: NextRequest, existingResponse?: NextResponse) {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY must be set");
  }

  let response = existingResponse ?? NextResponse.next({ request });

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        if (!existingResponse) response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
      },
    },
  });

  // getUser() can throw (not only return an error) on a malformed refresh
  // cookie: treat that as signed out and drop the bad cookies, so the browser
  // does not loop on them.
  let signedIn = false;
  try {
    const { data } = await supabase.auth.getUser();
    signedIn = Boolean(data.user);
  } catch {
    for (const c of request.cookies.getAll()) {
      if (c.name.startsWith("sb-")) response.cookies.delete(c.name);
    }
  }

  const { pathname } = request.nextUrl;
  const redirectTo = (path: string) => {
    const url = request.nextUrl.clone();
    url.pathname = `/${localeOf(pathname)}${path}`;
    url.search = "";
    const redirect = NextResponse.redirect(url);
    // Keep any refreshed session cookies on the redirect.
    for (const c of response.cookies.getAll()) redirect.cookies.set(c);
    return redirect;
  };

  if (!signedIn && isProtectedPath(pathname)) return redirectTo("/auth/login");
  if (signedIn && isSignInPath(pathname)) return redirectTo("/dashboard");
  return response;
}
