// Small, dependency-free helpers shared by every part of the extension.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Waits `ms`, or rejects with an AbortError as soon as `signal` aborts. */
export function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DOMException('Aborted', 'AbortError'));
    const onAbort = () => { clearTimeout(t); reject(new DOMException('Aborted', 'AbortError')); };
    const t = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function uid(prefix = '') {
  const a = new Uint8Array(8);
  crypto.getRandomValues(a);
  return prefix + Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Stable short hash (FNV-1a, 32-bit) — used for de-duplication keys. */
export function hash(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

export function formatBytes(n) {
  if (n == null || !isFinite(n) || n < 0) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

export function formatSpeed(bps) {
  if (!bps || !isFinite(bps)) return '';
  return `${formatBytes(bps)}/s`;
}

export function formatDuration(sec) {
  if (sec == null || !isFinite(sec) || sec <= 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (x) => String(x).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** Parses "PT1H2M3.5S" (ISO-8601 duration, as used in DASH and JSON-LD) into seconds. */
export function parseIsoDuration(str) {
  if (!str) return null;
  const m = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(String(str).trim());
  if (!m) return null;
  const [, y, mo, w, d, h, mi, s] = m.map((x) => (x ? parseFloat(x) : 0));
  return (((y * 365 + mo * 30 + w * 7 + d) * 24 + h) * 60 + mi) * 60 + s;
}

export function hostnameOf(url) {
  try { return new URL(url).hostname; } catch { return ''; }
}

/** "www.youtube.com" -> "youtube.com" (cheap; good enough for display and rule matching). */
export function siteName(hostname) {
  return String(hostname || '').replace(/^(www|m|mobile)\./, '');
}

/** True if `hostname` equals `domain` or is a subdomain of it. */
export function domainMatches(hostname, domain) {
  hostname = String(hostname || '').toLowerCase();
  domain = String(domain || '').toLowerCase().replace(/^\*\./, '');
  return hostname === domain || hostname.endsWith('.' + domain);
}

export function extOf(url) {
  try {
    const p = new URL(url).pathname;
    const m = /\.([a-z0-9]{1,5})$/i.exec(p);
    return m ? m[1].toLowerCase() : '';
  } catch {
    return '';
  }
}

export function resolveUrl(uri, base) {
  try { return new URL(uri, base).href; } catch { return uri; }
}

export function isHttpUrl(u) {
  return typeof u === 'string' && /^https?:\/\//i.test(u);
}

/** Removes query parameters. `params === true` removes all; an array removes only those names. */
export function stripQuery(url, params = true) {
  try {
    const u = new URL(url);
    if (params === true) { u.search = ''; } else {
      for (const p of params) u.searchParams.delete(p);
    }
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

export function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

export function debounce(fn, ms) {
  let t = null;
  const d = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  };
  d.flush = (...args) => { clearTimeout(t); fn(...args); };
  return d;
}

/** Throttle: runs at most once per `ms`, always delivering the latest call. */
export function throttle(fn, ms) {
  let last = 0; let timer = null; let pending = null;
  return (...args) => {
    pending = args;
    const now = Date.now();
    const run = () => { last = Date.now(); timer = null; fn(...pending); };
    if (now - last >= ms) run();
    else if (!timer) timer = setTimeout(run, ms - (now - last));
  };
}

export function concatBytes(chunks) {
  let len = 0;
  for (const c of chunks) len += c.byteLength;
  const out = new Uint8Array(len);
  let o = 0;
  for (const c of chunks) { out.set(c instanceof Uint8Array ? c : new Uint8Array(c), o); o += c.byteLength; }
  return out;
}

export function hexToBytes(hex) {
  hex = hex.replace(/^0x/i, '');
  if (hex.length % 2) hex = '0' + hex;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

export class AbortError extends Error {
  constructor(msg = 'Aborted') { super(msg); this.name = 'AbortError'; }
}

export function isAbort(e) {
  return e?.name === 'AbortError';
}
