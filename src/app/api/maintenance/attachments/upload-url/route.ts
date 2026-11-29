import { successResponse } from "@/lib/api-utils";
import { isCurrentEmployee } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { createUploadUrl } from "@/lib/maintenance/public-gateway";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// POST /api/maintenance/attachments/upload-url
// =====================================================
// A one-time signed URL to upload one file into the company's staging area of
// the private bucket. Nothing is attached yet: POST /attachments then checks
// the file's real type and links it to a request or work order. Files are
// compressed on the phone before upload. No page changes here, so the route
// is exempt from the cache-invalidation gate.

export const POST = maintenanceRoute({}, async ({ admin, maint }) => {
  if (maint.roles.size === 0 && !(await isCurrentEmployee(admin, maint))) throw maintenanceError("FORBIDDEN");
  const upload = await createUploadUrl(admin, maint.companyId, "staff");
  return successResponse(upload, 201);
});
