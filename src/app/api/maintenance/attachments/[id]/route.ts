import { z } from "zod";

import { successResponse } from "@/lib/api-utils";
import { loadRequestFor, loadWorkOrderFor } from "@/lib/maintenance/access";
import { maintenanceError } from "@/lib/maintenance/errors";
import { ATTACHMENTS_BUCKET } from "@/lib/maintenance/public-gateway";
import { maintenanceRoute } from "@/lib/maintenance/route";

// =====================================================
// GET /api/maintenance/attachments/[id]
// =====================================================
// A signed URL valid for 5 minutes, for someone who may see the request or
// work order the file belongs to. The bucket is private: there is no other
// way to read a file.

const paramsSchema = z.object({ id: z.string().uuid() });
const SIGNED_SECONDS = 300;

export const GET = maintenanceRoute({ paramsSchema }, async ({ admin, maint, params }) => {
  const { data: file, error } = await admin
    .from("cmms_attachments")
    .select("id, request_id, work_order_id, storage_path, kind, mime_type")
    .eq("company_id", maint.companyId)
    .eq("id", params.id)
    .maybeSingle();
  if (error) throw error;
  if (!file) throw maintenanceError("NOT_FOUND");
  if (file.work_order_id) await loadWorkOrderFor(admin, maint, file.work_order_id);
  else if (file.request_id) await loadRequestFor(admin, maint, file.request_id);
  else throw maintenanceError("NOT_FOUND");

  const { data: signed, error: signError } = await admin.storage
    .from(ATTACHMENTS_BUCKET)
    .createSignedUrl(file.storage_path, SIGNED_SECONDS);
  if (signError || !signed) throw signError ?? new Error("Could not sign the file");
  const response = successResponse({
    url: signed.signedUrl,
    expires_in: SIGNED_SECONDS,
    kind: file.kind,
    mime_type: file.mime_type,
  });
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});
