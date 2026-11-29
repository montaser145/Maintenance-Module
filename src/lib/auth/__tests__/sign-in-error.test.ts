import { describe, expect, it } from "vitest";

import { signInErrorKey } from "../sign-in-error";

describe("what a failed sign-in says", () => {
  it("does not tell a wrong e-mail from a wrong password", () => {
    expect(signInErrorKey({ status: 400, code: "invalid_credentials", message: "Invalid login credentials" })).toBe(
      "error.invalid",
    );
    expect(signInErrorKey({ status: 400, message: "Invalid login credentials" })).toBe("error.invalid");
  });

  it("names the cases the person can act on", () => {
    expect(signInErrorKey({ status: 429 })).toBe("error.tooMany");
    expect(signInErrorKey({ status: 400, code: "email_not_confirmed" })).toBe("error.unconfirmed");
    expect(signInErrorKey({ message: "Failed to fetch" })).toBe("error.network");
  });

  it("falls back to a plain message for anything else", () => {
    expect(signInErrorKey({ status: 500, message: "boom" })).toBe("error.generic");
    expect(signInErrorKey({})).toBe("error.generic");
  });
});
