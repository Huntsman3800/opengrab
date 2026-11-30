// MPEG-DASH manifest (MPD) parser and segment resolver.

import { parseXml } from './xml.js';
import { parseIsoDuration, resolveUrl } from './util.js';

const MAX_SEGMENTS = 200000;

function num(v, d = null) {
  if (v == null || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function parseFrameRate(v) {
  if (!v) return null;
  const [a, b] = String(v).split('/').map(Number);
  return b ? a / b : a || null;
}

function baseOf(node, parentBase) {
  const b = node.one('BaseURL');
  if (!b) return parentBase;
  return resolveUrl(b.textContent().trim(), parentBase);
}

function mergeTemplate(...nodes) {
  // Later nodes (more specific) override earlier ones.
  let attrs = {};
  let timeline = null;
  let found = false;
  for (const n of nodes) {
    const t = n?.one('SegmentTemplate');
    if (!t) continue;
    found = true;
    attrs = { ...attrs, ...t.attrs };
    const tl = t.one('SegmentTimeline');
    if (tl) timeline = tl;
  }
  return found ? { attrs, timeline } : null;
}

function mergeList(...nodes) {
  let list = null;
  for (const n of nodes) {
    const l = n?.one('SegmentList');
    if (l) list = l;
  }
  return list;
}

function mergeBase(...nodes) {
  let base = null;
  for (const n of nodes) {
    const b = n?.one('SegmentBase');
    if (b) base = b;
  }
  return base;
}

export function fillTemplate(tpl, vars) {
  return tpl.replace(/\$(RepresentationID|Number|Time|Bandwidth|SubNumber)?(%0?(\d+)?[dxX])?\$/g, (m, name, fmt, width) => {
    if (!name) return '$';
    let v = vars[name];
    if (v == null) return m;
    if (fmt && name !== 'RepresentationID') {
      const type = fmt[fmt.length - 1];
      let s = type === 'd' ? String(Math.trunc(v)) : Math.trunc(v).toString(16);
      if (type === 'X') s = s.toUpperCase();
      if (width) s = s.padStart(+width, '0');
      return s;
    }
    return String(v);
  });
}

function parseRange(r) {
  const m = /^(\d+)-(\d+)?$/.exec(String(r || '').trim());
  return m ? { start: +m[1], end: m[2] != null ? +m[2] : null } : null;
}

function resolveSegments({ rep, as, period, base, periodDuration, mpdType }) {
  const repId = rep.attr('id') || '';
  const bandwidth = num(rep.attr('bandwidth'), 0);
  const tpl = mergeTemplate(period, as, rep);
  if (tpl) {
    const a = tpl.attrs;
    const timescale = num(a.timescale, 1);
    const pto = num(a.presentationTimeOffset, 0);
    const startNumber = num(a.startNumber, 1);
    const init = a.initialization
      ? { url: resolveUrl(fillTemplate(a.initialization, { RepresentationID: repId, Bandwidth: bandwidth }), base), range: null }
      : null;
    const media = [];
    if (tpl.timeline) {
      let t = 0;
      let number = startNumber;
      const S = tpl.timeline.all('S');
      for (let i = 0; i < S.length; i++) {
        const s = S[i];
        if (s.attr('t') != null) t = num(s.attr('t'), t);
        const d = num(s.attr('d'), 0);
        let r = num(s.attr('r'), 0);
        if (r < 0) {
          const nextT = S[i + 1]?.attr('t');
          const end = nextT != null ? num(nextT) : (periodDuration != null ? pto + periodDuration * timescale : t + d);
          r = d > 0 ? Math.max(0, Math.ceil((end - t) / d) - 1) : 0;
        }
        for (let k = 0; k <= r && media.length < MAX_SEGMENTS; k++) {
          media.push({
            url: resolveUrl(fillTemplate(a.media, { RepresentationID: repId, Bandwidth: bandwidth, Number: number, Time: t }), base),
            duration: d / timescale,
            time: t,
            number,
          });
          t += d;
          number++;
        }
      }
    } else if (a.media) {
      const d = num(a.duration, 0);
      if (d > 0) {
        if (mpdType === 'dynamic' && periodDuration == null) {
          return { init, media: [], template: { ...a, timescale, startNumber, base, repId, bandwidth }, live: true };
        }
        if (periodDuration == null) {
          // Static manifest that doesn't say how long it is: the downloader fetches numbered
          // segments until the server reports the end (instead of guessing a single segment).
          return { init, media: [], unbounded: { template: a.media, base, repId, bandwidth, startNumber, duration: d, timescale, pto } };
        }
        const total = periodDuration != null ? periodDuration : 0;
        const count = Math.min(MAX_SEGMENTS, Math.max(1, Math.ceil((total * timescale - 0) / d - 1e-9)));
        for (let k = 0; k < count; k++) {
          media.push({
            url: resolveUrl(fillTemplate(a.media, { RepresentationID: repId, Bandwidth: bandwidth, Number: startNumber + k, Time: pto + k * d }), base),
            duration: d / timescale,
            number: startNumber + k,
          });
        }
      } else {
        // Single media template (rare).
        media.push({ url: resolveUrl(fillTemplate(a.media, { RepresentationID: repId, Bandwidth: bandwidth, Number: startNumber, Time: 0 }), base), duration: periodDuration });
      }
    }
    return { init, media };
  }

  const list = mergeList(period, as, rep);
  if (list) {
    const timescale = num(list.attr('timescale'), 1);
    const d = num(list.attr('duration'), 0);
    const initNode = list.one('Initialization');
    const init = initNode
      ? { url: initNode.attr('sourceURL') ? resolveUrl(initNode.attr('sourceURL'), base) : base, range: parseRange(initNode.attr('range')) }
      : null;
    const media = list.all('SegmentURL').map((s) => ({
      url: s.attr('media') ? resolveUrl(s.attr('media'), base) : base,
      range: parseRange(s.attr('mediaRange')),
      duration: d ? d / timescale : null,
    }));
    return { init, media };
  }

  // SegmentBase or bare BaseURL: one self-contained file.
  const sb = mergeBase(period, as, rep);
  const initNode = sb?.one('Initialization');
  return {
    init: null,
    media: [{ url: base, range: null, duration: periodDuration }],
    single: true,
    indexRange: parseRange(sb?.attr('indexRange')),
    initRange: parseRange(initNode?.attr('range')),
  };
}

function detectType(as, rep) {
  const ct = (as.attr('contentType') || '').toLowerCase();
  const mime = (rep.attr('mimeType') || as.attr('mimeType') || '').toLowerCase();
  const codecs = (rep.attr('codecs') || as.attr('codecs') || '').toLowerCase();
  if (ct === 'video' || mime.startsWith('video/')) return 'video';
  if (ct === 'audio' || mime.startsWith('audio/')) return 'audio';
  if (ct === 'text' || mime.startsWith('text/') || mime === 'application/ttml+xml' || /^(stpp|wvtt)/.test(codecs)) return 'text';
  if (ct === 'image' || mime.startsWith('image/')) return 'image';
  if (mime === 'application/mp4' && codecs) return /^(avc|hvc|hev|vp|av01)/.test(codecs) ? 'video' : (/^(mp4a|ec-3|ac-3|opus)/.test(codecs) ? 'audio' : 'text');
  return 'unknown';
}

export function parseMPD(text, mpdUrl) {
  const doc = parseXml(text);
  const mpd = doc.children.find((c) => c.local === 'MPD');
  if (!mpd) throw new Error('Not a DASH manifest');
  const type = (mpd.attr('type') || 'static').toLowerCase();
  const totalDuration = parseIsoDuration(mpd.attr('mediaPresentationDuration'));
  let base = baseOf(mpd, mpdUrl);
  const periodsNodes = mpd.all('Period');
  const drmSystems = new Set();
  const periods = [];

  let cursor = 0;
  periodsNodes.forEach((p, pi) => {
    const start = parseIsoDuration(p.attr('start')) ?? cursor;
    let dur = parseIsoDuration(p.attr('duration'));
    if (dur == null) {
      const nextStart = parseIsoDuration(periodsNodes[pi + 1]?.attr('start'));
      if (nextStart != null) dur = nextStart - start;
      else if (totalDuration != null) dur = totalDuration - start;
    }
    cursor = start + (dur || 0);
    const pBase = baseOf(p, base);
    const streams = [];
    for (const as of p.all('AdaptationSet')) {
      const asBase = baseOf(as, pBase);
      const asDrm = as.all('ContentProtection').map((c) => (c.attr('schemeIdUri') || '').toLowerCase());
      const roles = as.all('Role').map((r) => r.attr('value')).filter(Boolean);
      const label = as.one('Label')?.textContent().trim() || as.attr('label') || '';
      const lang = as.attr('lang') || '';
      for (const rep of as.all('Representation')) {
        const repBase = baseOf(rep, asBase);
        const repDrm = rep.all('ContentProtection').map((c) => (c.attr('schemeIdUri') || '').toLowerCase());
        const drm = [...asDrm, ...repDrm].filter(Boolean);
        drm.forEach((d) => drmSystems.add(d));
        const kind = detectType(as, rep);
        if (kind === 'image' || kind === 'unknown') continue;
        const chan = rep.one('AudioChannelConfiguration') || as.one('AudioChannelConfiguration');
        streams.push({
          kind,
          id: rep.attr('id') || '',
          bandwidth: num(rep.attr('bandwidth'), 0),
          width: num(rep.attr('width') ?? as.attr('width')),
          height: num(rep.attr('height') ?? as.attr('height')),
          frameRate: parseFrameRate(rep.attr('frameRate') || as.attr('frameRate')),
          codecs: rep.attr('codecs') || as.attr('codecs') || '',
          mimeType: rep.attr('mimeType') || as.attr('mimeType') || '',
          lang: rep.attr('lang') || lang,
          label: rep.one('Label')?.textContent().trim() || label,
          roles,
          channels: chan ? chan.attr('value') : null,
          sampleRate: num(rep.attr('audioSamplingRate') || as.attr('audioSamplingRate')),
          drm: drm.length > 0,
          segments: resolveSegments({ rep, as, period: p, base: repBase, periodDuration: dur, mpdType: type }),
        });
      }
    }
    periods.push({ id: p.attr('id') || String(pi), start, duration: dur, streams });
  });

  // Flatten periods: follow each stream of the first period through the following periods.
  const first = periods[0]?.streams || [];
  const merged = first.map((s) => {
    const out = { ...s, segments: { ...s.segments, media: [...s.segments.media] } };
    for (let i = 1; i < periods.length; i++) {
      const cand = periods[i].streams.filter((x) => x.kind === s.kind);
      const match = cand.find((x) => x.id === s.id) ||
        cand.sort((a, b) => Math.abs((a.height || 0) - (s.height || 0)) - Math.abs((b.height || 0) - (s.height || 0)) ||
          Math.abs(a.bandwidth - s.bandwidth) - Math.abs(b.bandwidth - s.bandwidth))[0];
      if (match) {
        if (match.segments.init && s.segments.init && match.segments.init.url !== s.segments.init.url) {
          (out.segments.extraInits ||= []).push({ index: out.segments.media.length, init: match.segments.init });
        }
        out.segments.media.push(...match.segments.media);
        if (match.drm) out.drm = true;
      }
    }
    return out;
  });

  const duration = totalDuration ?? periods.reduce((a, p) => a + (p.duration || 0), 0) ?? null;
  return {
    type,
    live: type === 'dynamic',
    duration: duration || null,
    drm: drmSystems.size > 0,
    drmSystems: [...drmSystems],
    periods,
    video: merged.filter((s) => s.kind === 'video'),
    audio: merged.filter((s) => s.kind === 'audio'),
    text: merged.filter((s) => s.kind === 'text'),
  };
}
