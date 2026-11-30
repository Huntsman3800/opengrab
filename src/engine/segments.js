// HLS segment helpers: AES-128 decryption and segment validation.

import { hexToBytes } from '../lib/util.js';

const keyCache = new Map();

export async function importAesKey(raw) {
  return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt', 'encrypt']);
}

/** IV from the playlist, or the media sequence number as a 128-bit big-endian integer. */
export function ivFor(key, seq) {
  if (key.iv) {
    const b = hexToBytes(key.iv);
    if (b.length === 16) return b;
    const out = new Uint8Array(16);
    out.set(b.slice(-16), 16 - Math.min(16, b.length));
    return out;
  }
  const iv = new Uint8Array(16);
  let n = BigInt(seq);
  for (let i = 15; i >= 0 && n > 0n; i--) { iv[i] = Number(n & 0xffn); n >>= 8n; }
  return iv;
}

/** AES-128-CBC decrypt with PKCS#7 padding; tolerates segments without padding. */
export async function decryptAes128(data, cryptoKey, iv) {
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, data));
  } catch (e) {
    if (data.byteLength % 16 !== 0 || data.byteLength === 0) throw e;
    // Unpadded: append a synthetic ciphertext block that decrypts to a full padding block.
    const last = data.subarray(data.byteLength - 16);
    const pad = new Uint8Array(16).fill(16);
    const enc = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv: last }, cryptoKey, pad));
    const extended = new Uint8Array(data.byteLength + 16);
    extended.set(data, 0);
    extended.set(enc.subarray(0, 16), data.byteLength);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, cryptoKey, extended));
  }
}

export async function getKey(uri, fetcher) {
  if (keyCache.has(uri)) return keyCache.get(uri);
  const p = (async () => {
    let raw;
    if (uri.startsWith('data:')) {
      const b64 = uri.split(',')[1] || '';
      raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    } else {
      raw = await fetcher(uri);
    }
    if (raw.byteLength !== 16) {
      // Some servers return the key hex-encoded.
      const txt = new TextDecoder().decode(raw).trim();
      if (/^(0x)?[0-9a-f]{32}$/i.test(txt)) raw = hexToBytes(txt);
      else throw new Error(`Invalid AES key length (${raw.byteLength} bytes)`);
    }
    return { raw, key: await importAesKey(raw) };
  })();
  keyCache.set(uri, p);
  p.catch(() => keyCache.delete(uri));
  if (keyCache.size > 200) keyCache.delete(keyCache.keys().next().value);
  return p;
}

const MP4_BOXES = new Set(['styp', 'moof', 'sidx', 'ftyp', 'emsg', 'prft', 'free', 'mdat', 'moov', 'skip', 'uuid', 'ssix']);

/** Offset of the first run of three MPEG-TS packets (sync byte every 188 bytes), or -1. */
function tsSyncOffset(bytes, limit = 1 << 20) {
  if (bytes[0] === 0x47 && (bytes.byteLength < 189 || bytes[188] === 0x47)) return 0;
  const end = Math.min(bytes.byteLength - 377, limit);
  for (let o = 1; o < end; o++) {
    if (bytes[o] === 0x47 && bytes[o + 188] === 0x47 && bytes[o + 376] === 0x47) return o;
  }
  return -1;
}

