// =====================================================
// The company's time zone
// =====================================================
// `companies.timezone` is the source of truth: "today", the working week and
// the dates on a work order are read in the company's zone — never the
// browser's, never the server's.

/** Used only when a company has no zone of its own. Set NEXT_PUBLIC_COMPANY_TIMEZONE to change it. */
export const COMPANY_TIMEZONE =
  (typeof process !== "undefined" && process.env?.NEXT_PUBLIC_COMPANY_TIMEZONE) || "Asia/Hebron";

/**
 * The zone to use for a company row: its own, trimmed. An empty value or a
 * literal `UTC` counts as "never set" and falls back to the default — a
 * company left on UTC would see every local time hours off.
 */
export function normalizeCompanyTimezone(raw: string | null | undefined): string {
  const tz = raw?.trim();
  return tz && tz.length > 0 && tz.toUpperCase() !== "UTC" ? tz : COMPANY_TIMEZONE;
}
