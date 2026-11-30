// Network helpers for the download engine: header replay scopes, retrying fetches with
// stall detection, byte accounting for speed display.

import { call } from '../lib/rpc.js';
import { sleep, uid, hostnameOf, concatBytes } from '../lib/util.js';

export class HttpError extends Error {
  constructor(status, url) {
    super(`HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.url = url;
  }
}

/**
 * Replays captured request headers (Referer, Origin, Cookie, …) for requests made by the
 * engine. Cookies are only ever sent to the host they were captured from.
 */
export class HeaderScope {
  constructor(headers = [], originHost = '', extra = {}) {
    this.id = uid('hs');
    this.headers = headers || [];
    this.originHost = originHost;
    this.hosts = new Set();
    this.perHost = extra.perHost || {}; // { domain: [[name, value], ...] }
    this.alwaysCredentials = extra.credentials ?? 'include';
  }

  headersFor(host) {
    let list = this.headers.filter(([n]) => {
      const k = n.toLowerCase();
      if (k === 'cookie' || k === 'authorization') return host === this.originHost;
      return true;
    });
    for (const [domain, hs] of Object.entries(this.perHost)) {
      if (host === domain || host.endsWith(`.${domain}`)) {
        const names = new Set(hs.map(([n]) => n.toLowerCase()));
        list = [...list.filter(([n]) => !names.has(n.toLowerCase())), ...hs];
      }
    }
    return list;
  }

  async ensure(url) {
    const host = hostnameOf(url);
    if (!host || this.hosts.has(host)) return;
    this.hosts.add(host);
    const hs = this.headersFor(host);
    if (hs.length) await call('hub', 'acquireHeaders', this.id, host, hs);
  }

  async release() {
    if (!this.hosts.size) return;
    this.hosts.clear();
    try { await call('hub', 'releaseHeaders', this.id); } catch { /* hub restarting */ }
  }
}

export class SpeedMeter {
  constructor() { this.samples = []; this.total = 0; }
  add(n) {
    this.total += n;
    const now = Date.now();
    this.samples.push([now, n]);
    while (this.samples.length && now - this.samples[0][0] > 4000) this.samples.shift();
  }
  get speed() {
    if (this.samples.length < 2) return 0;
    const span = (Date.now() - this.samples[0][0]) / 1000;
    const bytes = this.samples.reduce((a, s) => a + s[1], 0);
    return span > 0.25 ? bytes / span : 0;
  }
}

const STALL_MS = 30_000;

/**
 * Fetches a URL into memory with retries.
 *
 * With `range`, the result is exactly those bytes. A server that ignores Range (answers 200)
 * is handled by slicing locally — or, if `onIgnoredRange` is given, by handing it the whole
 * body and returning null so the caller can stop requesting further ranges. Truncated
 * responses (connection closed early) are detected and retried.
 * @returns {Promise<Uint8Array|null>}
 */
export async function fetchBytes(url, opts = {}) {
  const { range, scope, signal, retries = 4, onBytes, headers = {}, method = 'GET', body, credentials, cache = 'default', onIgnoredRange, onResponse } = opts;
  let attempt = 0;
  for (;;) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    let counted = 0;
    try {
      await scope?.ensure(url);
      const h = { ...headers };
      if (range) h.Range = `bytes=${range.start}-${range.end ?? ''}`;
      const ctrl = new AbortController();
      const onAbort = () => ctrl.abort();
      signal?.addEventListener('abort', onAbort);
      let stallTimer = setTimeout(() => ctrl.abort(new Error('stalled')), STALL_MS);
      try {
        const res = await fetch(url, { method, headers: h, body, credentials: credentials ?? scope?.alwaysCredentials ?? 'include', signal: ctrl.signal, cache, redirect: 'follow' });
        onResponse?.({ status: res.status, type: res.headers.get('content-type') || null });
        if (!res.ok) {
          try { await res.body?.cancel(); } catch { /* ignore */ }
          throw new HttpError(res.status, url);
        }
        // Server ignored Range: unless the caller wants the whole file, read only as far as the
        // requested range ends (never pull a multi-GB file to get its first 256 KB).
        const ignoredRange = !!range && res.status === 200;
        const limit = ignoredRange && !onIgnoredRange && range.end != null ? range.end + 1 : Infinity;
        const reader = res.body?.getReader();
        let bytes;
        let cut = false;
        if (!reader) {
          bytes = new Uint8Array(await res.arrayBuffer());
          counted = bytes.byteLength;
          onBytes?.(counted);
        } else {
          const chunks = [];
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
            counted += value.byteLength;
            onBytes?.(value.byteLength);
            if (counted >= limit) {
              cut = true;
              try { await reader.cancel(); } catch { /* ignore */ }
              break;
            }
            clearTimeout(stallTimer);
            stallTimer = setTimeout(() => ctrl.abort(new Error('stalled')), STALL_MS);
          }
          bytes = concatBytes(chunks);
        }
        // Truncated body: the connection closed before Content-Length bytes arrived.
        const cl = +res.headers.get('content-length');
        const encoded = (res.headers.get('content-encoding') || 'identity') !== 'identity';
        if (!cut && cl > 0 && !encoded && bytes.byteLength < cl) throw new Error(`Incomplete response (${bytes.byteLength} of ${cl} bytes)`);
        if (cut && bytes.byteLength < limit) throw new Error('Incomplete response');
        if (range && res.status === 200) {
          // Server ignored Range and sent the whole file.
          if (onIgnoredRange) { onIgnoredRange(bytes); return null; }
          return bytes.subarray(range.start, range.end != null ? range.end + 1 : undefined);
        }
        if (range && res.status === 206 && range.end != null) {
          const want = range.end - range.start + 1;
          if (bytes.byteLength < want) {
            const total = /\/(\d+)\s*$/.exec(res.headers.get('content-range') || '')?.[1];
            const reachedEnd = total && range.start + bytes.byteLength >= +total;
            if (!reachedEnd) {
              if (!bytes.byteLength) throw new Error('Empty range response');
              // Some servers cap the size of one range response: fetch the remainder.
              const rest = await fetchBytes(url, { ...opts, onIgnoredRange: undefined, range: { start: range.start + bytes.byteLength, end: range.end } });
              return concatBytes([bytes, rest]);
            }
          }
        }
        return bytes;
      } finally {
        clearTimeout(stallTimer);
        signal?.removeEventListener('abort', onAbort);
      }
    } catch (e) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      // Bytes from a failed attempt are downloaded again; take them back out of the meter.
      if (counted) onBytes?.(-counted);
      const status = e.status || 0;
      const fatal = status === 401 || status === 404 || status === 410 || status === 416 || (status === 403 && attempt >= 1);
      if (fatal || attempt >= retries) throw e;
      attempt++;
      await sleep(Math.min(8000, 400 * 2 ** attempt + Math.random() * 300));
    }
  }
}

/**
 * Runs `worker(i, signal)` for i = 0..count-1 with at most `parallel` in flight. The first
 * failure aborts the rest, so nothing keeps running (or writing) after the caller gave up.
 */
export async function runParallel(count, parallel, worker, outerSignal) {
  const ctrl = new AbortController();
  const onOuter = () => ctrl.abort();
  if (outerSignal?.aborted) ctrl.abort();
  outerSignal?.addEventListener('abort', onOuter);
  let next = 0;
  try {
    await Promise.all(new Array(Math.max(1, Math.min(parallel, count))).fill(0).map(async () => {
      try {
        while (next < count && !ctrl.signal.aborted) await worker(next++, ctrl.signal);
      } catch (e) {
        ctrl.abort();
        throw e;
      }
    }));
    if (outerSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
  } finally {
    outerSignal?.removeEventListener('abort', onOuter);
  }
}

export async function fetchText(url, opts = {}) {
  const bytes = await fetchBytes(url, opts);
  return new TextDecoder().decode(bytes);
}

/** Streams a large file into `sink` (TempFile) in chunks using Range requests. */
export async function fetchRanged(url, { size, chunkSize = 8 << 20, sink, scope, signal, onBytes, parallel = 1, stop }) {
  if (!size) {
    const bytes = await fetchBytes(url, { scope, signal, onBytes, retries: 3 });
    await sink.write(bytes);
    return;
  }
  const ranges = [];
  for (let s = 0; s < size; s += chunkSize) ranges.push({ start: s, end: Math.min(size, s + chunkSize) - 1 });
  // The first chunk goes alone: if the server ignores Range it delivers the whole file, and we
  // stop there instead of downloading the file once per chunk.
  let whole = null;
  const first = await fetchBytes(url, { range: ranges[0], scope, signal, onBytes, onIgnoredRange: (b) => { whole = b; } });
  if (whole) { await sink.write(whole); return; }
  await sink.write(first);
  // The rest in parallel, written in order.
  const results = new Map();
  let nextWrite = 1;
  let writeChain = Promise.resolve();
  const flush = () => {
    writeChain = writeChain.then(async () => {
      while (results.has(nextWrite)) {
        const b = results.get(nextWrite);
        results.delete(nextWrite);
        await sink.write(b);
        nextWrite++;
      }
    });
    return writeChain;
  };
  await runParallel(ranges.length - 1, parallel, async (k, sig) => {
    if (stop?.stopped) return; // "Stop": keep what was downloaded so far
    const i = k + 1;
    results.set(i, await fetchBytes(url, { range: ranges[i], scope, signal: sig, onBytes }));
    await flush();
  }, signal);
  await flush();
}

/** HEAD-like size probe using a 1-byte Range request. */
export async function probeSize(url, { scope, signal } = {}) {
  await scope?.ensure(url);
  try {
    const res = await fetch(url, { headers: { Range: 'bytes=0-0' }, credentials: scope?.alwaysCredentials ?? 'include', signal, cache: 'no-store' });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      return { size: null, ranges: false };
    }
    const cr = res.headers.get('content-range');
    try { await res.body?.cancel(); } catch { /* ignore */ }
    if (cr) { const m = /\/(\d+)/.exec(cr); if (m) return { size: +m[1], ranges: res.status === 206, type: res.headers.get('content-type') }; }
    const cl = +res.headers.get('content-length');
    return { size: res.status === 200 && cl > 1 ? cl : null, ranges: false, type: res.headers.get('content-type') };
  } catch {
    return { size: null, ranges: false };
  }
}
