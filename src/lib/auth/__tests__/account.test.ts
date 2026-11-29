import { describe, expect, it } from "vitest";

import { createFakeDb } from "@/app/api/maintenance/__tests__/fake-db";

import { AccountReadError, readAccount } from "../account";

const C = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SAMER = "e1000000-0000-4000-8000-000000000001";

const db = (over: Record<string, Record<string, unknown>[]> = {}) =>
  createFakeDb({
    companies: [{ id: C, name: "Northwind Logistics", status: "active", deleted_at: null }],
    employees: [{ id: SAMER, company_id: C, status: "active" }],
    profiles: [
      { id: "u-admin", company_id: C, role: "company_admin", employee_id: null },
      { id: "u-samer", company_id: C, role: "employee", employee_id: SAMER },
      { id: "u-orphan", company_id: null, role: "employee", employee_id: null },
      { id: "u-ghost", company_id: C, role: "employee", employee_id: "e9000000-0000-4000-8000-000000000009" },
    ],
    system_owners: [{ user_id: "u-owner" }],
    ...over,
  }).client;

describe("who a sign-in is", () => {
  it("an administrator with no person behind the sign-in", async () => {
    expect(await readAccount(db(), "u-admin")).toEqual({
      ok: true,
      claims: { company_id: C, role: "company_admin", employee_id: null, is_system_owner: false },
    });
  });

  it("a technician: the company and the person, from the live rows", async () => {
    expect(await readAccount(db(), "u-samer")).toEqual({
      ok: true,
      claims: { company_id: C, role: "employee", employee_id: SAMER, is_system_owner: false },
    });
  });

  it("no profile, or a profile with no company: no company", async () => {
    expect(await readAccount(db(), "u-nobody")).toMatchObject({ ok: false, reason: "no_company" });
    expect(await readAccount(db(), "u-orphan")).toMatchObject({ ok: false, reason: "no_company" });
  });

  it("the operator belongs to no company, and is told apart", async () => {
    expect(await readAccount(db(), "u-owner")).toMatchObject({
      ok: false,
      reason: "no_company",
      claims: { is_system_owner: true },
    });
  });

  it("a company that is suspended, cancelled or removed blocks everyone in it", async () => {
    for (const company of [
      { id: C, status: "suspended", deleted_at: null },
      { id: C, status: "cancelled", deleted_at: null },
      { id: C, status: "active", deleted_at: "2026-11-01T00:00:00Z" },
    ]) {
      expect(await readAccount(db({ companies: [company] }), "u-admin")).toMatchObject({
        ok: false,
        reason: "company_inactive",
      });
    }
    expect(await readAccount(db({ companies: [] }), "u-admin")).toMatchObject({
      ok: false,
      reason: "company_inactive",
    });
  });

  it("a person who left is blocked; a person who is not there is not taken for active", async () => {
    expect(
      await readAccount(db({ employees: [{ id: SAMER, company_id: C, status: "terminated" }] }), "u-samer"),
    ).toMatchObject({ ok: false, reason: "person_inactive" });
    expect(await readAccount(db(), "u-ghost")).toMatchObject({ ok: false, reason: "person_missing" });
  });

  it("a person of another company does not count as this sign-in's person", async () => {
    const other = db({
      employees: [{ id: SAMER, company_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", status: "active" }],
    });
    expect(await readAccount(other, "u-samer")).toMatchObject({ ok: false, reason: "person_missing" });
  });

  it("an unknown role is no role", async () => {
    const odd = db({ profiles: [{ id: "u-odd", company_id: C, role: "hr_manager", employee_id: null }] });
    expect(await readAccount(odd, "u-odd")).toMatchObject({ ok: true, claims: { role: null } });
  });

  it("a read that fails is not an answer", async () => {
    const failing = (table: string) => ({
      from: (name: string) => {
        const answer = { data: null, error: name === table ? { message: "connection reset" } : null };
        const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => answer };
        return chain;
      },
    });
    await expect(readAccount(failing("profiles"), "u-samer")).rejects.toBeInstanceOf(AccountReadError);
    await expect(readAccount(failing("system_owners"), "u-samer")).rejects.toBeInstanceOf(AccountReadError);
  });
});