/** Length of a leading ID3v2 tag (packed audio segments start with one), or 0. */
function id3Length(bytes) {
  if (bytes.byteLength < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0;
  const size = ((bytes[6] & 0x7f) << 21) | ((bytes[7] & 0x7f) << 14) | ((bytes[8] & 0x7f) << 7) | (bytes[9] & 0x7f);
  return 10 + size + (bytes[5] & 0x10 ? 10 : 0);
}

const isAdts = (b, o = 0) => b[o] === 0xff && (b[o + 1] & 0xf6) === 0xf0;
const isMpegAudio = (b, o = 0) => b[o] === 0xff && (b[o + 1] & 0xe0) === 0xe0 && (b[o + 1] & 0x06) !== 0;
const isAc3 = (b, o = 0) => b[o] === 0x0b && b[o + 1] === 0x77;
const isEbml = (b, o = 0) => b[o] === 0x1a && b[o + 1] === 0x45 && b[o + 2] === 0xdf && b[o + 3] === 0xa3;
const isWebmCluster = (b, o = 0) => b[o] === 0x1f && b[o + 1] === 0x43 && b[o + 2] === 0xb6 && b[o + 3] === 0x75;

/**
 * What a response body looks like when it isn't media: servers that refuse a request often
 * answer 200 with an HTML or JSON error page. Returns 'html' | 'xml' | 'json' | 'text' | null.
 */
export function textKind(bytes) {
  if (!bytes?.byteLength) return null;
  const n = Math.min(bytes.byteLength, 512);
  let i = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3; // UTF-8 BOM
  while (i < n && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  let printable = 0;
  for (let k = i; k < n; k++) if ((bytes[k] >= 0x20 && bytes[k] < 0x7f) || bytes[k] === 0x0a || bytes[k] === 0x0d || bytes[k] === 0x09) printable++;
  if (n - i <= 0 || printable / (n - i) < 0.95) return null;
  const head = String.fromCharCode(...bytes.subarray(i, Math.min(n, i + 64))).toLowerCase();
  if (head.startsWith('<!doctype html') || head.startsWith('<html') || /^<(head|body|title|script|meta|div|h1|p)\b/.test(head)) return 'html';
  if (head.startsWith('<')) return 'xml';
  if (head.startsWith('{') || head.startsWith('[')) return 'json';
  if (head.startsWith('#extm3u')) return 'playlist';
  return 'text';
}

/** Short human description of bytes that aren't usable media (for error messages and the log). */
export function describeBytes(bytes) {
  if (!bytes?.byteLength) return 'an empty response';
  const kind = textKind(bytes);
  if (kind === 'html') return 'a web page instead of video';
  if (kind === 'json') return 'an error message (JSON) instead of video';
  if (kind === 'xml') return 'an XML document instead of video';
  if (kind === 'playlist') return 'a playlist instead of video';
  if (kind === 'text') return 'text instead of video';
  if (bytes.byteLength < 8) return `only ${bytes.byteLength} bytes`;
  return 'data that isn\'t a video segment';
}

/** First bytes as hex, for the diagnostic log. */
export function hexHead(bytes, n = 12) {
  return Array.from((bytes || new Uint8Array()).subarray(0, n), (b) => b.toString(16).padStart(2, '0')).join(' ');
}

/**
 * Validates a segment and strips junk some hosts prepend (e.g. fake PNG headers).
 * Returns the cleaned bytes, or null if the segment is unusable.
 */
export function validateSegment(bytes, container) {
  if (!bytes || bytes.byteLength < 8) return null;
  if (container === 'ts') {
    const o = tsSyncOffset(bytes);
    return o < 0 ? null : o ? bytes.subarray(o) : bytes;
  }
  if (container === 'fmp4') {
    const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
    if (MP4_BOXES.has(type)) return bytes;
    // Search for a moof/styp box start.
    const limit = Math.min(bytes.byteLength - 8, 1 << 20);
    for (let o = 1; o < limit; o++) {
      if ((bytes[o + 4] === 0x6d && bytes[o + 5] === 0x6f && bytes[o + 6] === 0x6f && bytes[o + 7] === 0x66) ||
          (bytes[o + 4] === 0x73 && bytes[o + 5] === 0x74 && bytes[o + 6] === 0x79 && bytes[o + 7] === 0x70)) {
        return bytes.subarray(o);
      }
    }
    return null;
  }
  if (container === 'aac' || container === 'mp3' || container === 'ac3') {
    // Packed audio: frames, optionally after an ID3 tag (timestamps).
    const o = id3Length(bytes);
    if (o && o >= bytes.byteLength) return null;
    if (isAdts(bytes, o) || isMpegAudio(bytes, o) || isAc3(bytes, o)) return bytes;
    return o ? bytes : null;
  }
  if (container === 'webm') {
    return isEbml(bytes) || isWebmCluster(bytes) ? bytes : null;
  }
  // Unknown format: anything that isn't an error page is kept.
  return textKind(bytes) ? null : bytes;
}

// ---- Segment failures ------------------------------------------------------------------------

// Extra waits for a segment whose failure looks temporary (network down, server overloaded), on
// top of the quick retries inside fetchBytes: about a minute in total before it counts as failed.
export const TRANSIENT_WAITS = [3000, 10000, 20000, 30000];

/**
 * How many of those waits a failure deserves. Refusals (401/403…) get two as well: some servers
 * (YouTube's HLS among them) throttle bursts by briefly refusing requests that succeed a moment
 * later. Broken data and missing files don't improve with time.
 */
export function maxWaits(info) {
  if (info.transient) return TRANSIENT_WAITS.length;
  if (info.refreshable && info.code !== 'data' && !/^http(404|410)$/.test(info.code)) return 2;
  return 0;
}

/** A download that can't continue because its segments don't work; the message says why. */
export class SegmentError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'SegmentError';
    Object.assign(this, details);
  }
}

/** Thrown for a segment that downloaded but isn't usable media. */
export function segmentDataError(bytes, { response, decrypted } = {}) {
  const text = decrypted && !textKind(bytes) && bytes?.byteLength >= 8
    ? "the decrypted data isn't video (wrong key?)"
    : `the server sent ${describeBytes(bytes)}`;
  const e = new Error(text);
  e.name = 'SegmentDataError';
  e.detail = { bytes: bytes?.byteLength ?? 0, head: hexHead(bytes), contentType: response?.type || null, httpStatus: response?.status || null };
  return e;
}

/**
 * Classifies a segment failure: a short text for people, whether waiting may help (transient)
 * and whether fresh links from the playlist may help (refreshable).
 */
