import { describe, expect, it } from "vitest";

import { createFakeDb } from "@/app/api/maintenance/__tests__/fake-db";

import { inputProblems, type NewCompanyInput, type ProvisionError, provisionCompany } from "../provision-company";

const input = (over: Partial<NewCompanyInput> = {}): NewCompanyInput => ({
  name: "Northwind Logistics",
  currency: "USD",
  admin_email: "Admin@Example.com",
  admin_password: "a-first-password",
  ...over,
});

const failure = async (run: Promise<unknown>) => {
  try {
    await run;
  } catch (e) {
    return e as ProvisionError;
  }
  throw new Error("expected a failure");
};

describe("what a new company needs", () => {
  it("accepts a complete input", () => {
    expect(inputProblems(input())).toEqual([]);
    expect(inputProblems(input({ timezone: "Asia/Riyadh" }))).toEqual([]);
  });

  it("names everything that is wrong at once", () => {
    expect(
      inputProblems({
        name: " ",
        currency: "usd",
        timezone: "Mars/Olympus",
        admin_email: "nope",
        admin_password: "short",
      }),
    ).toEqual(["name", "currency", "timezone", "email", "password"]);
  });
});

describe("creating a company and its administrator", () => {
  it("makes the company, a confirmed sign-in and the administrator's profile", async () => {
    const db = createFakeDb({ companies: [], profiles: [] });
    const made = await provisionCompany(db.client, input({ name: "  Northwind Logistics " }));

    expect(db.tables.companies).toHaveLength(1);
    expect(db.tables.companies[0]).toMatchObject({
      name: "Northwind Logistics",
      currency: "USD",
      timezone: "Asia/Hebron",
    });
    expect(db.authCalls[0]).toMatchObject({
      op: "createUser",
      args: [{ email: "admin@example.com", email_confirm: true, app_metadata: { password_is_initial: true } }],
    });
    expect(db.tables.profiles).toEqual([
      expect.objectContaining({ id: made.admin_user_id, company_id: made.company_id, role: "company_admin" }),
    ]);
    expect(made).toMatchObject({ company_name: "Northwind Logistics", admin_email: "admin@example.com" });
    // The administrator is not a person on the team until they add themselves.
    expect(db.tables.profiles[0].employee_id).toBeUndefined();
  });

  it("writes nothing when the input is wrong", async () => {
    const db = createFakeDb({ companies: [], profiles: [] });
    const error = await failure(provisionCompany(db.client, input({ currency: "dollars" })));
    expect(error).toMatchObject({ kind: "invalid", problems: ["currency"] });
    expect(db.writes).toHaveLength(0);
    expect(db.authCalls).toHaveLength(0);
  });

  it("never sends the password to the database", async () => {
    const db = createFakeDb({ companies: [], profiles: [] });
    await provisionCompany(db.client, input());
    expect(JSON.stringify(db.writes)).not.toContain("a-first-password");
  });

  it("an address that already has a sign-in: the company is removed again", async () => {
    const db = createFakeDb({ companies: [], profiles: [] });
    db.auth.users.push({ id: "user-existing", email: "admin@example.com" });
    const error = await failure(provisionCompany(db.client, input()));
    expect(error.kind).toBe("email_taken");
    expect(db.tables.companies).toHaveLength(0);
    expect(db.tables.profiles).toHaveLength(0);
    expect(db.auth.users).toHaveLength(1);
  });

  it("Auth refuses for another reason: the same undo, a different word", async () => {
    const db = createFakeDb({ companies: [], profiles: [] });
    db.auth.failCreate = "Password is known to be weak";
    const error = await failure(provisionCompany(db.client, input()));
    expect(error.kind).toBe("failed");
    expect(error.message).toContain("weak");
    expect(db.tables.companies).toHaveLength(0);
  });

  it("the profile cannot be written: the sign-in and the company are both removed", async () => {
    const db = createFakeDb({ companies: [], profiles: [] });
    const client = {
      ...db.client,
      from: (table: string) =>
        table === "profiles"
          ? { insert: async () => ({ data: null, error: { message: "permission denied" } }) }
          : db.client.from(table),
    };
    const error = await failure(provisionCompany(client, input()));
    expect(error.kind).toBe("failed");
    expect(db.auth.users).toHaveLength(0);
    expect(db.tables.companies).toHaveLength(0);
    expect(error.message).not.toContain("could NOT");
  });

  it("when an undo fails too, the error says what was left behind", async () => {
    const db = createFakeDb({ companies: [], profiles: [] });
    db.auth.fail.deleteUser = { message: "auth is down" };
    const client = {
      ...db.client,
      from: (table: string) =>
        table === "profiles"
          ? { insert: async () => ({ data: null, error: { message: "permission denied" } }) }
          : db.client.from(table),
    };
    const error = await failure(provisionCompany(client, input()));
    expect(error.message).toMatch(/sign-in user-\d+ could NOT be removed/);
  });
});
