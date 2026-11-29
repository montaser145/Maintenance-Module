import type { SupabaseClient } from "@supabase/supabase-js";

import { clientIp as callerIp } from "@/lib/auth/client-ip";
import { createAdminClient } from "@/lib/supabase/admin";

import { loadCompanyModules } from "./actor";
import { maintenanceError } from "./errors";
import {
  type AttachmentTag,
  audioTracksOf,
  type DetectedFile,
  detectFileType,
  isAudioOnly,
  isStagingPathFor,
  MAX_MOOV_BYTES,
  MAX_PUBLIC_ATTACHMENT_BYTES,
  type MediaTracks,
  mp4Handlers,
  readMp4Box,
  stagingPath,
  TRACK_PROBE_BYTES,
} from "./files";
import { createHmac, randomBytes } from "node:crypto";

// =====================================================
// Public QR gateway — reporting a fault without an account
// =====================================================
// The visitor holds only a QR token (32 random bytes, printed on a sticker)
// or a tracking token (32 random bytes, shown after reporting). Neither
// identifies a company: the server reads the company, the location and the
// asset FROM the token, and ignores any id the browser sends. RLS grants the
// anonymous visitor nothing, so this file reads with the service role — every
// read is keyed by the token or by the company the token resolved to.
//
// Abuse controls, all server-side:
//   • an early, cheap limit per caller BEFORE the token is looked up
//     (publicGate), then rate limits per hashed IP and per QR code once it
//     is known (cmms_rate_limit_hit);
//   • a honeypot field;
//   • Cloudflare Turnstile when BOTH its keys are set (turnstileState);
//   • files: 3 at most, 5 MB each by the storage service's own record of the
//     object, type decided by their first bytes (photo / voice only — and a
//     voice note must really contain an audio track and no video), stored in
//     the private bucket under the company's folder, attachable once.
// A suspended or deleted company, or one whose maintenance add-on is off,
// answers "gone" on every public page alike — reporting and tracking
// (assertPublicTenant).
// The IP itself is never stored: only an HMAC of it.
// Housekeeping (cleanupStaleUploads) runs from a scheduled job with the same
// client: it deletes uploads never attached within a day.

export const ATTACHMENTS_BUCKET = "cmms-attachments";
type Admin = SupabaseClient;

export function publicAdmin(): Admin {
  return createAdminClient() as unknown as Admin;
}

// ── tokens ────────────────────────────────────────────────────────────────
const TOKEN = /^[A-Za-z0-9_-]{32,64}$/;
export function isTokenShape(token: string): boolean {
  return TOKEN.test(token);
}

export interface QrTarget {
  qrId: string;
  companyId: string;
  companyName: string;
  locationId: string;
  locationName: string;
  locationPath: string[];
  assetId: string | null;
  assetName: string | null;
  siteId: string;
  similarWindowHours: number;
}

/**
 * The public pages exist only for a company that is live: active, not
 * deleted, with the maintenance add-on on. Anything else answers "gone" (410)
 * — the SAME answer on the report page and on the tracking page, so a
 * suspended tenant does not stop taking reports while still showing the
 * status of old ones (or the reverse). A failed read throws (5xx, retriable):
 * it is never taken for "suspended" or for "live". Returns the company name.
 */
export async function assertPublicTenant(admin: Admin, companyId: string): Promise<string> {
  const [companyRes, modules] = await Promise.all([
    admin.from("companies").select("name, status, deleted_at").eq("id", companyId).maybeSingle(),
    loadCompanyModules(admin, companyId),
  ]);
  if (companyRes.error) throw companyRes.error;
  const company = companyRes.data as { name: string | null; status: string | null; deleted_at: string | null } | null;
  if (!company || company.deleted_at || company.status !== "active") throw maintenanceError("GONE");
  if (!modules.maintenance) throw maintenanceError("GONE");
  return company.name ?? "";
}

