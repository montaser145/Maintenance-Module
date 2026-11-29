import { z } from "zod";

// =====================================================
// Maintenance reference lists ("catalogues")
// =====================================================
// Trades (fault types), asset categories, hold reasons and checklist
// templates: small per-company lists the cmms_admin maintains. Never deleted —
// switched off with is_active, so past work orders keep their references.

const name = z.string().trim().min(1).max(100);

const checklistItem = z
  .object({ id: z.string().min(1).max(40), label: z.string().trim().min(1).max(200), required: z.boolean() })
  .strict();

export const CATALOGS = {
  trades: {
    table: "cmms_trades",
    order: "name",
    // is_general: a technician of this trade is a match for a job of any trade
    // (ranked after the job's own trade). Matched by this flag, never by name.
    create: z
      .object({
        name,
        hourly_rate: z.number().min(0).max(100000).nullable().optional(),
        is_general: z.boolean().optional(),
      })
      .strict(),
    update: z
      .object({
        name: name.optional(),
        hourly_rate: z.number().min(0).max(100000).nullable().optional(),
        is_general: z.boolean().optional(),
        is_active: z.boolean().optional(),
      })
      .strict(),
  },
  categories: {
    table: "cmms_asset_categories",
    order: "name",
    create: z.object({ name, default_trade_id: z.string().uuid().nullable().optional() }).strict(),
    update: z
      .object({
        name: name.optional(),
        default_trade_id: z.string().uuid().nullable().optional(),
        is_active: z.boolean().optional(),
      })
      .strict(),
  },
  "hold-reasons": {
    table: "cmms_hold_reasons",
    order: "name",
    create: z
      .object({
        // Optional: names are usually Arabic, so the API makes a code when none is sent.
        code: z
          .string()
          .regex(/^[a-z0-9_]{1,40}$/)
          .optional(),
        name,
        pauses_sla: z.boolean(),
        requires_approval: z.boolean(),
      })
      .strict(),
    update: z
      .object({
        name: name.optional(),
        pauses_sla: z.boolean().optional(),
        requires_approval: z.boolean().optional(),
        is_active: z.boolean().optional(),
      })
      .strict(),
  },
  "checklist-templates": {
    table: "cmms_checklist_templates",
    order: "name",
    create: z
      .object({
        name: z.string().trim().min(1).max(150),
        category_id: z.string().uuid().nullable().optional(),
        items: z.array(checklistItem).max(50),
      })
      .strict(),
    update: z
      .object({
        name: z.string().trim().min(1).max(150).optional(),
        category_id: z.string().uuid().nullable().optional(),
        items: z.array(checklistItem).max(50).optional(),
        is_active: z.boolean().optional(),
      })
      .strict(),
  },
} as const;

export type CatalogKind = keyof typeof CATALOGS;
export const CATALOG_KINDS = Object.keys(CATALOGS) as CatalogKind[];

/**
 * A code for a new hold reason: lowercase letters, digits and "_" only (the
 * column's check), whatever language the name is in. Random, so two reasons
 * added at once do not collide; the unique (company_id, code) key is the backstop.
 */
export function newHoldReasonCode(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return `r_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The built-in hold reasons every company has. Each is known by its stable
 * `code`: the field app's "hold while waiting for the part" suggestion looks
 * for `waiting_parts`, and `shift_end` is the one reason that does NOT pause
 * the response clock (a job left at the end of a shift is still running late).
 */
export const DEFAULT_HOLD_REASONS = [
  { code: "waiting_parts", name: "بانتظار قطعة غيار", pauses_sla: true, requires_approval: true },
  { code: "waiting_access", name: "بانتظار إذن دخول", pauses_sla: true, requires_approval: false },
  { code: "waiting_vendor", name: "بانتظار مقاول خارجي", pauses_sla: true, requires_approval: true },
  { code: "shift_end", name: "انتهاء الوردية", pauses_sla: false, requires_approval: false },
] as const;

/** The built-in reasons a company does not have yet, given the codes it has. */
export function missingBuiltInHoldReasons(existingCodes: Iterable<string>) {
  const have = new Set(existingCodes);
  return DEFAULT_HOLD_REASONS.filter((r) => !have.has(r.code));
}

// biome-ignore lint/suspicious/noExplicitAny: the service-role client, or a test double of it
type AnyClient = { from: (table: string) => any };

/**
 * Make sure the company has each built-in hold reason — one by one, by code.
 *
 * It used to add all four only while the list was EMPTY, so a company that
 * wrote its own first reason before ever opening the list never got any of
 * them: no "waiting for a part" for the field app to suggest, no "end of
 * shift" that keeps the clock running. Now each missing code is added on its
 * own, whatever else the list holds.
 *
 * A built-in the company already has is never touched — not its name (often
 * reworded), not its flags, not whether it is switched off: the row is found
 * by its code and left exactly as it is. The insert ignores a row that
 * appeared in the meantime (two readers at once), so it cannot overwrite one.
 * Returns the codes added.
 */
export async function ensureBuiltInHoldReasons(admin: AnyClient, companyId: string): Promise<string[]> {
  const { data, error } = await admin
    .from("cmms_hold_reasons")
    .select("code")
    .eq("company_id", companyId)
    .in(
      "code",
      DEFAULT_HOLD_REASONS.map((r) => r.code),
    );
  if (error) throw error;
  const missing = missingBuiltInHoldReasons(((data ?? []) as { code: string }[]).map((r) => r.code));
  if (missing.length === 0) return [];
  const { error: seedError } = await admin.from("cmms_hold_reasons").upsert(
    missing.map((r) => ({ ...r, company_id: companyId })),
    { onConflict: "company_id,code", ignoreDuplicates: true },
  );
  if (seedError) throw seedError;
  return missing.map((r) => r.code);
}
