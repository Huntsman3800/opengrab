// Diagnostic log. Every context (background hub, download engine, pages) calls log(); entries
// are collected by the hub, kept in storage.session (memory only — never written to disk), and
// shown on the Diagnostics page. Sensitive values (cookies, auth headers, signatures, tokens,
// your IP inside stream links) are masked before anything is stored.

import { call } from './rpc.js';
import { throttle } from './util.js';

const SENSITIVE_KEY = /cookie|authorization|sapisid|password|secret|token|visitordata|pot$|^sig$|signature/i;
const SENSITIVE_PARAMS = new Set(['sig', 'signature', 'lsig', 'pot', 'ip', 'ipbits', 'n', 'sparams', 'lsparams', 'token', 'key', 'auth', 'access_token', 'policy', 'hdnts', 'hdntl', 'exp', 'expires', 'key-pair-id', 'x-amz-signature', 'x-amz-credential', 'x-amz-security-token']);

const isSensitiveName = (p) => SENSITIVE_PARAMS.has(p.toLowerCase()) || /token|sig|auth|key/i.test(p);
// IP addresses anywhere in a link (some CDNs put them in the path, e.g. YouTube's ".../ip/1.2.3.4/...").
const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const IPV6 = /\b(?:[0-9a-f]{1,4}(?::|%3a)){3,7}[0-9a-f]{1,4}\b/gi;

export function redactUrl(u) {
  if (typeof u !== 'string' || !/^https?:\/\//i.test(u)) return u;
  try {
    const url = new URL(u);
    for (const p of [...url.searchParams.keys()]) {
      if (isSensitiveName(p)) url.searchParams.set(p, '…');
    }
    // Path-style parameters: /name/value/name/value/…
    const parts = url.pathname.split('/');
    for (let i = 1; i < parts.length - 1; i++) {
      if (parts[i] && isSensitiveName(decodeURIComponent(parts[i]))) { parts[i + 1] = '…'; i++; }
    }
    url.pathname = parts.join('/');
    const s = url.href.replace(IPV6, '…').replace(IPV4, (ip) => (ip === '127.0.0.1' ? ip : '…'));
    return s.length > 400 ? `${s.slice(0, 400)}…` : s;
  } catch {
    return u.slice(0, 400).replace(IPV6, '…').replace(IPV4, '…');
  }
}

/** Deep copy with secrets masked and big values trimmed. */
export function redact(v, depth = 0) {
  if (v == null || typeof v === 'number' || typeof v === 'boolean') return v;
  if (typeof v === 'string') return /^https?:\/\//i.test(v) ? redactUrl(v) : (v.length > 600 ? `${v.slice(0, 600)}… (${v.length} chars)` : v);
  if (v instanceof Error) return { error: v.message, name: v.name, status: v.status, stack: String(v.stack || '').split('\n').slice(0, 6).join('\n') };
  if (depth > 5) return '…';
  if (Array.isArray(v)) {
    const out = v.slice(0, 40).map((x) => redact(x, depth + 1));
    if (v.length > 40) out.push(`… ${v.length - 40} more`);
    return out;
  }
  if (typeof v === 'object') {
    const out = {};
    for (const [k, val] of Object.entries(v).slice(0, 60)) {
      // Header lists: [['Cookie', '...'], ...]
      if (Array.isArray(val) && val.every((h) => Array.isArray(h) && h.length === 2 && typeof h[0] === 'string')) {
        out[k] = val.map(([n, hv]) => [n, SENSITIVE_KEY.test(n) ? '•••' : redact(hv, depth + 1)]);
        continue;
      }
      out[k] = SENSITIVE_KEY.test(k) ? '•••' : redact(val, depth + 1);
    }
    return out;
  }
  return String(v);
}

let sink = null; // set by the hub: (entries) => void
let collector = false; // true in the hub's context: buffer locally until the sink is ready
const pending = [];

/** Called synchronously by the hub so early entries wait for its sink instead of being sent away. */
export function becomeCollector() { collector = true; }

/** The hub registers itself as the collector; other contexts forward their entries to it. */
export function setLogSink(fn) {
  sink = fn;
  if (pending.length) fn(pending.splice(0));
}

const forward = throttle(() => {
  const batch = pending.splice(0);
  if (batch.length) call('hub', 'logAppend', batch).catch(() => {});
}, 400);

/**
 * @param {'error'|'warn'|'info'|'debug'} level
 * @param {string} source short area name, e.g. "youtube", "detect", "job"
 */
export function log(level, source, msg, data) {
  const e = { t: Date.now(), level, source, msg: String(msg).slice(0, 500) };
  if (data !== undefined) {
    try { e.data = redact(data); } catch { e.data = '(unserializable)'; }
  }
  if (level === 'error') console.error(`[OpenGrab:${source}] ${e.msg}`, e.data ?? '');
  else if (level === 'warn') console.warn(`[OpenGrab:${source}] ${e.msg}`, e.data ?? '');
  if (sink) sink([e]);
  else {
    pending.push(e);
    if (pending.length > 500) pending.shift();
    if (!collector) forward();
  }
}

export const logger = (source) => ({
  error: (m, d) => log('error', source, m, d),
  warn: (m, d) => log('warn', source, m, d),
  info: (m, d) => log('info', source, m, d),
  debug: (m, d) => log('debug', source, m, d),
});
