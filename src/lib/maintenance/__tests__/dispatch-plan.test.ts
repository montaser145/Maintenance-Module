import { describe, expect, it } from "vitest";

import { type Candidate, tradeFitOf } from "../dispatch";
import { evaluate, planAssignments, queueOrder, rankFor, suggestFor } from "../dispatch-plan";

const PLUMBING = "t-plumbing";
const ELECTRIC = "t-electric";
const GENERAL = "t-general";
const MALL1 = "site-1";
const MALL2 = "site-2";
const general = new Set([GENERAL]);

const member = (name: string, over: Partial<Candidate> = {}): Candidate => ({
  employee_id: name,
  name,
  code: null,
  readiness: "available",
  reasons: [],
  trade_match: true,
  trade_fit: "exact",
  live_jobs: 0,
  over_cap: false,
  top_priority: null,
  working_on: null,
  working_priority: null,
  trade_ids: [PLUMBING],
  scope_site_ids: [],
  backup: null,
  ...over,
});
const wo = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  site_id: MALL1,
  trade_id: PLUMBING as string | null,
  priority: "P1",
  version: 1,
  ...over,
});
const names = (list: { member: Candidate }[]) => list.map((e) => e.member.name);

describe("trade fit", () => {
  it("exact, general (by the flag, never the name) and none", () => {
    expect(tradeFitOf([PLUMBING], PLUMBING, general)).toBe("exact");
    expect(tradeFitOf([GENERAL], PLUMBING, general)).toBe("general");
    expect(tradeFitOf([ELECTRIC], PLUMBING, general)).toBe("none");
    // A trade merely called "general" is not general.
    expect(tradeFitOf(["عام"], PLUMBING, general)).toBe("none");
    // A job with no trade suits anyone.
    expect(tradeFitOf([], null, general)).toBe("exact");
  });
});

describe("one person against one work order", () => {
  it("the three groups", () => {
    expect(evaluate(member("A"), wo("w"), general).tier).toBe("fit");
    for (const over of [{ trade_ids: [ELECTRIC] }, { readiness: "unknown" as const }, { over_cap: true }]) {
      expect(evaluate(member("A", over), wo("w"), general).tier).toBe("warn");
    }
    expect(evaluate(member("A", { readiness: "unavailable" }), wo("w"), general).tier).toBe("override");
  });
  it("busy on something less urgent is still a fit; a caveat is said, not hidden", () => {
    const busy = evaluate(
      member("A", { readiness: "busy", working_on: 122, working_priority: "P2" }),
      wo("w"),
      general,
    );
    expect(busy).toMatchObject({ tier: "fit", warnings: [] });
    const onP1 = evaluate(member("A", { readiness: "busy", working_on: 9, working_priority: "P1" }), wo("w"), general);
    expect(onP1).toMatchObject({ tier: "fit", warnings: ["working_on_urgent"] });
    // Nobody is pulled off a P2 for a P3 either.
    expect(
      evaluate(member("A", { working_on: 9, working_priority: "P2" }), wo("w", { priority: "P3" }), general).warnings,
    ).toEqual(["working_on_urgent"]);
    // Nothing else is known about a person here — no shift, no punch — so nothing else is said.
    expect(evaluate(member("A"), wo("w"), general).warnings).toEqual([]);
  });
});

