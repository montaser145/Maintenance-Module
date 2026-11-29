import { z } from "zod";

import { invalidatePaths } from "@/lib/api/revalidate";
import { CodedApiError, successResponse } from "@/lib/api-utils";
import { DISPATCH_ROLES, inScope, requireRoles } from "@/lib/maintenance/actor";
import { loadDispatchState, planView, queueOf } from "@/lib/maintenance/board";
import { coversSite } from "@/lib/maintenance/dispatch-plan";
import { MAINTENANCE_ERRORS, maintenanceError } from "@/lib/maintenance/errors";
import { maintenanceRoute } from "@/lib/maintenance/route";
import { MAINTENANCE_PATHS, maintenanceRpc, readIdempotencyKey } from "@/lib/maintenance/rpc";

// =====================================================
// GET / POST /api/maintenance/dispatch/plan
// =====================================================
// Handing out several work orders at once, in two steps.
//
// GET  ?ids=<id,id,...>   (no ids = the whole queue)
//   The plan, nothing saved: for each work order, most urgent first, who
//   would get it — each pick counted against that person for the next one, so
//   the load is spread and nobody is planned above a full load. Every item
//   carries the version it was planned on.
//
// POST { items: [{ work_order_id, employee_id, expected_version }] }
//   Applies a plan the dispatcher has seen and confirmed. Each work order is
//   assigned on its own: one that changed since the plan (someone assigned
//   it, put it on hold, closed it) is refused with its own reason and the
//   rest still go through. Nobody unavailable is assigned this way — that
//   takes the single assignment with a manager's written reason.
//   Optional Idempotency-Key header (each item uses "<key>:<work order id>").

const MAX_ITEMS = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const GET = maintenanceRoute({}, async ({ admin, maint, request }) => {
  requireRoles(maint, DISPATCH_ROLES);
  const raw = new URL(request.url).searchParams.get("ids");
  const ids = raw ? raw.split(",").filter(Boolean) : null;
  if (ids && (ids.length > MAX_ITEMS || ids.some((id) => !UUID.test(id)))) {
    throw maintenanceError("VALIDATION", `ids must be at most ${MAX_ITEMS} work order ids`);
  }
  const state = await loadDispatchState(admin, maint);
  const response = successResponse(planView(state, ids ?? undefined));
  response.headers.set("Cache-Control", "private, no-store");
  return response;
});

const applySchema = z
  .object({
    items: z
      .array(
        z
          .object({
            work_order_id: z.string().uuid(),
            employee_id: z.string().uuid(),
            expected_version: z.number().int().positive(),
          })
          .strict(),
      )
      .min(1)
      .max(MAX_ITEMS),
  })
  .strict()
  .refine((b) => new Set(b.items.map((i) => i.work_order_id)).size === b.items.length, {
    message: "A work order is listed twice",
  });

type Outcome =
  | "assigned"
  /** Not waiting any more: it has a lead, or it left the caller's queue. */
  | "not_waiting"
  /** The work order changed since the plan was made. */
  | "stale"
  | "invalid_state"
  /** Not on the field team for this building. */
  | "not_eligible"
  /** Unavailable now: needs the single assignment with a manager's reason. */
  | "unavailable";

export const POST = maintenanceRoute({ bodySchema: applySchema }, async ({ admin, maint, body, request }) => {
  requireRoles(maint, DISPATCH_ROLES);
  const key = readIdempotencyKey(request);
  // One read of the queue and the team, as they are now.
  const state = await loadDispatchState(admin, maint);
  const waiting = new Map(queueOf(state).map((w) => [w.id, w]));
  const team = new Map(state.team.map((m) => [m.employee_id, m]));

  const results: {
    work_order_id: string;
    employee_id: string;
    outcome: Outcome;
    assignment_id?: string;
    version?: number;
  }[] = [];
  for (const item of body.items) {
    const base = { work_order_id: item.work_order_id, employee_id: item.employee_id };
    const wo = waiting.get(item.work_order_id);
    if (!wo || !inScope(maint, wo.site_id)) {
      results.push({ ...base, outcome: "not_waiting" });
      continue;
    }
    const member = team.get(item.employee_id);
    if (!member || !coversSite(member, wo.site_id)) {
      results.push({ ...base, outcome: "not_eligible" });
      continue;
    }
    if (member.readiness === "unavailable") {
      results.push({ ...base, outcome: "unavailable" });
      continue;
    }
    try {
      const done = await maintenanceRpc(
        admin,
        "cmms_rpc_manage_assignment",
        {
          p_work_order_id: wo.id,
          p_action: "assign",
          p_employee_id: member.employee_id,
          p_expected_version: item.expected_version,
          p_assignment_role: "lead",
          p_is_override: false,
          p_override_reason: null,
          p_reason: null,
        },
        maint,
        key ? `${key}:${wo.id}`.slice(0, 200) : null,
      );
      results.push({
        ...base,
        outcome: "assigned",
        assignment_id: done.assignment_id as string | undefined,
        version: done.version as number | undefined,
      });
    } catch (e) {
      // One work order changing under the plan is that item's answer, not a failed request.
      const code = e instanceof CodedApiError ? e.envelope.code : null;
      if (code === MAINTENANCE_ERRORS.STALE.code) results.push({ ...base, outcome: "stale" });
      else if (code === MAINTENANCE_ERRORS.INVALID_STATE.code) results.push({ ...base, outcome: "invalid_state" });
      else if (code === MAINTENANCE_ERRORS.VALIDATION.code) results.push({ ...base, outcome: "not_eligible" });
      else throw e;
    }
  }

  invalidatePaths(MAINTENANCE_PATHS);
  return successResponse({
    results,
    assigned: results.filter((r) => r.outcome === "assigned").length,
    refused: results.filter((r) => r.outcome !== "assigned").length,
  });
});
