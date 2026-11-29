import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type RpcHandler } from "./fake-db";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

// ── who is calling ─────────────────────────────────────────────────────────
const COMPANY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MALL1 = "51000000-0000-4000-8000-000000000001";
const MALL2 = "52000000-0000-4000-8000-000000000002";
const ADMIN_EMP = "e0000000-0000-4000-8000-000000000000";
const SAMER = "e1000000-0000-4000-8000-000000000001";
const MAHER = "e2000000-0000-4000-8000-000000000002";
const DISPATCHER = "e3000000-0000-4000-8000-000000000003";
const LIAN = "e4000000-0000-4000-8000-000000000004";
const KAREEM = "e5000000-0000-4000-8000-000000000005";
const MGR_MALL2 = "e6000000-0000-4000-8000-000000000006";
const PLUMBING = "7a000000-0000-4000-8000-000000000001";
const ELECTRIC = "7a000000-0000-4000-8000-000000000002";
const GENERAL = "7a000000-0000-4000-8000-000000000003";
const WO_LEAK = "d0000000-0000-4000-8000-000000000131";
const WO_POWER = "d0000000-0000-4000-8000-000000000130";
const WO_PUMP = "d0000000-0000-4000-8000-000000000122";
const WO_HOLD = "d0000000-0000-4000-8000-000000000126";
const WO_MALL2 = "d0000000-0000-4000-8000-000000000140";
const ASG_PUMP = "a5000000-0000-4000-8000-000000000001";
const ASG_HOLD = "a5000000-0000-4000-8000-000000000002";

let claims: Record<string, unknown> = {};
let rpcHandler: RpcHandler | undefined;
let db = createFakeDb({});

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    from: db.client.from,
    auth: { getUser: async () => ({ data: { user: { id: "user-1" } }, error: null }) },
  }),
}));
// Who is signed in is the account read's job (tested on its own); here it is set per test.
vi.mock("@/lib/auth/account", async (original) => ({
  ...(await original<typeof import("@/lib/auth/account")>()),
  readAccount: async () => ({ ok: true, claims }),
}));
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

import { PATCH as CATALOG_EDIT } from "../catalog/[kind]/[id]/route";
import { POST as SWEEP } from "../cron/sla-sweep/route";
import { GET as BOARD } from "../dispatch/board/route";
import { GET as CANDIDATES } from "../dispatch/candidates/route";
import { GET as EVENTS } from "../dispatch/events/route";
import { GET as PLAN, POST as PLAN_APPLY } from "../dispatch/plan/route";
import { GET as FIELD_TODAY } from "../field/today/route";
import { PUT as SETTINGS } from "../settings/route";
import { GET as SLA_GET, PUT as SLA_PUT } from "../settings/sla/route";
import { POST as ASSIGN } from "../work-orders/[id]/assignments/route";
import { GET as WO_DETAIL } from "../work-orders/[id]/route";
import { GET as WO_LIST } from "../work-orders/route";

