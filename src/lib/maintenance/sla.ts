// =====================================================
// What the SLA says about a work order right now
// =====================================================
// Pure, shared by the server and the screens. The database keeps the due
// dates and the verdicts (migration 20261127000001); this only reads them:
// which clock is the one to show, how long is left, and whether to worry.
//
//   none         no SLA (the work order predates it, or is not approved yet)
//   paused       a hold stops the clocks — `provisional` while that hold still
//                waits for a manager's approval
//   response     waiting to be accepted: time left to respond
//   restoration  accepted / in progress: time left to finish the work
//   done         both clocks have their verdict
//
// A breach the sweep has not marked yet (it runs every few minutes) is still
// shown as late: the due date has passed.

export interface SlaFields {
  sla_started_at: string | null;
  sla_paused_at: string | null;
  sla_pause_provisional: boolean | null;
  response_due_at: string | null;
  restoration_due_at: string | null;
  /** null = still running (or no target); false = met; true = breached. */
  response_breached: boolean | null;
  restoration_breached: boolean | null;
  sla_response_minutes: number | null;
  sla_restoration_minutes: number | null;
  work_completed_at?: string | null;
}

export const SLA_FIELDS =
  "sla_started_at, sla_paused_at, sla_pause_provisional, response_due_at, restoration_due_at, response_breached, restoration_breached, sla_response_minutes, sla_restoration_minutes";

export type SlaClock = "response" | "restoration";
export type SlaLevel = "ok" | "warning" | "late";

export type SlaView =
  | { state: "none" }
  | { state: "paused"; provisional: boolean; since: string; response_breached: boolean; restoration_breached: boolean }
  | {
      state: SlaClock;
      due_at: string;
      /** Seconds left; negative once the due date has passed. */
      remaining_seconds: number;
      level: SlaLevel;
      /** The response was late (shown beside the restoration clock). */
      response_breached: boolean;
    }
  | { state: "done"; response_breached: boolean; restoration_breached: boolean };

/** The default share of the target after which a clock turns to "warning" (cmms_settings.sla_warning_percent). */
export const DEFAULT_SLA_WARNING_PERCENT = 75;

export function slaView(wo: SlaFields, now: Date | string, warningPercent = DEFAULT_SLA_WARNING_PERCENT): SlaView {
  if (!wo.sla_started_at) return { state: "none" };
  const at = typeof now === "string" ? new Date(now) : now;
  const responseLate = wo.response_breached === true;
  const restorationLate = wo.restoration_breached === true;
  if (wo.sla_paused_at) {
    return {
      state: "paused",
      provisional: wo.sla_pause_provisional === true,
      since: wo.sla_paused_at,
      response_breached: responseLate,
      restoration_breached: restorationLate,
    };
  }
  const clock = (which: SlaClock, dueAt: string, minutes: number | null): SlaView => {
    const remaining = Math.round((new Date(dueAt).getTime() - at.getTime()) / 1000);
    const warnBelow = minutes ? minutes * 60 * (1 - warningPercent / 100) : 0;
    return {
      state: which,
      due_at: dueAt,
      remaining_seconds: remaining,
      level: remaining <= 0 ? "late" : remaining <= warnBelow ? "warning" : "ok",
      response_breached: responseLate,
    };
  };
  if (wo.response_breached === null && wo.response_due_at) {
    return clock("response", wo.response_due_at, wo.sla_response_minutes);
  }
  if (wo.restoration_breached === null && wo.restoration_due_at && !wo.work_completed_at) {
    return clock("restoration", wo.restoration_due_at, wo.sla_restoration_minutes);
  }
  return { state: "done", response_breached: responseLate, restoration_breached: restorationLate };
}
