import type { NextRequest, NextResponse } from "next/server";

import type { SupabaseClient } from "@supabase/supabase-js";
import type { z } from "zod";

import { ApiError, CodedApiError, errorResponse, handleApiError, validateBody } from "@/lib/api-utils";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

import { AccountReadError, readAccount } from "./account";
import { clientIp } from "./client-ip";
import type { AccountBlock, AuthContext } from "./types";

// =====================================================
// withAuth — the front of every API route
// =====================================================
// In order, before the handler sees anything:
//   1. signed in (the session cookie, checked with Supabase);
//   2. the account may use the app: it belongs to an active company, and the
//      person behind it (if any) is still active — from the live rows;
//   3. the params and the body match their schemas.
// The handler then gets the service-role client and who is asking. It must
// still decide what THIS caller may do, and filter every query by company.
//
// Refusals: 401 not signed in · 403 the account is blocked (errorCode
// ACCOUNT_BLOCKED, with why) · 400 a malformed body or params · 503 the
// account could not be checked just now (retriable).

interface WithAuthOptions<TBody, TParams> {
  bodySchema?: z.ZodType<TBody>;
  paramsSchema?: z.ZodType<TParams>;
}

// Next 16: a route handler takes exactly (request, { params: Promise }).
type RouteContext = { params: Promise<Record<string, string>> };

export const accountBlocked = (reason: AccountBlock) =>
  new CodedApiError(
    {
      code: "ACCOUNT_BLOCKED",
      messageKey: `auth.blocked.${reason}`,
      fallback: "This account cannot use the app",
      params: { reason },
    },
    403,
  );

export function withAuth<TBody = undefined, TParams extends Record<string, string> = Record<string, string>>(
  options: WithAuthOptions<TBody, TParams>,
  handler: (ctx: AuthContext<TBody, TParams>) => Promise<NextResponse | Response>,
): (request: NextRequest, route: RouteContext) => Promise<NextResponse | Response> {
  return async function authorizedHandler(request, route) {
    try {
      // 1. Signed in.
      const db = await createClient();
      const { data, error } = await db.auth.getUser();
      if (error || !data.user) return errorResponse("Unauthorized", 401);

      // 2. The account, from the live rows.
      const admin = createAdminClient() as unknown as SupabaseClient;
      let account: Awaited<ReturnType<typeof readAccount>>;
      try {
        account = await readAccount(admin, data.user.id);
      } catch (e) {
        if (e instanceof AccountReadError) {
          console.error("[auth]", e.message, e.cause);
          return errorResponse("Could not check the account; try again", 503);
        }
        throw e;
      }
      if (!account.ok) throw accountBlocked(account.reason);
      const companyId = account.claims.company_id;
      if (!companyId) throw accountBlocked("no_company");

      // 3. Params, then body.
      const rawParams: Record<string, string> = (await route.params) ?? {};
      const params = options.paramsSchema ? validateBody(options.paramsSchema, rawParams) : (rawParams as TParams);
      let body = undefined as TBody;
      if (options.bodySchema) {
        let json: unknown;
        try {
          json = await request.json();
        } catch {
          throw new ApiError(400, "The request body is not valid JSON");
        }
        body = validateBody(options.bodySchema, json);
      }

      return await handler({
        db: db as unknown as SupabaseClient,
        admin,
        claims: { ...account.claims, company_id: companyId },
        userId: data.user.id,
        actor: { ip: clientIp(request.headers), userAgent: request.headers.get("user-agent") },
        body,
        params,
        request,
      });
    } catch (error) {
      return handleApiError(error);
    }
  };
}