/** The QR code behind a token. 404 unknown, 410 deactivated / company not live / module off / reporting off. */
export async function resolveQr(admin: Admin, token: string): Promise<QrTarget> {
  if (!isTokenShape(token)) throw maintenanceError("NOT_FOUND");
  const { data: qr, error } = await admin
    .from("cmms_qr_codes")
    .select("id, company_id, location_id, asset_id, site_id, is_active")
    .eq("qr_token", token)
    .maybeSingle();
  if (error) throw error;
  if (!qr) throw maintenanceError("NOT_FOUND");
  if (!qr.is_active) throw maintenanceError("GONE");
  const companyId = qr.company_id as string;
  const companyName = await assertPublicTenant(admin, companyId);

  const [settingsRes, assetRes] = await Promise.all([
    admin
      .from("cmms_settings")
      .select("public_reporting_enabled, similar_window_hours")
      .eq("company_id", companyId)
      .maybeSingle(),
    qr.asset_id
      ? admin
          .from("cmms_assets")
          .select("id, name, location_id, operational_status")
          .eq("company_id", companyId)
          .eq("id", qr.asset_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ]);
  if (settingsRes.error) throw settingsRes.error;
  if (assetRes.error) throw assetRes.error;
  if (settingsRes.data && settingsRes.data.public_reporting_enabled === false) throw maintenanceError("GONE");
  const asset = assetRes.data as { id: string; name: string; location_id: string; operational_status: string } | null;
  if (qr.asset_id && (!asset || asset.operational_status === "retired")) throw maintenanceError("GONE");

  const locationId = (asset?.location_id ?? qr.location_id) as string;
  const path = await locationPath(admin, companyId, locationId);
  return {
    qrId: qr.id as string,
    companyId,
    companyName,
    locationId,
    locationName: path[path.length - 1] ?? "",
    locationPath: path,
    assetId: asset?.id ?? null,
    assetName: asset?.name ?? null,
    siteId: qr.site_id as string,
    similarWindowHours: Number(settingsRes.data?.similar_window_hours ?? 24),
  };
}

/** Names from the building down to the location (at most four levels). */
export async function locationPath(admin: Admin, companyId: string, locationId: string): Promise<string[]> {
  const names: string[] = [];
  let id: string | null = locationId;
  for (let i = 0; i < 4 && id; i += 1) {
    const res: { data: { name: string; parent_id: string | null } | null; error: unknown } = await admin
      .from("cmms_locations")
      .select("name, parent_id")
      .eq("company_id", companyId)
      .eq("id", id)
      .maybeSingle();
    if (res.error) throw res.error;
    if (!res.data) break;
    names.unshift(res.data.name);
    id = res.data.parent_id;
  }
  return names;
}

export async function publicTrades(admin: Admin, companyId: string): Promise<{ id: string; name: string }[]> {
  const { data, error } = await admin
    .from("cmms_trades")
    .select("id, name")
    .eq("company_id", companyId)
    .eq("is_active", true)
    .order("name");
  if (error) throw error;
  // Field by field: only what the public page shows.
  return ((data ?? []) as { id: string; name: string }[]).map((t) => ({ id: t.id, name: t.name }));
}

// ── abuse controls ────────────────────────────────────────────────────────
//
// WHO IS CALLING. Every limit below is per caller, so the caller's address
// must be one the caller cannot choose: lib/auth/client-ip, the same rule
// sign-in is throttled by. An address that cannot be told shares one
// "unknown" bucket — it is never given a limit of its own.
export function clientIp(request: Request): string {
  return callerIp(request.headers) ?? "unknown";
}

/** HMAC of the IP — the IP itself is never stored or logged. */
export function ipFingerprint(ip: string): string {
  // A dedicated secret when set; else the service key as key material only.
  // Never sent anywhere.
  const secret = process.env.CMMS_IP_HASH_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || "cmms";
  return createHmac("sha256", secret).update(ip).digest("hex").slice(0, 32);
}

export interface RateLimit {
  bucket: string;
  windowSeconds: number;
  max: number;
}

/** Limits for the public endpoints. */
export const PUBLIC_LIMITS = {
  // Before the token is looked up: every public call of one caller, whatever
  // it asks for and whatever token it carries (so guessing tokens is bounded).
  gate: (ip: string): RateLimit[] => [{ bucket: `gate:ip:${ip}`, windowSeconds: 60, max: 120 }],
  view: (ip: string): RateLimit[] => [{ bucket: `view:ip:${ip}`, windowSeconds: 60, max: 60 }],
  similar: (ip: string, qrId: string): RateLimit[] => [
    { bucket: `similar:ip:${ip}`, windowSeconds: 60, max: 20 },
    { bucket: `similar:qr:${qrId}`, windowSeconds: 60, max: 60 },
  ],
  upload: (ip: string, qrId: string): RateLimit[] => [
    { bucket: `upload:ip:${ip}`, windowSeconds: 600, max: 10 },
    { bucket: `upload:qr:${qrId}`, windowSeconds: 3600, max: 60 },
  ],
  report: (ip: string, qrId: string): RateLimit[] => [
    { bucket: `report:ip:${ip}`, windowSeconds: 600, max: 5 },
    { bucket: `report:ip-day:${ip}`, windowSeconds: 86400, max: 20 },
    { bucket: `report:qr:${qrId}`, windowSeconds: 3600, max: 30 },
  ],
  track: (ip: string): RateLimit[] => [{ bucket: `track:ip:${ip}`, windowSeconds: 60, max: 30 }],
};

/** Count one hit on every bucket; 429 when any is over its limit. */
export async function enforceRateLimits(admin: Admin, limits: RateLimit[]): Promise<void> {
  for (const l of limits) {
    const { data, error } = await admin.rpc("cmms_rate_limit_hit", {
      p_bucket: l.bucket,
      p_window_seconds: l.windowSeconds,
      p_max: l.max,
    });
    if (error) throw error;
    if (data === false) throw maintenanceError("RATE_LIMITED");
  }
}

// ── the early gate ────────────────────────────────────────────────────────
// Resolving a token costs several reads. Before any of them, two cheap checks
// per caller: a counter in this process's memory (no database at all — it
// stops a flood from one address outright), then one counter in the database
// (shared by every instance and every public endpoint). Only then is the
// token looked up, and the per-QR limits applied by the route.
const EARLY_WINDOW_MS = 10_000;
const EARLY_MAX = 40;
const EARLY_MAX_CALLERS = 5_000;
const earlyHits = new Map<string, { windowStart: number; count: number }>();

/** In-memory, per process: true while the caller is within EARLY_MAX calls per window. */
export function earlyAllow(caller: string, now = Date.now()): boolean {
  const seen = earlyHits.get(caller);
  if (!seen || now - seen.windowStart >= EARLY_WINDOW_MS) {
    // Bounded memory: when full, forget the callers whose window has passed
    // (and, if every one is current, the oldest) before adding another.
    if (earlyHits.size >= EARLY_MAX_CALLERS) {
      for (const [key, value] of earlyHits) if (now - value.windowStart >= EARLY_WINDOW_MS) earlyHits.delete(key);
      if (earlyHits.size >= EARLY_MAX_CALLERS) earlyHits.delete(earlyHits.keys().next().value as string);
    }
    earlyHits.set(caller, { windowStart: now, count: 1 });
    return true;
  }
  seen.count += 1;
  return seen.count <= EARLY_MAX;
}

/** For tests. */
export function resetEarlyLimiter(): void {
  earlyHits.clear();
}

/**
 * The first thing every public route does, before the token is looked up:
 * the caller's fingerprint, checked against the early limits. 429 when over.
 */
export async function publicGate(admin: Admin, request: Request): Promise<{ ip: string; fingerprint: string }> {
  const ip = clientIp(request);
  const fingerprint = ipFingerprint(ip);
  if (!earlyAllow(fingerprint)) throw maintenanceError("RATE_LIMITED");
  await enforceRateLimits(admin, PUBLIC_LIMITS.gate(fingerprint));
  return { ip, fingerprint };
}

// ── Cloudflare Turnstile ──────────────────────────────────────────────────
// The check needs a PAIR of keys: the public site key (the page draws the
// challenge with it) and the secret (the server verifies the answer with it).
//   both set   → on: the page shows the challenge and the server verifies it;
//   neither    → off;
//   only one   → MISCONFIGURED, and the check is OFF. With the secret alone
//                the server would demand an answer to a challenge the page
//                cannot draw — every report would be refused, for everyone.
//                So the server never requires verification without the site
//                key; the operator is told instead (the maintenance settings
//                screen reads turnstileState, and the server log says it).
export type TurnstileState = "on" | "off" | "misconfigured";

export function turnstileState(): { state: TurnstileState; missing: "site_key" | "secret" | null } {
  const secret = Boolean(process.env.TURNSTILE_SECRET_KEY?.trim());
  const siteKey = Boolean(process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim());
  if (secret && siteKey) return { state: "on", missing: null };
  if (!secret && !siteKey) return { state: "off", missing: null };
  return { state: "misconfigured", missing: secret ? "site_key" : "secret" };
}

let turnstileWarned = false;

/** Cloudflare Turnstile — enforced only when both keys are set. */
export async function verifyTurnstile(token: string | null | undefined, ip: string): Promise<void> {
  const config = turnstileState();
  if (config.state === "misconfigured" && !turnstileWarned) {
    turnstileWarned = true;
    console.error(
      `[maintenance] Turnstile is misconfigured: ${
        config.missing === "site_key" ? "NEXT_PUBLIC_TURNSTILE_SITE_KEY" : "TURNSTILE_SECRET_KEY"
      } is not set. The human check is OFF for public reports until both keys are set.`,
    );
  }
  if (config.state !== "on") return;
  const secret = process.env.TURNSTILE_SECRET_KEY as string;
  if (!token) throw maintenanceError("VALIDATION", "Please complete the human check");
  const body = new URLSearchParams({ secret, response: token });
  if (ip !== "unknown") body.set("remoteip", ip);
  const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body });
  const json = (await res.json().catch(() => ({}))) as { success?: boolean };
  if (!json.success) throw maintenanceError("VALIDATION", "The human check failed; please try again");
}

