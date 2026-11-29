import { describe, expect, it } from "vitest";

import { modulesFromRows, readCompanyModules } from "../modules";

describe("what a company has switched on", () => {
  it("maintenance is off unless a row turns it on; it is the only module there is", () => {
    expect(modulesFromRows([{ addon: "maintenance", enabled: true }])).toEqual({ maintenance: true });
    expect(modulesFromRows([{ addon: "maintenance", enabled: false }])).toEqual({ maintenance: false });
    expect(modulesFromRows([])).toEqual({ maintenance: false });
    expect(modulesFromRows(null)).toEqual({ maintenance: false });
    // A row for anything else changes nothing here.
    expect(modulesFromRows([{ addon: "hr", enabled: true }])).toEqual({ maintenance: false });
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
      modules: { maintenance: true },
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
