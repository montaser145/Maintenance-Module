import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb, type RpcHandler } from "./fake-db";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));

// The public QR pages: a visitor with a printed label, no account.
const COMPANY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const MALL1 = "51000000-0000-4000-8000-000000000001";
const LOC = "10c00000-0000-4000-8000-000000000001";
const OTHER_LOC = "10c00000-0000-4000-8000-000000000099";
const ASSET = "aa000000-0000-4000-8000-000000000001";
const QR = "9a000000-0000-4000-8000-000000000001";
const TOKEN = "q".repeat(43);
const DEAD_TOKEN = "d".repeat(43);
const TRACK = "t".repeat(43);
const TRADE = "7a000000-0000-4000-8000-000000000001";
const VISITOR_IP = "203.0.113.57";

let rpcHandler: RpcHandler | undefined;
let db = createFakeDb({});

vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

import { clientIp, earlyAllow, resetEarlyLimiter, turnstileState } from "@/lib/maintenance/public-gateway";

import { POST as REPORT } from "../public/qr/[token]/requests/route";
import { GET as QR_PAGE } from "../public/qr/[token]/route";
import { POST as SIMILAR } from "../public/qr/[token]/similar/route";
import { GET as TRACKING } from "../public/track/[token]/route";

const call = (handler: (r: never, c: never) => Promise<Response>, method: string, token: string, body?: unknown) =>
  handler(
    new Request(`http://localhost/api/maintenance/public/x/${token}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": VISITOR_IP,
        "Idempotency-Key": crypto.randomUUID(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }) as never,
    { params: Promise.resolve({ token }) } as never,
  );
// biome-ignore lint/suspicious/noExplicitAny: response bodies are read loosely in tests
const json = async (r: Response) => (await r.json()) as Record<string, any>;
const inserted = (table: string) => db.writes.filter((w) => w.table === table && w.op === "insert");

function seed(over: Record<string, Record<string, unknown>[]> = {}) {
  db = createFakeDb(
    {
      company_addons: [{ company_id: COMPANY, addon: "maintenance", enabled: true }],
      companies: [{ id: COMPANY, name: "شركة الريادة", status: "active", deleted_at: null }],
      cmms_settings: [{ company_id: COMPANY, public_reporting_enabled: true, similar_window_hours: 24 }],
      cmms_qr_codes: [
        {
          id: QR,
          company_id: COMPANY,
          qr_token: TOKEN,
          location_id: null,
          asset_id: ASSET,
          site_id: MALL1,
          is_active: true,
        },
        {
          id: "dead",
          company_id: COMPANY,
          qr_token: DEAD_TOKEN,
          location_id: LOC,
          asset_id: null,
          site_id: MALL1,
          is_active: false,
        },
      ],
      cmms_assets: [
        { id: ASSET, company_id: COMPANY, name: "Chiller 1", location_id: LOC, operational_status: "operational" },
      ],
      cmms_locations: [
        { id: MALL1, company_id: COMPANY, name: "Mall 1", parent_id: null },
        { id: LOC, company_id: COMPANY, name: "Food court", parent_id: MALL1 },
      ],
      cmms_trades: [{ id: TRADE, company_id: COMPANY, name: "تكييف", is_active: true }],
      cmms_requests: [
        {
          id: "r-old",
          company_id: COMPANY,
          request_no: 41,
          status: "in_progress",
          location_id: LOC,
          asset_id: ASSET,
          trade_id: TRADE,
          tracking_token: TRACK,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          reporter_phone: "0599000000",
          rejection_reason: null,
          submitter_fingerprint: "abc",
        },
      ],
      cmms_wo_assignments: [{ company_id: COMPANY, employee_id: "tech", work_order_id: "wo" }],
      ...over,
    },
    (name, args) => {
      if (rpcHandler) return rpcHandler(name, args);
      if (name === "cmms_public_submit") return { data: { request_no: 101, tracking_token: TRACK }, error: null };
      if (name === "cmms_rate_limit_hit") return { data: true, error: null };
      return { data: null, error: null };
    },
  );
}

beforeEach(() => {
  rpcHandler = undefined;
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
  delete process.env.CLIENT_IP_HEADER;
  resetEarlyLimiter();
  seed();
});
afterEach(() => vi.unstubAllGlobals());

describe("reading a label", () => {
  it("shows the place, the asset and the fault types — nothing internal", async () => {
    const res = await call(QR_PAGE, "GET", TOKEN);
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(data).toMatchObject({ place: ["Mall 1", "Food court"], asset: "Chiller 1", turnstile_site_key: null });
    expect(JSON.stringify(data)).not.toMatch(new RegExp(`${COMPANY}|${LOC}|${ASSET}|${QR}`));
  });
  it("unknown label → 404; deactivated label → 410", async () => {
    expect((await call(QR_PAGE, "GET", "z".repeat(43))).status).toBe(404);
    expect((await call(QR_PAGE, "GET", DEAD_TOKEN)).status).toBe(410);
  });
  it("module turned off → 410", async () => {
    seed({ company_addons: [{ company_id: COMPANY, addon: "maintenance", enabled: false }] });
    expect((await call(QR_PAGE, "GET", TOKEN)).status).toBe(410);
  });
  it("a malformed token never reaches the database", async () => {
    expect((await call(QR_PAGE, "GET", "short")).status).toBe(404);
    expect((await call(REPORT, "POST", "short", { severity: "low" })).status).toBe(404);
    expect((await call(SIMILAR, "POST", "short", {})).status).toBe(404);
    // Only the caller's own early limit was counted — no token was looked up.
    expect(db.rpcCalls.every((c) => String(c.args.p_bucket).startsWith("gate:ip:"))).toBe(true);
    expect(db.touched).toEqual([]);
  });
});

describe("sending a report", () => {
  const good = { severity: "high", fault_type_id: TRADE, description: "صوت عالي من المكيف" };

  it("the place and asset come from the label; the IP is stored only as a hash", async () => {
    const res = await call(REPORT, "POST", TOKEN, good);
    expect(res.status).toBe(201);
    const args = db.rpcCalls.find((call) => call.name === "cmms_public_submit")?.args;
    expect(args).toMatchObject({
      c: COMPANY,
      q: QR,
      record: {
        asset_id: ASSET,
        location_id: LOC,
        duplicate: "r-old",
        fingerprint: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
    });
    expect(JSON.stringify(args)).not.toContain(VISITOR_IP);
    // The answer: the reference and the tracking token, nothing else.
    const { data } = await json(res);
    expect(Object.keys(data).sort()).toEqual(["reference", "tracking_token"]);
    expect(data.reference).toMatch(/^REQ-\d{5}$/);
  });

  it("a location or company id in the body is refused (400) and nothing is stored", async () => {
    for (const extra of [{ location_id: OTHER_LOC }, { company_id: COMPANY }, { asset_id: ASSET }]) {
      expect((await call(REPORT, "POST", TOKEN, { ...good, ...extra })).status).toBe(400);
    }
    expect(inserted("cmms_requests")).toEqual([]);
  });

  it("the honeypot looks successful and stores nothing", async () => {
    const res = await call(REPORT, "POST", TOKEN, { ...good, website: "http://spam.example" });
    expect(res.status).toBe(201);
    expect((await json(res)).data.tracking_token).toBeNull();
    expect(inserted("cmms_requests")).toEqual([]);
  });

  it("over the rate limit → 429 and nothing stored; IP and label buckets are both counted", async () => {
    rpcHandler = (name, args) =>
      name === "cmms_rate_limit_hit"
        ? { data: !String(args.p_bucket).startsWith("report:qr"), error: null }
        : { data: null, error: null };
    const res = await call(REPORT, "POST", TOKEN, good);
    expect(res.status).toBe(429);
    expect((await json(res)).errorCode).toBe("MAINTENANCE_RATE_LIMITED");
    expect(inserted("cmms_requests")).toEqual([]);
    const buckets = db.rpcCalls.map((c) => String(c.args.p_bucket));
    expect(buckets.some((b) => b.startsWith("report:ip:") && !b.includes(VISITOR_IP))).toBe(true);
    expect(buckets.some((b) => b.startsWith(`report:qr:${QR}`))).toBe(true);
  });

  it("with Turnstile on, a missing check is refused (422)", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "test-site-key";
    expect((await call(REPORT, "POST", TOKEN, good)).status).toBe(422);
    expect(inserted("cmms_requests")).toEqual([]);
  });

  it("with Turnstile on, a passed check goes through (verified server-side)", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "test-site-key";
    const verify = vi.fn(async () => new Response(JSON.stringify({ success: true })));
    vi.stubGlobal("fetch", verify);
    expect((await call(REPORT, "POST", TOKEN, { ...good, turnstile_token: "tok" })).status).toBe(201);
    expect(String((verify.mock.calls[0] as unknown[])[0])).toContain("challenges.cloudflare.com");
  });

  it("a bad file is refused BEFORE the report is saved (no half-made report)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new TextEncoder().encode("<!doctype html>"), {
            status: 206,
            headers: { "content-range": "bytes 0-31/900" },
          }),
      ),
    );
    const path = `${COMPANY}/public/AbCdEfGhIjKlMnOpQrSt12`;
    db.tables.cmms_staged_uploads = [{ company_id: COMPANY, storage_path: path, state: "pending" }];
    const res = await call(REPORT, "POST", TOKEN, { ...good, files: [{ path }] });
    expect(res.status).toBe(422);
    expect(inserted("cmms_requests")).toEqual([]);
    expect(db.removed).toEqual([path]);
  });

  it("a photo is attached to the new report", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
            status: 206,
            headers: { "content-range": "bytes 0-31/80000" },
          }),
      ),
    );
    const path = `${COMPANY}/public/AbCdEfGhIjKlMnOpQrSt12`;
    expect((await call(REPORT, "POST", TOKEN, { ...good, files: [{ path }] })).status).toBe(201);
    expect(db.rpcCalls.find((call) => call.name === "cmms_public_submit")?.args.files).toEqual([
      expect.objectContaining({ path, kind: "photo", mime: "image/jpeg", size: 80000 }),
    ]);
  });

  it("an unknown fault type is refused", async () => {
    expect(
      (await call(REPORT, "POST", TOKEN, { ...good, fault_type_id: "7a000000-0000-4000-8000-0000000000ff" })).status,
    ).toBe(422);
  });

  it("a deactivated label cannot report (410)", async () => {
    expect((await call(REPORT, "POST", DEAD_TOKEN, good)).status).toBe(410);
  });
});

describe("already reported?", () => {
  it("answers yes/no only", async () => {
    const res = await call(SIMILAR, "POST", TOKEN, { fault_type_id: TRADE });
    const { data } = await json(res);
    expect(data).toEqual({ already_reported: true });
  });
});

describe("tracking page", () => {
  it("returns exactly five fields — no technician, cost, SLA, phone or reason", async () => {
    const res = await call(TRACKING, "GET", TRACK);
    expect(res.status).toBe(200);
    const { data } = await json(res);
    expect(Object.keys(data).sort()).toEqual(["location", "reference", "stage", "submitted_at", "updated_at"]);
    expect(data).toMatchObject({ reference: "REQ-00041", stage: "in_progress", location: "Food court" });
    expect(JSON.stringify(data)).not.toMatch(/0599|tech|abc|r-old/);
  });
  it("unknown tracking token → 404", async () => {
    expect((await call(TRACKING, "GET", "x".repeat(43))).status).toBe(404);
  });
});

// ── Wave 2 ─────────────────────────────────────────────────────────────────

describe("the caller is limited before the token costs a lookup", () => {
  const refuseGate = () => {
    rpcHandler = (name, args) =>
      name === "cmms_rate_limit_hit"
        ? { data: !String(args.p_bucket).startsWith("gate:ip:"), error: null }
        : { data: null, error: null };
  };
  it.each([
    ["label page", () => call(QR_PAGE, "GET", TOKEN)],
    ["report", () => call(REPORT, "POST", TOKEN, { severity: "low" })],
    ["already reported?", () => call(SIMILAR, "POST", TOKEN, {})],
    ["tracking page", () => call(TRACKING, "GET", TRACK)],
  ])("%s: over the caller's limit → 429 and no table is read", async (_name, send) => {
    refuseGate();
    const res = await send();
    expect(res.status).toBe(429);
    expect((await json(res)).errorCode).toBe("MAINTENANCE_RATE_LIMITED");
    expect(db.touched).toEqual([]);
    // The one bucket counted is the caller's, by fingerprint — never the IP.
    expect(db.rpcCalls.map((c) => String(c.args.p_bucket))).toEqual([expect.stringMatching(/^gate:ip:[0-9a-f]{32}$/)]);
  });
  it("the caller's bucket is counted first, the label's only once the label is known", async () => {
    await call(REPORT, "POST", TOKEN, { severity: "high" });
    const buckets = db.rpcCalls.filter((c) => c.name === "cmms_rate_limit_hit").map((c) => String(c.args.p_bucket));
    expect(buckets[0]).toMatch(/^gate:ip:/);
    expect(buckets.findIndex((b) => b.startsWith("report:qr:"))).toBeGreaterThan(0);
  });
  it("guessing tokens is bounded in this process even if the database limiter is unreachable", async () => {
    // 40 calls per 10 s per caller, kept in memory; the 41st never reaches the database.
    for (let i = 0; i < 40; i += 1) expect((await call(QR_PAGE, "GET", "z".repeat(43))).status).toBe(404);
    const before = db.rpcCalls.length;
    expect((await call(QR_PAGE, "GET", "y".repeat(43))).status).toBe(429);
    expect(db.rpcCalls.length).toBe(before);
  });
  it("the in-memory window: 40 per caller, per caller only, and it reopens", () => {
    const t0 = 1_000_000;
    for (let i = 0; i < 40; i += 1) expect(earlyAllow("a", t0 + i)).toBe(true);
    expect(earlyAllow("a", t0 + 50)).toBe(false);
    expect(earlyAllow("b", t0 + 50)).toBe(true);
    expect(earlyAllow("a", t0 + 10_000)).toBe(true);
  });
});

describe("whose address is counted (behind a reverse proxy)", () => {
  const from = (headers: Record<string, string>) => clientIp(new Request("http://localhost/", { headers }));
  it("what the proxy wrote wins over anything the visitor sent", () => {
    expect(from({ "x-real-ip": "198.51.100.7", "x-forwarded-for": "10.9.9.9, 198.51.100.7" })).toBe("198.51.100.7");
  });
  it("without it: the LAST forwarded entry — the one the proxy appended — not the first, which the visitor can forge", () => {
    expect(from({ "x-forwarded-for": "1.2.3.4, 198.51.100.7" })).toBe("198.51.100.7");
    expect(from({ "x-forwarded-for": "198.51.100.7" })).toBe("198.51.100.7");
  });
  it("a configured header (CLIENT_IP_HEADER) is the only one trusted", () => {
    process.env.CLIENT_IP_HEADER = "CF-Connecting-IP";
    expect(from({ "cf-connecting-ip": "203.0.113.9", "x-real-ip": "198.51.100.7" })).toBe("203.0.113.9");
    expect(from({ "x-real-ip": "198.51.100.7", "x-forwarded-for": "1.2.3.4" })).toBe("unknown");
  });
  it("nothing usable → one shared 'unknown' bucket; junk is never used as an address", () => {
    expect(from({})).toBe("unknown");
    expect(from({ "x-real-ip": "<script>" })).toBe("unknown");
  });
  it("a forged first entry does not buy a fresh limit", async () => {
    const send = (forged: string) =>
      QR_PAGE(
        new Request(`http://localhost/api/maintenance/public/x/${TOKEN}`, {
          headers: { "x-forwarded-for": `${forged}, ${VISITOR_IP}` },
        }) as never,
        { params: Promise.resolve({ token: TOKEN }) } as never,
      );
    await send("1.1.1.1");
    await send("2.2.2.2");
    const gates = db.rpcCalls.map((c) => String(c.args.p_bucket)).filter((b) => b.startsWith("gate:ip:"));
    expect(gates).toHaveLength(2);
    expect(gates[0]).toBe(gates[1]);
  });
});

