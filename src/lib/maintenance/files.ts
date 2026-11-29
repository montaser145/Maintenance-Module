// =====================================================
// Maintenance attachments: what a file really is
// =====================================================
// The type a browser declares is not trusted: the first bytes of the stored
// object decide. Photos and voice notes everywhere; PDFs (invoices, reports)
// only from signed-in staff. Size is capped by the bucket (10 MB) and here,
// from the storage service's own record of the object — never from a
// response header of the partial read.
//
// A "voice note" must really be audio: a WebM, Ogg or MP4 file is a container
// that can just as well carry video, so its first bytes say nothing about
// what is inside. The track list is read (audioTracksOf, mp4Handlers) and a
// file is accepted as voice only when it has an audio track and no video.

export type AttachmentKind = "photo" | "voice" | "document";

export interface DetectedFile {
  mime: string;
  kind: AttachmentKind;
  ext: string;
}

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
/** Public uploads are smaller: a phone photo after compression, or a short voice note. */
export const MAX_PUBLIC_ATTACHMENT_BYTES = 5 * 1024 * 1024;

const startsWith = (b: Uint8Array, sig: readonly number[], offset = 0) =>
  b.length >= offset + sig.length && sig.every((v, i) => b[offset + i] === v);
const ascii = (b: Uint8Array, from: number, to: number) => String.fromCharCode(...b.slice(from, to));

/** Identify a file from its first bytes (16 are enough). Null when it is not an allowed type. */
export function detectFileType(head: Uint8Array): DetectedFile | null {
  if (startsWith(head, [0xff, 0xd8, 0xff])) return { mime: "image/jpeg", kind: "photo", ext: "jpg" };
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return { mime: "image/png", kind: "photo", ext: "png" };
  if (ascii(head, 0, 4) === "RIFF" && ascii(head, 8, 12) === "WEBP")
    return { mime: "image/webp", kind: "photo", ext: "webp" };
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) return { mime: "audio/webm", kind: "voice", ext: "webm" };
  if (ascii(head, 0, 4) === "OggS") return { mime: "audio/ogg", kind: "voice", ext: "ogg" };
  // MP4 / M4A family: "ftyp" at offset 4. Only audio brands are accepted.
  if (ascii(head, 4, 8) === "ftyp") {
    const brand = ascii(head, 8, 12);
    if (["M4A ", "M4B ", "mp42", "isom", "iso5", "dash"].includes(brand))
      return { mime: "audio/mp4", kind: "voice", ext: "m4a" };
    return null;
  }
  if (ascii(head, 0, 3) === "ID3" || (head[0] === 0xff && head.length > 1 && (head[1] & 0xe0) === 0xe0)) {
    // MPEG audio (ID3 tag or a frame sync). AAC ADTS shares the sync bits.
    if (head[0] === 0xff && (head[1] & 0xf6) === 0xf0) return { mime: "audio/aac", kind: "voice", ext: "aac" };
    return { mime: "audio/mpeg", kind: "voice", ext: "mp3" };
  }
  if (ascii(head, 0, 5) === "%PDF-") return { mime: "application/pdf", kind: "document", ext: "pdf" };
  return null;
}

// ── Is a "voice" file really audio? ────────────────────────────────────────

export interface MediaTracks {
  audio: boolean;
  video: boolean;
}

/** Accepted as a voice note: something to hear, nothing to watch. */
export const isAudioOnly = (t: MediaTracks) => t.audio && !t.video;

/** How much of a file's start is read to find its tracks (and the most that is ever buffered at once). */
export const TRACK_PROBE_BYTES = 64 * 1024;
/** The most of an MP4's `moov` box that is read to find its track handlers. */
export const MAX_MOOV_BYTES = 512 * 1024;

const indexOfAscii = (b: Uint8Array, text: string, from = 0): number => {
  outer: for (let i = from; i <= b.length - text.length; i++) {
    for (let j = 0; j < text.length; j++) if (b[i + j] !== text.charCodeAt(j)) continue outer;
    return i;
  }
  return -1;
};

/**
 * WebM / Matroska: every track declares a CodecID (element 0x86) — "A_OPUS",
 * "A_VORBIS", "V_VP8", "V_VP9"… The track list comes before the media data,
 * so the start of the file is enough.
 */