export function failureInfo(e) {
  const status = e?.status || 0;
  const msg = String(e?.message || e || 'unknown error');
  let info;
  if (e?.name === 'SegmentDataError') info = { code: 'data', text: msg, refreshable: true };
  else if (status) {
    const what = status === 401 || status === 403 ? 'access denied'
      : status === 404 || status === 410 ? 'not found'
      : status === 429 ? 'too many requests'
      : status >= 500 ? 'server error' : '';
    info = {
      code: `http${status}`,
      text: `HTTP ${status}${what ? ` — ${what}` : ''}`,
      transient: status === 429 || status >= 500 || status === 408,
      refreshable: [401, 403, 404, 410].includes(status),
    };
  } else if (/stalled/i.test(msg)) info = { code: 'stalled', text: 'no data arrived for 30 seconds', transient: true };
  else if (/incomplete|empty range/i.test(msg)) info = { code: 'cut', text: 'the connection dropped in the middle of a segment', transient: true };
  else if (/networkerror|failed to fetch|load failed|network error|err_/i.test(msg)) info = { code: 'network', text: 'network error (connection failed)', transient: true };
  else if (e?.name === 'OperationError' || /decrypt/i.test(msg)) info = { code: 'decrypt', text: 'decryption failed' };
  else info = { code: 'other', text: msg.slice(0, 160) };
  if (e?.keyError) {
    info = { ...info, code: `key-${info.code}`, text: `the decryption key couldn't be downloaded (${info.text})`, key: true };
  }
  return { status, transient: false, refreshable: false, ...info };
}

/** One sentence on what the person can do about a failure, or ''. */
export function failureHint(info) {
  if (info.code === 'data' && /decrypted/.test(info.text)) return " The site may protect its video in a way OpenGrab can't handle.";
  if (info.refreshable) return ' The links may have expired, or the site needs the page open: reload the page and try again.';
  if (info.transient) return ' Check your connection and try again.';
  return '';
}

/** Counts failed segments for one stream and decides when to give up. */
export class FailureTracker {
  constructor({ label, total = 0, log, live = false }) {
    this.label = label;
    this.total = total;
    this.log = log;
    this.live = live;
    this.count = 0;
    this.consecutive = 0;
    this.reasons = new Map(); // text -> count
  }

  success() { this.consecutive = 0; }

  failure(index, info, detail = {}) {
    this.count++;
    this.consecutive++;
    this.reasons.set(info.text, (this.reasons.get(info.text) || 0) + 1);
    if (this.count <= 5) {
      this.log?.warn(`${this.label}: segment ${index + 1}${this.total ? ` of ${this.total}` : ''} skipped — ${info.text}`, { status: info.status || undefined, ...detail });
    }
  }

  /** The most common failure reason. */
  get main() {
    return [...this.reasons].sort((a, b) => b[1] - a[1])[0]?.[0] || 'unknown error';
  }

  summary() {
    return [...this.reasons].sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ×${n}`).join(', ');
  }

  /** How many segments may be skipped before the download is pointless (VOD: 5%, at least 5). */
  get limit() {
    return this.total && !this.live ? Math.max(5, Math.floor(this.total * 0.05)) : Infinity;
  }

  /** Throws a SegmentError once the stream is clearly broken. `info` is the latest failure. */
  check(info, progressPct) {
    const maxRow = this.live ? 30 : 10;
    const where = progressPct != null ? ` at ${Math.floor(progressPct)}%` : '';
    if (this.consecutive >= maxRow) {
      throw new SegmentError(`Download stopped${where}: ${this.consecutive} segments in a row failed (${info.text}).${failureHint(info)}`, { status: info.status, code: info.code });
    }
    if (this.count > this.limit) {
      throw new SegmentError(`Too many broken segments (${this.count} of ${this.total}, mostly: ${this.main}).${failureHint(info)}`, { status: info.status, code: info.code });
    }
  }
}

/**
 * Detects the container from a segment's first bytes. The playlist's file extensions and tags
 * are only a guess (".ts" files that are fMP4, TS streams with an EXT-X-MAP, images that are
 * really TS…), so the first segment decides. Returns null for unrecognized data.
 */
export function sniffContainer(bytes) {
  if (!bytes || bytes.byteLength < 8) return null;
  if (bytes[0] === 0x47 && (bytes.byteLength < 189 || bytes[188] === 0x47)) return 'ts';
  const type = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  if (MP4_BOXES.has(type)) return 'fmp4';
  if (isEbml(bytes) || isWebmCluster(bytes)) return 'webm';
  const id3 = id3Length(bytes);
  if (id3) {
    // Packed audio (ID3 timestamp tag, then frames) — or an ID3-prefixed TS segment.
    if (id3 < bytes.byteLength && tsSyncOffset(bytes.subarray(id3), 1 << 16) === 0) return 'ts';
    if (isAc3(bytes, id3)) return 'ac3';
    if (isMpegAudio(bytes, id3) && !isAdts(bytes, id3)) return 'mp3';
    return 'aac';
  }
  if (isAdts(bytes)) return 'aac';
  if (isAc3(bytes)) return 'ac3';
  if (isMpegAudio(bytes)) return 'mp3';
  if (tsSyncOffset(bytes, 1 << 16) > 0) return 'ts'; // junk (e.g. a fake image header) before TS
  return null;
}
