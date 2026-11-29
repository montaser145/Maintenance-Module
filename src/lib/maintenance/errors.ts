import { CodedApiError } from "@/lib/api-utils";

// =====================================================
// Maintenance errors → HTTP
// =====================================================
// The transition functions raise their own SQLSTATEs (migration
// 20261122000002); the table constraints raise the standard ones. Each maps to
// a status, a stable `errorCode` the screens branch on, and a message key. The
// database's English sentence travels as the fallback and in params.detail.
//
// A stale version answers 409 with errorCode "STALE" — the code apiFetch
// already treats as "someone else changed this; reload".

export const MAINTENANCE_ERRORS = {
  NOT_ENABLED: { code: "MAINTENANCE_NOT_ENABLED", status: 403, key: "notEnabled" },
  FORBIDDEN: { code: "MAINTENANCE_FORBIDDEN", status: 403, key: "forbidden" },
  NOT_FOUND: { code: "MAINTENANCE_NOT_FOUND", status: 404, key: "notFound" },
  STALE: { code: "STALE", status: 409, key: "stale" },
  INVALID_STATE: { code: "MAINTENANCE_INVALID_STATE", status: 409, key: "invalidState" },
  VALIDATION: { code: "MAINTENANCE_VALIDATION", status: 422, key: "validation" },
  IDEMPOTENCY: { code: "MAINTENANCE_IDEMPOTENCY_CONFLICT", status: 409, key: "idempotencyConflict" },
  CONFLICT: { code: "MAINTENANCE_CONFLICT", status: 409, key: "conflict" },
  RATE_LIMITED: { code: "MAINTENANCE_RATE_LIMITED", status: 429, key: "rateLimited" },
  BAD_FILE: { code: "MAINTENANCE_BAD_FILE", status: 422, key: "badFile" },
  GONE: { code: "MAINTENANCE_LINK_GONE", status: 410, key: "linkGone" },
  // An operation in several steps stopped part-way and could not be undone;
  // the same request (same Idempotency-Key) again finishes it. Retriable.
  INCOMPLETE: { code: "MAINTENANCE_INCOMPLETE", status: 503, key: "incomplete" },
  // Something the answer depends on could not be read just now (the company's
  // module switches). Not "off", not "on": try again. Retriable.
  UNAVAILABLE: { code: "MAINTENANCE_UNAVAILABLE", status: 503, key: "unavailable" },
} as const;

export type MaintenanceErrorKind = keyof typeof MAINTENANCE_ERRORS;

export function maintenanceError(kind: MaintenanceErrorKind, detail?: string): CodedApiError {
  const e = MAINTENANCE_ERRORS[kind];
  return new CodedApiError(
    {
      code: e.code,
      messageKey: `modules.maintenance.errors.${e.key}`,
      fallback: detail ?? e.code,
      params: detail ? { detail } : undefined,
    },
    e.status,
  );
}

/** SQLSTATE → kind. Anything not listed is an unexpected error (500). */
const BY_SQLSTATE: Record<string, MaintenanceErrorKind> = {
  CMFR0: "FORBIDDEN",
  CMNF0: "NOT_FOUND",
  CMST0: "STALE",
  CMIS0: "INVALID_STATE",
  CMVL0: "VALIDATION",
  CMIK0: "IDEMPOTENCY",
  "23505": "CONFLICT", // unique_violation
  "23503": "VALIDATION", // foreign_key_violation (e.g. a location of another company)
  "23514": "VALIDATION", // check_violation
  "22P02": "VALIDATION", // invalid_text_representation (bad uuid)
};

export function mapDatabaseError(error: { code?: string | null; message?: string | null }): CodedApiError | null {
  const kind = error.code ? BY_SQLSTATE[error.code] : undefined;
  return kind ? maintenanceError(kind, error.message ?? undefined) : null;
}

/** Throw the mapped error, or the original one when it is not a known code. */
export function throwDatabaseError(error: { code?: string | null; message?: string | null }): never {
  throw mapDatabaseError(error) ?? error;
}
