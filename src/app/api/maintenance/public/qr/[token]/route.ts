import type { NextRequest } from "next/server";

import { handleApiError, successResponse } from "@/lib/api-utils";
import { maintenanceError } from "@/lib/maintenance/errors";
import {
  enforceRateLimits,
  isTokenShape,
  PUBLIC_LIMITS,
  publicAdmin,
  publicGate,
  publicTrades,
  resolveQr,
  turnstileSiteKey,
} from "@/lib/maintenance/public-gateway";

// =====================================================
// GET /api/maintenance/public/qr/[token]   (no sign-in)
// =====================================================
// What the report page needs to show for a scanned label: the place (and the
// asset), the fault types to pick from, and the Turnstile site key when the
// human check is on. Nothing internal: no ids except the fault types', no
// people, no open work. 404 for an unknown label, 410 for a retired one.

type Route = { params: Promise<{ token: string }> };

export async function GET(request: NextRequest, route: Route) {
  try {
    const { token } = await route.params;
    // A malformed token never reaches the database.
    if (!isTokenShape(token)) throw maintenanceError("NOT_FOUND");
    const admin = publicAdmin();
    // The caller is limited before the token costs a single lookup.
    const { fingerprint } = await publicGate(admin, request);
    await enforceRateLimits(admin, PUBLIC_LIMITS.view(fingerprint));
    const target = await resolveQr(admin, token);
    const trades = await publicTrades(admin, target.companyId);
    const response = successResponse({
      company: target.companyName,
      place: target.locationPath,
      asset: target.assetName,
      fault_types: trades,
      severities: ["low", "medium", "high", "safety"],
      turnstile_site_key: turnstileSiteKey(),
    });
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}
