import type { NextRequest } from "next/server";

import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { handleApiError, successResponse, validateBody } from "@/lib/api-utils";
import { requestReference } from "@/lib/maintenance/dto";
import { maintenanceError, throwDatabaseError } from "@/lib/maintenance/errors";
import { ATTACHMENT_TAGS } from "@/lib/maintenance/files";
import {
  enforceRateLimits,
  findSimilar,
  inspectPublicUploads,
  isTokenShape,
  PUBLIC_LIMITS,
  publicAdmin,
  publicGate,
  resolveQr,
  verifyTurnstile,
} from "@/lib/maintenance/public-gateway";
import { MAINTENANCE_PATHS, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// POST /api/maintenance/public/qr/[token]/requests   (no sign-in)
// =====================================================
// A visitor reports a fault from a scanned label.
//   { severity, fault_type_id?, description?, name?, phone?,
//     files?: [ { path, tag? } ] (≤ 3), turnstile_token?, website? }
// • The place and the asset come from the label — never from the body. Any
//   location / asset / company id sent is refused by the strict schema.
// • `website` is a honeypot: a real person never fills it; a bot that does is
//   answered as if it worked and nothing is stored.
// • Rate limits per hashed IP and per label; Turnstile when configured.
// • Answer: the reference number and the tracking token — nothing else.

type Route = { params: Promise<{ token: string }> };

const bodySchema = z
  .object({
    severity: z.enum(["low", "medium", "high", "safety"]),
    fault_type_id: z.string().uuid().nullable().optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    name: z.string().trim().max(100).nullable().optional(),
    phone: z
      .string()
      .trim()
      .regex(/^[+0-9 ()-]{6,30}$/)
      .nullable()
      .optional(),
    files: z
      .array(z.object({ path: z.string().min(1).max(300), tag: z.enum(ATTACHMENT_TAGS).optional() }).strict())
      .max(3)
      .optional(),
    turnstile_token: z.string().max(4096).nullable().optional(),
    website: z.string().max(200).optional(),
  })
  .strict();

export async function POST(request: NextRequest, route: Route) {
  try {
    const { token } = await route.params;
    // A malformed token never reaches the database.
    if (!isTokenShape(token)) throw maintenanceError("NOT_FOUND");
    const body = validateBody(bodySchema, await request.json().catch(() => ({})));
    const admin = publicAdmin();
    // The caller is limited before the token costs a single lookup; the
    // per-label limits follow once the label is known.
    const { ip, fingerprint } = await publicGate(admin, request);
    const target = await resolveQr(admin, token);
    await enforceRateLimits(admin, PUBLIC_LIMITS.report(fingerprint, target.qrId));

    // Honeypot: look successful, store nothing.
    if (body.website && body.website.trim() !== "") {
      return successResponse({ reference: requestReference(0), tracking_token: null }, 201);
    }
    const key = readIdempotencyKey(request);
    const { turnstile_token: _challenge, website: _trap, ...intent } = body;
    if (!key || !z.string().uuid().safeParse(key).success)
      throw maintenanceError("VALIDATION", "A UUID submission key is required");
    {
      const previous = await admin.rpc("cmms_public_replay", { c: target.companyId, q: target.qrId, k: key, intent });
      if (previous.error) throwDatabaseError(previous.error);
      if (previous.data) return receipt(previous.data);
    }
    await verifyTurnstile(body.turnstile_token, ip);

    if (body.fault_type_id) {
      const { data: trade, error } = await admin
        .from("cmms_trades")
        .select("id")
        .eq("company_id", target.companyId)
        .eq("id", body.fault_type_id)
        .eq("is_active", true)
        .maybeSingle();
      if (error) throw error;
      if (!trade) throw maintenanceError("VALIDATION", "Unknown fault type");
    }

    // Files are checked before anything is saved.
    const files = await inspectPublicUploads(admin, target.companyId, body.files ?? []);
    const similar = await findSimilar(admin, target, body.fault_type_id ?? null);
    const { data: created, error } = await admin.rpc("cmms_public_submit", {
      c: target.companyId,
      q: target.qrId,
      k: key,
      intent,
      record: { location_id: target.locationId, asset_id: target.assetId, fingerprint, duplicate: similar.latestId },
      files,
    });
    if (error?.code === "23505" && error.message.includes("cmms_attachments_path_key"))
      throw maintenanceError("BAD_FILE", "This upload was already used");
    if (error) throwDatabaseError(error);

    invalidatePaths(MAINTENANCE_PATHS);
    return receipt(created);
  } catch (error) {
    return handleApiError(error);
  }
}

function receipt(created: { request_no: number; tracking_token: string }) {
  const response = successResponse(
    { reference: requestReference(created.request_no), tracking_token: created.tracking_token },
    201,
  );
  response.headers.set("Cache-Control", "no-store");
  return response;
}
