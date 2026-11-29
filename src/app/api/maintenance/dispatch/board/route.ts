import { successResponse } from "@/lib/api-utils";
import { DISPATCH_ROLES, requireRoles } from "@/lib/maintenance/actor";
import { boardView, loadDispatchState } from "@/lib/maintenance/board";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// GET /api/maintenance/dispatch/board
// =====================================================
// The dispatch board in one read: the work orders waiting for a lead (with
// who is suggested for each), the field team with their readiness, load and
// jobs, the SLA clocks, and the settings the screen needs. Dispatch roles
// only, and only the caller's buildings. Nothing is written.
//
// `cursor` is the last event id: the screen then polls
// /api/maintenance/dispatch/events?after=<cursor> and reads the board again
// only when something happened.

export const GET = maintenanceRoute({}, async ({ admin, maint }) => {
  requireRoles(maint, DISPATCH_ROLES);
  const state = await loadDispatchState(admin, maint);
  const response = successResponse(boardView(state, maint));
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
