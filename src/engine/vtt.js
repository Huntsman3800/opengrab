// Subtitle utilities: merge segmented WebVTT (HLS), convert YouTube srv3/TTML/SRT to WebVTT.

function parseTs(ts) {
  const m = /(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})/.exec(ts);
  if (!m) return 0;
  return (+(m[1] || 0)) * 3600 + +m[2] * 60 + +m[3] + +m[4].padEnd(3, '0') / 1000;
}

export function fmtTs(sec) {
  sec = Math.max(0, sec);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = Math.floor(sec % 60);
  const ms = Math.round((sec - Math.floor(sec)) * 1000) % 1000;
  const p = (x, n = 2) => String(x).padStart(n, '0');
  return `${p(h)}:${p(m)}:${p(s)}.${p(ms, 3)}`;
}

/**
 * Merges WebVTT segments. Honors X-TIMESTAMP-MAP (MPEGTS offset) so cues line up with video
 * that starts at the stream's first PTS, and drops duplicate cues repeated across segments.
 */
export function mergeVtt(parts) {
  const cues = [];
  const seen = new Set();
  let baseMpegts = null;
  for (const raw of parts) {
    const text = raw.replace(/\r\n?/g, '\n');
    let offset = 0;
    const map = /X-TIMESTAMP-MAP=([^\n]+)/.exec(text);
    if (map) {
      const mpegts = +(/MPEGTS:(\d+)/.exec(map[1])?.[1] || 0);
      const local = parseTs(/LOCAL:([\d:.]+)/.exec(map[1])?.[1] || '00:00:00.000');
      if (baseMpegts == null) baseMpegts = mpegts;
      offset = (mpegts - baseMpegts) / 90000 - local;
    }
    const blocks = text.split(/\n{2,}/);
    for (const b of blocks) {
      const lines = b.split('\n');
      const idx = lines.findIndex((l) => l.includes('-->'));
      if (idx < 0) continue;
      const m = /([\d:.,]+)\s+-->\s+([\d:.,]+)(.*)$/.exec(lines[idx]);
      if (!m) continue;
      const start = parseTs(m[1]) + offset;
      const end = parseTs(m[2]) + offset;
      const body = lines.slice(idx + 1).join('\n').trim();
      if (!body) continue;
      const key = `${start.toFixed(2)}|${body}`;
      if (seen.has(key)) continue;
      seen.add(key);
      cues.push({ start, end, settings: m[3] || '', body });
    }
  }
  cues.sort((a, b) => a.start - b.start);
  return 'WEBVTT\n\n' + cues.map((c) => `${fmtTs(c.start)} --> ${fmtTs(c.end)}${c.settings}\n${c.body}`).join('\n\n') + '\n';
}

function decodeXmlText(s) {
  return s.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n));
}

/** Converts any supported subtitle text (WebVTT, SRT, YouTube srv1/srv3, TTML) to WebVTT. */
export function toVtt(text) {
  const t = text.replace(/^﻿/, '');
  if (/^\s*WEBVTT/.test(t)) return t;
  if (/<timedtext/i.test(t) && /<p\s+t="/.test(t)) {
    // YouTube srv3: <p t="ms" d="ms">text</p>
    const cues = [];
    for (const m of t.matchAll(/<p\s+t="(\d+)"(?:\s+d="(\d+)")?[^>]*>([\s\S]*?)<\/p>/g)) {
      const body = decodeXmlText(m[3]).trim();
      if (!body) continue;
      const s = +m[1] / 1000;
      cues.push(`${fmtTs(s)} --> ${fmtTs(s + (+m[2] || 2000) / 1000)}\n${body}`);
    }
    return 'WEBVTT\n\n' + cues.join('\n\n') + '\n';
  }
  if (/<transcript/i.test(t)) {
    // YouTube srv1: <text start="s" dur="s">
    const cues = [];
    for (const m of t.matchAll(/<text\s+start="([\d.]+)"(?:\s+dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g)) {
      const body = decodeXmlText(m[3]).trim();
      if (!body) continue;
      cues.push(`${fmtTs(+m[1])} --> ${fmtTs(+m[1] + (+m[2] || 2))}\n${body}`);
    }
    return 'WEBVTT\n\n' + cues.join('\n\n') + '\n';
  }
  if (/<tt[\s>]/i.test(t)) {
    // TTML (basic): <p begin="..." end="...">
    const cues = [];
    const clock = (v) => {
      if (!v) return 0;
      if (/^[\d.]+s$/.test(v)) return parseFloat(v);
      if (/^[\d.]+ms$/.test(v)) return parseFloat(v) / 1000;
      const m = /^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(v);
      return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] : 0;
    };
    for (const m of t.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)) {
      const b = /begin="([^"]+)"/.exec(m[1])?.[1];
      const e = /end="([^"]+)"/.exec(m[1])?.[1];
      const body = decodeXmlText(m[2]).trim();
      if (!b || !body) continue;
      cues.push(`${fmtTs(clock(b))} --> ${fmtTs(clock(e) || clock(b) + 2)}\n${body}`);
    }
    return 'WEBVTT\n\n' + cues.join('\n\n') + '\n';
  }
  if (/\d+:\d{2}:\d{2},\d{3}\s+-->/.test(t)) {
    // SRT
    return 'WEBVTT\n\n' + t.replace(/\r\n?/g, '\n').replace(/(\d+:\d{2}:\d{2}),(\d{3})/g, '$1.$2').replace(/^\d+\n(?=\d+:\d{2})/gm, '').trim() + '\n';
  }
  throw new Error('Unsupported subtitle format');
}
