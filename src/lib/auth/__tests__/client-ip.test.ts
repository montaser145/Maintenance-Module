import { describe, expect, it } from "vitest";

import { clientIp } from "../client-ip";

const h = (values: Record<string, string>) => new Headers(values);

describe("the caller's address", () => {
  it("is the entry the nearest proxy wrote, not the one the client claimed", () => {
    // The client sent "1.1.1.1"; the proxy appended the address it really saw.
    expect(clientIp(h({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" }), 1)).toBe("203.0.113.7");
    expect(clientIp(h({ "x-forwarded-for": "203.0.113.7" }), 1)).toBe("203.0.113.7");
  });

  it("counts back by the number of proxies in front of the app", () => {
    expect(clientIp(h({ "x-forwarded-for": "9.9.9.9, 203.0.113.7, 10.0.0.2" }), 2)).toBe("203.0.113.7");
  });

  it("falls back to x-real-ip when the chain is shorter than expected", () => {
    expect(clientIp(h({ "x-forwarded-for": "203.0.113.7", "x-real-ip": "198.51.100.4" }), 2)).toBe("198.51.100.4");
    expect(clientIp(h({ "x-real-ip": "198.51.100.4" }), 1)).toBe("198.51.100.4");
  });

  it("accepts IPv6 and refuses what is not an address", () => {
    expect(clientIp(h({ "x-forwarded-for": "2001:db8::1" }), 1)).toBe("2001:db8::1");
    expect(clientIp(h({ "x-forwarded-for": "<script>" }), 1)).toBeNull();
    expect(clientIp(h({}), 1)).toBeNull();
  });

  it("treats a nonsense proxy count as one", () => {
    expect(clientIp(h({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" }), 0)).toBe("203.0.113.7");
    expect(clientIp(h({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" }), Number.NaN)).toBe("203.0.113.7");
  });
});
