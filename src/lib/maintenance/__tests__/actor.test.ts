import { describe, expect, it } from "vitest";

import {
  hasAnyRole,
  inScope,
  type MaintenanceActor,
  type MaintenanceRole,
  requireDelegableScope,
  requireRoles,
  requireSite,
} from "../actor";

const actor = (roles: MaintenanceRole[], scope: string[] | null): MaintenanceActor => ({
  companyId: "c",
  userId: "u",
  employeeId: "e",
  role: "employee",
  roles: new Set(roles),
  scope,
  isCompanyAdmin: false,
  canPayroll: false,
  modules: { hr: false, maintenance: true },
});

const coded = (fn: () => void) => {
  try {
    fn();
    return null;
  } catch (e) {
    return (e as { envelope?: { code: string } }).envelope?.code ?? "threw";
  }
};

describe("what a caller may do", () => {
  it("a role is asked for by name", () => {
    const dispatcher = actor(["dispatcher"], null);
    expect(hasAnyRole(dispatcher, ["maintenance_manager", "dispatcher"])).toBe(true);
    expect(hasAnyRole(dispatcher, ["cmms_admin"])).toBe(false);
    expect(coded(() => requireRoles(dispatcher, ["cmms_admin"]))).toBe("MAINTENANCE_FORBIDDEN");
    expect(coded(() => requireRoles(dispatcher, ["dispatcher"]))).toBeNull();
  });

  it("null scope is every building; a list is those buildings only; an empty list is none", () => {
    expect(inScope(actor([], null), "s1")).toBe(true);
    expect(inScope(actor([], ["s1"]), "s1")).toBe(true);
    expect(inScope(actor([], ["s1"]), "s2")).toBe(false);
    expect(inScope(actor([], []), "s1")).toBe(false);
    // A record with no building is outside any list.
    expect(inScope(actor([], ["s1"]), null)).toBe(false);
  });

  it("a record outside the caller's buildings answers 'not found', like one that does not exist", () => {
    expect(coded(() => requireSite(actor([], ["s1"]), "s2"))).toBe("MAINTENANCE_NOT_FOUND");
    expect(coded(() => requireSite(actor([], ["s1"]), "s1"))).toBeNull();
  });

  it("nobody grants buildings beyond their own", () => {
    const mallOne = actor(["cmms_admin"], ["s1"]);
    expect(coded(() => requireDelegableScope(mallOne, ["s1"]))).toBeNull();
    expect(coded(() => requireDelegableScope(mallOne, ["s1", "s2"]))).toBe("MAINTENANCE_FORBIDDEN");
    // "Every building" (an empty grant) is more than one building.
    expect(coded(() => requireDelegableScope(mallOne, []))).toBe("MAINTENANCE_FORBIDDEN");
    expect(coded(() => requireDelegableScope(actor(["cmms_admin"], null), []))).toBeNull();
  });
});
