import { successResponse } from "@/lib/api-utils";
import { DISPATCH_ROLES, requireRoles } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// GET /api/maintenance/dispatch/events?after=<event id>
// =====================================================
// "Has anything happened since I last read the board?" — the cheap question
// the board asks every few seconds instead of reading everything again.
// Answers the newest event id of the company and whether it is past `after`.
// No event content travels here (events carry no building, so their details
// are only ever shown through the board, which filters by the caller's
// buildings). Dispatch roles only.

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  requireRoles(maint, DISPATCH_ROLES);
  const raw = new URL(request.url).searchParams.get("after") ?? "0";
  if (!/^\d{1,18}$/.test(raw)) throw maintenanceError("VALIDATION", "after must be an event id");
  const after = Number(raw);
  const { data, error } = await admin
    .from("cmms_events")
    .select("id")
    .eq("company_id", maint.companyId)
    .order("id", { ascending: false })
    .limit(1);
  if (error) throw error;
  const cursor = Number(((data ?? []) as { id: number }[])[0]?.id ?? 0);
  const response = successResponse({ cursor, changed: cursor > after });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