const as = (role: string, employeeId: string | null) => {
  claims = { company_id: COMPANY, role, employee_id: employeeId, is_system_owner: false };
};
const call = (
  handler: (r: never, c: never) => Promise<Response>,
  method: string,
  body?: unknown,
  params: Record<string, string> = {},
  query = "",
  headers: Record<string, string> = {},
) =>
  handler(
    new Request(`http://localhost/api/maintenance/x${query}`, {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve(params) } as never,
  );
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
const json = async (r: Response) => (await r.json()) as Record<string, any>;

/** A safety certificate that ran out long ago: the one thing that makes someone unavailable. */
const EXPIRED = [{ name: "العمل على المرتفعات", expires_on: "2020-01-01" }];
const sla = (over: Record<string, unknown> = {}) => ({
  sla_started_at: "2026-11-27T12:00:00.000Z",
  sla_paused_at: null,
  sla_pause_provisional: false,
  response_due_at: "2026-11-27T12:15:00.000Z",
  restoration_due_at: "2026-11-27T16:00:00.000Z",
  response_breached: null,
  restoration_breached: null,
  sla_response_minutes: 15,
  sla_restoration_minutes: 240,
  ...over,
});
const wo = (id: string, wo_no: number, over: Record<string, unknown> = {}) => ({
  id,
  company_id: COMPANY,
  wo_no,
  title: `WO ${wo_no}`,
  priority: "P1",
  status: "open",
  version: 3,
  current_cycle_no: 1,
  site_id: MALL1,
  location_id: MALL1,
  asset_id: null,
  trade_id: PLUMBING,
  created_at: `2026-11-27T12:00:00.${String(wo_no).padStart(3, "0")}Z`,
  updated_at: "2026-11-27T12:00:00.000Z",
  first_assigned_at: null,
  first_response_at: null,
  work_started_at: null,
  work_completed_at: null,
  ...sla(),
  ...over,
});
/** A live assignment as PostgREST returns it with the work order embedded (the team loader reads that). */
const asg = (
  id: string,
  workOrder: Record<string, unknown>,
  employee_id: string,
  over: Record<string, unknown> = {},
) => ({
  id,
  company_id: COMPANY,
  work_order_id: workOrder.id,
  employee_id,
  assignment_role: "lead",
  status: "accepted",
  assigned_at: "2026-11-27T11:00:00.000Z",
  responded_at: null,
  is_override: false,
  cmms_work_orders: { priority: workOrder.priority, status: workOrder.status },
  ...over,
});

function seed(over: Record<string, Record<string, unknown>[]> = {}) {
  const staff = (
    employee_id: string,
    roles: string[],
    trade_ids: string[] = [],
    scope: string[] = [],
    certifications: unknown[] = [],
  ) => ({
    id: `s-${employee_id}`,
    company_id: COMPANY,
    employee_id,
    roles,
    scope_site_ids: scope,
    trade_ids,
    certifications,
    backup_employee_id: null,
    is_active: true,
  });
  const person = (id: string, first_name: string, last_name: string) => ({
    id,
    company_id: COMPANY,
    status: "active",
    first_name,
    last_name,
  });
  const pump = wo(WO_PUMP, 122, { priority: "P2", status: "in_progress", ...sla({ response_breached: false }) });
  const held = wo(WO_HOLD, 126, {
    priority: "P2",
    status: "on_hold",
    trade_id: ELECTRIC,
    site_id: MALL2,
    location_id: MALL2,
    ...sla({ response_breached: false, sla_paused_at: "2026-11-27T13:00:00.000Z", sla_pause_provisional: true }),
  });
  db = createFakeDb(
    {
      company_addons: [{ company_id: COMPANY, addon: "maintenance", enabled: true }],
      companies: [{ id: COMPANY, name: "شركة الريادة", currency: "USD", timezone: "Asia/Hebron", settings: {} }],
      employees: [
        person(ADMIN_EMP, "رنا", "الحسن"),
        person(SAMER, "سامر", "النجار"),
        person(MAHER, "ماهر", "زيدان"),
        person(DISPATCHER, "دانا", "سلامة"),
        person(LIAN, "ليان", "خوري"),
        person(KAREEM, "كريم", "عودة"),
        person(MGR_MALL2, "هادي", "عيسى"),
      ],
      cmms_staff: [
        staff(SAMER, ["technician"], [PLUMBING], [MALL1]),
        staff(MAHER, ["technician"], [GENERAL]),
        staff(LIAN, ["technician"], [ELECTRIC], [MALL2]),
        staff(KAREEM, ["technician"], [PLUMBING], [MALL1], EXPIRED),
        staff(DISPATCHER, ["dispatcher"]),
        staff(MGR_MALL2, ["maintenance_manager"], [], [MALL2]),
      ],
      cmms_trades: [
        { id: PLUMBING, company_id: COMPANY, name: "سباكة", is_general: false, is_active: true },
        { id: ELECTRIC, company_id: COMPANY, name: "كهرباء", is_general: false, is_active: true },
        // General by its flag; its name is deliberately not "عام".
        { id: GENERAL, company_id: COMPANY, name: "صيانة متعددة", is_general: true, is_active: true },
      ],
      cmms_locations: [
        { id: MALL1, company_id: COMPANY, site_id: MALL1, level: "building", name: "مول 1", is_active: true },
        { id: MALL2, company_id: COMPANY, site_id: MALL2, level: "building", name: "مول 2", is_active: true },
      ],
      cmms_settings: [],
      cmms_hold_reasons: [{ id: "hr-parts", company_id: COMPANY, name: "بانتظار قطعة غيار" }],
      cmms_wo_holds: [
        {
          id: "hold-1",
          company_id: COMPANY,
          work_order_id: WO_HOLD,
          reason_id: "hr-parts",
          approval_status: "pending",
          pauses_sla: true,
          ended_at: null,
        },
      ],
      cmms_work_orders: [
        wo(WO_LEAK, 131),
        wo(WO_POWER, 130, { trade_id: ELECTRIC, site_id: MALL2, location_id: MALL2, version: 5 }),
        pump,
        held,
        wo(WO_MALL2, 140, { priority: "P3", site_id: MALL2, location_id: MALL2, trade_id: null }),
      ],
      cmms_wo_assignments: [asg(ASG_PUMP, pump, SAMER), asg(ASG_HOLD, held, LIAN, { status: "pending" })],
      cmms_wo_work_logs: [
        {
          id: "log-1",
          company_id: COMPANY,
          employee_id: SAMER,
          work_order_id: WO_PUMP,
          started_at: "2026-11-27T13:38:00.000Z",
          ended_at: null,
          cmms_work_orders: { wo_no: 122, priority: "P2" },
        },
      ],
      cmms_events: [
        {
          id: 40,
          company_id: COMPANY,
          event_type: "sla.started",
          work_order_id: WO_LEAK,
          created_at: "2026-11-27T12:00:00.000Z",
        },
        {
          id: 41,
          company_id: COMPANY,
          event_type: "assignment.reminder",
          work_order_id: WO_HOLD,
          assignment_id: ASG_HOLD,
          employee_id: LIAN,
          created_at: new Date(Date.now() - 5 * 60_000).toISOString(),
        },
      ],
      ...over,
    },
    (name, args) => (rpcHandler ? rpcHandler(name, args) : { data: { ok: true, name }, error: null }),
  );
}

beforeEach(() => {
  rpcHandler = undefined;
  seed();
});

describe("the dispatch board", () => {
  it("is for dispatch roles only", async () => {
    as("employee", SAMER);
    expect((await call(BOARD, "GET")).status).toBe(403);
    as("employee", DISPATCHER);
    expect((await call(BOARD, "GET")).status).toBe(200);
  });

  it("lists what waits for a lead, most urgent first, with a suggestion for each", async () => {
    as("employee", DISPATCHER);
    const { data } = await json(await call(BOARD, "GET"));
    expect(data.queue.map((w: { wo_no: number }) => w.wo_no)).toEqual([130, 131, 140]);
    const leak = data.queue.find((w: { wo_no: number }) => w.wo_no === 131);
    // The plumber, though in the middle of a P2 — ahead of the free generalist.
    expect(leak.suggestion).toMatchObject({ employee_id: SAMER, trade_fit: "exact", working_on: 122 });
    expect(leak.site).toBe("مول 1");
    expect(leak.trade).toBe("سباكة");
    // The plumber whose certificate has expired is never suggested, whatever his trade.
    expect(JSON.stringify(data.queue)).not.toContain(KAREEM);
    // An electrician's job in mall 2: the electrician who covers it.
    expect(data.queue[0].suggestion).toMatchObject({ employee_id: LIAN, trade_fit: "exact" });
    // No trade on the job: anyone covering the building suits it. Each suggestion
    // stands alone here (the same person may be suggested twice); spreading the
    // load is the plan's job, below.
    expect(data.queue[2].suggestion.employee_id).toBe(LIAN);
    expect(data.viewer).toEqual({ can_assign: true, can_override: false });
    expect(data.settings).toMatchObject({ max_live_jobs: 5, assignment_undo_seconds: 10 });
    expect(data.cursor).toBe(41);
  });

  it("shows each technician's load from work that can be done now, and what they are doing", async () => {
    as("employee", DISPATCHER);
    const { data } = await json(await call(BOARD, "GET"));
    const by = (id: string) => data.technicians.find((t: { employee_id: string }) => t.employee_id === id);
    expect(by(SAMER)).toMatchObject({
      activity: "working",
      working_on: 122,
      working_priority: "P2",
      live_jobs: 1,
      over_cap: false,
      trades: ["سباكة"],
      sites: ["مول 1"],
    });
    expect(by(SAMER).jobs[0]).toMatchObject({
      assignment_id: ASG_PUMP,
      role: "lead",
      session_started_at: "2026-11-27T13:38:00.000Z",
    });
    expect(by(MAHER)).toMatchObject({ activity: "free", live_jobs: 0, general: true, sites: [] });
    // A job on hold is not load; the reminder sent for it is on the card.
    const lian = by(LIAN);
    expect(lian).toMatchObject({ activity: "free", live_jobs: 0 });
    expect(lian.jobs[0].work_order).toMatchObject({
      status: "on_hold",
      sla_pause_provisional: true,
      hold: { reason: "بانتظار قطعة غيار", approval_status: "pending", pauses_sla: true },
    });
    expect(lian.jobs[0].reminded_at).toBeTruthy();
    expect(new Date(lian.jobs[0].remind_after).getTime()).toBeGreaterThan(Date.now());
    expect(by(KAREEM)).toMatchObject({ readiness: "unavailable", reasons: ["certificate_expired"], activity: null });
  });

  it("keeps a building manager to their own buildings", async () => {
    as("employee", MGR_MALL2);
    const { data } = await json(await call(BOARD, "GET"));
    expect(data.queue.map((w: { wo_no: number }) => w.wo_no)).toEqual([130, 140]);
    // Samer and Kareem cover mall 1 only: not on this board.
    expect(data.technicians.map((t: { employee_id: string }) => t.employee_id).sort()).toEqual([MAHER, LIAN].sort());
    expect(JSON.stringify(data)).not.toContain(WO_LEAK);
    expect(data.viewer.can_override).toBe(true);
  });

  it("carries nothing about shifts, attendance or pay", async () => {
    as("employee", DISPATCHER);
    const { data } = await json(await call(BOARD, "GET"));
    expect(data).not.toHaveProperty("hr");
    for (const t of data.technicians) {
      for (const key of ["shift", "shift_ends_in", "pay_ready"]) expect(t).not.toHaveProperty(key);
      expect(["available", "busy", "unknown", "unavailable"]).toContain(t.readiness);
    }
    expect(JSON.stringify(data)).not.toContain("shift_ends_soon");
  });

  it("answers the cheap question: has anything happened since?", async () => {
    as("employee", DISPATCHER);
    expect((await json(await call(EVENTS, "GET", undefined, {}, "?after=41"))).data).toEqual({
      cursor: 41,
      changed: false,
    });
    expect((await json(await call(EVENTS, "GET", undefined, {}, "?after=12"))).data).toEqual({
      cursor: 41,
      changed: true,
    });
    expect((await call(EVENTS, "GET", undefined, {}, "?after=abc")).status).toBe(422);
    as("employee", SAMER);
    expect((await call(EVENTS, "GET", undefined, {}, "?after=0")).status).toBe(403);
  });
});

describe("who may be assigned, as the picker shows it", () => {
  const candidates = async (id: string) =>
    (await json(await call(CANDIDATES, "GET", undefined, {}, `?work_order_id=${id}`))).data;

  it("three groups, best first for this work order", async () => {
    as("employee", DISPATCHER);
    const data = await candidates(WO_LEAK);
    expect(
      data.candidates.map((c: { employee_id: string; tier: string; warnings: string[] }) => [
        c.employee_id,
        c.tier,
        c.warnings,
      ]),
    ).toEqual([
      [SAMER, "fit", []],
      [MAHER, "fit", []],
      [KAREEM, "override", []],
    ]);
    expect(data).toMatchObject({ lead_employee_id: null, can_override: false, max_live_jobs: 5 });
    expect(data).not.toHaveProperty("hr");
  });

  it("another trade is a warning a dispatcher may pass", async () => {
    seed({
      cmms_staff: [
        {
          id: "s1",
          company_id: COMPANY,
          employee_id: MAHER,
          roles: ["technician"],
          trade_ids: [ELECTRIC],
          scope_site_ids: [],
          is_active: true,
        },
        {
          id: "s2",
          company_id: COMPANY,
          employee_id: DISPATCHER,
          roles: ["dispatcher"],
          trade_ids: [],
          scope_site_ids: [],
          is_active: true,
        },
      ],
    });
    as("employee", DISPATCHER);
    const data = await candidates(WO_LEAK);
    expect(data.candidates[0]).toMatchObject({
      employee_id: MAHER,
      tier: "warn",
      warnings: ["trade_mismatch"],
    });
  });

  it("says who leads already, so a helper is offered as a helper", async () => {
    as("company_admin", ADMIN_EMP);
    const data = await candidates(WO_PUMP);
    expect(data).toMatchObject({ lead_employee_id: SAMER, can_override: true });
  });
});

describe("undo, remind and lead first", () => {
  it("undo and remind go to their own database functions and answer 200 either way", async () => {
    as("employee", DISPATCHER);
    rpcHandler = (name) => ({
      data: name === "cmms_rpc_undo_assignment" ? { undone: false, reason: "accepted" } : { reminded: true, count: 1 },
      error: null,
    });
    const undo = await call(ASSIGN, "POST", { action: "undo", assignment_id: ASG_PUMP }, { id: WO_PUMP });
    expect(undo.status).toBe(200);
    expect((await json(undo)).data).toEqual({ undone: false, reason: "accepted" });
    expect(db.rpcCalls.at(-1)).toMatchObject({
      name: "cmms_rpc_undo_assignment",
      args: { p_company_id: COMPANY, p_work_order_id: WO_PUMP, p_assignment_id: ASG_PUMP, p_actor_user_id: "user-1" },
    });
    const remind = await call(ASSIGN, "POST", { action: "remind", assignment_id: ASG_PUMP }, { id: WO_PUMP });
    expect((await json(remind)).data).toEqual({ reminded: true, count: 1 });
    expect(db.rpcCalls.at(-1)?.name).toBe("cmms_rpc_remind_assignment");
  });

  it("a technician cannot undo or remind", async () => {
    as("employee", SAMER);
    const res = await call(ASSIGN, "POST", { action: "undo", assignment_id: ASG_PUMP }, { id: WO_PUMP });
    expect(res.status).toBe(403);
    expect(db.rpcCalls.filter((c) => c.name.startsWith("cmms_rpc_"))).toHaveLength(0);
  });

  it("refuses a helper on a work order with no lead", async () => {
    as("employee", DISPATCHER);
    const res = await call(
      ASSIGN,
      "POST",
      { action: "assign", employee_id: MAHER, expected_version: 3, role: "member" },
      { id: WO_LEAK },
    );
    expect(res.status).toBe(422);
    expect(db.rpcCalls.filter((c) => c.name === "cmms_rpc_manage_assignment")).toHaveLength(0);
    // With a lead in place the helper goes through, as a member.
    const ok = await call(
      ASSIGN,
      "POST",
      { action: "assign", employee_id: MAHER, expected_version: 3, role: "member" },
      { id: WO_PUMP },
    );
    expect(ok.status).toBe(200);
    expect(db.rpcCalls.at(-1)?.args).toMatchObject({ p_assignment_role: "member", p_is_override: false });
  });

  it("a dispatcher cannot assign someone unavailable; a manager can, with a reason", async () => {
    as("employee", DISPATCHER);
    const body = { action: "assign", employee_id: KAREEM, expected_version: 3, override_reason: "الوحيد المعتمد" };
    expect((await call(ASSIGN, "POST", body, { id: WO_LEAK })).status).toBe(403);
    as("company_admin", ADMIN_EMP);
    expect((await call(ASSIGN, "POST", { ...body, override_reason: undefined }, { id: WO_LEAK })).status).toBe(422);
    expect((await call(ASSIGN, "POST", body, { id: WO_LEAK })).status).toBe(200);
    expect(db.rpcCalls.at(-1)?.args).toMatchObject({ p_is_override: true, p_override_reason: "الوحيد المعتمد" });
  });
});

describe("handing out several at once", () => {
  it("shows the plan without saving anything", async () => {
    as("employee", DISPATCHER);
    const { data } = await json(await call(PLAN, "GET"));
    expect(data.items.map((i: { wo_no: number; employee_id: string | null }) => [i.wo_no, i.employee_id])).toEqual([
      [130, LIAN],
      [131, SAMER],
      // Lian has just been planned a job: the free generalist takes the next one in mall 2.
      [140, MAHER],
    ]);
    expect(data.items[0]).toMatchObject({ expected_version: 5, load_after: 1, name: "ليان خوري" });
    // What a warning beside the pick would refer to travels with the row.
    for (const item of data.items) {
      expect(item).toHaveProperty("working_priority");
      expect(item).not.toHaveProperty("shift_ends_in");
    }
    expect(data).toMatchObject({ assignable: 3, unassignable: 0, skipped: [] });
    expect(data.load.find((l: { employee_id: string }) => l.employee_id === SAMER)).toMatchObject({
      before: 1,
      after: 2,
      max: 5,
    });
    expect(db.writes).toHaveLength(0);
    expect(db.rpcCalls.filter((c) => c.name.startsWith("cmms_rpc_"))).toHaveLength(0);
  });

  it("plans only the listed work orders and names the ones no longer waiting", async () => {
    as("employee", DISPATCHER);
    const { data } = await json(await call(PLAN, "GET", undefined, {}, `?ids=${WO_LEAK},${WO_PUMP}`));
    expect(data.items.map((i: { work_order_id: string }) => i.work_order_id)).toEqual([WO_LEAK]);
    expect(data.skipped).toEqual([WO_PUMP]);
    expect((await call(PLAN, "GET", undefined, {}, "?ids=not-an-id")).status).toBe(422);
  });

  it("applies a confirmed plan one work order at a time; one that changed is refused alone", async () => {
    as("employee", DISPATCHER);
    rpcHandler = (name, args) =>
      name === "cmms_rpc_manage_assignment" && args.p_work_order_id === WO_POWER
        ? { data: null, error: { code: "CMST0", message: "work order was changed by someone else (now version 6)" } }
        : { data: { assignment_id: "new-asg", version: 4 }, error: null };
    const res = await call(
      PLAN_APPLY,
      "POST",
      {
        items: [
          { work_order_id: WO_POWER, employee_id: LIAN, expected_version: 5 },
          { work_order_id: WO_LEAK, employee_id: SAMER, expected_version: 3 },
          // Has a lead already.
          { work_order_id: WO_PUMP, employee_id: MAHER, expected_version: 3 },
          // On leave: never through a bulk assignment.
          { work_order_id: WO_MALL2, employee_id: KAREEM, expected_version: 3 },
        ],
      },
      {},
      "",
      { "idempotency-key": "plan-key-0001" },
    );
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data.results.map((r: { outcome: string }) => r.outcome)).toEqual([
      "stale",
      "assigned",
      "not_waiting",
      "not_eligible",
    ]);
    expect(data).toMatchObject({ assigned: 1, refused: 3 });
    expect(data.results[1]).toMatchObject({ assignment_id: "new-asg", version: 4 });
    const calls = db.rpcCalls.filter((c) => c.name === "cmms_rpc_manage_assignment");
    expect(calls).toHaveLength(2);
    expect(calls[1].args).toMatchObject({
      p_work_order_id: WO_LEAK,
      p_employee_id: SAMER,
      p_expected_version: 3,
      p_assignment_role: "lead",
      p_is_override: false,
      p_idempotency_key: `plan-key-0001:${WO_LEAK}`,
    });
  });

  it("someone unavailable who does cover the building is refused as unavailable", async () => {
    as("employee", DISPATCHER);
    const { data } = await json(
      await call(PLAN_APPLY, "POST", { items: [{ work_order_id: WO_LEAK, employee_id: KAREEM, expected_version: 3 }] }),
    );
    expect(data.results[0].outcome).toBe("unavailable");
    expect(db.rpcCalls.filter((c) => c.name === "cmms_rpc_manage_assignment")).toHaveLength(0);
  });

  it("refuses a work order listed twice, and anyone who is not a dispatcher", async () => {
    as("employee", DISPATCHER);
    const twice = { work_order_id: WO_LEAK, employee_id: SAMER, expected_version: 3 };
    expect((await call(PLAN_APPLY, "POST", { items: [twice, twice] })).status).toBe(400);
    as("employee", SAMER);
    expect((await call(PLAN_APPLY, "POST", { items: [twice] })).status).toBe(403);
    expect((await call(PLAN, "GET")).status).toBe(403);
  });

  it("a building manager cannot hand out another building's work", async () => {
    as("employee", MGR_MALL2);
    const { data } = await json(
      await call(PLAN_APPLY, "POST", { items: [{ work_order_id: WO_LEAK, employee_id: SAMER, expected_version: 3 }] }),
    );
    expect(data.results[0].outcome).toBe("not_waiting");
    expect(db.rpcCalls.filter((c) => c.name === "cmms_rpc_manage_assignment")).toHaveLength(0);
  });
});

