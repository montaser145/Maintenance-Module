import { z } from "zod";

import { successResponse } from "@/lib/api-utils";
import { loadRequestFor } from "@/lib/maintenance/access";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { REQUEST_NAMES } from "@/lib/maintenance/selects";

// =====================================================
// GET /api/maintenance/requests/[id]
// =====================================================
// One request with its files, the work orders it is linked to, and the names
// of its place, asset, fault type and (internal) reporter. Managers
// (their buildings), the employee who sent it, or a technician on a linked
// work order. The visitor's phone number is for managers only.

const paramsSchema = z.object({ id: z.string().uuid() });

export const GET = maintenanceRoute({ paramsSchema }, async ({ admin, db, maint, params }) => {
  const { req, viewer } = await loadRequestFor(admin, maint, params.id);
  const [filesRes, linksRes, namesRes] = await Promise.all([
    admin
      .from("cmms_attachments")
      .select("id, kind, tag, mime_type, size_bytes, is_public_upload, created_at")
      .eq("company_id", maint.companyId)
      .eq("request_id", params.id)
      .order("created_at"),
    db
      .from("cmms_request_work_orders")
      .select(
        "relation_role, linked_at, cmms_work_orders!cmms_request_work_orders_wo_fk!inner(id, wo_no, title, status, priority)",
      )
      .eq("company_id", maint.companyId)
      .eq("request_id", params.id),
    admin
      .from("cmms_requests")
      .select(`${REQUEST_NAMES}, reporter:employees!cmms_requests_reporter_fk(first_name, last_name)`)
      .eq("company_id", maint.companyId)
      .eq("id", params.id)
      .maybeSingle(),
  ]);
  if (filesRes.error) throw filesRes.error;
  if (linksRes.error) throw linksRes.error;
  if (namesRes.error) throw namesRes.error;

  const { submitter_fingerprint: _fp, tracking_token: _tt, ...rest } = req;
  const request =
    viewer === "manager" ? rest : { ...rest, reporter_phone: undefined, rejection_reason: rest.rejection_reason };
  return successResponse({
    request,
    names: namesRes.data ?? null,
    viewer,
    attachments: filesRes.data ?? [],
    work_orders: linksRes.data ?? [],
  });
});
