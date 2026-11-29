import { NextRequest } from "next/server";

import { beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeDb } from "./fake-db";

// ── who is calling ─────────────────────────────────────────────────────────
const COMPANY = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MALL1 = "51000000-0000-4000-8000-000000000001";
const SAMER = "e1000000-0000-4000-8000-000000000001";
const RANA = "e2000000-0000-4000-8000-000000000002";
const KARIM = "e3000000-0000-4000-8000-000000000003";

let userId = "u-admin";
let db = createFakeDb({});
let addonReadFails = false;

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: userId } }, error: null }) } }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () => ({
    ...db.client,
    from: (table: string) => {
      if (table === "company_addons" && addonReadFails) {
        const chain = {
          select: () => chain,
          eq: () => chain,
          in: async () => ({ data: null, error: { message: "down" } }),
        };
        return chain;
      }
      return db.client.from(table);
    },
  }),
}));

import { GET as ME } from "../me/route";

const me = async () => {
  const response = await ME(new NextRequest("https://maintenance.example.com/api/maintenance/me"), {
    params: Promise.resolve({}),
  });
  return { status: response.status, json: await response.json() };
};

beforeEach(() => {
  userId = "u-admin";
  addonReadFails = false;
  db = createFakeDb({
    companies: [
      { id: COMPANY, name: "Northwind Logistics", status: "active", deleted_at: null },
      { id: OTHER, name: "Second Company", status: "active", deleted_at: null },
    ],
    company_addons: [
      { company_id: COMPANY, addon: "maintenance", enabled: true },
      { company_id: OTHER, addon: "maintenance", enabled: true },
    ],
    employees: [
      { id: SAMER, company_id: COMPANY, status: "active" },
      { id: RANA, company_id: COMPANY, status: "active" },
      { id: KARIM, company_id: COMPANY, status: "active" },
    ],
    profiles: [
      { id: "u-admin", company_id: COMPANY, role: "company_admin", employee_id: null },
      { id: "u-samer", company_id: COMPANY, role: "employee", employee_id: SAMER },
      { id: "u-rana", company_id: COMPANY, role: "employee", employee_id: RANA },
      { id: "u-karim", company_id: COMPANY, role: "employee", employee_id: KARIM },
    ],
    system_owners: [],
    cmms_staff: [
      { company_id: COMPANY, employee_id: SAMER, roles: ["technician"], scope_site_ids: [MALL1], is_active: true },
      {
        company_id: COMPANY,
        employee_id: RANA,
        roles: ["dispatcher", "quality_approver"],
        scope_site_ids: [],
        is_active: true,
      },
      // Same person id in another company's team: must never be read as this caller's row.
      { company_id: OTHER, employee_id: KARIM, roles: ["cmms_admin"], scope_site_ids: [], is_active: true },
    ],
  });
});

describe("GET /api/maintenance/me", () => {
  it("a company administrator runs maintenance everywhere, without a team row", async () => {
    const { status, json } = await me();
    expect(status).toBe(200);
    expect(json.data).toEqual({
      employee_id: null,
      roles: ["cmms_admin", "maintenance_manager"],
      scope: null,
      is_company_admin: true,
      company_name: "Northwind Logistics",
    });
  });

  it("a technician: their roles and the buildings they cover", async () => {
    userId = "u-samer";
    const { json } = await me();
    expect(json.data).toMatchObject({
      employee_id: SAMER,
      roles: ["technician"],
      scope: [MALL1],
      is_company_admin: false,
    });
  });

  it("no buildings listed means every building", async () => {
    userId = "u-rana";
    const { json } = await me();
    expect(json.data).toMatchObject({ roles: ["dispatcher", "quality_approver"], scope: null });
  });

  it("someone with no team row has no roles and covers nothing — another company's row is not theirs", async () => {
    userId = "u-karim";
    const { status, json } = await me();
    expect(status).toBe(200);
    expect(json.data).toMatchObject({ roles: [], scope: [] });
  });

  it("a team row that is switched off gives nothing", async () => {
    userId = "u-samer";
    db.tables.cmms_staff[0].is_active = false;
    expect((await me()).json.data).toMatchObject({ roles: [], scope: [] });
  });

  it("says nothing about pay or other modules: maintenance is all there is", async () => {
    for (const id of ["u-admin", "u-samer", "u-rana"]) {
      userId = id;
      const { data } = (await me()).json;
      expect(data).not.toHaveProperty("can_see_salary_labor");
      expect(data).not.toHaveProperty("hr_enabled");
    }
  });

  it("403 when the operator has switched the company's access off", async () => {
    db.tables.company_addons[0].enabled = false;
    const { status, json } = await me();
    expect(status).toBe(403);
    expect(json.errorCode).toBe("MAINTENANCE_NOT_ENABLED");
  });

  it("503 when the switch could not be read — neither 'off' nor the data", async () => {
    addonReadFails = true;
    const { status, json } = await me();
    expect(status).toBe(503);
    expect(json.errorCode).toBe("MAINTENANCE_UNAVAILABLE");
    expect(json.data).toBeUndefined();
  });

  it("403 for a person who is no longer active", async () => {
    userId = "u-samer";
    db.tables.employees[0].status = "terminated";
    const { status, json } = await me();
    expect(status).toBe(403);
    expect(json.errorCode).toBe("ACCOUNT_BLOCKED");
  });
});
