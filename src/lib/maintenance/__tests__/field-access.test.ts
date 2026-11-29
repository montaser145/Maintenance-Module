import { describe, expect, it } from "vitest";

import { fieldEligibilityOf, hasFieldRole, readFieldEligibility } from "../field-access";

// One rule for who the field app is for — the /m card, opening /field and
// the field API all use it — and "could not find out" is never "not eligible".

type Result = { data: unknown; error: unknown } | "throw";

function client(tables: Record<string, Result>) {
  const reads: string[] = [];
  const from = (name: string) => {
    reads.push(name);
    const answer = () => {
      const r = tables[name] ?? { data: null, error: null };
      return r === "throw" ? Promise.reject(new Error("down")) : Promise.resolve(r);
    };
    // biome-ignore lint/suspicious/noExplicitAny: a minimal PostgREST-shaped double
    const chain: any = {
      select: () => chain,
      eq: () => chain,
      in: () => chain,
      maybeSingle: answer,
      // biome-ignore lint/suspicious/noThenProperty: PostgREST builders are awaited directly for list reads
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => answer().then(ok, bad),
    };
    return chain;
  };
  return { from, reads };
}

const ADDON_ON = { data: [{ addon: "maintenance", enabled: true }], error: null };
const staff = (roles: string[], is_active = true) => ({ data: { roles, is_active }, error: null });

describe("the rule", () => {
  it("a technician or team lead on the team, in a company with the add-on", () => {
    const base = { maintenanceOn: true, employeeId: "e1" };
    expect(fieldEligibilityOf({ ...base, staff: { roles: ["technician"], is_active: true } })).toEqual({
      state: "eligible",
    });
    expect(fieldEligibilityOf({ ...base, staff: { roles: ["dispatcher", "team_lead"], is_active: true } })).toEqual({
      state: "eligible",
    });
  });

  it("says why someone is not eligible", () => {
    const tech = { roles: ["technician"], is_active: true };
    expect(fieldEligibilityOf({ maintenanceOn: false, employeeId: "e1", staff: tech })).toEqual({
      state: "ineligible",
      reason: "no_addon",
    });
    expect(fieldEligibilityOf({ maintenanceOn: true, employeeId: null, staff: tech })).toEqual({
      state: "ineligible",
      reason: "no_employee",
    });
    expect(fieldEligibilityOf({ maintenanceOn: true, employeeId: "e1", staff: null })).toEqual({
      state: "ineligible",
      reason: "not_on_team",
    });
    expect(fieldEligibilityOf({ maintenanceOn: true, employeeId: "e1", staff: { ...tech, is_active: false } })).toEqual(
      {
        state: "ineligible",
        reason: "not_on_team",
      },
    );
    // A dispatcher or an admin manages from the dashboard: no jobs of their own.
    expect(
      fieldEligibilityOf({ maintenanceOn: true, employeeId: "e1", staff: { roles: ["dispatcher"], is_active: true } }),
    ).toEqual({ state: "ineligible", reason: "no_field_role" });
    expect(hasFieldRole(new Set(["cmms_admin", "maintenance_manager"]))).toBe(false);
    expect(hasFieldRole(new Set(["cmms_admin", "technician"]))).toBe(true);
    expect(hasFieldRole(null)).toBe(false);
  });
});

describe("reading it: a failed read is 'unknown', never 'not eligible'", () => {
  it("eligible and ineligible are facts", async () => {
    expect(
      await readFieldEligibility(client({ company_addons: ADDON_ON, cmms_staff: staff(["technician"]) }), "c", "e1"),
    ).toEqual({
      state: "eligible",
    });
    expect(
      await readFieldEligibility(client({ company_addons: ADDON_ON, cmms_staff: staff(["requester"]) }), "c", "e1"),
    ).toEqual({
      state: "ineligible",
      reason: "no_field_role",
    });
    expect(await readFieldEligibility(client({ company_addons: ADDON_ON }), "c", "e1")).toEqual({
      state: "ineligible",
      reason: "not_on_team",
    });
  });

  it("the modules could not be read → unknown", async () => {
    const down = { company_addons: { data: null, error: { message: "boom" } }, cmms_staff: staff(["technician"]) };
    expect(await readFieldEligibility(client(down), "c", "e1")).toEqual({ state: "unknown" });
    expect(await readFieldEligibility(client({ company_addons: "throw" }), "c", "e1")).toEqual({ state: "unknown" });
  });

  it("the team row could not be read → unknown", async () => {
    const down = { company_addons: ADDON_ON, cmms_staff: { data: null, error: { message: "boom" } } };
    expect(await readFieldEligibility(client(down), "c", "e1")).toEqual({ state: "unknown" });
    expect(await readFieldEligibility(client({ company_addons: ADDON_ON, cmms_staff: "throw" }), "c", "e1")).toEqual({
      state: "unknown",
    });
  });

  it("uses the modules it is given (one snapshot per request) and reads nothing it does not need", async () => {
    const withModules = client({ cmms_staff: staff(["team_lead"]) });
    expect(await readFieldEligibility(withModules, "c", "e1", { hr: false, maintenance: true })).toEqual({
      state: "eligible",
    });
    expect(withModules.reads).toEqual(["cmms_staff"]);

    const noAddon = client({ cmms_staff: "throw" });
    expect(await readFieldEligibility(noAddon, "c", "e1", { hr: false, maintenance: false })).toEqual({
      state: "ineligible",
      reason: "no_addon",
    });
    expect(noAddon.reads).toEqual([]);
  });
});
