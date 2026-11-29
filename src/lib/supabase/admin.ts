import "server-only";

import { createClient } from "@supabase/supabase-js";

import type { Database } from "@/types/database";

/**
 * The service-role client: it bypasses row security. Server code only (the
 * import above breaks the build if this file reaches a browser bundle), and
 * only after the caller has been checked — every route goes through
 * lib/auth/with-auth or lib/maintenance/route before it gets one.
 */
export function createAdminClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set");
  return createClient<Database>(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}
