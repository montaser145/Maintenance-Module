import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_HOLD_REASONS } from "@/lib/maintenance/catalog";

import { createFakeDb, type RpcHandler } from "./fake-db";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

// ── who is calling ─────────────────────────────────────────────────────────
const COMPANY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MALL1 = "51000000-0000-4000-8000-000000000001";
const MALL2 = "52000000-0000-4000-8000-000000000002";
const ADMIN_EMP = "e0000000-0000-4000-8000-000000000000";
const TECH = "e1000000-0000-4000-8000-000000000001";
const TECH2 = "e2000000-0000-4000-8000-000000000002";
const DISPATCHER = "e3000000-0000-4000-8000-000000000003";
const QUALITY = "e4000000-0000-4000-8000-000000000004";
const MGR_MALL1 = "e5000000-0000-4000-8000-000000000005";
const PLAIN = "e6000000-0000-4000-8000-000000000006";
const GONE = "e7000000-0000-4000-8000-000000000007";
const WO = "d0000000-0000-4000-8000-000000000001";
const ASSET_MALL2 = "aa000000-0000-4000-8000-000000000002";
const LOC = "10c00000-0000-4000-8000-000000000001";
const REQ = "4e000000-0000-4000-8000-000000000001";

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

import { GET as ASSET } from "../assets/[id]/route";
import { GET as ASSETS } from "../assets/route";
import { POST as ATTACH } from "../attachments/route";
import { POST as CATALOG_ADD, GET as CATALOG_LIST } from "../catalog/[kind]/route";
import { GET as CANDIDATES } from "../dispatch/candidates/route";
import { GET as FIELD_LOOKUP } from "../field/lookup/route";
import { GET as FIELD_TODAY } from "../field/today/route";
import { GET as ME } from "../me/route";
import { POST as REQUEST_ACTION } from "../requests/[id]/actions/route";
import { GET as REQUEST_LIST, POST as REQUESTS } from "../requests/route";
import { PUT as SETTINGS, GET as SETTINGS_GET } from "../settings/route";
import { PATCH as STAFF_EDIT } from "../staff/[id]/route";
import { POST as STAFF_ACCOUNT } from "../staff/accounts/route";
import { GET as STAFF_EMPLOYEES } from "../staff/employees/route";
import { POST as STAFF_ADD } from "../staff/route";
import { POST as ASSIGN } from "../work-orders/[id]/assignments/route";
import { GET as WO_DETAIL } from "../work-orders/[id]/route";
import { POST as SESSIONS } from "../work-orders/[id]/sessions/route";
import { POST as TRANSITION } from "../work-orders/[id]/transition/route";
import { GET as WO_LIST } from "../work-orders/route";

