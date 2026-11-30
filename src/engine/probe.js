// Reads resolution and duration of a direct media file. Parses the MP4 "moov" box from a couple
// of small range requests; falls back to loading metadata in a <video> element for other formats.

import { HeaderScope, fetchBytes, probeSize } from './net.js';
import { hostnameOf } from '../lib/util.js';
import { scanBoxes, parseMoov } from '../lib/mp4info.js';

const cache = new Map();
const HEAD = 256 * 1024;

async function probeMp4(url, scope) {
  const head = await fetchBytes(url, { range: { start: 0, end: HEAD - 1 }, scope, retries: 1 });
  const boxes = scanBoxes(head);
  if (!boxes.length || !['ftyp', 'moov', 'free', 'mdat', 'wide', 'skip'].includes(boxes[0].type)) return null;
  let moov = boxes.find((b) => b.type === 'moov');
  if (moov && moov.offset + moov.size <= head.length) return parseMoov(head.subarray(moov.offset, moov.offset + moov.size));
  if (!moov) {
    // moov after mdat: walk box headers to find it.
    const { size: total } = await probeSize(url, { scope });
    let off = 0;
    for (const b of boxes) off = b.offset + (b.size || 0);
    for (let i = 0; i < 8 && total && off + 8 <= total; i++) {
      const hdr = await fetchBytes(url, { range: { start: off, end: off + 15 }, scope, retries: 1 });
      const [b] = scanBoxes(hdr, off);
      if (!b?.size) return null;
      if (b.type === 'moov') { moov = b; break; }
      off += b.size;
    }
  }
  if (!moov || moov.size > 64 << 20) return null;
  const bytes = await fetchBytes(url, { range: { start: moov.offset, end: moov.offset + moov.size - 1 }, scope, retries: 1 });
  return parseMoov(bytes);
}

function probeElement(url) {
  return new Promise((resolve) => {
    if (typeof document === 'undefined') { resolve(null); return; }
    const v = document.createElement('video');
    v.muted = true;
    v.preload = 'metadata';
    const done = (r) => {
      clearTimeout(t);
      v.removeAttribute('src');
      try { v.load(); } catch { /* ignore */ }
      resolve(r);
    };
    const t = setTimeout(() => done(null), 10000);
    v.onloadedmetadata = () => done({
      width: v.videoWidth || null,
      height: v.videoHeight || null,
      duration: Number.isFinite(v.duration) ? v.duration : null,
      audioOnly: !v.videoWidth,
    });
    v.onerror = () => done(null);
    v.src = url;
  });
}

export async function probeMedia(url, headers = [], originHost = '') {
  if (cache.has(url)) return cache.get(url);
  const p = (async () => {
    const scope = new HeaderScope(headers, originHost || hostnameOf(url));
    try {
      try {
        const m = await probeMp4(url, scope);
        if (m && (m.hasVideo || m.hasAudio)) {
          return { width: m.width, height: m.height, duration: m.duration, audioOnly: !m.hasVideo };
        }
      } catch { /* not MP4 or no range support */ }
      await scope.ensure(url);
      return await probeElement(url);
    } finally {
      setTimeout(() => scope.release(), 3000);
    }
  })();
  cache.set(url, p);
  if (cache.size > 300) cache.delete(cache.keys().next().value);
  return p;
}