describe("Turnstile needs both keys", () => {
  const good = { severity: "high", fault_type_id: TRADE, description: "تسريب ماء" };
  it("both keys → on; the page gets the site key", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "test-site-key";
    expect(turnstileState()).toEqual({ state: "on", missing: null });
    expect((await json(await call(QR_PAGE, "GET", TOKEN))).data.turnstile_site_key).toBe("test-site-key");
  });
  it("the secret without the site key → misconfigured, and reports are NOT locked out", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(turnstileState()).toEqual({ state: "misconfigured", missing: "site_key" });
    // The page cannot draw a challenge, so the server must not demand its answer.
    expect((await json(await call(QR_PAGE, "GET", TOKEN))).data.turnstile_site_key).toBeNull();
    expect((await call(REPORT, "POST", TOKEN, good)).status).toBe(201);
    expect(fetchSpy).not.toHaveBeenCalled();
    error.mockRestore();
  });
  it("the site key without the secret → misconfigured; the page draws no challenge", async () => {
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "test-site-key";
    expect(turnstileState()).toEqual({ state: "misconfigured", missing: "secret" });
    expect((await json(await call(QR_PAGE, "GET", TOKEN))).data.turnstile_site_key).toBeNull();
    expect((await call(REPORT, "POST", TOKEN, good)).status).toBe(201);
  });
  it("neither → off", () => {
    expect(turnstileState()).toEqual({ state: "off", missing: null });
  });
  it("on: a failed verification is refused, a passed one is stored", async () => {
    process.env.TURNSTILE_SECRET_KEY = "test-secret";
    process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY = "test-site-key";
    let success = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ success }), { status: 200 })),
    );
    expect((await call(REPORT, "POST", TOKEN, { ...good, turnstile_token: "answer" })).status).toBe(422);
    success = true;
    expect((await call(REPORT, "POST", TOKEN, { ...good, turnstile_token: "answer" })).status).toBe(201);
  });
});