describe("the order for a work order", () => {
  it("the specialist in the middle of a P2 comes before the free generalist — for a P1", () => {
    const samer = member("Samer", { readiness: "busy", live_jobs: 2, working_on: 122, working_priority: "P2" });
    const maher = member("Maher", { trade_ids: [GENERAL], live_jobs: 1 });
    expect(names(rankFor([maher, samer], wo("w"), general))).toEqual(["Samer", "Maher"]);
  });
  it("someone in the middle of another P1 goes behind the free and the less urgently busy", () => {
    const onP1 = member("OnP1", { readiness: "busy", live_jobs: 1, working_on: 9, working_priority: "P1" });
    const onP3 = member("OnP3", { readiness: "busy", live_jobs: 3, working_on: 8, working_priority: "P3" });
    const freeGeneral = member("FreeGeneral", { trade_ids: [GENERAL] });
    expect(names(rankFor([onP1, onP3, freeGeneral], wo("w"), general))).toEqual(["OnP3", "FreeGeneral", "OnP1"]);
  });
  it("then free before busy, then the lighter load, then the name; other buildings are left out", () => {
    const list = [
      member("D", { live_jobs: 2 }),
      member("C", { live_jobs: 1 }),
      member("B", { live_jobs: 1, working_on: 5, working_priority: "P4" }),
      member("A", { live_jobs: 1 }),
      member("Elsewhere", { scope_site_ids: [MALL2] }),
      member("Unavailable", { readiness: "unavailable" }),
      member("OtherTrade", { trade_ids: [ELECTRIC] }),
    ];
    expect(names(rankFor(list, wo("w"), general))).toEqual(["A", "C", "D", "B", "OtherTrade", "Unavailable"]);
  });
  it("suggests only a fit; a caveat on the suggested person is said, and anyone without it comes first", () => {
    // The only plumber is in the middle of another P1; the generalist is free.
    const noor = member("Noor", { readiness: "busy", live_jobs: 1, working_on: 9, working_priority: "P1" });
    const lian = member("Lian", { trade_ids: [GENERAL] });
    const alone = suggestFor(rankFor([noor], wo("w"), general));
    expect(alone?.member.name).toBe("Noor");
    expect(alone?.warnings).toEqual(["working_on_urgent"]);
    const both = suggestFor(rankFor([noor, lian], wo("w"), general));
    expect(both?.member.name).toBe("Lian");
    expect(both?.warnings).toEqual([]);
    // Nobody of the trade who can be assigned: no suggestion at all.
    expect(
      suggestFor(
        rankFor([member("X", { trade_ids: [ELECTRIC] }), member("Y", { readiness: "unavailable" })], wo("w"), general),
      ),
    ).toBeNull();
  });
});

describe("a plan for the whole queue", () => {
  it("takes the most urgent first", () => {
    const q = [
      wo("p3", { priority: "P3", created_at: "2026-11-27T08:00:00Z" }),
      wo("p1-later", { priority: "P1", response_due_at: "2026-11-27T10:30:00Z" }),
      wo("p1-sooner", { priority: "P1", response_due_at: "2026-11-27T10:10:00Z" }),
      wo("p1-no-sla", { priority: "P1" }),
    ];
    expect(queueOrder(q).map((w) => w.id)).toEqual(["p1-sooner", "p1-later", "p1-no-sla", "p3"]);
  });
  it("counts every pick against that person for the next one", () => {
    const team = [member("A"), member("B")];
    const plan = planAssignments([wo("w1"), wo("w2"), wo("w3"), wo("w4")], team, general, 5);
    // Spread, not all handed to whoever was free at the start.
    expect(plan.map((p) => p.employee_id)).toEqual(["A", "B", "A", "B"]);
    expect(plan.map((p) => p.load_after)).toEqual([1, 1, 2, 2]);
    expect(plan.every((p) => p.expected_version === 1)).toBe(true);
  });
  it("plans nobody above a full load and says why nobody is left", () => {
    const team = [member("A", { live_jobs: 4 }), member("Other", { trade_ids: [ELECTRIC] })];
    const plan = planAssignments([wo("w1"), wo("w2")], team, general, 5);
    expect(plan[0]).toMatchObject({ employee_id: "A", load_after: 5, none_reason: null });
    expect(plan[1]).toMatchObject({ employee_id: null, none_reason: "all_at_full_load" });
    // The only plumber is unavailable: nobody fits.
    const none = planAssignments([wo("w1")], [member("A", { readiness: "unavailable" })], general, 5);
    expect(none[0]).toMatchObject({ employee_id: null, none_reason: "no_one_fits" });
  });
  it("keeps each work order with someone of its own building and trade", () => {
    const team = [
      member("Plumber1", { scope_site_ids: [MALL1] }),
      member("Electrician2", { trade_ids: [ELECTRIC], scope_site_ids: [MALL2] }),
    ];
    const plan = planAssignments(
      [wo("leak"), wo("power", { site_id: MALL2, trade_id: ELECTRIC }), wo("leak2", { site_id: MALL2 })],
      team,
      general,
      5,
    );
    expect(plan.map((p) => [p.work_order_id, p.employee_id])).toEqual([
      ["leak", "Plumber1"],
      ["leak2", null],
      ["power", "Electrician2"],
    ]);
  });
});
