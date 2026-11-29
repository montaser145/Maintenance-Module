import type { NextResponse } from "next/server";

import type { z } from "zod";

import { ApiError } from "@/lib/api-utils";
import type { AuthContext } from "@/lib/auth/types";
import { withAuth } from "@/lib/auth/with-auth";

import { loadMaintenanceActor, type MaintenanceActor } from "./actor";

// =====================================================
// Internal maintenance routes
// =====================================================
// withAuth (signed in, an account that may use the app, validated body and
// params) + the maintenance guard (access on, roles, building scope). The
// handler gets the service-role client and the resolved actor; it must still
// ask for the roles it needs and check each record's building (requireRoles /
// requireSite).

export interface MaintenanceContext<TBody, TParams extends Record<string, string>> extends AuthContext<TBody, TParams> {
  maint: MaintenanceActor;
}

export function maintenanceRoute<TBody = undefined, TParams extends Record<string, string> = Record<string, string>>(
  options: { bodySchema?: z.ZodType<TBody>; paramsSchema?: z.ZodType<TParams> },
  handler: (ctx: MaintenanceContext<TBody, TParams>) => Promise<NextResponse | Response>,
) {
  return withAuth<TBody, TParams>(options, async (ctx) => {
    const maint = await loadMaintenanceActor(ctx);
    return handler({ ...ctx, maint });
  });
}

/** `?expected_version=` / body field → integer, or a 400. */
export function versionOf(value: unknown): number | null {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new ApiError(400, "expected_version must be a positive integer");
  return n;
}
