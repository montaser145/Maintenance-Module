import type { NextRequest } from "next/server";

import { handleApiError, successResponse } from "@/lib/api-utils";
import { maintenanceError } from "@/lib/maintenance/errors";
import {
  createUploadUrl,
  enforceRateLimits,
  isTokenShape,
  PUBLIC_LIMITS,
  publicAdmin,
  publicGate,
  resolveQr,
} from "@/lib/maintenance/public-gateway";

// =====================================================
// POST /api/maintenance/public/qr/[token]/upload-url   (no sign-in)
// =====================================================
// One signed upload URL for one photo or voice note, into the company's public
// staging folder of the private bucket, under a random name. The file is
// checked (real type from its first bytes, 5 MB at most) only when the report
// that names it is sent; an unattached upload is never shown to anyone.
// Rate limited per IP and per label. No page changes here, so the route is
// exempt from the cache-invalidation gate.

type Route = { params: Promise<{ token: string }> };

export async function POST(request: NextRequest, route: Route) {
  try {
    const { token } = await route.params;
    // A malformed token never reaches the database.
    if (!isTokenShape(token)) throw maintenanceError("NOT_FOUND");
    const admin = publicAdmin();
    // The caller is limited before the token costs a single lookup; the
    // per-label limit follows once the label is known.
    const { fingerprint } = await publicGate(admin, request);
    const target = await resolveQr(admin, token);
    await enforceRateLimits(admin, PUBLIC_LIMITS.upload(fingerprint, target.qrId));
    const upload = await createUploadUrl(admin, target.companyId, "public");
    const response = successResponse(upload, 201);
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}
