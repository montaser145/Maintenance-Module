import type { NextRequest } from "next/server";

import { errorResponse, handleApiError, successResponse } from "@/lib/api-utils";
import { cleanupStaleUploads, publicAdmin } from "@/lib/maintenance/public-gateway";

// =====================================================
// POST /api/maintenance/cron/housekeeping
// =====================================================
// Daily. Deletes maintenance uploads never attached to a request or work order
// within 24 hours (public QR page and staff alike), and clears old rate-limit
// windows and idempotency keys. Attached files are never touched.
// Auth: the same `CRON_SECRET` bearer header as the other scheduled jobs —
// see docs/coolify-scheduled-tasks.md.

export async function POST(request: NextRequest) {
  try {
    const cronSecret = process.env.CRON_SECRET;
    if (!cronSecret || request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
      return errorResponse("Unauthorized", 401);
    }
    const result = await cleanupStaleUploads(publicAdmin());
    return successResponse(result);
  } catch (error) {
    return handleApiError(error);
  }
}
