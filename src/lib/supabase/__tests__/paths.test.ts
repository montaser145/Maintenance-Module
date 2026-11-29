import { describe, expect, it } from "vitest";

import { isProtectedPath, isSignInPath, localeOf, stripLocale } from "../middleware";

describe("which pages need a session", () => {
  it("reads the locale off the address", () => {
    expect(stripLocale("/ar/dashboard/x")).toBe("/dashboard/x");
    expect(stripLocale("/en")).toBe("/");
    expect(stripLocale("/arabic")).toBe("/arabic");
    expect(localeOf("/en/auth/login")).toBe("en");
    expect(localeOf("/api/x")).toBe("ar");
  });

  it("protects the dashboard and everything under it, in either language", () => {
    expect(isProtectedPath("/ar/dashboard")).toBe(true);
    expect(isProtectedPath("/en/dashboard/work-orders/7")).toBe(true);
    expect(isProtectedPath("/ar/auth/login")).toBe(false);
    // A look-alike is not the dashboard.
    expect(isProtectedPath("/ar/dashboard-public")).toBe(false);
  });

  it("knows the sign-in page", () => {
    expect(isSignInPath("/ar/auth/login")).toBe(true);
    expect(isSignInPath("/en/auth/login/")).toBe(true);
    expect(isSignInPath("/ar/auth/login/reset")).toBe(false);
  });
});
