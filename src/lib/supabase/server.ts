import { cookies } from "next/headers";

import { createServerClient } from "@supabase/ssr";

import type { Database } from "@/types/database";

/**
 * Supabase for server components and route handlers: the anon key plus the
 * caller's own cookie session, so row security is enforced for them exactly as
 * in the browser. This is the default client — the service-role one is for
 * deliberate system operations only.
 */
export async function createClient() {
  const cookieStore = await cookies();
  return createServerClient<Database>(
    // biome-ignore lint/style/noNonNullAssertion: required env var, checked in the proxy
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    // biome-ignore lint/style/noNonNullAssertion: required env var, checked in the proxy
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          try {
            for (const { name, value, options } of cookiesToSet) cookieStore.set(name, value, options);
          } catch {
            // Called from a server component, which cannot set cookies. The
            // proxy refreshes the session, so this is safe to ignore.
          }
        },
      },
    },
  );
}
