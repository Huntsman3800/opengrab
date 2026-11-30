// YouTube extraction through YouTube.js (LuanRT, MIT licence — vendor/youtubei/LICENSE).
//
// YouTube.js provides maintained client definitions and analyses YouTube's player script to
// extract the functions that decode stream signatures and the "n" throttling parameter. Those
// functions are YouTube's own code, so OpenGrab never runs them with extension privileges: it
// sends one batched script to a YouTube frame of the user's tab (see hub "ytEval"), where it
// runs in YouTube's own page.
//
// Runs in the engine context (offscreen document / Firefox background page), where modules can
// be loaded on demand — the 1.5 MB library is only loaded the first time it's needed.

import { call } from '../lib/rpc.js';
import { HeaderScope, fetchBytes, HttpError } from './net.js';
import { planProbes, probeUrl, applyProbes, topHeight } from '../lib/ytprobe.js';
import { logger } from '../lib/log.js';

const LOG = logger('youtube');

const SESSION_TTL = 3600e3;
const YT_HEADERS = { 'youtube.com': [['Origin', 'https://www.youtube.com'], ['Referer', 'https://www.youtube.com/'], ['Cookie', null]] };
const PROBE_HEADERS = { 'googlevideo.com': [['Origin', 'https://www.youtube.com'], ['Referer', 'https://www.youtube.com/']] };

// Client name in a stream URL (&c=) -> YouTube.js client whose version goes into &cver=.
const CVER_CLIENT = {
  WEB: 'WEB', MWEB: 'MWEB', WEB_REMIX: 'YTMUSIC', WEB_KIDS: 'WEB_KIDS', TVHTML5: 'TV', TVHTML5_SIMPLY: 'TV_SIMPLY',
  TVHTML5_SIMPLY_EMBEDDED_PLAYER: 'TV_EMBEDDED', WEB_EMBEDDED_PLAYER: 'WEB_EMBEDDED',
};

let libPromise = null;
let session = null;
let sessionAt = 0;

function loadLib() {
  libPromise ||= import('../vendor/youtubei/youtubei.js').then((m) => {
    try { m.Log.setLevel(m.Log.Level.ERROR); } catch { /* older API */ }
    // Decoding is batched by OpenGrab (decodeUrls) — the library's per-format evaluator is unused.
    m.Platform.shim.eval = async () => { throw new Error('OpenGrab decodes signatures itself'); };
    return m;
  });
  libPromise.catch(() => { libPromise = null; });
  return libPromise;
}

/** fetch for YouTube.js: no cookies, YouTube's own Origin/Referer. */
async function ytFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : input.url;
  const scope = new HeaderScope([], '', { perHost: YT_HEADERS });
  try {
    await scope.ensure(url);
    return await fetch(input, { ...init, credentials: 'omit', signal: init.signal || AbortSignal.timeout(30_000) });
  } finally {
    scope.release();
  }
}

async function getSession(force = false) {
  if (!force && session && Date.now() - sessionAt < SESSION_TTL) return session;
  const m = await loadLib();
  sessionAt = Date.now();
  session = m.Innertube.create({ retrieve_player: true, cache: new m.UniversalCache(false), fetch: ytFetch });
  session.catch(() => { session = null; });
  return session;
}

/**
 * YouTube.js's `process(n, sp, s)` helper (drives the extracted player function). The helper
 * ends with a single `return process(…)` call meant for one URL; that line is removed so the
 * function can be called once per format in a single batch.
 */