/** The site key the public page draws the challenge with — only when the check is really on. */
export function turnstileSiteKey(): string | null {
  return turnstileState().state === "on" ? (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim() ?? null) : null;
}

// ── similar requests ──────────────────────────────────────────────────────
/** Open requests at the same place (and fault type / asset) in the window. Count only — nothing else leaves. */
export async function findSimilar(
  admin: Admin,
  target: QrTarget,
  tradeId: string | null,
): Promise<{ count: number; latestId: string | null }> {
  const since = new Date(Date.now() - target.similarWindowHours * 3600_000).toISOString();
  let q = admin
    .from("cmms_requests")
    .select("id, created_at")
    .eq("company_id", target.companyId)
    .eq("location_id", target.locationId)
    .in("status", ["new", "under_review", "in_progress"])
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(20);
  if (target.assetId) q = q.eq("asset_id", target.assetId);
  if (tradeId) q = q.eq("trade_id", tradeId);
  const { data, error } = await q;
  if (error) throw error;
  return { count: data?.length ?? 0, latestId: (data?.[0]?.id as string | undefined) ?? null };
}

// ── files ─────────────────────────────────────────────────────────────────
export function newStagingName(): string {
  return randomBytes(18).toString("base64url");
}

export async function createUploadUrl(
  admin: Admin,
  companyId: string,
  scope: "public" | "staff",
): Promise<{ path: string; token: string; signed_url: string }> {
  const path = stagingPath(companyId, scope, newStagingName());
  const { error: stageError } = await admin
    .from("cmms_staged_uploads")
    .insert({ company_id: companyId, storage_path: path });
  if (stageError) throw stageError;
  const { data, error } = await admin.storage.from(ATTACHMENTS_BUCKET).createSignedUploadUrl(path);
  if (error || !data) throw error ?? new Error("Could not create an upload URL");
  return { path, token: data.token, signed_url: data.signedUrl };
}

