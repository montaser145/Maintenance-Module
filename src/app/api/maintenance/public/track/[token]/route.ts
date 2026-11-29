import type { NextRequest } from "next/server";

import { handleApiError, successResponse } from "@/lib/api-utils";
import { toTrackingDto } from "@/lib/maintenance/dto";
import { maintenanceError } from "@/lib/maintenance/errors";
import {
  assertPublicTenant,
  enforceRateLimits,
  isTokenShape,
  PUBLIC_LIMITS,
  publicAdmin,
  publicGate,
} from "@/lib/maintenance/public-gateway";

// =====================================================
// GET /api/maintenance/public/track/[token]   (no sign-in)
// =====================================================
// The visitor's own report, as exactly five fields (lib/maintenance/dto
// TrackingDto): reference, stage (received / in progress / resolved /
// closed), when it was sent, when it last changed, and the place name.
// Never: who works on it, costs, SLA, notes, reasons, internal ids.

type Route = { params: Promise<{ token: string }> };

export async function GET(request: NextRequest, route: Route) {
  try {
    const { token } = await route.params;
    if (!isTokenShape(token)) throw maintenanceError("NOT_FOUND");
    const admin = publicAdmin();
    // The caller is limited before the token costs a single lookup.
    const { fingerprint } = await publicGate(admin, request);
    await enforceRateLimits(admin, PUBLIC_LIMITS.track(fingerprint));

    const { data: req, error } = await admin
      .from("cmms_requests")
      .select("company_id, request_no, status, created_at, updated_at, location_id")
      .eq("tracking_token", token)
      .maybeSingle();
    if (error) throw error;
    if (!req) throw maintenanceError("NOT_FOUND");
    // The same rule as the report page (resolveQr): a suspended or deleted
    // company, or one without the maintenance add-on, has no public pages.
    await assertPublicTenant(admin, req.company_id as string);
    const { data: loc, error: locError } = await admin
      .from("cmms_locations")
      .select("name")
      .eq("company_id", req.company_id)
      .eq("id", req.location_id)
      .maybeSingle();
    if (locError) throw locError;

    const response = successResponse(
      toTrackingDto({
        request_no: req.request_no,
        status: req.status,
        created_at: req.created_at,
        updated_at: req.updated_at,
        location_name: loc?.name ?? null,
      }),
    );
    response.headers.set("Cache-Control", "no-store");
    return response;
  } catch (error) {
    return handleApiError(error);
  }
}
