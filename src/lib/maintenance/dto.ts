import { hasAnyRole, type MaintenanceActor, REGISTRY_ROLES } from "./actor";

// =====================================================
// What may leave the API
// =====================================================

export interface LaborCostRow {
  work_log_id: string;
  hourly_rate_snapshot: number;
  rate_source: string;
  currency: string;
  exchange_rate_snapshot: number;
  labor_cost: number | null;
}

/**
 * Labour cost rows the caller may see: maintenance managers and admins.
 * Everyone else gets none — not zeros. (Labour is priced at an operational
 * hourly rate; there is no salary behind any of these rows.)
 */
export function visibleLaborCosts<T extends Pick<LaborCostRow, "rate_source">>(
  actor: MaintenanceActor,
  rows: readonly T[],
): T[] {
  return hasAnyRole(actor, REGISTRY_ROLES) ? [...rows] : [];
}

// ── Public tracking page ──────────────────────────────────────────────────
// Exactly these fields, built field by field: no technician, no cost, no SLA,
// no internal note or reason, no id other than the reference number.

export type TrackingStage = "received" | "in_progress" | "resolved" | "closed";

export interface TrackingDto {
  reference: string;
  stage: TrackingStage;
  submitted_at: string;
  updated_at: string;
  location: string | null;
}

export function trackingStage(status: string): TrackingStage {
  switch (status) {
    case "in_progress":
      return "in_progress";
    case "resolved":
      return "resolved";
    case "rejected":
      return "closed";
    default:
      return "received";
  }
}

export function requestReference(requestNo: number): string {
  return `REQ-${String(requestNo).padStart(5, "0")}`;
}

export function workOrderReference(woNo: number): string {
  return `WO-${String(woNo).padStart(5, "0")}`;
}

export function toTrackingDto(row: {
  request_no: number;
  status: string;
  created_at: string;
  updated_at: string;
  location_name: string | null;
}): TrackingDto {
  return {
    reference: requestReference(row.request_no),
    stage: trackingStage(row.status),
    submitted_at: row.created_at,
    updated_at: row.updated_at,
    location: row.location_name,
  };
}