/** At most `limit` bytes of a response body; the rest is never read (the stream is cancelled). */
async function readAtMost(res: Response, limit: number): Promise<Uint8Array> {
  const reader = res.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const out = new Uint8Array(Math.min(total, limit));
  let at = 0;
  for (const chunk of chunks) {
    if (at >= out.length) break;
    const part = chunk.subarray(0, out.length - at);
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/**
 * `length` bytes of the object from `start`, never more. Null when the
 * storage service did not honour the range for a start other than 0 — the
 * part asked for cannot be reached without reading the whole file, and that
 * is not done.
 */
async function readRange(url: string, start: number, length: number): Promise<Uint8Array | null> {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${start + length - 1}` } });
  if (res.status !== 206 && !(res.ok && start === 0)) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  return readAtMost(res, length);
}

/** An MP4's tracks: walk its top-level boxes to `moov` with bounded reads. Null when it cannot be found. */
async function mp4Tracks(url: string, start: Uint8Array, size: number): Promise<MediaTracks | null> {
  let offset = 0;
  for (let hop = 0; hop < 24 && offset + 8 <= size; hop += 1) {
    const header = offset + 16 <= start.length ? start.subarray(offset, offset + 16) : await readRange(url, offset, 16);
    if (!header) return null;
    const box = readMp4Box(header, offset);
    if (!box) return null;
    const length = box.size ?? size - offset;
    if (box.type === "moov") {
      const wanted = Math.min(length, MAX_MOOV_BYTES);
      const moov =
        offset + wanted <= start.length
          ? start.subarray(offset, offset + wanted)
          : await readRange(url, offset, wanted);
      return moov ? mp4Handlers(moov) : null;
    }
    if (box.size === null) return null;
    offset += length;
  }
  return null;
}

/**
 * Decide what a stored upload really is, and delete it when it is not
 * allowed. Throws BAD_FILE.
 *   • Size: from the storage service's own record of the object (info) — the
 *     authoritative total. Unknown size → refused. It is never taken from a
 *     header of the partial read (a 32-byte slice once passed for the whole).
 *   • Type: from the first bytes. At most TRACK_PROBE_BYTES are buffered,
 *     whatever the service sends back.
 *   • Voice: the container's track list must show an audio track and no
 *     video — a video file is not a voice note because it starts like one.
 */
export async function inspectUpload(
  admin: Admin,
  path: string,
  opts: { maxBytes: number; allowDocuments: boolean },
): Promise<DetectedFile & { size: number }> {
  const bucket = admin.storage.from(ATTACHMENTS_BUCKET);
  const reject = async (): Promise<never> => {
    await discardRejectedUpload(admin, path);
    throw maintenanceError("BAD_FILE", "Only photos (JPEG, PNG, WebP) and voice notes within the size limit");
  };

  const info = await bucket.info(path);
  if (info.error || !info.data) throw maintenanceError("BAD_FILE", "The file was not uploaded");
  const meta = info.data as { size?: unknown; metadata?: { size?: unknown } | null };
  const size = Number(meta.size ?? meta.metadata?.size);
  if (!Number.isFinite(size) || size <= 0 || size > opts.maxBytes) return reject();

  const { data: signed, error } = await bucket.createSignedUrl(path, 60);
  if (error || !signed) throw maintenanceError("BAD_FILE", "The file was not uploaded");
  const start = await readRange(signed.signedUrl, 0, Math.min(size, TRACK_PROBE_BYTES));
  if (!start) throw maintenanceError("BAD_FILE", "The file was not uploaded");

  const detected = detectFileType(start.subarray(0, 32));
  if (!detected || (detected.kind === "document" && !opts.allowDocuments)) return reject();
  if (detected.kind === "voice") {
    const tracks =
      detected.ext === "m4a" ? await mp4Tracks(signed.signedUrl, start, size) : audioTracksOf(detected.ext, start);
    if (!tracks || !isAudioOnly(tracks)) return reject();
  }
  return { ...detected, size };
}

/**
 * Remove a refused upload. Claimed in the database first (so a late
 * inspection can never delete a file that has since been attached), then
 * removed from storage. When the removal fails the claim STAYS — the row is
 * "deleting" with its claim time — and the scheduled cleanup takes it up
 * again (cmms_claim_cleanup re-leases a "deleting" row after ten minutes):
 * the failure is tracked and retried, not lost, and the visitor still gets
 * "bad file" rather than a server error.
 */
async function discardRejectedUpload(admin: Admin, path: string): Promise<void> {
  const claimed = await admin
    .from("cmms_staged_uploads")
    .update({ state: "deleting", claimed_at: new Date().toISOString() })
    .eq("company_id", path.split("/")[0])
    .eq("storage_path", path)
    .eq("state", "pending")
    .select("storage_path");
  if (claimed.error) throw claimed.error;
  if (!claimed.data?.length) return;
  const removal = await admin.storage.from(ATTACHMENTS_BUCKET).remove([path]);
  if (removal.error) {
    console.error("[maintenance] refused upload not removed yet; left for the cleanup job", { path });
    return;
  }
  // Gone from storage: nothing left to retry.
  const done = await admin
    .from("cmms_staged_uploads")
    .delete()
    .eq("company_id", path.split("/")[0])
    .eq("storage_path", path)
    .eq("state", "deleting");
  if (done.error) console.error("[maintenance] refused upload removed; its claim row stays for the cleanup job");
}

export interface PublicAttachmentInput {
  path: string;
  tag?: AttachmentTag;
}

/**
 * Check every upload BEFORE the report is saved (so a bad file never leaves a
 * half-made report behind): this company's public staging names only, real
 * type from the first bytes (photo / voice), 5 MB at most, no duplicates.
 */
export async function inspectPublicUploads(
  admin: Admin,
  companyId: string,
  uploads: readonly PublicAttachmentInput[],
): Promise<(PublicAttachmentInput & DetectedFile & { size: number })[]> {
  if (new Set(uploads.map((u) => u.path)).size !== uploads.length)
    throw maintenanceError("BAD_FILE", "Same file twice");
  const out: (PublicAttachmentInput & DetectedFile & { size: number })[] = [];
  for (const u of uploads) {
    if (!isStagingPathFor(u.path, companyId, "public")) throw maintenanceError("BAD_FILE", "Unknown upload");
    const file = await inspectUpload(admin, u.path, { maxBytes: MAX_PUBLIC_ATTACHMENT_BYTES, allowDocuments: false });
    out.push({ ...u, ...file });
  }
  return out;
}

/**
 * Claim in the database before touching storage. An interrupted deletion is
 * leased again — and so is one that FAILED: a batch storage could not remove
 * keeps its claim ("deleting" + claim time) and is picked up by a later run
 * (cmms_claim_cleanup re-leases after ten minutes), which is also how a
 * refused upload whose removal failed is retried (discardRejectedUpload).
 * One failed batch does not stop the rest of the run; it is counted.
 */
export async function cleanupStaleUploads(admin: Admin) {
  const companies = new Set<string>();
  let removed = 0;
  let failed = 0;
  // Bounded: each pass claims other rows (a claimed row is not claimed again
  // for ten minutes), so the loop ends; the cap is a second guarantee.
  for (let pass = 0; pass < 200; pass += 1) {
    const { data, error } = await admin.rpc("cmms_claim_cleanup");
    if (error) throw error;
    const batch = (data ?? []) as { storage_path: string; company_id: string }[];
    if (!batch.length) break;
    // cmms_claim_cleanup scans across company folders and skips attached objects.
    // Chunk storage and PostgREST independently of the database page size.
    for (let offset = 0; offset < batch.length; offset += 100) {
      const chunk = batch.slice(offset, offset + 100);
      const paths = chunk.map((row) => row.storage_path);
      const result = await admin.storage.from(ATTACHMENTS_BUCKET).remove(paths);
      if (result.error) {
        failed += paths.length;
        continue;
      }
      for (const row of chunk) companies.add(row.company_id);
      const done = await admin.from("cmms_staged_uploads").delete().eq("state", "deleting").in("storage_path", paths);
      if (done.error) throw done.error;
      removed += paths.length;
    }
  }
  const { error: hkError } = await admin.rpc("cmms_housekeeping");
  if (hkError) throw hkError;
  return { companies: companies.size, scanned: removed + failed, removed, failed };
}
