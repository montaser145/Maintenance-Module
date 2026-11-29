import { describe, expect, it } from "vitest";

import { modulesFromRows, readCompanyModules } from "../modules";

describe("what a company has switched on", () => {
  it("maintenance is off unless a row turns it on; HR never is", () => {
    expect(modulesFromRows([{ addon: "maintenance", enabled: true }])).toEqual({ hr: false, maintenance: true });
    expect(modulesFromRows([{ addon: "maintenance", enabled: false }])).toEqual({ hr: false, maintenance: false });
    expect(modulesFromRows([])).toEqual({ hr: false, maintenance: false });
    expect(modulesFromRows(null)).toEqual({ hr: false, maintenance: false });
    // A row from the HR system's vocabulary changes nothing here.
    expect(modulesFromRows([{ addon: "hr", enabled: true }])).toEqual({ hr: false, maintenance: false });
  });

  it("a read that failed is not 'off'", async () => {
    const client = (answer: unknown) => ({
      from: () => {
        const chain = { select: () => chain, eq: () => chain, in: async () => answer };
        return chain;
      },
    });
    expect(
      await readCompanyModules(client({ data: [{ addon: "maintenance", enabled: true }], error: null }), "c"),
    ).toEqual({
      ok: true,
      modules: { hr: false, maintenance: true },
    });
    expect(await readCompanyModules(client({ data: null, error: { message: "down" } }), "c")).toEqual({
      ok: false,
      modules: null,
    });
    const throwing = {
      from: () => {
        throw new Error("network");
      },
    };
    expect(await readCompanyModules(throwing, "c")).toEqual({ ok: false, modules: null });
  });
});
