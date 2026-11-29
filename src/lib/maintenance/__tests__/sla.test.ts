import { describe, expect, it } from "vitest";

import { type SlaFields, slaView } from "../sla";

const NOW = "2026-11-27T10:00:00.000Z";
const base: SlaFields = {
  sla_started_at: "2026-11-27T09:00:00.000Z",
  sla_paused_at: null,
  sla_pause_provisional: false,
  response_due_at: "2026-11-27T10:00:00.000Z",
  restoration_due_at: "2026-11-27T17:00:00.000Z",
  response_breached: null,
  restoration_breached: null,
  sla_response_minutes: 60,
  sla_restoration_minutes: 480,
  work_completed_at: null,
};
const at = (minutesFromNow: number) => new Date(new Date(NOW).getTime() + minutesFromNow * 60_000).toISOString();

describe("which SLA clock a work order shows", () => {
  it("nothing for a work order without an SLA", () => {
    expect(slaView({ ...base, sla_started_at: null }, NOW)).toEqual({ state: "none" });
  });
  it("waiting to be accepted: the response clock, with its level", () => {
    expect(slaView({ ...base, response_due_at: at(40) }, NOW)).toMatchObject({
      state: "response",
      remaining_seconds: 2400,
      level: "ok",
    });
    // A quarter of the hour left: warning (75% used).
    expect(slaView({ ...base, response_due_at: at(15) }, NOW)).toMatchObject({ state: "response", level: "warning" });
    expect(slaView({ ...base, response_due_at: at(15) }, NOW, 90)).toMatchObject({ level: "ok" });
    // Past due but the sweep has not marked it yet: shown as late all the same.
    expect(slaView({ ...base, response_due_at: at(-3) }, NOW)).toMatchObject({
      state: "response",
      remaining_seconds: -180,
      level: "late",
    });
  });
  it("accepted: the restoration clock, remembering a late response", () => {
    expect(slaView({ ...base, response_breached: false }, NOW)).toMatchObject({
      state: "restoration",
      due_at: base.restoration_due_at,
      level: "ok",
      response_breached: false,
    });
    expect(slaView({ ...base, response_breached: true }, NOW)).toMatchObject({
      state: "restoration",
      response_breached: true,
    });
  });
  it("on a hold that stops the clocks: paused — provisionally while that hold waits for approval", () => {
    const paused = { ...base, sla_paused_at: at(-20) };
    expect(slaView(paused, NOW)).toMatchObject({ state: "paused", provisional: false });
    expect(slaView({ ...paused, sla_pause_provisional: true }, NOW)).toMatchObject({
      state: "paused",
      provisional: true,
    });
    // Never counted down or shown late while paused, whatever the due date says.
    expect(slaView({ ...paused, response_due_at: at(-500) }, NOW).state).toBe("paused");
  });
  it("both clocks decided: done, with the verdicts", () => {
    expect(
      slaView({ ...base, response_breached: false, restoration_breached: true, work_completed_at: at(-1) }, NOW),
    ).toEqual({ state: "done", response_breached: false, restoration_breached: true });
    // Work completed while a hold's decision is still awaited: nothing left to count.
    expect(slaView({ ...base, response_breached: false, work_completed_at: at(-1) }, NOW).state).toBe("done");
  });
  it("a clock without a target is not shown", () => {
    expect(slaView({ ...base, response_due_at: null, restoration_due_at: null }, NOW).state).toBe("done");
    expect(slaView({ ...base, response_due_at: null }, NOW).state).toBe("restoration");
  });
});
