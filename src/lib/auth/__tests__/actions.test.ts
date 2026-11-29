import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb } from "@/app/api/maintenance/__tests__/fake-db";

const C = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SAMER = "e1000000-0000-4000-8000-000000000001";
const HIDDEN = `${SAMER}@employees.juthour.invalid`;

let db = createFakeDb({});
let limits: { data: unknown; error: unknown }[] = [];
let lookup: { data: unknown; error: unknown } = { data: "u-samer", error: null };
const signInWithPassword = vi.fn();
const signOutSession = vi.fn(async () => ({ error: null }));
const getUserById = vi.fn(async (id: string) => ({
  data: { user: id === "u-samer" ? { id, email: HIDDEN } : null },
  error: id === "u-samer" ? null : { status: 404, message: "not found" },
}));

vi.mock("next/headers", () => ({ headers: async () => new Headers({ "x-forwarded-for": "203.0.113.7" }) }));
vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { signInWithPassword, signOut: signOutSession } }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    from: db.client.from,
    rpc: async (name: string) =>
      name === "cmms_rate_limit_hit" ? (limits.shift() ?? { data: true, error: null }) : lookup,
    auth: { admin: { getUserById } },
  }),
}));

import { signIn, signOut } from "../actions";

const byCode = {
  mode: "code",
  company_name: "Northwind Logistics",
  employee_code: "EMP-0001",
  password: "correct-horse",
};
const byEmail = { mode: "email", email: "admin@example.com", password: "correct-horse" };
const accepted = (id: string) => ({ data: { user: { id } }, error: null });
const refused = { data: { user: null }, error: { status: 400, message: "Invalid login credentials" } };

beforeEach(() => {
  db = createFakeDb({
    companies: [{ id: C, name: "Northwind Logistics", status: "active", deleted_at: null }],
    employees: [{ id: SAMER, company_id: C, status: "active" }],
    profiles: [
      { id: "u-samer", company_id: C, role: "employee", employee_id: SAMER },
      { id: "u-admin", company_id: C, role: "company_admin", employee_id: null },
    ],
    system_owners: [],
  });
  limits = [];
  lookup = { data: "u-samer", error: null };
  signInWithPassword.mockReset();
  signOutSession.mockClear();
  getUserById.mockClear();
});

describe("signing in", () => {
  it("by company name + employee code: finds the hidden address and signs in with it", async () => {
    signInWithPassword.mockResolvedValue(accepted("u-samer"));
    expect(await signIn(byCode)).toEqual({ ok: true });
    expect(signInWithPassword).toHaveBeenCalledWith({ email: HIDDEN, password: "correct-horse" });
  });

  it("by e-mail: no lookup at all", async () => {
    signInWithPassword.mockResolvedValue(accepted("u-admin"));
    expect(await signIn(byEmail)).toEqual({ ok: true });
    expect(signInWithPassword).toHaveBeenCalledWith({ email: "admin@example.com", password: "correct-horse" });
    expect(getUserById).not.toHaveBeenCalled();
  });

  it("says one thing for an unknown company or code and for a wrong password", async () => {
    lookup = { data: null, error: null };
    const unknown = await signIn(byCode);
    expect(signInWithPassword).not.toHaveBeenCalled();

    lookup = { data: "u-samer", error: null };
    signInWithPassword.mockResolvedValue(refused);
    const wrongPassword = await signIn(byCode);

    expect(unknown).toEqual({ ok: false, error: "invalid" });
    expect(wrongPassword).toEqual(unknown);
  });

  it("refuses a malformed attempt without touching anything", async () => {
    expect(await signIn({ mode: "code", company_name: "", employee_code: "", password: "x" })).toEqual({
      ok: false,
      error: "invalid",
    });
    expect(await signIn(null)).toEqual({ ok: false, error: "invalid" });
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it("is throttled before any lookup or password check", async () => {
    limits = [{ data: false, error: null }];
    expect(await signIn(byCode)).toEqual({ ok: false, error: "tooMany" });
    expect(getUserById).not.toHaveBeenCalled();
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it("when the attempt could not be counted, nobody is let through uncounted", async () => {
    limits = [{ data: null, error: { message: "down" } }];
    expect(await signIn(byCode)).toEqual({ ok: false, error: "unavailable" });
    expect(signInWithPassword).not.toHaveBeenCalled();
  });

  it("passes on Auth's own throttle and outages as what they are", async () => {
    signInWithPassword.mockResolvedValue({ data: { user: null }, error: { status: 429, message: "rate limit" } });
    expect(await signIn(byEmail)).toEqual({ ok: false, error: "tooMany" });
    signInWithPassword.mockResolvedValue({ data: { user: null }, error: { status: 503, message: "x" } });
    expect(await signIn(byEmail)).toEqual({ ok: false, error: "unavailable" });
    signInWithPassword.mockResolvedValue({ data: { user: null }, error: { message: "fetch failed" } });
    expect(await signIn(byEmail)).toEqual({ ok: false, error: "unavailable" });
  });

  it("a right password on a blocked account: told so, and the session is not kept", async () => {
    db.tables.companies[0].status = "suspended";
    signInWithPassword.mockResolvedValue(accepted("u-admin"));
    expect(await signIn(byEmail)).toEqual({ ok: false, error: "blocked" });
    expect(signOutSession).toHaveBeenCalledTimes(1);
  });

  it("a right password on a sign-in that belongs to no company is not let in either", async () => {
    signInWithPassword.mockResolvedValue(accepted("u-stranger"));
    expect(await signIn(byEmail)).toEqual({ ok: false, error: "blocked" });
    expect(signOutSession).toHaveBeenCalledTimes(1);
  });

  it("signs out on the server", async () => {
    await signOut();
    expect(signOutSession).toHaveBeenCalledTimes(1);
  });
});