describe("SLA settings and the sweep", () => {
  it("anyone on the team reads the rules; only the admin saves them, through the database function", async () => {
    rpcHandler = (name) =>
      name === "cmms_sla_config" || name === "cmms_rpc_save_sla_config"
        ? { data: { timezone: "Asia/Hebron", policies: [], hours: [], closures: [] }, error: null }
        : { data: {}, error: null };
    as("employee", SAMER);
    const read = await json(await call(SLA_GET, "GET"));
    expect(read.data).toMatchObject({ timezone: "Asia/Hebron", can_edit: false });
    const body = {
      policies: [{ priority: "P2", response_minutes: 30, restoration_minutes: 300, calendar: "24x7" }],
      hours: [{ weekday: 0, opens: "08:00", closes: "16:00" }],
    };
    expect((await call(SLA_PUT, "PUT", body)).status).toBe(403);
    as("company_admin", ADMIN_EMP);
    expect((await call(SLA_PUT, "PUT", body)).status).toBe(200);
    expect(db.rpcCalls.at(-1)).toMatchObject({
      name: "cmms_rpc_save_sla_config",
      args: { p_company_id: COMPANY, p_policies: body.policies, p_hours: body.hours, p_closures: null },
    });
  });

  it("refuses rules that make no sense before the database is asked", async () => {
    as("company_admin", ADMIN_EMP);
    for (const body of [
      {},
      { policies: [{ priority: "P1", response_minutes: 500, restoration_minutes: 240, calendar: "24x7" }] },
      { policies: [{ priority: "P1", restoration_minutes: 240, calendar: "24x7" }] },
      { policies: [{ priority: "P1", response_minutes: null, restoration_minutes: 240, calendar: "24x7" }] },
      { hours: [{ weekday: 7, opens: "08:00", closes: "16:00" }] },
      { hours: [{ weekday: 1, opens: "16:00", closes: "08:00" }] },
      { hours: [{ weekday: 1, opens: "8", closes: "16:00" }] },
      { closures: [{ closed_on: "tomorrow" }] },
    ]) {
      expect((await call(SLA_PUT, "PUT", body)).status).toBe(400);
    }
    expect(db.rpcCalls.filter((c) => c.name === "cmms_rpc_save_sla_config")).toHaveLength(0);
  });

  it("the sweep needs the cron secret and runs the database function once", async () => {
    vi.stubEnv("CRON_SECRET", "s3cret");
    const run = (auth?: string) =>
      SWEEP(
        new Request("http://localhost/api/maintenance/cron/sla-sweep", {
          method: "POST",
          headers: auth ? { authorization: auth } : {},
        }) as never,
      );
    expect((await run()).status).toBe(401);
    expect((await run("Bearer wrong")).status).toBe(401);
    rpcHandler = () => ({ data: { checked: 4, response_breached: 1 }, error: null });
    const ok = await run("Bearer s3cret");
    expect(ok.status).toBe(200);
    expect((await json(ok)).data).toEqual({ checked: 4, response_breached: 1 });
    expect(db.rpcCalls.filter((c) => c.name === "cmms_sla_sweep")).toHaveLength(1);
    vi.unstubAllEnvs();
  });
});

