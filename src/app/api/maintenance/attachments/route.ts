import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { successResponse } from "@/lib/api-utils";
import { hasAcceptedAssignment, loadRequestFor, loadWorkOrderFor } from "@/lib/maintenance/access";
import { DISPATCH_ROLES, hasAnyRole } from "@/lib/maintenance/actor";
import { maintenanceError } from "@/lib/maintenance/errors";
import { ATTACHMENT_TAGS, isStagingPathFor, MAX_ATTACHMENT_BYTES } from "@/lib/maintenance/files";
import { inspectUpload } from "@/lib/maintenance/public-gateway";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/attachments
// =====================================================
// { path, tag, request_id? | work_order_id?, cost_id? }
// Attach a file uploaded through /attachments/upload-url:
//   • the path must be one of this company's staff staging names;
//   • the file's real type is read from its first bytes (photo, voice note,
//     or PDF); anything else, or over 10 MB, is deleted and refused;
//   • the caller must be allowed to add to that request / work order: the
//     request's sender or a manager; for a work order, the technician working
//     it or dispatch roles.
// A path can be attached once.

const bodySchema = z
  .object({
    path: z.string().min(1).max(300),
    tag: z.enum(ATTACHMENT_TAGS),
    request_id: z.string().uuid().optional(),
    work_order_id: z.string().uuid().optional(),
    cost_id: z.string().uuid().optional(),
  })
  .strict()
  .refine((b) => Boolean(b.request_id) !== Boolean(b.work_order_id), {
    message: "Attach to one request or one work order",
  });

export const POST = maintenanceRoute({ bodySchema }, async ({ admin, maint, body }) => {
  if (!isStagingPathFor(body.path, maint.companyId, "staff")) throw maintenanceError("BAD_FILE", "Unknown upload");

  let cycleNo: number | null = null;
  if (body.work_order_id) {
    const { wo, viewer } = await loadWorkOrderFor(admin, maint, body.work_order_id);
    const may =
      (viewer === "manager" && hasAnyRole(maint, DISPATCH_ROLES)) ||
      (await hasAcceptedAssignment(admin, maint, body.work_order_id));
    if (!may) throw maintenanceError("FORBIDDEN");
    cycleNo = wo.current_cycle_no;
    if (body.cost_id) {
      const { data: cost, error } = await admin
        .from("cmms_wo_costs")
        .select("id")
        .eq("company_id", maint.companyId)
        .eq("work_order_id", body.work_order_id)
        .eq("id", body.cost_id)
        .maybeSingle();
      if (error) throw error;
      if (!cost) throw maintenanceError("NOT_FOUND");
    }
  } else {
    const { viewer } = await loadRequestFor(admin, maint, body.request_id as string);
    if (viewer === "technician") throw maintenanceError("FORBIDDEN");
    if (body.cost_id) throw maintenanceError("VALIDATION", "A cost belongs to a work order");
  }

  const file = await inspectUpload(admin, body.path, { maxBytes: MAX_ATTACHMENT_BYTES, allowDocuments: true });
  const { data, error } = await admin
    .from("cmms_attachments")
    .insert({
      company_id: maint.companyId,
      request_id: body.request_id ?? null,
      work_order_id: body.work_order_id ?? null,
      cycle_no: cycleNo,
      cost_id: body.cost_id ?? null,
      storage_path: body.path,
      kind: file.kind,
      tag: body.tag,
      mime_type: file.mime,
      size_bytes: file.size,
      uploaded_by: maint.userId,
      uploaded_by_employee_id: maint.employeeId,
    })
    .select("id, kind, tag, mime_type, size_bytes, cycle_no, created_at")
    .single();
  if (error?.code === "23505" && error.message.includes("cmms_attachments_path_key"))
    throw maintenanceError("BAD_FILE", "This upload was already used");
  if (error) throw error;

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({ attachment: data }, 201);
});
