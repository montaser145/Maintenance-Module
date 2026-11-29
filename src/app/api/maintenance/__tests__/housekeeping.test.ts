import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb } from "./fake-db";

const COMPANY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
let db = createFakeDb({});
vi.mock("@/lib/supabase/admin", () => ({ createAdminClient: () => db.client }));

import { POST } from "../cron/housekeeping/route";

const post = (auth?: string) =>
  POST(
    new Request("http://localhost/api/maintenance/cron/housekeeping", {
      method: "POST",
      headers: auth ? { authorization: auth } : {},
    }) as never,
  );

beforeEach(() => {
  process.env.CRON_SECRET = "cron-test-secret";
  const rows = ["public/orphanOldAAAAAAAAAAAAA", "staff/staffOrphanAAAAAAAAAAA"].map((name) => ({
    storage_path: `${COMPANY}/${name}`,
    company_id: COMPANY,
    state: "deleting",
  }));
  let claimed = false;
  db = createFakeDb({ cmms_staged_uploads: rows }, (name) => {
    if (name !== "cmms_claim_cleanup" || claimed) return { data: [], error: null };
    claimed = true;
    return { data: rows, error: null };
  });
});

describe("maintenance housekeeping (scheduled)", () => {
  it("needs the cron secret", async () => {
    expect((await post()).status).toBe(401);
    expect((await post("Bearer wrong")).status).toBe(401);
    expect(db.removed).toEqual([]);
  });
  it("deletes only uploads older than a day that were never attached", async () => {
    const res = await post("Bearer cron-test-secret");
    expect(res.status).toBe(200);
    expect(db.removed.sort()).toEqual([
      `${COMPANY}/public/orphanOldAAAAAAAAAAAAA`,
      `${COMPANY}/staff/staffOrphanAAAAAAAAAAA`,
    ]);
    expect(db.rpcCalls.map((c) => c.name)).toContain("cmms_housekeeping");
  });
  it("a batch storage could not remove is counted, kept claimed for the next run, and does not stop the rest", async () => {
    const batch = (name: string) => [
      { storage_path: `${COMPANY}/public/${name}`, company_id: COMPANY, state: "deleting" },
    ];
    const batches = [batch("failsNowAAAAAAAAAAAAAA"), batch("goesFineAAAAAAAAAAAAAA")];
    db = createFakeDb({ cmms_staged_uploads: batches.flat() }, (name) =>
      name === "cmms_claim_cleanup" ? { data: batches.shift() ?? [], error: null } : { data: null, error: null },
    );
    db.storageFail.remove = true;
    const res = await post("Bearer cron-test-secret");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, number> };
    expect(body.data).toMatchObject({ scanned: 2, removed: 1, failed: 1 });
    expect(db.removed).toEqual([`${COMPANY}/public/goesFineAAAAAAAAAAAAAA`]);
    // The failed one keeps its claim row: the next run takes it up again.
    expect(db.tables.cmms_staged_uploads.map((r) => r.storage_path)).toEqual([
      `${COMPANY}/public/failsNowAAAAAAAAAAAAAA`,
    ]);
    expect(db.rpcCalls.map((c) => c.name)).toContain("cmms_housekeeping");
  });
});

it("cleans more than 1,000 tenants using bounded claims without skipping after deletion", async () => {
  const rows = Array.from({ length: 1103 }, (_, i) => ({
    company_id: String(i),
    storage_path: `${i}/public/orphan`,
    state: "deleting",
  }));
  const pending = rows.slice();
  db = createFakeDb({ cmms_staged_uploads: rows }, (name) => ({
    data: name === "cmms_claim_cleanup" ? pending.splice(0, 100) : null,
    error: null,
  }));
  const res = await post("Bearer cron-test-secret");
  expect((await res.json()).data).toMatchObject({ companies: 1103, removed: 1103, failed: 0 });
  expect(new Set(db.removed).size).toBe(1103);
  expect(db.tables.cmms_staged_uploads).toHaveLength(0);
});
