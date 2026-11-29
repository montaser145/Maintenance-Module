import { NextResponse } from "next/server";

import { z } from "zod";

// =====================================================
// One shape for every API answer
// =====================================================
//   { success: true, data }
//   { success: false, error, errorCode?, messageKey?, messageParams?, field?, details? }
// `error` is an English sentence for logs and old callers; a screen shows the
// translated `messageKey` when one is there.

export interface ApiSuccessResponse<T> {
  success: true;
  data: T;
}

export interface ApiErrorResponse {
  success: false;
  error: string;
  details?: unknown;
  errorCode?: string;
  messageKey?: string;
  messageParams?: Record<string, string | number | null>;
  field?: string;
}

export type ApiResponse<T> = ApiSuccessResponse<T> | ApiErrorResponse;

/** An error a screen can translate: a stable code and a message key. */
export interface ApiCodedErrorEnvelope {
  code: string;
  messageKey: string;
  params?: Record<string, string | number | null>;
  field?: string;
  /** English fallback, used as the `error` sentence. */
  fallback?: string;
}

export function successResponse<T>(data: T, status = 200) {
  return NextResponse.json({ success: true, data } as ApiSuccessResponse<T>, { status });
}

export function errorResponse(error: string, status = 400, details?: unknown) {
  return NextResponse.json({ success: false, error, details } as ApiErrorResponse, { status });
}

export function codedErrorResponse(envelope: ApiCodedErrorEnvelope, status = 400, details?: unknown) {
  return NextResponse.json(
    {
      success: false,
      error: envelope.fallback ?? envelope.code,
      details,
      errorCode: envelope.code,
      messageKey: envelope.messageKey,
      messageParams: envelope.params,
      field: envelope.field,
    } satisfies ApiErrorResponse,
    { status },
  );
}

/** A refusal with a status and a sentence. */
export class ApiError extends Error {
  constructor(
    public statusCode: number,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** A refusal a screen can translate. */
export class CodedApiError extends Error {
  constructor(
    public envelope: ApiCodedErrorEnvelope,
    public statusCode = 400,
  ) {
    super(envelope.fallback ?? envelope.code);
    this.name = "CodedApiError";
  }
}

/** The one sentence an unexpected failure answers with. The cause goes to the server log, never to the caller. */
export const INTERNAL_ERROR = "An internal error occurred";

/**
 * Every route's last resort. Known refusals keep their status and words; a
 * malformed body says which fields; anything unexpected — a database error
 * included — is logged here and answered with a plain 500, so table names,
 * constraints and query text never reach a browser.
 */
export function handleApiError(error: unknown): NextResponse {
  if (error instanceof CodedApiError) return codedErrorResponse(error.envelope, error.statusCode);
  if (error instanceof ApiError) return errorResponse(error.message, error.statusCode);
  if (error instanceof z.ZodError) {
    return errorResponse(
      "Validation failed",
      400,
      error.issues.map((issue) => ({ path: issue.path.join("."), code: issue.code, message: issue.message })),
    );
  }
  console.error("[api] unexpected error:", error);
  return errorResponse(INTERNAL_ERROR, 500);
}

/** Parse a body or params against its schema; a mismatch throws (→ 400 with the fields). */
export function validateBody<T>(schema: z.ZodType<T>, body: unknown): T {
  return schema.parse(body);
}

/** Escape what has a meaning inside a PostgREST `.or()` / `.ilike()` filter. */
export function sanitizeSearchParam(value: string): string {
  return value.replace(/[\\%_(),."]/g, (ch) => `\\${ch}`);
}

export interface PaginationParams {
  page: number;
  limit: number;
  offset: number;
}

export function getPaginationParams(searchParams: URLSearchParams, defaultLimit = 10): PaginationParams {
  const page = Math.max(1, Number(searchParams.get("page")) || 1);
  const limit = Math.min(100, Math.max(1, Number(searchParams.get("limit")) || defaultLimit));
  return { page, limit, offset: (page - 1) * limit };
}
