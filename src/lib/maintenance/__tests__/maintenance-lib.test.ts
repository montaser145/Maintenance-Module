import { describe, expect, it } from "vitest";

import type { MaintenanceActor, MaintenanceRole } from "../actor";
import { type Candidate, certificateExpired, certificatesReadable, readinessOf, sortCandidates } from "../dispatch";
import { toTrackingDto, trackingStage, visibleLaborCosts } from "../dto";
import { mapDatabaseError } from "../errors";
import { detectFileType, isStagingPathFor } from "../files";

const bytes = (...b: number[]) => new Uint8Array([...b, ...Array(32 - b.length).fill(0)]);
const ascii = (s: string, pad = 32) => new Uint8Array([...s].map((c) => c.charCodeAt(0)).concat(Array(pad).fill(0)));

describe("detectFileType — the first bytes decide, not the declared type", () => {
  it.each([
    ["jpeg", bytes(0xff, 0xd8, 0xff, 0xe0), "image/jpeg", "photo"],
    ["png", bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a), "image/png", "photo"],
    ["webp", ascii("RIFF\0\0\0\0WEBPVP8 "), "image/webp", "photo"],
    ["webm voice", bytes(0x1a, 0x45, 0xdf, 0xa3), "audio/webm", "voice"],
    ["ogg voice", ascii("OggS"), "audio/ogg", "voice"],
    ["m4a voice", ascii("\0\0\0 ftypM4A "), "audio/mp4", "voice"],
    ["mp3 (ID3)", ascii("ID3"), "audio/mpeg", "voice"],
    ["pdf", ascii("%PDF-1.7"), "application/pdf", "document"],
  ])("%s", (_name, head, mime, kind) => {
    expect(detectFileType(head)).toMatchObject({ mime, kind });
  });

  it.each([
    ["a Windows program", ascii("MZ\x90")],
    ["HTML", ascii("<!doctype html>")],
    ["SVG (can carry script)", ascii("<svg xmlns=")],
    ["a zip", bytes(0x50, 0x4b, 0x03, 0x04)],
    ["an MP4 video brand", ascii("\0\0\0 ftypqt  ")],
    ["empty", new Uint8Array(0)],
  ])("refuses %s", (_name, head) => {
    expect(detectFileType(head)).toBeNull();
  });
});

describe("staging paths", () => {
  const C = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  it("accepts the company's own random staging name", () => {
    expect(isStagingPathFor(`${C}/public/AbCdEfGhIjKlMnOpQrSt`, C, "public")).toBe(true);
  });
  it.each([
    ["another company", `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb/public/AbCdEfGhIjKlMnOpQrSt`],
    ["the staff area from the public page", `${C}/staff/AbCdEfGhIjKlMnOpQrSt`],
    ["path traversal", `${C}/public/../staff/AbCdEfGhIjKlMnOpQrSt`],
    ["a sub-folder", `${C}/public/AbCdEfGhIjKlMnOpQrSt/x`],
    ["too short a name", `${C}/public/abc`],
  ])("refuses %s", (_name, path) => {
    expect(isStagingPathFor(path, C, "public")).toBe(false);
  });
});

describe("database errors → HTTP", () => {
  it.each([
    ["CMNF0", 404, "MAINTENANCE_NOT_FOUND"],
    ["CMST0", 409, "STALE"],
    ["CMIS0", 409, "MAINTENANCE_INVALID_STATE"],
    ["CMVL0", 422, "MAINTENANCE_VALIDATION"],
    ["CMIK0", 409, "MAINTENANCE_IDEMPOTENCY_CONFLICT"],
    ["23505", 409, "MAINTENANCE_CONFLICT"],
    ["23503", 422, "MAINTENANCE_VALIDATION"],
    ["23514", 422, "MAINTENANCE_VALIDATION"],
  ])("%s → %s %s, with the database's sentence", (code, status, errorCode) => {
    const e = mapDatabaseError({ code, message: "work order was changed by someone else" });
    expect(e?.statusCode).toBe(status);
    expect(e?.envelope.code).toBe(errorCode);
    expect(e?.envelope.messageKey).toMatch(/^modules\.maintenance\.errors\./);
    expect(e?.envelope.fallback).toBe("work order was changed by someone else");
  });
  it("leaves unknown errors alone (they become a 500)", () => {
    expect(mapDatabaseError({ code: "XX000", message: "boom" })).toBeNull();
  });
});