describe("settings, the general trade and what the technician sees", () => {
  it("saves the dispatch settings within their limits", async () => {
    as("company_admin", ADMIN_EMP);
    const ok = await call(SETTINGS, "PUT", { max_live_jobs: 8, assignment_undo_seconds: 20, sla_warning_percent: 80 });
    expect(ok.status).toBe(200);
    expect(db.tables.cmms_settings[0]).toMatchObject({
      max_live_jobs: 8,
      assignment_undo_seconds: 20,
      assignment_reminder_cooldown_minutes: 15,
      sla_warning_percent: 80,
    });
    for (const body of [{ max_live_jobs: 0 }, { assignment_undo_seconds: 61 }, { sla_warning_percent: 40 }]) {
      expect((await call(SETTINGS, "PUT", body)).status).toBe(400);
    }
  });

  it("a full load set by the company is what the board flags", async () => {
    seed({ cmms_settings: [{ company_id: COMPANY, max_live_jobs: 1 }] });
    as("employee", DISPATCHER);
    const { data } = await json(await call(BOARD, "GET"));
    const samer = data.technicians.find((t: { employee_id: string }) => t.employee_id === SAMER);
    expect(samer).toMatchObject({ live_jobs: 1, over_cap: true });
    expect(data.settings.max_live_jobs).toBe(1);
    // At a full load he is no longer suggested; the generalist is.
    expect(data.queue.find((w: { wo_no: number }) => w.wo_no === 131).suggestion.employee_id).toBe(MAHER);
  });

  it("a trade is flagged general by the admin", async () => {
    as("company_admin", ADMIN_EMP);
    const res = await call(CATALOG_EDIT, "PATCH", { is_general: true }, { kind: "trades", id: PLUMBING });
    expect(res.status).toBe(200);
    expect(db.tables.cmms_trades.find((t) => t.id === PLUMBING)?.is_general).toBe(true);
  });

  it("the technician's home shows the reminder on the job waiting for them", async () => {
    as("employee", LIAN);
    const { data } = await json(await call(FIELD_TODAY, "GET"));
    expect(data.pending).toHaveLength(1);
    expect(data.pending[0].reminded_at).toBeTruthy();
  });

  it("an undone assignment shows the technician nothing", async () => {
    seed({ cmms_wo_assignments: [asg("a-undone", wo(WO_LEAK, 131), MAHER, { status: "undone" })] });
    as("employee", MAHER);
    expect((await call(WO_DETAIL, "GET", undefined, { id: WO_LEAK })).status).toBe(404);
    seed({ cmms_wo_assignments: [asg("a-live", wo(WO_LEAK, 131), MAHER, { status: "pending" })] });
    expect((await call(WO_DETAIL, "GET", undefined, { id: WO_LEAK })).status).toBe(200);
  });

  it("the work-order list carries the SLA clocks and the server's time", async () => {
    as("employee", DISPATCHER);
    const { data } = await json(await call(WO_LIST, "GET"));
    expect(data.server_now).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const leak = data.work_orders.find((w: { id: string }) => w.id === WO_LEAK);
    expect(leak).toMatchObject({ response_due_at: "2026-11-27T12:15:00.000Z", response_breached: null });
  });
});
