import { describe, expect, it } from "vitest";

import { missingRequiredLabels, type NextStepInput, nextStep } from "../next-step";

const base: NextStepInput = {
  status: "in_progress",
  mine: { status: "accepted", role: "lead" },
  sessionHere: true,
  sessionElsewhere: false,
  missingRequired: [],
  afterPhotos: 1,
  assetDown: false,
};

describe("the technician's next step", () => {
  it("asks to accept a job first", () => {
    expect(nextStep({ ...base, mine: { status: "pending", role: "lead" }, sessionHere: false }).key).toBe("accept");
  });

  it("waits while the job cannot be worked", () => {
    expect(nextStep({ ...base, status: "pending_approval", sessionHere: false }).key).toBe("waiting_approval");
    expect(nextStep({ ...base, status: "on_hold", sessionHere: false }).key).toBe("on_hold");
    expect(nextStep({ ...base, status: "pending_verification", sessionHere: false }).key).toBe("waiting_verification");
    expect(nextStep({ ...base, status: "closed" }).key).toBe("done");
  });

  it("starts a session, unless one is running on another job", () => {
    expect(nextStep({ ...base, sessionHere: false }).key).toBe("start_session");
    expect(nextStep({ ...base, sessionHere: false, sessionElsewhere: true }).key).toBe("busy_elsewhere");
  });

  it("names the first open required checklist item; only that blocks completing", () => {
    const step = nextStep({
      ...base,
      missingRequired: ["زر الإيقاف", "تشغيل تجريبي"],
      afterPhotos: 0,
      assetDown: true,
    });
    expect(step).toEqual({ key: "finish_checklist", item: "زر الإيقاف", remaining: 2, thenComplete: true });
  });

  it("reminds about the after photo on a down asset, without blocking", () => {
    expect(nextStep({ ...base, afterPhotos: 0, assetDown: true })).toEqual({
      key: "take_after_photo",
      thenComplete: true,
    });
    // Not down: no reminder.
    expect(nextStep({ ...base, afterPhotos: 0, assetDown: false }).key).toBe("complete");
  });

  it("the lead completes; a team member stops their session", () => {
    expect(nextStep(base).key).toBe("complete");
    expect(nextStep({ ...base, mine: { status: "accepted", role: "member" } }).key).toBe("stop_session");
  });

  it("lists open required items of the current round only", () => {
    const lists = [
      { cycle_no: 1, items: [{ label: "old", required: true }] },
      {
        cycle_no: 2,
        items: [
          { label: "a", required: true, done: true },
          { label: "b", required: true },
          { label: "c", required: false },
        ],
      },
    ];
    expect(missingRequiredLabels(lists, 2)).toEqual(["b"]);
  });
});
