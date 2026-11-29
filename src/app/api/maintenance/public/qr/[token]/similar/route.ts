import type { NextRequest } from "next/server";

import { z } from "zod";

import { handleApiError, successResponse, validateBody } from "@/lib/api-utils";
import { maintenanceError } from "@/lib/maintenance/errors";
import {
  enforceRateLimits,
  findSimilar,
  isTokenShape,
  PUBLIC_LIMITS,
  publicAdmin,
  publicGate,
  resolveQr,
} from "@/lib/maintenance/public-gateway";

// =====================================================
// POST /api/maintenance/public/qr/[token]/similar   (no sign-in)
// =====================================================
// { fault_type_id? } → { already_reported: boolean }
// Lets the page say "this was already reported — you can still add yours".
// Only a yes/no leaves: no count, no time, no description, no reference.
// (POST so the body stays out of logs and caches; it changes nothing, so it
// is exempt from the cache-invalidation gate.)

type Route = { params: Promise<{ token: string }> };
const bodySchema = z.object({ fault_type_id: z.string().uuid().nullable().optional() }).strict();

export async function POST(request: NextRequest, route: Route) {
  try {
    const { token } = await route.params;
    // A malformed token never reaches the database.
    if (!isTokenShape(token)) throw maintenanceError("NOT_FOUND");
    const body = validateBody(bodySchema, await request.json().catch(() => ({})));
    const admin = publicAdmin();
    // The caller is limited before the token costs a single lookup; the
    // per-label limit follows once the label is known.
    const { fingerprint } = await publicGate(admin, request);
    const target = await resolveQr(admin, token);
    await enforceRateLimits(admin, PUBLIC_LIMITS.similar(fingerprint, target.qrId));
    const similar = await findSimilar(admin, target, body.fault_type_id ?? null);
    return successResponse({ already_reported: similar.count > 0 });
  } catch (error) {
    return handleApiError(error);
  }
}
