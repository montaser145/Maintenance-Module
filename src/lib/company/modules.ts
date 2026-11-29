// =====================================================
// What a company has switched on
// =====================================================
// In the HR system a company has two modules, HR and maintenance. This
// product is the second one alone: `hr` is always false — so every screen and
// rule copied from there behaves as it does for a maintenance-only company —
// and `maintenance` is the operator's switch for one company's access
// (company_addons; on from the moment a company is created).

export interface CompanyModules {
  /** Always false here: there is no attendance, leave or payroll to read. */
  hr: false;
  maintenance: boolean;
}

export interface AddonRow {
  addon: string;
  enabled: boolean | null;
}

/** Maintenance is off unless a row turns it on. */
export function modulesFromRows(rows: readonly AddonRow[] | null | undefined): CompanyModules {
  return { hr: false, maintenance: (rows ?? []).some((r) => r.addon === "maintenance" && r.enabled === true) };
}

// biome-ignore lint/suspicious/noExplicitAny: works with the server and service-role clients alike
type AnyClient = { from: (table: string) => any };

/**
 * What one read of the switch found. "The read worked and the switch is off"
 * is a fact; "the read failed" is nothing known — it is never turned into a
 * guess. Callers answer "try again" instead.
 */
export type ModuleSnapshot = { ok: true; modules: CompanyModules } | { ok: false; modules: null };

/** One read of the company's switch: the answer, or "could not be read". Never throws. */
export async function readCompanyModules(client: AnyClient, companyId: string): Promise<ModuleSnapshot> {
  try {
    const { data, error } = await client
      .from("company_addons")
      .select("addon, enabled")
      .eq("company_id", companyId)
      .in("addon", ["maintenance"]);
    if (error || !Array.isArray(data)) return { ok: false, modules: null };
    return { ok: true, modules: modulesFromRows(data as AddonRow[]) };
  } catch {
    return { ok: false, modules: null };
  }
}
