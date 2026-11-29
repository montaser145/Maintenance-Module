import { describe, expect, it } from "vitest";

import { tokenFromScan } from "../qr-scan";

const TOKEN = "Ab3_dE5-fG7hJ9kL1mN3pQ5rS7tU9vW1xY3";

describe("reading a scanned label", () => {
  it("takes the token from the report URL, with or without locale and query", () => {
    expect(tokenFromScan(`https://maintenance.example.com/ar/r/${TOKEN}`)).toBe(TOKEN);
    expect(tokenFromScan(`https://maintenance.example.com/en/r/${TOKEN}/?src=label`)).toBe(TOKEN);
  });
  it("accepts a bare token", () => {
    expect(tokenFromScan(`  ${TOKEN} `)).toBe(TOKEN);
  });
  it("ignores anything that is not one of our labels", () => {
    expect(tokenFromScan("https://example.com/some/page")).toBeNull();
    expect(tokenFromScan("WIFI:S:office;P:secret;;")).toBeNull();
    expect(tokenFromScan("short-token")).toBeNull();
    expect(tokenFromScan(`https://x.test/r/${TOKEN}/extra`)).toBeNull();
  });
});
