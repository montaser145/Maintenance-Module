// =====================================================
// A company's access switch
// =====================================================
// Maintenance is the product, so every company has it on from the moment it
// is created (company_addons, filled by a database trigger). The operator can
// switch one company's access off by hand; that switch is read here.

export interface CompanyModules {
  maintenance: boolean;
}

export interface AddonRow {
  addon: string;
  enabled: boolean | null;
}

/** Off unless a row turns it on. */
export function modulesFromRows(rows: readonly AddonRow[] | null | undefined): CompanyModules {
  return { maintenance: (rows ?? []).some((r) => r.addon === "maintenance" && r.enabled === true) };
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