describe("public tracking DTO", () => {
  it("is exactly five fields, nothing internal", () => {
    const dto = toTrackingDto({
      request_no: 42,
      status: "in_progress",
      created_at: "2026-11-22T08:00:00Z",
      updated_at: "2026-11-22T09:00:00Z",
      location_name: "Food court",
      // Anything else a caller might pass by mistake must not come through.
      ...({ assigned_to: "Samer", labor_cost: 60, sla_due_at: "x", rejection_reason: "y" } as object),
    } as Parameters<typeof toTrackingDto>[0]);
    expect(Object.keys(dto).sort()).toEqual(["location", "reference", "stage", "submitted_at", "updated_at"]);
    expect(dto.reference).toBe("REQ-00042");
  });
  it("maps statuses to four plain stages", () => {
    expect(["new", "under_review", "in_progress", "resolved", "rejected"].map(trackingStage)).toEqual([
      "received",
      "received",
      "in_progress",
      "resolved",
      "closed",
    ]);
  });
});

const actor = (roles: MaintenanceRole[]): MaintenanceActor => ({
  companyId: "c",
  userId: "u",
  employeeId: "e",
  role: "employee",
  roles: new Set(roles),
  scope: null,
  isCompanyAdmin: false,
});
const labour = [
  { work_log_id: "1", rate_source: "trade" },
  { work_log_id: "2", rate_source: "default" },
];

describe("who sees labour cost", () => {
  it("maintenance managers and admins see every line", () => {
    expect(visibleLaborCosts(actor(["maintenance_manager"]), labour)).toEqual(labour);
    expect(visibleLaborCosts(actor(["cmms_admin"]), labour)).toEqual(labour);
  });
  it("a technician, a dispatcher or someone with no role sees none — not zeros", () => {
    expect(visibleLaborCosts(actor(["technician", "dispatcher"]), labour)).toEqual([]);
    expect(visibleLaborCosts(actor([]), labour)).toEqual([]);
  });
});

describe("dispatch readiness — from maintenance data alone", () => {
  it("nothing against them and no job → available", () => {
    expect(readinessOf({ liveJobs: 0, certificateExpired: false })).toEqual({ level: "available", reasons: [] });
  });
  it("live jobs or a running session → busy", () => {
    expect(readinessOf({ liveJobs: 2, certificateExpired: false }).level).toBe("busy");
    expect(readinessOf({ liveJobs: 0, certificateExpired: false, sessionRunning: true }).level).toBe("busy");
  });
  it("an expired certificate → unavailable, whatever else is true", () => {
    for (const liveJobs of [0, 3]) {
      expect(readinessOf({ liveJobs, certificateExpired: true, sessionRunning: liveJobs > 0 })).toEqual({
        level: "unavailable",
        reasons: ["certificate_expired"],
      });
    }
  });
  it("certificates that cannot be read → unknown: never counted as available, never blocked on a guess", () => {
    expect(readinessOf({ liveJobs: 0, certificateExpired: false, certificatesUnreadable: true })).toEqual({
      level: "unknown",
      reasons: ["certificate_unreadable"],
    });
  });
  it("certificates expire by date", () => {
    expect(certificateExpired([{ name: "Gas", expires_on: "2026-11-21" }], "2026-11-22")).toBe(true);
    expect(certificateExpired([{ name: "Gas", expires_on: "2026-11-22" }], "2026-11-22")).toBe(false);
    expect(certificateExpired([{ name: "Gas", expires_on: null }], "2026-11-22")).toBe(false);
  });
  it("a list of entries with real dates is readable; anything else is not", () => {
    expect(certificatesReadable(null)).toBe(true);
    expect(certificatesReadable([])).toBe(true);
    expect(certificatesReadable([{ name: "Gas", expires_on: "2027-01-31" }, { name: "First aid" }])).toBe(true);
    expect(certificatesReadable("gas until next year")).toBe(false);
    expect(certificatesReadable([{ name: "Gas", expires_on: "next year" }])).toBe(false);
    expect(certificatesReadable(["gas"])).toBe(false);
  });
  it("orders: level, then same trade, then lighter load", () => {
    const c = (name: string, readiness: Candidate["readiness"], trade: boolean, jobs: number) =>
      ({ name, readiness, trade_match: trade, live_jobs: jobs }) as Candidate;
    const sorted = sortCandidates([
      c("D", "unavailable", true, 0),
      c("C", "busy", true, 1),
      c("B", "available", false, 0),
      c("A", "available", true, 0),
    ]);
    expect(sorted.map((x) => x.name)).toEqual(["A", "B", "C", "D"]);
  });
});
