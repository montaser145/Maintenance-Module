// =====================================================
// "Next step" for the technician (field app)
// =====================================================
// One line telling the technician what to do now on a job, worked out from
// the same facts the API enforces. Only the required checklist items ever
// block completing the work; the "after" photo is a reminder, because some
// faults cannot be photographed (a noise, a tripped breaker).
// Pure: the today summary (server) and the task screen (browser) share it.

export type NextStepKey =
  | "accept"
  | "waiting_approval"
  | "busy_elsewhere"
  | "start_session"
  | "finish_checklist"
  | "take_after_photo"
  | "complete"
  | "stop_session"
  | "on_hold"
  | "waiting_verification"
  | "done";

export interface NextStepInput {
  status: string;
  /** This technician's live assignment on the job, if any. */
  mine: { status: "pending" | "accepted"; role: "lead" | "member" } | null;
  /** Their session is running on this job. */
  sessionHere: boolean;
  /** Their session is running on another job (one session at a time). */
  sessionElsewhere: boolean;
  /** Labels of required checklist items of the current round still open. */
  missingRequired: string[];
  /** Photos tagged "after" on the current round. */
  afterPhotos: number;
  /** The job's asset is down or degraded. */
  assetDown: boolean;
}

export interface NextStep {
  key: NextStepKey;
  /** The first open required item (finish_checklist). */
  item?: string;
  /** How many required items are still open (finish_checklist). */
  remaining?: number;
  /** Completing is allowed once this step is done (the lead only). */
  thenComplete?: boolean;
}

/** The lead technician (or nobody but a manager) completes the work. */
export function canCompleteWork(input: Pick<NextStepInput, "mine">): boolean {
  return input.mine?.status === "accepted" && input.mine.role === "lead";
}

export function nextStep(input: NextStepInput): NextStep {
  if (input.status === "closed" || input.status === "cancelled") return { key: "done" };
  if (input.mine?.status === "pending") return { key: "accept" };
  if (input.status === "pending_approval") return { key: "waiting_approval" };
  if (input.status === "on_hold") return { key: "on_hold" };
  if (input.status === "pending_verification") return { key: "waiting_verification" };

  const lead = canCompleteWork(input);
  if (!input.sessionHere) {
    if (input.sessionElsewhere) return { key: "busy_elsewhere" };
    return { key: "start_session" };
  }
  if (input.missingRequired.length > 0) {
    return {
      key: "finish_checklist",
      item: input.missingRequired[0],
      remaining: input.missingRequired.length,
      thenComplete: lead,
    };
  }
  if (input.assetDown && input.afterPhotos === 0) return { key: "take_after_photo", thenComplete: lead };
  return { key: lead ? "complete" : "stop_session" };
}

/** Open required items of the current round, in checklist order. */
export function missingRequiredLabels(
  checklists: readonly { cycle_no: number; items: readonly { label: string; required: boolean; done?: boolean }[] }[],
  cycleNo: number,
): string[] {
  return checklists
    .filter((c) => c.cycle_no === cycleNo)
    .flatMap((c) => c.items.filter((i) => i.required && !i.done).map((i) => i.label));
}
