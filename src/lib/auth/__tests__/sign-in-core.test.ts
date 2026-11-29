import { describe, expect, it, vi } from "vitest";

import {
  normalizeSignIn,
  resolveCodeSignIn,
  SIGN_IN_MAX_PER_ADDRESS,
  SIGN_IN_MAX_PER_IDENTITY,
  signInBuckets,
  throttleSignIn,
} from "../sign-in-core";

describe("what counts as a sign-in attempt", () => {
  it("trims and lower-cases an e-mail", () => {
    expect(normalizeSignIn({ mode: "email", email: "  Admin@Example.com ", password: "secret-pass" })).toEqual({
      mode: "email",
      email: "admin@example.com",
      password: "secret-pass",
    });
  });

  it("keeps a company name and a code as typed, without the spaces around them", () => {
    expect(
      normalizeSignIn({
        mode: "code",
        company_name: " Northwind Logistics ",
        employee_code: " emp-0001 ",
        password: "x",
      }),
    ).toEqual({ mode: "code", company_name: "Northwind Logistics", employee_code: "emp-0001", password: "x" });
  });

  it("never trims a password", () => {
    expect(normalizeSignIn({ mode: "email", email: "a@b.co", password: "  spaced  " })?.password).toBe("  spaced  ");
  });

  it("refuses what cannot be a sign-in", () => {
    const bad: unknown[] = [
      null,
      "x",
      {},
      { mode: "email", email: "not-an-email", password: "x" },
      { mode: "email", email: "a@b.co", password: "" },
      { mode: "email", email: "a@b.co", password: "x".repeat(129) },
      { mode: "email", email: "a@b.co" },
      { mode: "code", company_name: "", employee_code: "E1", password: "x" },
      { mode: "code", company_name: "N", employee_code: "   ", password: "x" },
      { mode: "code", company_name: "N".repeat(201), employee_code: "E1", password: "x" },
      { mode: "code", company_name: 5, employee_code: "E1", password: "x" },
      { mode: "token", token: "t", password: "x" },
    ];
    for (const input of bad) expect(normalizeSignIn(input), JSON.stringify(input)).toBeNull();
  });
});

describe("throttling", () => {
  const code = { mode: "code", company_name: "Northwind Logistics", employee_code: "EMP-0001", password: "x" } as const;

  it("counts an attempt against the caller's address and against the identity tried", () => {
    const buckets = signInBuckets(code, "203.0.113.7");
    expect(buckets.map((b) => b.max)).toEqual([SIGN_IN_MAX_PER_ADDRESS, SIGN_IN_MAX_PER_IDENTITY]);
    expect(buckets[0].bucket).toMatch(/^signin:ip:[0-9a-f]{32}$/);
    expect(buckets[1].bucket).toMatch(/^signin:id:[0-9a-f]{32}$/);
  });

  it("stores neither the address nor the name", () => {
    const text = JSON.stringify(signInBuckets(code, "203.0.113.7"));
    expect(text).not.toContain("203.0.113.7");
    expect(text.toLowerCase()).not.toContain("northwind");
    expect(text).not.toContain("EMP-0001");
  });

  it("is the same identity whatever the letter case, and a different one for another code or company", () => {
    const id = (company: string, employee: string) =>
      signInBuckets({ ...code, company_name: company, employee_code: employee }, null)[0].bucket;
    expect(id("NORTHWIND logistics", "emp-0001")).toBe(id("Northwind Logistics", "EMP-0001"));
    expect(id("Northwind Logistics", "EMP-0002")).not.toBe(id("Northwind Logistics", "EMP-0001"));
    expect(id("Second Company", "EMP-0001")).not.toBe(id("Northwind Logistics", "EMP-0001"));
    // An e-mail and a code never share a bucket.
    expect(signInBuckets({ mode: "email", email: "a@b.co", password: "x" }, null)[0].bucket).not.toBe(
      id("a@b.co", "a@b.co"),
    );
  });

  it("still counts the identity when the address is not known", () => {
    expect(signInBuckets(code, null)).toHaveLength(1);
  });

  it("allows within the limits, refuses over either, and says so when the count could not be taken", async () => {
    const admin = (answers: { data: unknown; error: unknown }[]) => {
      const rpc = vi.fn(async () => answers.shift() ?? { data: true, error: null });
      return { rpc, auth: {} };
    };
    const ok = admin([]);
    expect(await throttleSignIn(ok, code, "203.0.113.7")).toBe("allowed");
    expect(ok.rpc).toHaveBeenCalledTimes(2);
    expect(ok.rpc).toHaveBeenCalledWith("cmms_rate_limit_hit", {
      p_bucket: expect.stringMatching(/^signin:ip:/),
      p_window_seconds: 600,
      p_max: SIGN_IN_MAX_PER_ADDRESS,
    });

    // Over the address limit: refused — and the identity is still counted.
    const overAddress = admin([{ data: false, error: null }]);
    expect(await throttleSignIn(overAddress, code, "203.0.113.7")).toBe("limited");
    expect(overAddress.rpc).toHaveBeenCalledTimes(2);

    expect(
      await throttleSignIn(
        admin([
          { data: true, error: null },
          { data: false, error: null },
        ]),
        code,
        "1.2.3.4",
      ),
    ).toBe("limited");
    expect(await throttleSignIn(admin([{ data: null, error: { message: "down" } }]), code, "1.2.3.4")).toBe("unknown");
  });
});

