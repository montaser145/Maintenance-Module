import { createBrowserClient } from "@supabase/ssr";

import type { Database } from "@/types/database";

/** The browser's Supabase client: the anon key plus the signed-in user's session. Row security applies. */
export function createClient() {
  return createBrowserClient<Database>(
    // biome-ignore lint/style/noNonNullAssertion: required env var, checked in the proxy
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    // biome-ignore lint/style/noNonNullAssertion: required env var, checked in the proxy
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
  );
}

let client: ReturnType<typeof createClient> | null = null;

/** One client per tab. */
export function getSupabaseClient() {
  if (!client) client = createClient();
  return client;
}
