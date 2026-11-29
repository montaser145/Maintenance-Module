import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import {
  ApiError,
  CodedApiError,
  getPaginationParams,
  handleApiError,
  sanitizeSearchParam,
  validateBody,
} from "../api-utils";

const read = async (response: Response) => ({ status: response.status, json: await response.json() });

describe("the last resort of every route", () => {
  it("keeps a refusal's status and words", async () => {
    expect(await read(handleApiError(new ApiError(404, "No such thing")))).toEqual({
      status: 404,
      json: { success: false, error: "No such thing" },
    });
  });

  it("gives a screen what it needs to translate", async () => {
    const { status, json } = await read(
      handleApiError(
        new CodedApiError({ code: "STALE", messageKey: "m.stale", params: { n: 2 }, field: "title" }, 409),
      ),
    );
    expect(status).toBe(409);
    expect(json).toMatchObject({
      errorCode: "STALE",
      messageKey: "m.stale",
      messageParams: { n: 2 },
      field: "title",
      error: "STALE",
    });
  });

  it("names the fields of a malformed body", async () => {
    let caught: unknown;
    try {
      validateBody(z.object({ title: z.string(), priority: z.enum(["P1", "P2"]) }).strict(), { priority: "P9", x: 1 });
    } catch (e) {
      caught = e;
    }
    const { status, json } = await read(handleApiError(caught));
    expect(status).toBe(400);
    expect(json.details.map((d: { path: string }) => d.path).sort()).toEqual(["", "priority", "title"]);
  });

  it("never passes a database error on to the caller", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { status, json } = await read(
      handleApiError({
        message: 'duplicate key value violates unique constraint "employees_company_code_key"',
        code: "23505",
        details: "Key (company_id)=(…)",
      }),
    );
    expect(status).toBe(500);
    expect(json).toEqual({ success: false, error: "An internal error occurred" });
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe("small helpers", () => {
  it("escapes what means something in a filter", () => {
    expect(sanitizeSearchParam("50%_off (now), a.b")).toBe("50\\%\\_off \\(now\\)\\, a\\.b");
  });

  it("bounds a page request", () => {
    expect(getPaginationParams(new URLSearchParams("page=3&limit=20"))).toEqual({ page: 3, limit: 20, offset: 40 });
    expect(getPaginationParams(new URLSearchParams("page=-1&limit=5000"))).toEqual({ page: 1, limit: 100, offset: 0 });
    expect(getPaginationParams(new URLSearchParams(""), 25)).toEqual({ page: 1, limit: 25, offset: 0 });
  });
});