function processorFunction(m) {
  const text = m.Utils.getNsigProcessorFn('', '', '');
  const fn = text.replace(/\n\s*return process\([^\n]*\);?\s*$/, '\n');
  if (!/^\s*function process\(/.test(fn) || /return process\(/.test(fn)) {
    throw new Error('unexpected YouTube.js decoder helper — update OpenGrab');
  }
  return fn;
}

/**
 * Builds the URL of every format, decoding signatures and "n" in one evaluation.
 * @returns {Promise<Map<object, string>>} format -> final URL
 */
async function decodeUrls(m, yt, rawFormats, frame) {
  const jobs = [];
  for (const f of rawFormats) {
    const cipher = f.signature_cipher || f.cipher;
    const args = cipher ? new URLSearchParams(cipher) : null;
    const href = args ? args.get('url') : f.url;
    if (!href) continue;
    let u;
    try { u = new URL(href); } catch { continue; }
    jobs.push({ f, u, s: args?.get('s') || '', sp: args?.get('sp') || '', n: u.searchParams.get('n') || '' });
  }
  const pending = jobs.filter((j) => j.s || j.n);
  if (pending.length) {
    if (!frame) throw new Error('decoding YouTube links needs the YouTube page to be open');
    const data = yt.session.player?.data;
    if (!data?.output) throw new Error('could not analyse the YouTube player');
    const key = (j) => `${j.n}\u0000${j.sp}\u0000${j.s}`;
    const tuples = [...new Map(pending.map((j) => [key(j), [j.n, j.sp, j.s]])).values()];
    const script = `(function () {\n${data.output}\n${processorFunction(m)}\n`
      + `return ${JSON.stringify(tuples)}.map(function (t) { try { return process(t[0], t[1], t[2]); } catch (e) { return { error: String(e && e.message || e) }; } });\n})()`;
    const results = await call('hub', 'ytEval', frame, script);
    if (!Array.isArray(results) || results.length !== tuples.length) throw new Error('YouTube page returned no decoding result');
    const byKey = new Map(tuples.map((t, i) => [`${t[0]}\u0000${t[1]}\u0000${t[2]}`, results[i]]));
    for (const j of pending) {
      const r = byKey.get(key(j));
      if (!r || r.error) { j.failed = true; continue; }
      if (j.s) {
        if (typeof r.sig !== 'string') { j.failed = true; continue; }
        j.u.searchParams.set(j.sp || 'signature', r.sig);
      }
      // "enhanced_except_…" means the n function threw; the original n still plays, just slower.
      if (j.n && typeof r.n === 'string' && !r.n.startsWith('enhanced_except_')) j.u.searchParams.set('n', r.n);
    }
  }
  const out = new Map();
  for (const j of jobs) {
    if (j.failed) continue;
    const c = j.u.searchParams.get('c');
    const ver = CVER_CLIENT[c] && m.Constants.CLIENTS[CVER_CLIENT[c]]?.VERSION;
    if (ver) j.u.searchParams.set('cver', ver);
    out.set(j.f, j.u.toString());
  }
  return out;
}

function parseMime(mime = '') {
  const x = /^(\w+)\/(\w+)(?:;\s*codecs="([^"]*)")?/.exec(mime);
  return { type: x?.[1] || '', sub: x?.[2] || '', codecs: x?.[3] || '' };
}

/** Same shape as the app-client formats in background/sites/youtube.js. */
function normalizeFormat(f, url) {
  const { type, sub, codecs } = parseMime(f.mime_type);
  const hasVideo = f.has_video ?? type === 'video';
  const hasAudio = f.has_audio ?? (type === 'audio' || /mp4a|opus|vorbis/.test(codecs));
  return {
    itag: f.itag,
    url,
    mimeType: f.mime_type,
    codecs,
    container: sub === 'webm' ? 'webm' : 'mp4',
    kind: hasVideo && hasAudio ? 'av' : hasVideo ? 'video' : 'audio',
    width: f.width || null,
    height: f.height || null,
    fps: f.fps || null,
    bitrate: f.bitrate || f.average_bitrate || null,
    size: f.content_length ? +f.content_length : null,
    quality: f.quality_label || f.quality || '',
    hdr: /HDR/i.test(f.quality_label || ''),
    isDrc: !!f.is_drc,
    audioTrack: f.audio_track ? { id: f.audio_track.id, name: f.audio_track.display_name, isDefault: !!f.audio_track.audio_is_default, isOriginal: f.is_original === true } : null,
    drm: !!f.drm_families,
  };
}

/** Test-fetches a few representative formats (see lib/ytprobe.js). */
async function probeFormats(formats) {
  const scope = new HeaderScope([], '', { perHost: PROBE_HEADERS, credentials: 'omit' });
  try {
    const results = await Promise.all(planProbes(formats).map(async (p) => {
      try {
        await fetchBytes(probeUrl(p.f), { scope, retries: 1, credentials: 'omit', cache: 'no-store' });
        return { ...p, ok: true, status: 200 };
      } catch (e) {
        if (e instanceof HttpError || e.status) return { ...p, ok: false, status: e.status || 'http error' };
        return { ...p, ok: false, status: `network error: ${e.message}` };
      }
    }));
    return applyProbes(formats, results);
  } finally {
    await scope.release();
  }
}

/**
 * Resolves a video through YouTube.js clients (in order), accepting the first whose links work.
 * @param {string} videoId
 * @param {{ clients: string[], frame?: {tabId:number, frameId:number}, chunkSize?: number }} opts
 */
export async function ytjsResolve(videoId, { clients, frame, chunkSize } = {}) {
  const m = await loadLib();
  let yt;
  try { yt = await getSession(); } catch { yt = await getSession(true); }
  const attempts = [];
  const note = (client, result, data) => {
    attempts.push({ strategy: 'ytjs', client, result });
    LOG.info(`ytjs ${client}: ${result}`, data);
  };
  LOG.debug('YouTube.js session', { player: yt.session.player?.player_id, sts: yt.session.player?.signature_timestamp, decodeFrame: frame || null });
  let title = '';
  let fallback = null;
  for (const client of clients || []) {
    let info;
    try {
      info = await yt.getBasicInfo(videoId, { client });
    } catch (e) {
      note(client, `request failed: ${String(e.message || e).split('\n')[0]}`);
      continue;
    }
    const bi = info.basic_info || {};
    title ||= bi.title || '';
    const ps = info.playability_status;
    if (ps?.status !== 'OK') { note(client, `${ps?.status || 'no status'}: ${ps?.reason || 'unavailable'}`); continue; }
    const sd = info.streaming_data || {};
    const raw = [...(sd.formats || []), ...(sd.adaptive_formats || [])];
    const drm = raw.some((f) => f.drm_families);
    let urls;
    try {
      urls = await decodeUrls(m, yt, raw.filter((f) => !f.drm_families), frame);
    } catch (e) {
      note(client, `decoding failed: ${e.message}`);
      continue;
    }
    let formats = raw.filter((f) => urls.has(f)).map((f) => normalizeFormat(f, urls.get(f)));
    if (!formats.length && !sd.hls_manifest_url) {
      if (drm) return { videoId, drm: true, title, client: `ytjs:${client}`, formats: [], attempts };
      note(client, `no downloadable streams${sd.server_abr_streaming_url ? ' (streaming-only response)' : ''}`, { raw: raw.length });
      continue;
    }
    let limited = null;
    if (formats.length) {
      const pr = await probeFormats(formats);
      if (!pr.formats.length) { note(client, `YouTube refused the stream links [${pr.summary}]`, { formats: formats.length }); continue; }
      if (pr.limited) {
        note(client, `partly refused, up to ${topHeight(pr.formats)}p left [${pr.summary}]`, { formats: formats.length, kept: pr.formats.length });
        limited = pr.note;
      } else {
        note(client, `OK, ${formats.length} formats, links work [${pr.summary}]`);
      }
      formats = pr.formats;
    }
    const thumbs = bi.thumbnail || [];
    const captions = (info.captions?.caption_tracks || []).map((t) => {
      const u = new URL(t.base_url, 'https://www.youtube.com');
      u.searchParams.set('fmt', 'vtt');
      return {
        id: `yt-sub:${t.vss_id || t.language_code}`,
        lang: t.language_code,
        name: t.name?.toString?.() || t.language_code,
        url: u.href,
        kind: 'vtt',
        autoGenerated: t.kind === 'asr',
      };
    });
    const result = {
      videoId,
      client: `ytjs:${client}`,
      userAgent: null,
      title: bi.title || title,
      author: bi.author || '',
      duration: +bi.duration || null,
      isLive: !!bi.is_live,
      thumbnail: thumbs[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      formats,
      hls: sd.hls_manifest_url || null,
      dash: sd.dash_manifest_url || null,
      captions,
      drm,
      expires: sd.expires instanceof Date ? sd.expires.getTime() : Date.now() + 5 * 3600e3,
      chunkSize,
    };
    if (limited) {
      if (!fallback || topHeight(result.formats) > topHeight(fallback.formats)) fallback = { ...result, limited: true, note: limited };
      continue;
    }
    return { ...result, attempts };
  }
  if (fallback) return { ...fallback, attempts };
  const err = new Error(attempts.length ? `${attempts[attempts.length - 1].client}: ${attempts[attempts.length - 1].result}` : 'YouTube.js could not resolve this video');
  err.attempts = attempts;
  throw err;
}
