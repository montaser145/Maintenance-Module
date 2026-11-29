import type { NextRequest } from "next/server";

import { errorResponse, handleApiError, successResponse } from "@/lib/api-utils";
import { publicAdmin } from "@/lib/maintenance/public-gateway";

// =====================================================
// POST /api/maintenance/cron/sla-sweep
// =====================================================
// Every 5 minutes. Marks the SLA clocks that ran out and records a warning
// for the ones about to (once per due date) — for every company at once; the
// database function does the work and records an event for each, which the
// dispatch board and the notifications read. A work order whose clocks a hold
// has stopped is left alone. Safe to run more often or twice at once: a row
// someone else is changing is skipped until the next run.
// Auth: the same `CRON_SECRET` bearer header as the other scheduled jobs —
// see docs/coolify-scheduled-tasks.md.

export async function POST(request: NextRequest) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
      return errorResponse("Unauthorized", 401);
    }
    const { data, error } = await publicAdmin().rpc("cmms_sla_sweep");
    if (error) throw error;
    return successResponse(data);
  } catch (error) {
    return handleApiError(error);
  }
}
