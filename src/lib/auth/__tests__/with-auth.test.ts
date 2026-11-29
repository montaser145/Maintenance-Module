import { NextRequest } from "next/server";

import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { createFakeDb } from "@/app/api/maintenance/__tests__/fake-db";
import { ApiError, CodedApiError, successResponse } from "@/lib/api-utils";

const C = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SAMER = "e1000000-0000-4000-8000-000000000001";

let user: { id: string } | null = { id: "u-samer" };
let db = createFakeDb({});
let failProfile = false;

vi.mock("@/lib/supabase/server", () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user }, error: user ? null : { message: "no session" } }) },
  }),
}));
vi.mock("@/lib/supabase/admin", () => ({
  createAdminClient: () =>
    failProfile
      ? {
          from: () => {
            const chain = {
              select: () => chain,
              eq: () => chain,
              maybeSingle: async () => ({ data: null, error: { message: "down" } }),
            };
            return chain;
          },
        }
      : db.client,
}));

import { withAuth } from "../with-auth";

const seed = (over: Record<string, Record<string, unknown>[]> = {}) =>
  createFakeDb({
    companies: [{ id: C, name: "Northwind Logistics", status: "active", deleted_at: null }],
    employees: [{ id: SAMER, company_id: C, status: "active" }],
    profiles: [{ id: "u-samer", company_id: C, role: "employee", employee_id: SAMER }],
    system_owners: [],
    ...over,
  });

const call = async (
  handler: ReturnType<typeof withAuth<never, never>>,
  init: { body?: unknown; rawBody?: string; params?: Record<string, string>; headers?: Record<string, string> } = {},
) => {
  const request = new NextRequest("https://maintenance.example.com/api/x", {
    method: init.body !== undefined || init.rawBody !== undefined ? "POST" : "GET",
    body: init.rawBody ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined),
    headers: init.headers,
  });
  const response = await handler(request, { params: Promise.resolve(init.params ?? {}) });
  return { status: response.status, json: await response.json() };
};

beforeEach(() => {
  user = { id: "u-samer" };
  db = seed();
  failProfile = false;
});

describe("the front of every API route", () => {
  it("hands a checked caller to the handler: who they are, from the live rows", async () => {
    const handler = vi.fn(async (ctx) =>
      successResponse({
        company: ctx.claims.company_id,
        employee: ctx.claims.employee_id,
        user: ctx.userId,
        ip: ctx.actor.ip,
      }),
    );
    const { status, json } = await call(withAuth({}, handler), { headers: { "x-forwarded-for": "203.0.113.7" } });
    expect(status).toBe(200);
    expect(json.data).toEqual({ company: C, employee: SAMER, user: "u-samer", ip: "203.0.113.7" });
  });

  it("401 without a session — the handler never runs", async () => {
    user = null;
    const handler = vi.fn();
    const { status, json } = await call(withAuth({}, handler));
    expect(status).toBe(401);
    expect(json).toMatchObject({ success: false, error: "Unauthorized" });
    expect(handler).not.toHaveBeenCalled();
  });

  it("403 for an account that may not use the app, saying why", async () => {
    const cases: [Record<string, Record<string, unknown>[]>, string][] = [
      [{ profiles: [] }, "no_company"],
      [{ companies: [{ id: C, status: "suspended", deleted_at: null }] }, "company_inactive"],
      [{ employees: [{ id: SAMER, company_id: C, status: "terminated" }] }, "person_inactive"],
      [{ employees: [] }, "person_missing"],
    ];
    for (const [over, reason] of cases) {
      db = seed(over);
      const handler = vi.fn();
      const { status, json } = await call(withAuth({}, handler));
      expect(status, reason).toBe(403);
      expect(json).toMatchObject({
        errorCode: "ACCOUNT_BLOCKED",
        messageKey: `auth.blocked.${reason}`,
        messageParams: { reason },
      });
      expect(handler).not.toHaveBeenCalled();
    }
  });

  it("503 when the account could not be checked — not a block, not a pass", async () => {
    failProfile = true;
    const handler = vi.fn();
    const { status } = await call(withAuth({}, handler));
    expect(status).toBe(503);
    expect(handler).not.toHaveBeenCalled();
  });

  it("validates params and body before the handler; a mismatch is a 400 naming the fields", async () => {
    const handler = vi.fn(async (ctx) => successResponse({ body: ctx.body, params: ctx.params }));
    const route = withAuth(
      {
        bodySchema: z.object({ title: z.string().min(1) }).strict(),
        paramsSchema: z.object({ id: z.string().uuid() }),
      },
      handler,
    );
    const good = await call(route, { body: { title: "Leak" }, params: { id: C } });
    expect(good.status).toBe(200);
    expect(good.json.data).toEqual({ body: { title: "Leak" }, params: { id: C } });

    const badBody = await call(route, { body: { title: "", extra: 1 }, params: { id: C } });
    expect(badBody.status).toBe(400);
    expect(badBody.json.error).toBe("Validation failed");
    expect(badBody.json.details.map((d: { path: string }) => d.path)).toContain("title");

    expect((await call(route, { body: { title: "Leak" }, params: { id: "not-a-uuid" } })).status).toBe(400);
    const notJson = await call(route, { rawBody: "{not json", params: { id: C } });
    expect(notJson.status).toBe(400);
    expect(notJson.json.error).toMatch(/JSON/);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("keeps a handler's own refusals, and hides what was not meant for the caller", async () => {
    const refuse = await call(
      withAuth({}, async () => {
        throw new ApiError(409, "Already done");
      }),
    );
    expect(refuse).toMatchObject({ status: 409, json: { error: "Already done" } });

    const coded = await call(
      withAuth({}, async () => {
        throw new CodedApiError({ code: "X_CODE", messageKey: "x.key", fallback: "Nope" }, 422);
      }),
    );
    expect(coded).toMatchObject({ status: 422, json: { errorCode: "X_CODE", messageKey: "x.key", error: "Nope" } });

    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const crash = await call(
      withAuth({}, async () => {
        throw Object.assign(new Error('relation "secret_table" does not exist'), { code: "42P01" });
      }),
    );
    expect(crash.status).toBe(500);
    expect(JSON.stringify(crash.json)).not.toContain("secret_table");
    expect(crash.json.error).toBe("An internal error occurred");
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});
