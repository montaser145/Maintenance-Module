import { NextRequest, NextResponse } from "next/server";

import { beforeEach, describe, expect, it, vi } from "vitest";

// What Supabase would answer for the caller's cookies.
const getUser = vi.fn();
vi.mock("@supabase/ssr", () => ({
  createServerClient: () => ({ auth: { getUser } }),
}));

import { updateSession } from "../middleware";

const request = (path: string, cookies = "") =>
  new NextRequest(`https://maintenance.example.com${path}`, cookies ? { headers: { cookie: cookies } } : undefined);

const SIGNED_IN = { data: { user: { id: "u1" } }, error: null };
const SIGNED_OUT = { data: { user: null }, error: null };

beforeEach(() => {
  getUser.mockReset();
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.example.com";
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "anon";
});

describe("the front door", () => {
  it("sends a signed-out visitor from the dashboard to sign-in, in their language", async () => {
    getUser.mockResolvedValue(SIGNED_OUT);
    const response = await updateSession(request("/en/dashboard/work-orders/7?tab=x"));
    expect(response.status).toBe(307);
    expect(response.headers.get("location")).toBe("https://maintenance.example.com/en/auth/login");
  });

  it("lets a signed-in person into the dashboard", async () => {
    getUser.mockResolvedValue(SIGNED_IN);
    const response = await updateSession(request("/ar/dashboard"));
    expect(response.headers.get("location")).toBeNull();
    expect(response.status).toBe(200);
  });

  it("sends a signed-in person away from the sign-in page", async () => {
    getUser.mockResolvedValue(SIGNED_IN);
    const response = await updateSession(request("/ar/auth/login"));
    expect(response.headers.get("location")).toBe("https://maintenance.example.com/ar/dashboard");
  });

  it("shows the sign-in page to a signed-out visitor", async () => {
    getUser.mockResolvedValue(SIGNED_OUT);
    const response = await updateSession(request("/ar/auth/login"));
    expect(response.headers.get("location")).toBeNull();
  });

  it("treats a session that cannot be read as signed out, and drops its cookies", async () => {
    getUser.mockRejectedValue(new Error("malformed refresh token"));
    const response = await updateSession(request("/ar/dashboard", "sb-abc-auth-token=broken; theme=dark"));
    expect(response.headers.get("location")).toBe("https://maintenance.example.com/ar/auth/login");
    const cleared = response.cookies.getAll().map((c) => c.name);
    expect(cleared).toContain("sb-abc-auth-token");
    expect(cleared).not.toContain("theme");
  });

  it("keeps the response it was handed (the one that carries the language)", async () => {
    getUser.mockResolvedValue(SIGNED_IN);
    const existing = NextResponse.next();
    existing.headers.set("x-from-intl", "1");
    const response = await updateSession(request("/ar/dashboard"), existing);
    expect(response.headers.get("x-from-intl")).toBe("1");
  });

  it("refuses to run without its Supabase settings", async () => {
    process.env.NEXT_PUBLIC_SUPABASE_URL = "";
    await expect(updateSession(request("/ar/dashboard"))).rejects.toThrow(/NEXT_PUBLIC_SUPABASE_URL/);
  });
});