describe("the address behind a company name and a code", () => {
  const admin = (found: { data: unknown; error: unknown }, account?: { data: unknown; error: unknown }) => {
    const rpc = vi.fn(async () => found);
    const getUserById = vi.fn(async () => account ?? { data: { user: null }, error: null });
    return { rpc, auth: { admin: { getUserById } }, getUserById };
  };

  it("asks the database for the sign-in and Auth for its address", async () => {
    const a = admin(
      { data: "user-7", error: null },
      { data: { user: { email: "e1@employees.juthour.invalid" } }, error: null },
    );
    expect(await resolveCodeSignIn(a, "Northwind Logistics", "EMP-0001")).toEqual({
      ok: true,
      email: "e1@employees.juthour.invalid",
    });
    expect(a.rpc).toHaveBeenCalledWith("core_sign_in_user", {
      p_company_name: "Northwind Logistics",
      p_employee_code: "EMP-0001",
    });
    expect(a.getUserById).toHaveBeenCalledWith("user-7");
  });

  it("answers the same for every way of not being there", async () => {
    expect(await resolveCodeSignIn(admin({ data: null, error: null }), "Nobody", "X")).toEqual({
      ok: false,
      reason: "not_found",
    });
    // The profile points at a sign-in Auth no longer has.
    const gone = admin({ data: "user-7", error: null }, { data: { user: null }, error: { status: 404, message: "x" } });
    expect(await resolveCodeSignIn(gone, "N", "E")).toEqual({ ok: false, reason: "not_found" });
    const noAddress = admin({ data: "user-7", error: null }, { data: { user: { email: null } }, error: null });
    expect(await resolveCodeSignIn(noAddress, "N", "E")).toEqual({ ok: false, reason: "not_found" });
  });

  it("does not ask Auth about nobody", async () => {
    const a = admin({ data: null, error: null });
    await resolveCodeSignIn(a, "Nobody", "X");
    expect(a.getUserById).not.toHaveBeenCalled();
  });

  it("a read that failed is 'try again', never 'wrong details'", async () => {
    expect(await resolveCodeSignIn(admin({ data: null, error: { message: "down" } }), "N", "E")).toEqual({
      ok: false,
      reason: "unavailable",
    });
    const authDown = admin(
      { data: "user-7", error: null },
      { data: { user: null }, error: { status: 503, message: "x" } },
    );
    expect(await resolveCodeSignIn(authDown, "N", "E")).toEqual({ ok: false, reason: "unavailable" });
  });
});