const as = (role: string, employeeId: string | null) => {
  claims = { company_id: COMPANY, role, employee_id: employeeId, is_system_owner: false };
};
const call = (
  handler: (r: never, c: never) => Promise<Response>,
  method: string,
  body?: unknown,
  params: Record<string, string> = {},
  headers: Record<string, string> = {},
) =>
  handler(
    new Request("http://localhost/api/maintenance/x", {
      method,
      headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve(params) } as never,
  );
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
const json = async (r: Response) => (await r.json()) as Record<string, any>;

/** A certificate that ran out long ago: the one thing that makes someone unavailable. */
const EXPIRED = [{ name: "gas", expires_on: "2020-01-01" }];
/** Give someone on the seeded team an expired certificate. */
const expire = (employeeId: string) => {
  const row = db.tables.cmms_staff.find((s) => s.employee_id === employeeId);
  if (!row) throw new Error(`${employeeId} is not on the seeded team`);
  row.certifications = EXPIRED;
};

function seed(over: Record<string, Record<string, unknown>[]> = {}) {
  const staff = (employee_id: string, roles: string[], scope: string[] = []) => ({
    id: `s-${employee_id}`,
    company_id: COMPANY,
    employee_id,
    roles,
    scope_site_ids: scope,
    trade_ids: [],
    certifications: [],
    backup_employee_id: null,
    is_active: true,
  });
  db = createFakeDb(
    {
      company_addons: [{ company_id: COMPANY, addon: "maintenance", enabled: true }],
      companies: [{ id: COMPANY, name: "شركة الريادة", currency: "USD", timezone: "Asia/Hebron", settings: {} }],
      employees: [ADMIN_EMP, TECH, TECH2, DISPATCHER, QUALITY, MGR_MALL1, PLAIN]
        .map((id) => ({ id, company_id: COMPANY, status: "active", first_name: "سامر", last_name: "النجار" }))
        .concat([{ id: GONE, company_id: COMPANY, status: "terminated", first_name: "x", last_name: "y" }]),
      cmms_staff: [
        staff(TECH, ["technician"]),
        staff(TECH2, ["technician"]),
        staff(DISPATCHER, ["dispatcher"]),
        staff(QUALITY, ["quality_approver"]),
        staff(MGR_MALL1, ["maintenance_manager"], [MALL1]),
      ],
      cmms_settings: [],
      cmms_work_orders: [
        {
          id: WO,
          company_id: COMPANY,
          wo_no: 7,
          site_id: MALL1,
          status: "pending_verification",
          version: 4,
          current_cycle_no: 1,
          asset_id: null,
          trade_id: null,
        },
      ],
      cmms_wo_assignments: [
        { id: "as1", company_id: COMPANY, work_order_id: WO, employee_id: TECH, status: "accepted" },
      ],
      cmms_wo_labor_costs: [
        { work_log_id: "l1", company_id: COMPANY, rate_source: "trade", hourly_rate_snapshot: 40, labor_cost: 60 },
        {
          work_log_id: "l2",
          company_id: COMPANY,
          rate_source: "default",
          hourly_rate_snapshot: 55,
          labor_cost: 55,
        },
      ],
      cmms_assets: [{ id: ASSET_MALL2, company_id: COMPANY, site_id: MALL2, operational_status: "operational" }],
      cmms_requests: [
        { id: REQ, company_id: COMPANY, site_id: MALL1, status: "new", version: 1, reporter_employee_id: null },
      ],
      cmms_locations: [{ id: LOC, company_id: COMPANY, site_id: MALL1, is_active: true, name: "Food court" }],
      ...over,
    },
    (name, args) => (rpcHandler ? rpcHandler(name, args) : { data: { ok: true, name }, error: null }),
  );
}

beforeEach(() => {
  rpcHandler = undefined;
  seed();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the guard", () => {
  it("answers 403 MAINTENANCE_NOT_ENABLED when the add-on is off", async () => {
    seed({ company_addons: [{ company_id: COMPANY, addon: "maintenance", enabled: false }] });
    as("company_admin", ADMIN_EMP);
    const res = await call(ME, "GET");
    expect(res.status).toBe(403);
    expect((await json(res)).errorCode).toBe("MAINTENANCE_NOT_ENABLED");
  });
  it("another company's add-on does not count", async () => {
    seed({ company_addons: [{ company_id: OTHER, addon: "maintenance", enabled: true }] });
    as("company_admin", ADMIN_EMP);
    expect((await call(ME, "GET")).status).toBe(403);
  });
  it("the company admin gets manager + admin without a staff row; anyone else needs one", async () => {
    as("company_admin", ADMIN_EMP);
    expect((await json(await call(ME, "GET"))).data.roles).toEqual(["cmms_admin", "maintenance_manager"]);
    as("employee", PLAIN);
    expect((await json(await call(ME, "GET"))).data.roles).toEqual([]);
  });
  it("a terminated employee keeps no maintenance role", async () => {
    seed({
      cmms_staff: [
        { company_id: COMPANY, employee_id: GONE, roles: ["technician"], scope_site_ids: [], is_active: true },
      ],
    });
    as("employee", GONE);
    expect((await call(ME, "GET")).status).toBe(403);
    as("company_admin", GONE);
    expect((await call(ME, "GET")).status).toBe(403);
    as("company_admin", null);
    expect((await call(ME, "GET")).status).toBe(200);
  });
  it("a technician cannot change settings (403)", async () => {
    as("employee", TECH);
    const res = await call(SETTINGS, "PUT", { require_wo_approval: true });
    expect(res.status).toBe(403);
    expect(db.writes.filter((w) => w.table === "cmms_settings")).toEqual([]);
  });
  it("labour is priced at an operational rate: a salary mode cannot be chosen", async () => {
    as("company_admin", ADMIN_EMP);
    expect((await call(SETTINGS, "PUT", { labor_rate_mode: "actual_salary" })).status).toBe(400);
    expect(db.writes.filter((w) => w.table === "cmms_settings")).toEqual([]);
    // An ordinary save always writes the operational mode, in the company's own currency.
    expect((await call(SETTINGS, "PUT", { default_hourly_rate: 30 })).status).toBe(200);
    expect(db.tables.cmms_settings[0]).toMatchObject({
      labor_rate_mode: "operational",
      default_hourly_rate: 30,
      currency: "USD",
    });
  });
  it("a manager limited to Mall 1 gets 404 for an asset in Mall 2", async () => {
    as("employee", MGR_MALL1);
    expect((await call(ASSET, "GET", undefined, { id: ASSET_MALL2 })).status).toBe(404);
  });
});

describe("work-order transitions", () => {
  const body = { action: "verify_approve", expected_version: 4 };
  it("a technician cannot approve quality (403) and nothing is called", async () => {
    as("employee", TECH);
    expect((await call(TRANSITION, "POST", body, { id: WO })).status).toBe(403);
    expect(db.rpcCalls).toEqual([]);
  });
  it("the quality approver can; version, actor and Idempotency-Key reach the database", async () => {
    as("employee", QUALITY);
    const res = await call(TRANSITION, "POST", body, { id: WO }, { "idempotency-key": "approve-wo7-0001" });
    expect(res.status).toBe(200);
    expect(db.rpcCalls[0]).toMatchObject({
      name: "cmms_rpc_transition_wo",
      args: {
        p_company_id: COMPANY,
        p_work_order_id: WO,
        p_action: "verify_approve",
        p_expected_version: 4,
        p_actor_employee_id: QUALITY,
        p_idempotency_key: "approve-wo7-0001",
      },
    });
  });
  it("a malformed Idempotency-Key is refused (400)", async () => {
    as("employee", QUALITY);
    expect((await call(TRANSITION, "POST", body, { id: WO }, { "idempotency-key": "bad key!" })).status).toBe(400);
  });
  it.each([
    ["CMST0", 409, "STALE"],
    ["CMIS0", 409, "MAINTENANCE_INVALID_STATE"],
    ["CMVL0", 422, "MAINTENANCE_VALIDATION"],
    ["CMIK0", 409, "MAINTENANCE_IDEMPOTENCY_CONFLICT"],
    ["CMNF0", 404, "MAINTENANCE_NOT_FOUND"],
  ])("database %s → HTTP %s %s", async (code, status, errorCode) => {
    rpcHandler = () => ({ data: null, error: { code, message: "from the database" } });
    as("employee", QUALITY);
    const res = await call(TRANSITION, "POST", body, { id: WO });
    expect(res.status).toBe(status);
    const out = await json(res);
    expect(out.errorCode).toBe(errorCode);
    expect(out.messageKey).toMatch(/^modules\.maintenance\.errors\./);
  });
  it("a manager of another building cannot see the work order (404)", async () => {
    seed({ cmms_work_orders: [{ id: WO, company_id: COMPANY, site_id: MALL2, status: "open", version: 1 }] });
    as("employee", MGR_MALL1);
    expect(
      (await call(TRANSITION, "POST", { action: "cancel", expected_version: 1, reason: "x" }, { id: WO })).status,
    ).toBe(404);
  });
});

describe("assignment and availability", () => {
  beforeEach(() => {
    seed({
      cmms_work_orders: [
        { id: WO, company_id: COMPANY, site_id: MALL1, status: "open", version: 2, current_cycle_no: 1 },
      ],
    });
  });
  it("someone whose certificate has expired is refused without an override (422)", async () => {
    expire(TECH2);
    as("employee", DISPATCHER);
    const res = await call(ASSIGN, "POST", { action: "assign", employee_id: TECH2, expected_version: 2 }, { id: WO });
    expect(res.status).toBe(422);
    expect(db.rpcCalls).toEqual([]);
  });
  it("a dispatcher cannot override (403), a maintenance manager can, with the reason", async () => {
    expire(TECH2);
    as("employee", DISPATCHER);
    const req = {
      action: "assign",
      employee_id: TECH2,
      expected_version: 2,
      override_reason: "Fire alarm, only gas-certified tech",
    };
    expect((await call(ASSIGN, "POST", req, { id: WO })).status).toBe(403);
    as("company_admin", ADMIN_EMP);
    expect((await call(ASSIGN, "POST", req, { id: WO })).status).toBe(200);
    expect(db.rpcCalls.at(-1)?.args).toMatchObject({ p_is_override: true, p_override_reason: req.override_reason });
  });
  it("someone available is assigned normally", async () => {
    as("employee", DISPATCHER);
    expect(
      (await call(ASSIGN, "POST", { action: "assign", employee_id: TECH2, expected_version: 2 }, { id: WO })).status,
    ).toBe(200);
    expect(db.rpcCalls[0].args).toMatchObject({ p_is_override: false, p_override_reason: null });
  });
  it("a technician accepts for themself only", async () => {
    as("employee", TECH);
    await call(ASSIGN, "POST", { action: "accept" }, { id: WO });
    expect(db.rpcCalls[0].args).toMatchObject({ p_action: "accept", p_employee_id: TECH });
  });
});

describe("labour cost visibility in the work order", () => {
  it("the technician working it sees no labour cost", async () => {
    as("employee", TECH);
    expect((await json(await call(WO_DETAIL, "GET", undefined, { id: WO }))).data.labor_costs).toEqual([]);
  });
  it("a maintenance manager sees the labour cost lines", async () => {
    seed({
      cmms_staff: [
        {
          id: "x",
          company_id: COMPANY,
          employee_id: QUALITY,
          roles: ["maintenance_manager"],
          scope_site_ids: [],
          is_active: true,
        },
      ],
    });
    as("employee", QUALITY);
    const rows = (await json(await call(WO_DETAIL, "GET", undefined, { id: WO }))).data.labor_costs;
    expect(rows.map((r: { work_log_id: string }) => r.work_log_id)).toEqual(["l1", "l2"]);
  });
  it("so does the company admin", async () => {
    as("company_admin", ADMIN_EMP);
    expect((await json(await call(WO_DETAIL, "GET", undefined, { id: WO }))).data.labor_costs).toHaveLength(2);
  });
});

describe("work sessions", () => {
  beforeEach(() => {
    seed({
      cmms_work_orders: [
        { id: WO, company_id: COMPANY, site_id: MALL1, status: "open", version: 2, current_cycle_no: 1 },
      ],
    });
  });
  it("starts a session for the technician; no salary figure is ever handed to the database", async () => {
    as("employee", TECH);
    const res = await call(SESSIONS, "POST", { action: "start", client_event_id: "evt-abc-001" }, { id: WO });
    expect(res.status).toBe(200);
    expect(db.rpcCalls[0]).toMatchObject({
      name: "cmms_rpc_labor_session",
      args: { p_action: "start", p_employee_id: TECH, p_client_event_id: "evt-abc-001" },
    });
    expect(Object.keys(db.rpcCalls[0].args).filter((key) => key.startsWith("p_salary"))).toEqual([]);
    expect(JSON.stringify(await json(res))).not.toMatch(/hourly|salary/);
  });
  it("reads nothing but maintenance tables to do it", async () => {
    as("employee", TECH);
    await call(SESSIONS, "POST", { action: "start" }, { id: WO });
    expect(db.touched.filter((table) => /pay|salary|attendance|leave|shift/.test(table))).toEqual([]);
  });
});

describe("requests", () => {
  it("any current employee may report from inside (no maintenance role needed)", async () => {
    as("employee", PLAIN);
    const res = await call(REQUESTS, "POST", { location_id: LOC, perceived_severity: "high" });
    expect(res.status).toBe(201);
    expect(db.tables.cmms_requests.at(-1)).toMatchObject({ source: "staff", reporter_employee_id: PLAIN });
  });
  it("a terminated employee cannot", async () => {
    as("employee", GONE);
    expect((await call(REQUESTS, "POST", { location_id: LOC, perceived_severity: "high" })).status).toBe(403);
  });
  it("only dispatch roles act on a request", async () => {
    as("employee", TECH);
    expect((await call(REQUEST_ACTION, "POST", { action: "review", expected_version: 1 }, { id: REQ })).status).toBe(
      403,
    );
    as("employee", DISPATCHER);
    expect((await call(REQUEST_ACTION, "POST", { action: "review", expected_version: 1 }, { id: REQ })).status).toBe(
      200,
    );
    expect(db.rpcCalls[0]).toMatchObject({ name: "cmms_rpc_transition_request", args: { p_expected_version: 1 } });
  });
});

describe("attachments — the bytes decide", () => {
  const path = `${COMPANY}/staff/AbCdEfGhIjKlMnOpQrSt12`;
  const text = (value: string) => [...value].map((ch) => ch.charCodeAt(0));
  const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const JPEG = [0xff, 0xd8, 0xff, 0xe0];

  /**
   * Storage's signed URL, serving byte ranges of `file`. The Content-Range
   * total it reports is deliberately false ("/7"): the size must come from
   * the storage record, never from this header.
   */
  const serve = (file: Uint8Array | number[], opts: { ignoreRange?: boolean } = {}) => {
    const bytes = file instanceof Uint8Array ? file : new Uint8Array(file);
    const spy = vi.fn(async (_url: string, init?: { headers?: Record<string, string> }) => {
      const range = /bytes=(\d+)-(\d+)/.exec(init?.headers?.Range ?? "");
      if (!range || opts.ignoreRange) return new Response(bytes as BodyInit, { status: 200 });
      const [from, to] = [Number(range[1]), Number(range[2])];
      return new Response(bytes.slice(from, to + 1) as BodyInit, {
        status: 206,
        headers: { "content-range": `bytes ${from}-${to}/7` },
      });
    });
    vi.stubGlobal("fetch", spy);
    return spy;
  };
  const stage = () => {
    db.tables.cmms_staged_uploads = [{ company_id: COMPANY, storage_path: path, state: "pending" }];
  };
  const attach = () => {
    as("employee", TECH);
    return call(ATTACH, "POST", { path, tag: "after", work_order_id: WO });
  };

  // ── containers ──
  const webm = (...codecs: string[]) => [
    0x1a,
    0x45,
    0xdf,
    0xa3,
    ...new Array(40).fill(0),
    ...codecs.flatMap((codec) => [0x86, 0x80 | codec.length, ...text(codec)]),
    ...new Array(64).fill(0),
  ];
  const oggPage = (magic: string) => [
    ...text("OggS"),
    0,
    0x02, // beginning of a stream
    ...new Array(20).fill(0),
    1, // one segment
    magic.length + 8,
    ...text(magic),
    ...new Array(8).fill(0),
  ];
  const hdlr = (kind: "soun" | "vide") => [
    ...u32(32),
    ...text("hdlr"),
    ...u32(0),
    ...u32(0),
    ...text(kind),
    ...u32(0),
    ...u32(0),
    ...u32(0),
  ];
  /** ftyp · [mdat of `mediaBytes`] · moov(tracks) — `moovFirst` puts moov before the media. */
  const mp4 = (tracks: ("soun" | "vide")[], mediaBytes = 0, moovFirst = false) => {
    const ftyp = [...u32(16), ...text("ftyp"), ...text("isom"), ...u32(0)];
    const handlers = tracks.flatMap(hdlr);
    const moov = [...u32(8 + handlers.length), ...text("moov"), ...handlers];
    const mdat = mediaBytes ? [...u32(8 + mediaBytes), ...text("mdat"), ...new Array(mediaBytes).fill(7)] : [];
    return new Uint8Array(moovFirst ? [...ftyp, ...moov, ...mdat] : [...ftyp, ...mdat, ...moov]);
  };

  it("a program renamed .jpg is deleted and refused", async () => {
    stage();
    serve([0x4d, 0x5a, 0x90, 0x00]);
    const res = await attach();
    expect(res.status).toBe(422);
    expect(db.removed).toEqual([path]);
    expect(db.writes.filter((w) => w.table === "cmms_attachments")).toEqual([]);
  });
  it("another company's path is refused before anything is read", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    as("employee", TECH);
    const res = await call(ATTACH, "POST", {
      path: `${OTHER}/staff/AbCdEfGhIjKlMnOpQrSt12`,
      tag: "after",
      work_order_id: WO,
    });
    expect(res.status).toBe(422);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // ── size: storage's own record, never a header of the partial read ──
  it("a real photo is attached with its real type and its real size", async () => {
    db.objectInfo[path] = 120_000;
    serve(JPEG); // the range answer claims a total of 7 bytes
    const res = await attach();
    expect(res.status).toBe(201);
    expect(db.tables.cmms_attachments.at(-1)).toMatchObject({
      mime_type: "image/jpeg",
      kind: "photo",
      size_bytes: 120_000,
    });
  });
  it("over 10 MB (by storage's record) is refused and removed without reading a byte", async () => {
    stage();
    db.objectInfo[path] = 11 * 1024 * 1024;
    const fetchSpy = serve(JPEG);
    expect((await attach()).status).toBe(422);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.removed).toEqual([path]);
  });
  it("a size storage cannot tell is refused — it is never guessed from the partial read", async () => {
    stage();
    db.objectInfo[path] = null;
    const fetchSpy = serve(JPEG);
    expect((await attach()).status).toBe(422);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(db.writes.filter((w) => w.table === "cmms_attachments")).toEqual([]);
  });
  it("a file that was never uploaded is refused (nothing to remove)", async () => {
    stage();
    db.objectInfo[path] = "missing";
    expect((await attach()).status).toBe(422);
    expect(db.removed).toEqual([]);
  });

  // ── bounded reads ──
  it("asks for the first 64 KB only, and stops reading when storage sends the whole file anyway", async () => {
    db.objectInfo[path] = 4 * 1024 * 1024;
    let sent = 0;
    const CHUNK = 16 * 1024;
    const whole = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = new Uint8Array(CHUNK);
        if (sent === 0) chunk.set(JPEG);
        sent += CHUNK;
        if (sent >= 4 * 1024 * 1024) controller.close();
        else controller.enqueue(chunk);
      },
    });
    const fetchSpy = vi.fn(async () => new Response(whole, { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    expect((await attach()).status).toBe(201);
    expect(fetchSpy.mock.calls[0]).toMatchObject([expect.any(String), { headers: { Range: "bytes=0-65535" } }]);
    // 64 KB wanted; a few chunks of read-ahead at most — never the 4 MB.
    expect(sent).toBeLessThanOrEqual(64 * 1024 + 4 * CHUNK);
  });

  // ── a voice note must be sound only ──
  it.each([
    ["WebM with an Opus track", () => webm("A_OPUS")],
    ["Ogg Opus", () => oggPage("OpusHead")],
    ["M4A (sound track only)", () => mp4(["soun"], 0, true)],
    ["M4A whose track list comes after 200 KB of media", () => mp4(["soun"], 200_000)],
  ])("voice: %s is accepted", async (_name, build) => {
    const file = new Uint8Array(build());
    db.objectInfo[path] = file.length;
    serve(file);
    const res = await attach();
    expect(res.status).toBe(201);
    expect(db.tables.cmms_attachments.at(-1)).toMatchObject({ kind: "voice", size_bytes: file.length });
  });
  it.each([
    ["a WebM video (VP9 + Opus)", () => webm("V_VP9", "A_OPUS")],
    ["a WebM with no audio track", () => webm("V_VP8")],
    ["an Ogg video (Theora + Vorbis)", () => [...oggPage("\u0080theora"), ...oggPage("\u0001vorbis")]],
    ["an MP4 video (moov first)", () => mp4(["vide", "soun"], 0, true)],
    ["an MP4 video whose track list comes after 200 KB of media", () => mp4(["vide", "soun"], 200_000)],
    ["an MP4 with no track list at all", () => mp4([], 0, true)],
  ])("voice: %s is deleted and refused", async (_name, build) => {
    stage();
    const file = new Uint8Array(build());
    db.objectInfo[path] = file.length;
    serve(file);
    expect((await attach()).status).toBe(422);
    expect(db.removed).toEqual([path]);
    expect(db.writes.filter((w) => w.table === "cmms_attachments")).toEqual([]);
  });
  it("an MP4 whose track list cannot be reached (storage ignores ranges) is refused, not read whole", async () => {
    stage();
    const file = mp4(["soun"], 200_000);
    db.objectInfo[path] = file.length;
    const fetchSpy = serve(file, { ignoreRange: true });
    expect((await attach()).status).toBe(422);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(3);
  });

  // ── a removal that fails is tracked, not lost ──
  it("when the refused file cannot be removed, it stays claimed for the cleanup job", async () => {
    stage();
    db.storageFail.remove = true;
    serve([0x4d, 0x5a, 0x90, 0x00]);
    expect((await attach()).status).toBe(422);
    expect(db.removed).toEqual([]);
    expect(db.tables.cmms_staged_uploads).toEqual([
      expect.objectContaining({ storage_path: path, state: "deleting", claimed_at: expect.any(String) }),
    ]);
  });
  it("once removed, the refused file's staging row is gone", async () => {
    stage();
    serve([0x4d, 0x5a, 0x90, 0x00]);
    await attach();
    expect(db.tables.cmms_staged_uploads).toEqual([]);
  });
});

describe("dispatcher vs maintenance manager", () => {
  const open = { id: WO, company_id: COMPANY, site_id: MALL1, status: "open", version: 3, current_cycle_no: 1 };
  it.each(["approve", "emergency_start", "cancel", "reopen"])("a dispatcher cannot %s (403)", async (action) => {
    seed({ cmms_work_orders: [open] });
    as("employee", DISPATCHER);
    const res = await call(TRANSITION, "POST", { action, expected_version: 3, reason: "x" }, { id: WO });
    expect(res.status).toBe(403);
    expect(db.rpcCalls).toEqual([]);
  });
  it.each(["approve", "emergency_start", "cancel", "reopen"])("a maintenance manager can %s", async (action) => {
    seed({ cmms_work_orders: [open] });
    as("company_admin", ADMIN_EMP);
    expect((await call(TRANSITION, "POST", { action, expected_version: 3, reason: "x" }, { id: WO })).status).toBe(200);
  });
  it.each([
    ["set_priority", { priority: "P1" }],
    ["put_on_hold", { hold_reason_id: "40000000-0000-4000-8000-000000000001" }],
    ["resume", {}],
  ])("a dispatcher keeps %s", async (action, options) => {
    seed({ cmms_work_orders: [open] });
    as("employee", DISPATCHER);
    expect((await call(TRANSITION, "POST", { action, expected_version: 3, options }, { id: WO })).status).toBe(200);
  });
  it("a dispatcher cannot complete the work, nor decide a hold", async () => {
    seed({ cmms_work_orders: [{ ...open, status: "in_progress" }] });
    as("employee", DISPATCHER);
    expect((await call(TRANSITION, "POST", { action: "complete_work", expected_version: 3 }, { id: WO })).status).toBe(
      403,
    );
  });
});

describe("technician: only the accepted lead holds or completes", () => {
  const busy = { id: WO, company_id: COMPANY, site_id: MALL1, status: "in_progress", version: 5, current_cycle_no: 1 };
  const asg = (employee_id: string, assignment_role: string, status: string) => ({
    id: `a-${employee_id}`,
    company_id: COMPANY,
    work_order_id: WO,
    employee_id,
    assignment_role,
    status,
  });
  it("the accepted lead can complete and hold", async () => {
    seed({ cmms_work_orders: [busy], cmms_wo_assignments: [asg(TECH, "lead", "accepted")] });
    as("employee", TECH);
    expect((await call(TRANSITION, "POST", { action: "complete_work", expected_version: 5 }, { id: WO })).status).toBe(
      200,
    );
    expect(
      (
        await call(
          TRANSITION,
          "POST",
          {
            action: "put_on_hold",
            expected_version: 5,
            options: { hold_reason_id: "40000000-0000-4000-8000-000000000001" },
          },
          { id: WO },
        )
      ).status,
    ).toBe(200);
  });
  it("a member (not the lead) cannot", async () => {
    seed({ cmms_work_orders: [busy], cmms_wo_assignments: [asg(TECH, "member", "accepted")] });
    as("employee", TECH);
    expect((await call(TRANSITION, "POST", { action: "complete_work", expected_version: 5 }, { id: WO })).status).toBe(
      403,
    );
    expect(
      (await call(TRANSITION, "POST", { action: "put_on_hold", expected_version: 5, options: {} }, { id: WO })).status,
    ).toBe(403);
  });
  it("a lead who has not accepted yet cannot", async () => {
    seed({ cmms_work_orders: [busy], cmms_wo_assignments: [asg(TECH, "lead", "pending")] });
    as("employee", TECH);
    expect((await call(TRANSITION, "POST", { action: "complete_work", expected_version: 5 }, { id: WO })).status).toBe(
      403,
    );
  });
});

describe("asset register and card (the screens' reads)", () => {
  const list = (query: string) =>
    ASSETS(
      new Request(`http://localhost/api/maintenance/assets?${query}`) as never,
      {
        params: Promise.resolve({}),
      } as never,
    );
  const assets = [
    { id: "a1", company_id: COMPANY, site_id: MALL1, asset_tag: "CH-01", operational_status: "operational" },
    { id: "a2", company_id: COMPANY, site_id: MALL1, asset_tag: "ESC-02", operational_status: "down" },
    { id: "a3", company_id: COMPANY, site_id: MALL1, asset_tag: "OLD-09", operational_status: "retired" },
  ];
  const tags = async (r: Response) =>
    ((await json(r)).data.assets as { asset_tag: string }[]).map((a) => a.asset_tag).sort();

  it("hides retired assets unless the status filter asks for them", async () => {
    seed({ cmms_assets: assets });
    as("company_admin", ADMIN_EMP);
    expect(await tags(await list(""))).toEqual(["CH-01", "ESC-02"]);
    expect(await tags(await list("status=retired"))).toEqual(["OLD-09"]);
    expect(await tags(await list("status=all"))).toEqual(["CH-01", "ESC-02", "OLD-09"]);
    expect(await tags(await list("status=down"))).toEqual(["ESC-02"]);
  });

  it("sends the cumulative cost to managers only", async () => {
    seed({
      cmms_assets: [
        {
          id: ASSET_MALL2,
          company_id: COMPANY,
          site_id: MALL1,
          operational_status: "operational",
          cumulative_cost: 1250.5,
        },
      ],
    });
    as("company_admin", ADMIN_EMP);
    expect((await json(await call(ASSET, "GET", undefined, { id: ASSET_MALL2 }))).data.asset.cumulative_cost).toBe(
      1250.5,
    );
    as("employee", TECH);
    const tech = await json(await call(ASSET, "GET", undefined, { id: ASSET_MALL2 }));
    expect(tech.data.asset).not.toHaveProperty("cumulative_cost");
    expect(tech.data.qr_codes).toEqual([]);
  });

  it("tells the screens the company name for the printed labels", async () => {
    as("company_admin", ADMIN_EMP);
    expect((await json(await call(ME, "GET"))).data.company_name).toBe("شركة الريادة");
  });
});

describe("request and work-order lists (the screens' filters)", () => {
  const get = (handler: typeof REQUEST_LIST, query: string) =>
    handler(
      new Request(`http://localhost/api/maintenance/x?${query}`) as never,
      {
        params: Promise.resolve({}),
      } as never,
    );

  it("filters requests by perceived severity", async () => {
    seed({
      cmms_requests: [
        { id: "r1", company_id: COMPANY, site_id: MALL1, status: "new", perceived_severity: "safety", request_no: 1 },
        { id: "r2", company_id: COMPANY, site_id: MALL1, status: "new", perceived_severity: "low", request_no: 2 },
        {
          id: "r3",
          company_id: COMPANY,
          site_id: MALL1,
          status: "rejected",
          perceived_severity: "safety",
          request_no: 3,
        },
      ],
    });
    as("company_admin", ADMIN_EMP);
    const body = await json(await get(REQUEST_LIST, "severity=safety&status=new,under_review"));
    expect(body.data.requests.map((r: { id: string }) => r.id)).toEqual(["r1"]);
  });

  it("finds a work order by its number", async () => {
    seed({
      cmms_work_orders: [
        { id: "w1", company_id: COMPANY, wo_no: 31, site_id: MALL1, status: "open", title: "A", priority: "P2" },
        { id: "w2", company_id: COMPANY, wo_no: 32, site_id: MALL1, status: "open", title: "B", priority: "P3" },
      ],
    });
    as("company_admin", ADMIN_EMP);
    for (const q of ["31", "WO-00031", "wo31"]) {
      const body = await json(await get(WO_LIST, `q=${q}`));
      expect(body.data.work_orders.map((w: { id: string }) => w.id)).toEqual(["w1"]);
    }
  });
});

describe("team and settings screens (maintenance admin only)", () => {
  it("lists the company's current employees for the pickers, nobody else's", async () => {
    seed({
      employees: [
        { id: TECH, company_id: COMPANY, status: "active", first_name: "ليان", last_name: "خوري" },
        { id: GONE, company_id: COMPANY, status: "terminated", first_name: "x", last_name: "y" },
        { id: PLAIN, company_id: OTHER, status: "active", first_name: "z", last_name: "w" },
      ],
    });
    as("company_admin", null);
    const body = await json(await call(STAFF_EMPLOYEES, "GET"));
    expect(body.data.employees.map((e: { id: string }) => e.id)).toEqual([TECH]);
  });

  it("refuses the pickers and the team changes to anyone but cmms_admin", async () => {
    as("employee", DISPATCHER);
    expect((await call(STAFF_EMPLOYEES, "GET")).status).toBe(403);
    const add = await call(STAFF_ADD, "POST", { employee_id: PLAIN, roles: ["technician"] });
    expect(add.status).toBe(403);
    expect((await call(CATALOG_ADD, "POST", { name: "كهرباء" }, { kind: "trades" })).status).toBe(403);
  });

  it("a staff member with the cmms_admin role manages the team without being a company admin", async () => {
    seed({
      cmms_staff: [
        {
          id: "s-admin",
          company_id: COMPANY,
          employee_id: QUALITY,
          roles: ["cmms_admin"],
          scope_site_ids: [],
          is_active: true,
        },
      ],
    });
    as("employee", QUALITY);
    expect((await call(STAFF_EMPLOYEES, "GET")).status).toBe(200);
    const add = await call(STAFF_ADD, "POST", { employee_id: PLAIN, roles: ["technician", "team_lead"] });
    expect(add.status).toBe(201);
    expect(db.tables.cmms_staff.find((r) => r.employee_id === PLAIN)?.roles).toEqual(["technician", "team_lead"]);
  });

  it("adds only current employees, and switching someone off keeps their row", async () => {
    const ROW = "5f000000-0000-4000-8000-000000000001";
    seed({
      cmms_staff: [
        { id: ROW, company_id: COMPANY, employee_id: TECH, roles: ["technician"], scope_site_ids: [], is_active: true },
      ],
    });
    as("company_admin", ADMIN_EMP);
    expect((await call(STAFF_ADD, "POST", { employee_id: GONE, roles: ["technician"] })).status).toBe(422);
    const off = await call(STAFF_EDIT, "PATCH", { is_active: false }, { id: ROW });
    expect(off.status).toBe(200);
    expect(db.tables.cmms_staff).toHaveLength(1);
    expect(db.tables.cmms_staff[0].is_active).toBe(false);
  });

  it("makes an English code for a hold reason named only in Arabic", async () => {
    as("company_admin", ADMIN_EMP);
    seed({ cmms_hold_reasons: [] });
    const res = await call(
      CATALOG_ADD,
      "POST",
      { name: "بانتظار موافقة العميل", pauses_sla: false, requires_approval: true },
      { kind: "hold-reasons" },
    );
    expect(res.status).toBe(201);
    const [a] = db.tables.cmms_hold_reasons;
    expect(a.code).toMatch(/^[a-z0-9_]{1,40}$/);
    await call(
      CATALOG_ADD,
      "POST",
      { name: "سبب آخر", pauses_sla: true, requires_approval: false },
      {
        kind: "hold-reasons",
      },
    );
    expect(db.tables.cmms_hold_reasons[1].code).not.toBe(a.code);
  });

  it("starts with the default hold reasons; the end of a shift does not pause the clock", () => {
    const shiftEnd = DEFAULT_HOLD_REASONS.find((r) => r.code === "shift_end");
    expect(shiftEnd).toMatchObject({ pauses_sla: false, requires_approval: false });
    for (const r of DEFAULT_HOLD_REASONS) expect(r.code).toMatch(/^[a-z0-9_]{1,40}$/);
  });

  it("adds a hold reason with its own code and both flags", async () => {
    as("company_admin", ADMIN_EMP);
    seed({ cmms_hold_reasons: [] });
    const res = await call(
      CATALOG_ADD,
      "POST",
      { code: "r_abc123", name: "بانتظار موافقة العميل", pauses_sla: true, requires_approval: false },
      { kind: "hold-reasons" },
    );
    expect(res.status).toBe(201);
    expect(db.tables.cmms_hold_reasons[0]).toMatchObject({ company_id: COMPANY, pauses_sla: true });
  });
});

describe("a new technician with a sign-in (maintenance team screen)", () => {
  const body = {
    first_name: "كريم",
    last_name: "عودة",
    employee_code: "T-1043",
    password: "first-pass-123",
    roles: ["technician"],
  };
  const KEY = "op-11111111-aaaa";
  const post = (payload: Record<string, unknown> = body, key: string | null = KEY) =>
    call(STAFF_ACCOUNT, "POST", payload, {}, key ? { "Idempotency-Key": key } : {});
  const filesOf = (code: string) => db.tables.employees.filter((e) => e.employee_code === code);
  const creates = () => db.authCalls.filter((c) => c.op === "createUser").length;
  const deletes = () => db.authCalls.filter((c) => c.op === "deleteUser").length;

  it("makes the file, a hidden-address sign-in, the profile, the team row and the audit event", async () => {
    as("company_admin", ADMIN_EMP);
    const res = await post();
    expect(res.status).toBe(201);
    const out = (await json(res)).data;
    // The one credential contract: employee code + company name (+ the password the screen holds).
    expect(out).toMatchObject({ employee_code: "T-1043", company_name: "شركة الريادة", resumed: false });
    expect(out).not.toHaveProperty("sign_in");
    const emp = db.tables.employees.find((e) => e.id === out.employee_id);
    expect(emp).toMatchObject({ company_id: COMPANY, employee_code: "T-1043", tracks_attendance: false });
    const created = db.authCalls.find((c) => c.op === "createUser")?.args[0] as Record<string, unknown>;
    expect(created.email).toBe(`${out.employee_id}@employees.juthour.invalid`);
    expect(created.app_metadata).toEqual({ password_is_initial: true, cmms_provision_key: KEY });
    expect(db.tables.profiles?.[0]).toMatchObject({
      company_id: COMPANY,
      role: "employee",
      employee_id: out.employee_id,
    });
    expect(db.tables.cmms_staff.find((r) => r.id === out.staff_id)?.roles).toEqual(["technician"]);
    expect(db.tables.cmms_audit_logs.filter((r) => r.action === "account_created")).toHaveLength(1);
    // The password reaches Auth only: never a table, never a database function.
    expect(JSON.stringify(db.writes)).not.toContain("first-pass-123");
    expect(JSON.stringify(db.rpcCalls)).not.toContain("first-pass-123");
    expect(JSON.stringify(db.tables.cmms_audit_logs)).not.toContain("first-pass-123");
  });

  it("email only: still hands over an employee code and the company name — never 'sign in by email'", async () => {
    as("company_admin", ADMIN_EMP);
    const res = await post({ ...body, employee_code: null, email: "Karim@Example.com" });
    expect(res.status).toBe(201);
    const out = (await json(res)).data;
    expect(out.employee_code).toMatch(/^EMP-\d{4}$/);
    expect(out.company_name).toBe("شركة الريادة");
    expect(out).not.toHaveProperty("sign_in");
    // The email only decides the address the sign-in is registered under.
    const created = db.authCalls.find((c) => c.op === "createUser")?.args[0] as Record<string, unknown>;
    expect(created.email).toBe("karim@example.com");
    expect(db.tables.employees.find((e) => e.id === out.employee_id)?.email).toBe("karim@example.com");
  });

  it("code and email: the same contract — the typed code and the company name", async () => {
    as("company_admin", ADMIN_EMP);
    const out = (await json(await post({ ...body, email: "karim@example.com" }))).data;
    expect(out).toMatchObject({ employee_code: "T-1043", company_name: "شركة الريادة" });
  });

  it("neither a code nor an email is needed: the next code is given", async () => {
    as("company_admin", ADMIN_EMP);
    const res = await post({ ...body, employee_code: null });
    expect(res.status).toBe(201);
    expect((await json(res)).data.employee_code).toMatch(/^EMP-\d{4}$/);
  });

  it("the same request again answers the ORIGINAL result — no second account, no 'code in use'", async () => {
    as("company_admin", ADMIN_EMP);
    const first = (await json(await post())).data;
    const again = await post();
    expect(again.status).toBe(200);
    const replay = (await json(again)).data;
    expect(replay).toMatchObject({
      employee_id: first.employee_id,
      staff_id: first.staff_id,
      employee_code: "T-1043",
      company_name: "شركة الريادة",
      resumed: true,
    });
    expect(filesOf("T-1043")).toHaveLength(1);
    expect(creates()).toBe(1);
    expect(db.tables.cmms_staff.filter((r) => r.employee_id === first.employee_id)).toHaveLength(1);
    expect(db.tables.cmms_audit_logs.filter((r) => r.action === "account_created")).toHaveLength(1);
  });

  it("refuses the same operation id for a different person", async () => {
    as("company_admin", ADMIN_EMP);
    await post();
    const res = await post({ ...body, last_name: "سلامة", employee_code: "T-2000" });
    expect(res.status).toBe(409);
    expect((await json(res)).errorCode).toBe("MAINTENANCE_IDEMPOTENCY_CONFLICT");
    expect(filesOf("T-2000")).toHaveLength(0);
  });

  it("refuses a code already in use before any sign-in is made, and keeps no operation", async () => {
    seed({
      employees: [
        { id: TECH, company_id: COMPANY, status: "active", employee_code: "t-1043", first_name: "x", last_name: "y" },
      ],
    });
    as("company_admin", null);
    expect((await post()).status).toBe(409);
    expect(db.authCalls).toEqual([]);
    expect(db.tables.cmms_idempotency_keys ?? []).toEqual([]);
  });

  it("the email is someone else's: the file is undone, their account is never touched", async () => {
    as("company_admin", ADMIN_EMP);
    db.auth.users.push({ id: "someone-else", email: "karim@example.com", app_metadata: {} });
    const before = db.tables.employees.length;
    const res = await post({ ...body, email: "karim@example.com" });
    expect(res.status).toBe(409);
    expect(db.tables.employees.length).toBe(before);
    expect(db.tables.cmms_idempotency_keys).toEqual([]);
    expect(deletes()).toBe(0);
    expect(db.auth.users.map((u) => u.id)).toEqual(["someone-else"]);
    expect(db.tables.cmms_audit_logs.some((r) => r.action === "account_aborted")).toBe(true);
    // Undone completely — the operation too: the same form, corrected, goes through.
    expect((await post({ ...body, email: "karim2@example.com" })).status).toBe(201);
    expect(filesOf("T-1043")).toHaveLength(1);
  });

  it("interrupted while making the sign-in: nothing is undone, the retry adopts it and finishes", async () => {
    as("company_admin", ADMIN_EMP);
    // The sign-in WAS made, but the answer never arrived.
    db.auth.fail.createUser = { message: "fetch failed", after: true };
    const first = await post();
    expect(first.status).toBe(503);
    expect((await json(first)).errorCode).toBe("MAINTENANCE_INCOMPLETE");
    expect(filesOf("T-1043")).toHaveLength(1);
    expect(deletes()).toBe(0);
    expect(db.tables.cmms_staff.some((r) => r.employee_id === filesOf("T-1043")[0].id)).toBe(false);

    const second = await post();
    expect(second.status).toBe(200);
    const out = (await json(second)).data;
    expect(out).toMatchObject({ employee_code: "T-1043", company_name: "شركة الريادة", resumed: true });
    // One file, one sign-in (the one already made, found by its stamp), one team row.
    expect(filesOf("T-1043")).toHaveLength(1);
    expect(creates()).toBe(1);
    expect(db.auth.users).toHaveLength(1);
    expect(db.tables.profiles?.[0]).toMatchObject({ id: db.auth.users[0].id, employee_id: out.employee_id });
    expect(db.tables.cmms_staff.filter((r) => r.employee_id === out.employee_id)).toHaveLength(1);
  });

  it("Auth unreachable before anything was made: kept as incomplete, the retry completes it", async () => {
    as("company_admin", ADMIN_EMP);
    db.auth.fail.createUser = { message: "fetch failed" };
    expect((await post()).status).toBe(503);
    expect(db.auth.users).toHaveLength(0);
    const second = await post();
    expect(second.status).toBe(200);
    expect(db.auth.users).toHaveLength(1);
    expect(filesOf("T-1043")).toHaveLength(1);
  });

  it("the team row is REFUSED by the database: the sign-in and the file are undone, each undo checked", async () => {
    as("company_admin", ADMIN_EMP);
    db.rpcFail.cmms_provision_finish = { code: "CMFR0", message: "Grant exceeds scope" };
    const before = db.tables.employees.length;
    const res = await post();
    expect(res.status).toBe(403);
    expect(deletes()).toBe(1);
    expect(db.auth.users).toHaveLength(0);
    expect(db.tables.employees.length).toBe(before);
    expect(db.tables.profiles ?? []).toEqual([]);
    expect(db.tables.cmms_idempotency_keys).toEqual([]);
  });

  it("the finish's outcome is UNKNOWN: a committed account is never deleted; the retry answers it", async () => {
    as("company_admin", ADMIN_EMP);
    // Committed in the database, answer lost on the way back.
    db.rpcFail.cmms_provision_finish = { message: "fetch failed", after: true };
    const first = await post();
    expect(first.status).toBe(503);
    expect(deletes()).toBe(0);
    expect(db.auth.users).toHaveLength(1);
    expect(filesOf("T-1043")).toHaveLength(1);

    const second = await post();
    expect(second.status).toBe(200);
    const out = (await json(second)).data;
    expect(out).toMatchObject({ employee_code: "T-1043", resumed: true });
    expect(db.tables.cmms_staff.filter((r) => r.employee_id === out.employee_id)).toHaveLength(1);
    expect(creates()).toBe(1);
  });

  it("an undo that fails is not ignored: reported as incomplete, and the retry finishes the account", async () => {
    as("company_admin", ADMIN_EMP);
    db.rpcFail.cmms_provision_finish = { code: "CMST0", message: "Record changed" };
    db.auth.fail.deleteUser = { message: "upstream error", status: 500 };
    const first = await post();
    expect(first.status).toBe(503);
    expect((await json(first)).errorCode).toBe("MAINTENANCE_INCOMPLETE");
    // Not half-undone: the sign-in could not be removed, so the file was kept too.
    expect(db.auth.users).toHaveLength(1);
    expect(filesOf("T-1043")).toHaveLength(1);
    expect(db.rpcCalls.some((c) => c.name === "cmms_provision_abort")).toBe(false);

    const second = await post();
    expect(second.status).toBe(200);
    expect(creates()).toBe(1);
    expect(db.tables.cmms_staff.filter((r) => r.employee_id === filesOf("T-1043")[0].id)).toHaveLength(1);
  });

  it("a refused password is undone like any refusal", async () => {
    as("company_admin", ADMIN_EMP);
    db.auth.fail.updateUserById = { message: "Password is too weak", status: 422 };
    const before = db.tables.employees.length;
    expect((await post()).status).toBe(422);
    expect(db.auth.users).toHaveLength(0);
    expect(db.tables.employees.length).toBe(before);
  });

  it("works without an Idempotency-Key (one operation, just not resumable), and refuses a malformed one", async () => {
    as("company_admin", ADMIN_EMP);
    expect((await post(body, null)).status).toBe(201);
    expect((await post({ ...body, employee_code: "T-2" }, "short")).status).toBe(400);
  });

  it("is for the maintenance admin only, and checks the password length", async () => {
    as("company_admin", null);
    expect((await post({ ...body, password: "short" })).status).toBe(400);
    as("employee", DISPATCHER);
    expect((await post()).status).toBe(403);
    expect(db.authCalls).toEqual([]);
  });
});

describe("field app: my day and the scanner", () => {
  const WO_OPEN = "d0000000-0000-4000-8000-000000000002";
  const WO_P1 = "d0000000-0000-4000-8000-000000000003";
  const WO_THEIRS = "d0000000-0000-4000-8000-000000000004";
  const WO_OTHER_CO = "d0000000-0000-4000-8000-000000000005";
  const ASSET = "aa000000-0000-4000-8000-000000000001";
  const LABEL = "q".repeat(43);
  const wo = (id: string, no: number, status: string, priority: string, extra: Record<string, unknown> = {}) => ({
    id,
    company_id: COMPANY,
    wo_no: no,
    title: `WO ${no}`,
    site_id: MALL1,
    status,
    priority,
    version: 1,
    current_cycle_no: 1,
    asset_id: null,
    location_id: LOC,
    updated_at: "2026-11-23T08:00:00Z",
    ...extra,
  });
  const fieldSeed = (over: Record<string, Record<string, unknown>[]> = {}) =>
    seed({
      cmms_work_orders: [
        wo(WO_OPEN, 11, "open", "P3"),
        wo(WO_P1, 12, "open", "P1"),
        wo(WO_THEIRS, 13, "open", "P1"),
        { ...wo(WO_OTHER_CO, 14, "open", "P1"), company_id: OTHER },
        wo(WO, 7, "in_progress", "P2", { asset_id: ASSET }),
      ],
      cmms_wo_assignments: [
        { company_id: COMPANY, work_order_id: WO_OPEN, employee_id: TECH, status: "pending", assignment_role: "lead" },
        { company_id: COMPANY, work_order_id: WO_P1, employee_id: TECH, status: "accepted", assignment_role: "lead" },
        { company_id: COMPANY, work_order_id: WO, employee_id: TECH, status: "accepted", assignment_role: "member" },
        {
          company_id: COMPANY,
          work_order_id: WO_THEIRS,
          employee_id: TECH2,
          status: "accepted",
          assignment_role: "lead",
        },
        {
          company_id: OTHER,
          work_order_id: WO_OTHER_CO,
          employee_id: TECH,
          status: "accepted",
          assignment_role: "lead",
        },
      ],
      cmms_wo_work_logs: [],
      cmms_wo_checklists: [],
      cmms_attachments: [],
      cmms_assets: [
        {
          id: ASSET,
          company_id: COMPANY,
          site_id: MALL1,
          asset_tag: "AHU-07",
          operational_status: "down",
          location_id: LOC,
        },
        { id: ASSET_MALL2, company_id: COMPANY, site_id: MALL2, asset_tag: "CH-02", operational_status: "operational" },
      ],
      cmms_qr_codes: [
        { company_id: COMPANY, qr_token: LABEL, asset_id: ASSET, location_id: null, site_id: MALL1, is_active: true },
      ],
      ...over,
    });
  const lookup = (query: string) =>
    FIELD_LOOKUP(
      new Request(`http://localhost/api/maintenance/field/lookup?${query}`) as never,
      {
        params: Promise.resolve({}),
      } as never,
    );

  it("lists only my own jobs in this company: waiting first, then by priority", async () => {
    fieldSeed();
    as("employee", TECH);
    const data = (await json(await call(FIELD_TODAY, "GET"))).data;
    expect(data.pending.map((w: { id: string }) => w.id)).toEqual([WO_OPEN]);
    expect(data.active.map((w: { id: string }) => w.id)).toEqual([WO_P1, WO]);
    expect(data.active[1].my_role).toBe("member");
    expect(data.running).toBeNull();
    expect(data).not.toHaveProperty("hr_enabled");
    expect(JSON.stringify(data)).not.toContain(WO_THEIRS);
    expect(JSON.stringify(data)).not.toContain(WO_OTHER_CO);
  });

  it("puts the running job on top; a member on a down asset is reminded of the after photo, then stops", async () => {
    const running = {
      id: "wl1",
      company_id: COMPANY,
      work_order_id: WO,
      employee_id: TECH,
      started_at: "2026-11-23T07:00:00Z",
      ended_at: null,
    };
    fieldSeed({ cmms_wo_work_logs: [running] });
    as("employee", TECH);
    let data = (await json(await call(FIELD_TODAY, "GET"))).data;
    expect(data.running.work_order.id).toBe(WO);
    expect(data.active.map((w: { id: string }) => w.id)).toEqual([WO_P1]);
    expect(data.focus).toMatchObject({ work_order_id: WO, key: "take_after_photo", thenComplete: false });

    fieldSeed({
      cmms_wo_work_logs: [running],
      cmms_attachments: [{ id: "f1", company_id: COMPANY, work_order_id: WO, cycle_no: 1, tag: "after" }],
    });
    data = (await json(await call(FIELD_TODAY, "GET"))).data;
    expect(data.focus).toMatchObject({ work_order_id: WO, key: "stop_session" });
  });

  it("is for maintenance people only", async () => {
    fieldSeed();
    as("employee", PLAIN);
    expect((await call(FIELD_TODAY, "GET")).status).toBe(403);
    expect((await lookup(`token=${LABEL}`)).status).toBe(403);
  });

  it("my day is for technicians and team leads — the same rule as the /field gate", async () => {
    fieldSeed();
    // A maintenance role, but not a field one: the dispatcher works on the desktop.
    as("employee", DISPATCHER);
    const res = await call(FIELD_TODAY, "GET");
    expect(res.status).toBe(403);
    expect((await json(res)).errorCode).toBe("MAINTENANCE_FORBIDDEN");
    as("employee", TECH);
    expect((await call(FIELD_TODAY, "GET")).status).toBe(200);
  });

  it("a scanned label shows the asset and its open jobs, mine marked", async () => {
    fieldSeed();
    as("employee", TECH);
    const res = await lookup(`token=${LABEL}`);
    expect(res.status).toBe(200);
    const data = (await json(res)).data;
    expect(data.target).toMatchObject({ kind: "asset", id: ASSET });
    expect(data.open_work_orders).toEqual([expect.objectContaining({ id: WO, mine: true })]);
    expect(data.report).toEqual({ location_id: LOC, asset_id: ASSET });
  });

  it("a typed tag finds the asset; anything else answers not found", async () => {
    fieldSeed();
    as("employee", TECH);
    expect((await json(await lookup("tag=AHU-07"))).data.target.id).toBe(ASSET);
    const asset = db.tables.cmms_assets.find((row) => row.id === ASSET);
    if (!asset) throw Error("Missing test asset");
    asset.asset_tag = "AHU_%01";
    expect((await json(await lookup(`tag=${encodeURIComponent("  AHU_%01  ")}`))).data.target.id).toBe(ASSET);
    expect((await lookup("tag=AHU01")).status).toBe(404);
    expect((await lookup("tag=NOPE-1")).status).toBe(404);
    expect((await lookup("token=short")).status).toBe(404);
    expect((await lookup(`token=${"z".repeat(43)}`)).status).toBe(404);
    expect((await lookup("")).status).toBe(422);
  });

  it("an asset outside my buildings looks like no asset at all", async () => {
    fieldSeed({
      cmms_staff: [
        {
          id: "s1",
          company_id: COMPANY,
          employee_id: TECH,
          roles: ["technician"],
          scope_site_ids: [MALL1],
          is_active: true,
        },
      ],
    });
    as("employee", TECH);
    expect((await lookup("tag=CH-02")).status).toBe(404);
  });
});

describe("building-scoped staff delegation", () => {
  it("applies the same ceiling to staff creation, editing and account provisioning", async () => {
    const id = "50000000-0000-4000-8000-000000000099";
    seed({
      cmms_staff: [
        {
          id,
          employee_id: QUALITY,
          company_id: COMPANY,
          is_active: true,
          roles: ["cmms_admin"],
          scope_site_ids: [MALL1],
        },
      ],
    });
    as("employee", QUALITY);
    for (const scope_site_ids of [[], [MALL1, MALL2]]) {
      expect((await call(STAFF_EDIT, "PATCH", { scope_site_ids }, { id })).status).toBe(403);
      expect(
        (await call(STAFF_ADD, "POST", { employee_id: PLAIN, roles: ["technician"], scope_site_ids })).status,
      ).toBe(403);
      expect(
        (
          await call(STAFF_ACCOUNT, "POST", {
            first_name: "Test",
            last_name: "Technician",
            employee_code: "T123",
            password: "a-long-password",
            roles: ["technician"],
            scope_site_ids,
          })
        ).status,
      ).toBe(403);
    }
    expect(db.authCalls).toEqual([]);
    expect(db.rpcCalls).toEqual([]);
  });
});

// ── Wave 2 · workstream 9 ──────────────────────────────────────────────────

describe("the backup technician is judged by the same checks as everyone else", () => {
  const openWo = { id: WO, company_id: COMPANY, site_id: MALL1, status: "open", version: 2, current_cycle_no: 1 };
  const member = (employee_id: string, over: Record<string, unknown> = {}) => ({
    id: `s-${employee_id}`,
    company_id: COMPANY,
    employee_id,
    roles: ["technician"],
    scope_site_ids: [],
    trade_ids: [],
    certifications: [],
    backup_employee_id: null,
    is_active: true,
    ...over,
  });
  /** TECH's backup is TECH2 (or `backup`); `second` shapes the backup's own team row. */
  const team = (second: Record<string, unknown> | null, extra: Record<string, unknown> = {}, backup = TECH2) =>
    seed({
      cmms_work_orders: [openWo],
      cmms_staff: [
        member(TECH, { backup_employee_id: backup }),
        ...(second ? [member(TECH2, second)] : []),
        member(DISPATCHER, { roles: ["dispatcher"] }),
      ],
      ...extra,
    });
  const candidates = async () => {
    as("employee", DISPATCHER);
    const res = await CANDIDATES(
      new Request(`http://localhost/api/maintenance/dispatch/candidates?work_order_id=${WO}`) as never,
      { params: Promise.resolve({}) } as never,
    );
    expect(res.status).toBe(200);
    // biome-ignore lint/suspicious/noExplicitAny: read loosely in tests
    const list = (await json(res)).data.candidates as any[];
    return { primary: list.find((c) => c.employee_id === TECH), second: list.find((c) => c.employee_id === TECH2) };
  };
  /** The backup card must say exactly what the backup's own line says. */
  const sameVerdict = (backup: Record<string, unknown>, own: Record<string, unknown>) => {
    for (const key of ["readiness", "reasons", "trade_match", "live_jobs", "working_on"]) {
      expect(backup[key], key).toEqual(own[key]);
    }
  };

  describe("someone who cannot take the job, and their backup", () => {
    it("backup free → eligible and available, as on their own line", async () => {
      team({});
      expire(TECH);
      const { primary, second } = await candidates();
      expect(primary).toMatchObject({ readiness: "unavailable", reasons: ["certificate_expired"] });
      expect(primary.backup).toMatchObject({ employee_id: TECH2, eligible: true, ineligible: null });
      expect(primary.backup).toMatchObject({ readiness: "available", reasons: [] });
      sameVerdict(primary.backup, second);
    });
    it("a backup with an expired certificate is unavailable too — the verdict a direct assignment would get", async () => {
      team({ certifications: EXPIRED });
      expire(TECH);
      const { primary, second } = await candidates();
      expect(primary.backup).toMatchObject({
        eligible: true,
        readiness: "unavailable",
        reasons: ["certificate_expired"],
      });
      sameVerdict(primary.backup, second);
    });
    it("a backup that cannot be assigned directly cannot be reached through the suggestion either", async () => {
      team({ certifications: EXPIRED });
      expire(TECH);
      const { primary } = await candidates();
      expect(primary.backup.readiness).toBe("unavailable");
      const res = await call(ASSIGN, "POST", { action: "assign", employee_id: TECH2, expected_version: 2 }, { id: WO });
      expect(res.status).toBe(422);
    });
    it("a busy backup shows busy with the same job count", async () => {
      team(
        {},
        {
          cmms_wo_assignments: [
            {
              id: "as2",
              company_id: COMPANY,
              work_order_id: WO,
              employee_id: TECH2,
              status: "accepted",
              cmms_work_orders: { priority: "high", status: "in_progress" },
            },
          ],
        },
      );
      expire(TECH);
      const { primary, second } = await candidates();
      expect(primary.backup).toMatchObject({ readiness: "busy", live_jobs: 1 });
      sameVerdict(primary.backup, second);
    });
    it("a backup with a session running is busy, with the job named", async () => {
      team(
        {},
        {
          cmms_wo_work_logs: [
            { company_id: COMPANY, employee_id: TECH2, ended_at: null, cmms_work_orders: { wo_no: 12 } },
          ],
        },
      );
      expire(TECH);
      const { primary, second } = await candidates();
      expect(primary.backup).toMatchObject({ readiness: "busy", working_on: 12 });
      sameVerdict(primary.backup, second);
    });
    it("certificates that cannot be read → 'unknown' (their dates were not checked), never 'available'", async () => {
      team({ certifications: "gas until next year" });
      expire(TECH);
      const { primary, second } = await candidates();
      expect(primary.backup).toMatchObject({ readiness: "unknown", reasons: ["certificate_unreadable"] });
      sameVerdict(primary.backup, second);
    });
    it("'unknown' is assignable without an override — the screen shows the warning", async () => {
      team({ certifications: "gas until next year" });
      as("employee", DISPATCHER);
      const res = await call(ASSIGN, "POST", { action: "assign", employee_id: TECH2, expected_version: 2 }, { id: WO });
      expect(res.status).toBe(200);
      expect(db.rpcCalls.at(-1)?.args).toMatchObject({ p_is_override: false });
    });
    it("nobody is asked for a punch, a shift or a day off: someone with nothing against them is available", async () => {
      team({});
      const { primary, second } = await candidates();
      for (const person of [primary, second]) {
        expect(person).toMatchObject({ readiness: "available", reasons: [] });
        for (const key of ["shift", "shift_ends_in", "pay_ready"]) expect(person).not.toHaveProperty(key);
      }
      expect(db.touched.filter((table) => /pay|salary|attendance|leave|shift/.test(table))).toEqual([]);
    });
  });

  describe("a backup who could not be assigned here is named with the reason, never a readiness", () => {
    it.each([
      ["not on the maintenance team", null, PLAIN, "not_on_team"],
      ["switched off", { is_active: false }, TECH2, "switched_off"],
      ["no field role (dispatcher only)", { roles: ["dispatcher"] }, TECH2, "no_field_role"],
      ["scoped to another building", { scope_site_ids: [MALL2] }, TECH2, "other_building"],
      ["no longer active in the company", null, GONE, "not_active"],
    ])("%s", async (_name, row, backup, why) => {
      team(row as Record<string, unknown> | null, {}, backup as string);
      expire(TECH);
      const { primary } = await candidates();
      expect(primary.backup).toMatchObject({
        employee_id: backup,
        eligible: false,
        ineligible: why,
        readiness: "unavailable",
      });
    });
  });
});

describe("the settings answer and its operator checks", () => {
  const settingsGet = () =>
    SETTINGS_GET(new Request("http://localhost/api/maintenance/settings") as never, {} as never);

  it("costs are counted in the company's own currency unless the settings name another", async () => {
    as("company_admin", ADMIN_EMP);
    let body = await json(await settingsGet());
    expect(body.data).toMatchObject({ company_currency: "USD", can_edit: true });
    expect(body.data.settings.currency).toBe("USD");
    seed({ cmms_settings: [{ company_id: COMPANY, labor_rate_mode: "operational", currency: "ILS" }] });
    body = await json(await settingsGet());
    expect(body.data.settings.currency).toBe("ILS");
    expect(body.data.company_currency).toBe("USD");
  });
  it("there is no pay check to show: the only operator check is the human check on public reports", async () => {
    as("company_admin", ADMIN_EMP);
    const body = await json(await settingsGet());
    expect(Object.keys(body.data.checks)).toEqual(["turnstile"]);
    expect(body.data).not.toHaveProperty("payroll_currency");
    expect(db.touched.filter((table) => /pay|salary|attendance|leave|shift/.test(table))).toEqual([]);
  });
  it("the same answer tells the admin when the human check is half-configured", async () => {
    as("company_admin", ADMIN_EMP);
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
    try {
      const body = await json(await settingsGet());
      expect(body.data.checks.turnstile).toEqual({ state: "misconfigured", missing: "site_key" });
      // The state and which key is missing — never a key's value.
      expect(JSON.stringify(body)).not.toContain("test-secret");
    } finally {
      delete process.env.TURNSTILE_SECRET_KEY;
    }
  });
  it("someone who only reads the settings gets no operator checks at all", async () => {
    as("employee", TECH);
    const body = await json(await settingsGet());
    expect(body.data.can_edit).toBe(false);
    expect(body.data.checks).toBeUndefined();
  });
});

describe("built-in hold reasons are added one by one, by code", () => {
  const list = async () => {
    as("employee", TECH);
    const res = await CATALOG_LIST(
      new Request("http://localhost/api/maintenance/catalog/hold-reasons?all=1") as never,
      {
        params: Promise.resolve({ kind: "hold-reasons" }),
      } as never,
    );
    expect(res.status).toBe(200);
    return (await json(res)).data.items as Record<string, unknown>[];
  };
  const codes = () => db.tables.cmms_hold_reasons.map((r) => r.code).sort();
  const ALL = DEFAULT_HOLD_REASONS.map((r) => r.code).sort();
  const own = { id: "own-1", company_id: COMPANY, code: "r_a1b2c3", name: "بانتظار موافقة العميل", is_active: true };

  it("an empty list gets all four", async () => {
    seed({ cmms_hold_reasons: [] });
    await list();
    expect(codes()).toEqual(ALL);
  });
  it("a company that wrote its own Arabic reason first still gets every built-in", async () => {
    seed({ cmms_hold_reasons: [{ ...own, pauses_sla: true, requires_approval: true }] });
    const items = await list();
    expect(codes()).toEqual([...ALL, "r_a1b2c3"].sort());
    expect(items.find((r) => r.code === "r_a1b2c3")).toMatchObject({ name: "بانتظار موافقة العميل" });
    // The one the field app looks for, and the one that keeps the clock running.
    expect(db.tables.cmms_hold_reasons.find((r) => r.code === "waiting_parts")).toMatchObject({ pauses_sla: true });
    expect(db.tables.cmms_hold_reasons.find((r) => r.code === "shift_end")).toMatchObject({
      pauses_sla: false,
      requires_approval: false,
    });
  });
  it("only the missing ones are added; a customised built-in is left exactly as it is", async () => {
    const renamed = {
      id: "b-1",
      company_id: COMPANY,
      code: "waiting_parts",
      name: "ناطرين القطعة من المورّد",
      pauses_sla: false,
      requires_approval: false,
      is_active: false,
    };
    const shiftEnd = {
      id: "b-2",
      company_id: COMPANY,
      code: "shift_end",
      name: "نهاية الدوام",
      pauses_sla: false,
      requires_approval: true,
      is_active: true,
    };
    seed({ cmms_hold_reasons: [renamed, shiftEnd, { ...own, pauses_sla: true, requires_approval: false }] });
    await list();
    expect(codes()).toEqual([...ALL, "r_a1b2c3"].sort());
    expect(db.tables.cmms_hold_reasons.find((r) => r.id === "b-1")).toEqual(renamed);
    expect(db.tables.cmms_hold_reasons.find((r) => r.id === "b-2")).toEqual(shiftEnd);
    const added = db.writes
      .filter((w) => w.table === "cmms_hold_reasons")
      .flatMap((w) => w.values as { code: string }[]);
    expect(added.map((r) => r.code).sort()).toEqual(["waiting_access", "waiting_vendor"]);
  });
  it("a complete list is read without writing anything, time after time", async () => {
    seed({ cmms_hold_reasons: [] });
    await list();
    const writes = db.writes.length;
    await list();
    await list();
    expect(db.writes.length).toBe(writes);
    expect(codes()).toEqual(ALL);
  });
  it("another company's built-ins do not count as this company's", async () => {
    seed({
      cmms_hold_reasons: DEFAULT_HOLD_REASONS.map((r, i) => ({
        ...r,
        id: `o-${i}`,
        company_id: OTHER,
        is_active: true,
      })),
    });
    const items = await list();
    expect(items.map((r) => r.code).sort()).toEqual(ALL);
    expect(db.tables.cmms_hold_reasons.filter((r) => r.company_id === COMPANY)).toHaveLength(4);
    expect(db.tables.cmms_hold_reasons.filter((r) => r.company_id === OTHER)).toHaveLength(4);
  });
});

describe("the company's switches could not be read", () => {
  it("answers 503 (try again) — not 403 'not enabled', and not the data", async () => {
    const original = db.client.from;
    db.client.from = ((table: string) =>
      table === "company_addons"
        ? { select: () => ({ eq: () => ({ in: () => Promise.resolve({ data: null, error: { message: "down" } }) }) }) }
        : original(table)) as typeof db.client.from;
    as("company_admin", ADMIN_EMP);
    const res = await call(ME, "GET");
    expect(res.status).toBe(503);
    expect((await json(res)).errorCode).toBe("MAINTENANCE_UNAVAILABLE");
  });
});