describe("a company that is not live — the same answer on the label and the tracking page", () => {
  const company = (over: Record<string, unknown>) => ({
    companies: [{ id: COMPANY, name: "شركة الريادة", status: "active", deleted_at: null, ...over }],
  });
  const everyDoor = async () => [
    (await call(QR_PAGE, "GET", TOKEN)).status,
    (await call(REPORT, "POST", TOKEN, { severity: "low" })).status,
    (await call(SIMILAR, "POST", TOKEN, {})).status,
    (await call(TRACKING, "GET", TRACK)).status,
  ];
  it("live → all open", async () => {
    expect(await everyDoor()).toEqual([200, 201, 200, 200]);
  });
  it.each([
    ["suspended", company({ status: "suspended" })],
    ["deleted", company({ deleted_at: "2026-11-01T00:00:00Z" })],
    ["gone from the table", { companies: [] }],
    ["add-on switched off", { company_addons: [{ company_id: COMPANY, addon: "maintenance", enabled: false }] }],
    ["no add-on row", { company_addons: [] }],
  ])("%s → 410 everywhere, and nothing is stored or shown", async (_name, over) => {
    seed(over as Record<string, Record<string, unknown>[]>);
    expect(await everyDoor()).toEqual([410, 410, 410, 410]);
    expect(inserted("cmms_requests")).toEqual([]);
    const body = await json(await call(TRACKING, "GET", TRACK));
    expect(JSON.stringify(body)).not.toMatch(/REQ-|Food court|شركة الريادة/);
  });
  it("when the add-on state cannot be read the answer is an error, not 'open'", async () => {
    seed();
    const original = db.client.from;
    db.client.from = ((table: string) =>
      table === "company_addons"
        ? { select: () => ({ eq: () => Promise.resolve({ data: null, error: { message: "db down" } }) }) }
        : original(table)) as typeof db.client.from;
    for (const res of [await call(TRACKING, "GET", TRACK), await call(QR_PAGE, "GET", TOKEN)]) {
      expect(res.status).toBe(503);
      const body = await json(res);
      expect(body.errorCode).toBe("MAINTENANCE_UNAVAILABLE");
      expect(JSON.stringify(body)).not.toMatch(/REQ-|Chiller/);
    }
  });
});
