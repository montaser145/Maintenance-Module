import { afterEach, describe, expect, it } from "vitest";

import { clientIp } from "../client-ip";

const h = (values: Record<string, string>) => new Headers(values);

afterEach(() => {
  delete process.env.CLIENT_IP_HEADER;
});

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

  it("a configured header (CLIENT_IP_HEADER) is the only one trusted", () => {
    process.env.CLIENT_IP_HEADER = "CF-Connecting-IP";
    expect(clientIp(h({ "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.7" }), 1)).toBe(
      "203.0.113.9",
    );
    // Without it nothing else is believed — not even what the proxy wrote.
    expect(clientIp(h({ "x-real-ip": "198.51.100.7", "x-forwarded-for": "1.2.3.4" }), 1)).toBeNull();
    expect(clientIp(h({ "cf-connecting-ip": "<script>" }), 1)).toBeNull();
  });

  it("treats a nonsense proxy count as one", () => {
    expect(clientIp(h({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" }), 0)).toBe("203.0.113.7");
    expect(clientIp(h({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" }), Number.NaN)).toBe("203.0.113.7");
  });
});