export function webmTracks(bytes: Uint8Array): MediaTracks {
  const tracks: MediaTracks = { audio: false, video: false };
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] !== 0x86) continue;
    // A one-byte EBML length (0x80 | n) and then that many ASCII characters.
    const length = bytes[i + 1] ^ 0x80;
    if (bytes[i + 1] < 0x82 || length > 40 || i + 2 + length > bytes.length) continue;
    const id = ascii(bytes, i + 2, i + 2 + length);
    if (!/^[AVS]_[A-Z0-9_/.+-]{2,38}$/.test(id)) continue;
    if (id.startsWith("A_")) tracks.audio = true;
    if (id.startsWith("V_")) tracks.video = true;
  }
  return tracks;
}

/**
 * Ogg: each stream starts with its own first page ("beginning of stream"),
 * whose first packet names the codec — Opus, Vorbis, Speex or FLAC (audio);
 * Theora, VP8, Dirac or OGM video. All of them come first in the file.
 */
export function oggTracks(bytes: Uint8Array): MediaTracks {
  const tracks: MediaTracks = { audio: false, video: false };
  const AUDIO = ["OpusHead", "\u0001vorbis", "Speex   ", "\u007fFLAC"];
  const VIDEO = ["\u0080theora", "\u0001video", "OVP80", "BBCD\u0000"];
  const starts = (at: number, magic: string) => {
    for (let j = 0; j < magic.length; j++) if (bytes[at + j] !== magic.charCodeAt(j)) return false;
    return true;
  };
  for (let at = indexOfAscii(bytes, "OggS"); at >= 0; at = indexOfAscii(bytes, "OggS", at + 4)) {
    if (at + 27 > bytes.length) break;
    const beginsStream = (bytes[at + 5] & 0x02) !== 0;
    if (!beginsStream) continue;
    const payload = at + 27 + bytes[at + 26];
    if (payload + 9 > bytes.length) break;
    if (AUDIO.some((m) => starts(payload, m))) tracks.audio = true;
    if (VIDEO.some((m) => starts(payload, m))) tracks.video = true;
  }
  return tracks;
}

/**
 * MP4 / M4A: each track's `hdlr` box names what it carries — "soun" (sound)
 * or "vide" (video). `moov` is the box that holds the tracks.
 */
export function mp4Handlers(moov: Uint8Array): MediaTracks {
  const tracks: MediaTracks = { audio: false, video: false };
  for (let at = indexOfAscii(moov, "hdlr"); at >= 0; at = indexOfAscii(moov, "hdlr", at + 4)) {
    // [size][hdlr][version+flags 4][pre_defined 4][handler_type 4]
    const type = ascii(moov, at + 12, at + 16);
    if (type === "soun") tracks.audio = true;
    if (type === "vide") tracks.video = true;
  }
  return tracks;
}

export interface Mp4Box {
  type: string;
  /** Where the box starts in the file. */
  offset: number;
  /** Its whole length, header included; null when it runs to the end of the file. */
  size: number | null;
}

/** The top-level box whose 16-byte header is given (it starts at `offset` in the file). Null when malformed. */
export function readMp4Box(header: Uint8Array, offset: number): Mp4Box | null {
  if (header.length < 8) return null;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const type = ascii(header, 4, 8);
  if (!/^[\x20-\x7e]{4}$/.test(type)) return null;
  let size: number | null = view.getUint32(0);
  if (size === 0) size = null;
  else if (size === 1) {
    if (header.length < 16) return null;
    const large = view.getBigUint64(8);
    if (large > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(large);
    if (size < 16) return null;
  } else if (size < 8) return null;
  return { type, offset, size };
}

/**
 * The tracks of a container's start, for the kinds that list them there.
 * MP4 is not handled here: its `moov` may sit anywhere in the file (see
 * the caller, which walks the boxes with bounded reads).
 */
export function audioTracksOf(ext: string, start: Uint8Array): MediaTracks | null {
  if (ext === "webm") return webmTracks(start);
  if (ext === "ogg") return oggTracks(start);
  // MPEG audio / AAC frames are not a container: they can only be sound.
  if (ext === "mp3" || ext === "aac") return { audio: true, video: false };
  return null;
}

export const ATTACHMENT_TAGS = ["before", "after", "part", "invoice", "report", "other"] as const;
export type AttachmentTag = (typeof ATTACHMENT_TAGS)[number];

/** Where an upload goes before it is attached: the company's folder, a fresh random name. */
export function stagingPath(companyId: string, scope: "public" | "staff", nonce: string): string {
  return `${companyId}/${scope}/${nonce}`;
}

/** A staging path the caller is allowed to attach (their company, the expected area, a plain name). */
export function isStagingPathFor(path: string, companyId: string, scope: "public" | "staff"): boolean {
  return new RegExp(`^${companyId}/${scope}/[A-Za-z0-9_-]{16,64}$`).test(path);
}
