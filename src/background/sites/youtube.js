// YouTube extraction via the InnerTube player API, imitating official YouTube app clients.
// The list of clients (name, version, user agent…) comes from site rules, so it can be updated
// remotely when YouTube changes something — no extension release needed.

import { getRules } from '../../lib/rules.js';
import { withHeaders } from '../headers.js';
import { uid } from '../../lib/util.js';
import { sourceContainer, variantLabel, codecFamily, finalizeVariants } from '../../lib/formats.js';
import { normalizeLang } from '../../lib/languages.js';
import { planProbes, probeUrl, applyProbes, topHeight } from '../../lib/ytprobe.js';
import { logger } from '../../lib/log.js';
import { parseM3U8 } from '../../lib/m3u8.js';

const LOG = logger('youtube');

const API = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const cache = new Map(); // videoId -> { at, info }

export function youtubeIdFromUrl(url) {
  try {
    const u = new URL(url);
    const h = u.hostname.replace(/^(www|m|music)\./, '');
    if (h === 'youtu.be') return u.pathname.slice(1, 12) || null;
    if (!/(^|\.)youtube(-nocookie)?\.com$/.test(h)) return null;
    if (u.searchParams.get('v')) return u.searchParams.get('v').slice(0, 11);
    const m = /^\/(?:shorts|embed|live|v|e)\/([\w-]{11})/.exec(u.pathname);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function parseMime(mimeType = '') {
  const m = /^(\w+)\/(\w+)(?:;\s*codecs="([^"]*)")?/.exec(mimeType);
  return { type: m?.[1] || '', sub: m?.[2] || '', codecs: m?.[3] || '' };
}

function normalizeFormat(f) {
  const { type, sub, codecs } = parseMime(f.mimeType);
  const hasVideo = type === 'video';
  const hasAudio = type === 'audio' || (hasVideo && /mp4a|opus|vorbis/.test(codecs));
  return {
    itag: f.itag,
    url: f.url,
    mimeType: f.mimeType,
    codecs,
    container: sub === 'webm' ? 'webm' : 'mp4',
    kind: hasVideo && hasAudio ? 'av' : hasVideo ? 'video' : 'audio',
    width: f.width || null,
    height: f.height || null,
    fps: f.fps || null,
    bitrate: f.bitrate || f.averageBitrate || null,
    size: f.contentLength ? +f.contentLength : null,
    quality: f.qualityLabel || f.quality || '',
    hdr: /HDR/i.test(f.qualityLabel || '') || f.colorInfo?.transferCharacteristics === 'COLOR_TRANSFER_CHARACTERISTICS_SMPTEST2084',
    isDrc: !!f.isDrc,
    audioTrack: f.audioTrack ? { id: f.audioTrack.id, name: f.audioTrack.displayName, isDefault: !!f.audioTrack.audioIsDefault } : null,
    drm: !!f.drmFamilies,
  };
}

async function callPlayer(client, videoId, rawCtx) {
  // ctx values come from the page: keep only well-formed ones (they end up in request headers).
  const ctx = {
    // YouTube's visitor IDs are now around 500 characters long.
    visitorData: /^[A-Za-z0-9%=_.-]{1,2048}$/.test(rawCtx.visitorData || '') ? rawCtx.visitorData : null,
    hl: /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(rawCtx.hl || '') ? rawCtx.hl : null,
    gl: /^[A-Za-z]{2}$/.test(rawCtx.gl || '') ? rawCtx.gl : null,
    sts: Number.isInteger(rawCtx.sts) ? rawCtx.sts : null,
  };
  const body = {
    context: {
      client: {
        clientName: client.name,
        clientVersion: client.version,
        hl: ctx.hl || 'en',
        gl: ctx.gl || 'US',
        userAgent: client.userAgent,
        ...client.context,
        ...(ctx.visitorData ? { visitorData: ctx.visitorData } : {}),
      },
    },
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
    playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS', ...(ctx.sts ? { signatureTimestamp: ctx.sts } : {}) } },
  };
  const headers = {
    'Content-Type': 'application/json',
    'X-YouTube-Client-Name': String(client.id),
    'X-YouTube-Client-Version': client.version,
  };
  if (ctx.visitorData) headers['X-Goog-Visitor-Id'] = ctx.visitorData;
  return withHeaders(uid('yt'), {
    'www.youtube.com': [['User-Agent', client.userAgent], ['Origin', 'https://www.youtube.com'], ['Referer', null], ['Cookie', null]],
  }, async () => {
    const res = await fetch(API, { method: 'POST', headers, body: JSON.stringify(body), credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`YouTube API HTTP ${res.status}`);
    return res.json();
  });
}

// ---- Visitor ID -------------------------------------------------------------------------------
// YouTube answers "Sign in to confirm you're not a bot" to app clients that don't present a
// visitor ID it issued. The ID from the user's YouTube tab is used when there is one; otherwise a
// fresh anonymous one is fetched from youtube.com (the way YouTube's own apps and YouTube.js get
// theirs). No cookies are sent either way.
const VISITOR_RE = /^[A-Za-z0-9%=_.-]{10,2048}$/;
let anonVisitor = { value: null, at: 0, pending: null };

function findVisitorId(node, depth = 0) {
  if (typeof node === 'string') return /^Cg[A-Za-z0-9_-]{8,}(%3D|=)*$/.test(node) && VISITOR_RE.test(node) ? node : null;
  if (!Array.isArray(node) || depth > 8) return null;
  for (const x of node) { const v = findVisitorId(x, depth + 1); if (v) return v; }
  return null;
}

export async function anonymousVisitorData() {
  if (anonVisitor.value && Date.now() - anonVisitor.at < 30 * 60e3) return anonVisitor.value;
  anonVisitor.pending ||= (async () => {
    try {
      const res = await fetch('https://www.youtube.com/sw.js_data', { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = JSON.parse((await res.text()).replace(/^\)\]\}'\s*/, ''));
      const direct = data?.[0]?.[2]?.[0]?.[0]?.[13];
      const value = typeof direct === 'string' && VISITOR_RE.test(direct) ? direct : findVisitorId(data);
      if (!value) throw new Error('no visitor ID in the response');
      anonVisitor = { value, at: Date.now(), pending: null };
      return value;
    } catch (e) {
      LOG.warn(`Couldn't get a YouTube visitor ID: ${e.message}`);
      anonVisitor.pending = null;
      return null;
    }
  })();
  return anonVisitor.pending;
}

/**
 * Checks that a YouTube HLS manifest really delivers video: the best quality's middle segment
 * is test-fetched. Returns { ok, top, reason }.
 */
async function probeHls(url, userAgent) {
  const hdr = [['User-Agent', userAgent], ['Origin', 'https://www.youtube.com'], ['Referer', 'https://www.youtube.com/']];
  const get = (u, init = {}) => withHeaders(uid('yth'), { [new URL(u).hostname]: hdr }, async () => {
    const res = await fetch(u, { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000), ...init });
    if (!res.ok) {
      try { await res.body?.cancel(); } catch { /* ignore */ }
      throw new Error(`HTTP ${res.status}`);
    }
    return res;
  });
  try {
    const master = parseM3U8(await (await get(url)).text(), url);
    if (master.type !== 'master' || !master.variants.length) return { ok: false, reason: 'no qualities listed' };
    const top = Math.max(0, ...master.variants.map((v) => v.resolution?.height || 0));
    const best = [...master.variants].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
    const media = parseM3U8(await (await get(best.uri)).text(), best.uri);
    const seg = media.segments?.[Math.floor((media.segments?.length || 0) / 2)];
    if (!seg) return { ok: false, reason: 'no segments' };
    const res = await get(seg.uri, { headers: { Range: 'bytes=0-1023' } });
    try { await res.body?.cancel(); } catch { /* ignore */ }
    return { ok: true, top };
  } catch (e) {
    return { ok: false, reason: e?.name === 'TimeoutError' ? 'timed out' : String(e?.message || e) };
  }
}

/** How good a partial result is: its best video height. */
const rank = (info) => (info.hlsOnly ? info.hlsTop || 0 : topHeight(info.formats));

/** Test-fetches a few representative formats with the app's User-Agent (see lib/ytprobe.js). */
async function probeApp(formats, userAgent) {
  const plan = planProbes(formats);
  const hosts = {};
  for (const p of plan) {
    try { hosts[new URL(p.f.url).hostname] = [['User-Agent', userAgent], ['Origin', 'https://www.youtube.com'], ['Referer', 'https://www.youtube.com/']]; } catch { /* bad URL — fails below */ }
  }
  let results;
  try {
    results = await withHeaders(uid('ytp'), hosts, () => Promise.all(plan.map(async (p) => {
      try {
        const res = await fetch(probeUrl(p.f), { credentials: 'omit', cache: 'no-store', signal: AbortSignal.timeout(15_000) });
        try { await res.body?.cancel(); } catch { /* ignore */ }
        return { ...p, ok: res.ok, status: res.status };
      } catch (e) {
        return { ...p, ok: false, status: e?.name === 'TimeoutError' ? 'timeout' : 'network error' };
      }
    })));
  } catch (e) {
    results = plan.map((p) => ({ ...p, ok: false, status: String(e?.message || e) }));
  }
  return applyProbes(formats, results);
}

/**
 * Resolves a video by trying each strategy from the site rules in order:
 *  - "app":  imitate official YouTube apps (fast, no player script needed)
 *  - "ytjs": YouTube.js clients with signature decoding (runs in the engine; decoding happens in
 *            a YouTube frame of the user's tab) — passed in as `ytjs`
 * Every candidate's links are test-fetched before it is accepted.
 */
export async function resolveYouTube(videoId, ctx = {}, { force = false, ytjs = null } = {}) {
  const c = cache.get(videoId);
  if (!force && c && Date.now() - c.at < 3 * 3600e3) {
    LOG.debug(`Using cached result for ${videoId} (${c.info.client})`);
    return c.info;
  }
  const rules = await getRules();
  const attempts = [];
  let partial = null;
  let fallback = null; // best partial result (some formats refused, or HLS only)
  const fromPage = !!ctx.visitorData;
  if (!ctx.visitorData) ctx = { ...ctx, visitorData: await anonymousVisitorData() };
  LOG.info(`Resolving ${videoId}`, { strategies: rules.youtube.strategies, force, visitorId: fromPage ? 'from the YouTube tab' : ctx.visitorData ? 'anonymous (youtube.com)' : 'none' });
  for (const strategy of rules.youtube.strategies) {
    const fn = STRATEGIES[strategy];
    if (!fn) continue;
    let info = null;
    try {
      info = await fn(videoId, ctx, rules, { ytjs, attempts });
    } catch (e) {
      if (!partial && e.partial) partial = e.partial;
      if (Array.isArray(e.attempts)) attempts.push(...e.attempts);
      else attempts.push({ strategy, client: '-', result: String(e.message || e) });
      LOG.warn(`${strategy}: ${e.message}`);
      continue;
    }
    if (!info) continue;
    if (Array.isArray(info.attempts)) attempts.push(...info.attempts);
    if (info.limited || (info.hlsOnly && !info.preferHls)) {
      if (!fallback || rank(info) > rank(fallback)) fallback = info;
      continue;
    }
    return remember(videoId, info);
  }
  if (fallback) {
    if (fallback.hlsOnly) LOG.info(`Using the HLS stream for ${videoId} (up to ${fallback.hlsTop}p)`, { client: fallback.client });
    else LOG.warn(`Only part of ${videoId} is downloadable: ${fallback.note}`, { client: fallback.client });
    return remember(videoId, fallback);
  }
  const err = new Error(friendlyReason(attempts.map((a) => a.result)));
  err.partial = partial;
  err.attempts = attempts;
  throw err;
}

function remember(videoId, info) {
  if (!info.drm || info.formats?.length) {
    cache.set(videoId, { at: Date.now(), info });
    if (cache.size > 100) cache.delete(cache.keys().next().value);
  }
  return info;
}

const STRATEGIES = {
  app: (videoId, ctx, rules) => resolveViaApp(videoId, ctx, rules),
  ytjs: (videoId, ctx, rules, { ytjs }) => (ytjs ? ytjs(videoId, { clients: rules.youtube.ytjsClients, chunkSize: rules.youtube.chunkSize }) : null),
};

function friendlyReason(reasons) {
  // Most specific first. "Unavailable" is a common answer from the embedded clients even for
  // videos that play fine, so it only wins when nothing better explains the failure.
  const all = reasons.join(' | ');
  if (/age.restrict|inappropriate|confirm your age/i.test(all)) return "This video is age-restricted. OpenGrab doesn't use your YouTube sign-in, so it can't download age-restricted videos yet.";
  if (/members.only|join this channel/i.test(all)) return 'This video is for channel members only.';
  if (/\bprivate\b/i.test(all)) return 'This video is private.';
  if (/refused/i.test(all)) return 'YouTube refused the download links for this video. Open the diagnostic log for details.';
  if (/not a bot/i.test(all)) return "YouTube asked to confirm you're not a bot. Try again later.";
  if (/sign in/i.test(all)) return 'This video requires signing in to YouTube.';
  if (/unavailable/i.test(all)) return 'This video is unavailable.';
  return reasons[reasons.length - 1] || 'No YouTube client available';
}

async function resolveViaApp(videoId, ctx, rules) {
  const clients = rules.youtube.clients;
  const attempts = [];
  const note = (client, result, data) => {
    attempts.push({ strategy: 'app', client, result });
    LOG.info(`app ${client}: ${result}`, data);
  };
  let partial = null;
  let fallback = null;
  let hlsFallback = null;
  const tryHls = async (client, url) => {
    if (hlsFallback || !url) return;
    const h = await probeHls(url, client.userAgent);
    note(client.name, h.ok ? `HLS stream works, up to ${h.top}p` : `HLS stream refused (${h.reason})`);
    if (h.ok) return h;
    return null;
  };
  for (const client of clients) {
    if (client.needsVisitorData && !ctx.visitorData) {
      note(client.name, 'skipped (needs a visitor ID, and none could be obtained)');
      continue;
    }
    let j;
    try {
      j = await callPlayer(client, videoId, ctx);
    } catch (e) {
      note(client.name, `request failed: ${e.message}`);
      continue;
    }
    const ps = j.playabilityStatus || {};
    const vd = j.videoDetails || {};
    if (!partial && vd.title) partial = vd;
    if (ps.status !== 'OK') {
      note(client.name, `${ps.status || 'no status'}: ${ps.reason || ps.messages?.[0] || 'unavailable'}`, { subreason: ps.errorScreen?.playerErrorMessageRenderer?.subreason?.simpleText });
      continue;
    }
    const sd = j.streamingData || {};
    const formats = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].filter((f) => f.url).map(normalizeFormat);
    const drm = [...(sd.formats || []), ...(sd.adaptiveFormats || [])].some((f) => f.drmFamilies);
    const isLive = !!vd.isLive || !!vd.isLiveContent && !!sd.hlsManifestUrl && !formats.length;
    if (!formats.length && !sd.hlsManifestUrl) {
      note(client.name, drm ? 'DRM protected' : `no downloadable formats${sd.serverAbrStreamingUrl ? ' (streaming-only response)' : ''}`);
      if (drm) return { videoId, drm: true, title: vd.title, client: client.name, attempts };
      continue;
    }
    const caps = (j.captions?.playerCaptionsTracklistRenderer?.captionTracks || []).map((t) => {
      const u = new URL(t.baseUrl, 'https://www.youtube.com');
      u.searchParams.set('fmt', 'vtt');
      return {
        id: `yt-sub:${t.vssId || t.languageCode}`,
        lang: t.languageCode,
        name: t.name?.simpleText || t.name?.runs?.map((r) => r.text).join('') || t.languageCode,
        url: u.href,
        kind: 'vtt',
        autoGenerated: t.kind === 'asr',
      };
    });
    const thumbs = vd.thumbnail?.thumbnails || [];
    const info = {
      videoId,
      client: client.name,
      userAgent: client.userAgent,
      title: vd.title || partial?.title || '',
      author: vd.author || '',
      duration: +vd.lengthSeconds || null,
      isLive,
      thumbnail: thumbs.length ? thumbs[thumbs.length - 1].url : `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      formats,
      hls: sd.hlsManifestUrl || null,
      dash: sd.dashManifestUrl || null,
      captions: caps,
      drm,
      expires: Date.now() + (+sd.expiresInSeconds || 20000) * 1000,
      chunkSize: rules.youtube.chunkSize,
    };
    // Site rules can switch a client to YouTube's HLS stream (e.g. if YouTube starts refusing
    // its direct links everywhere): used whenever it works.
    if (client.preferHls && sd.hlsManifestUrl && !isLive) {
      const h = await probeHls(sd.hlsManifestUrl, client.userAgent);
      note(client.name, h.ok ? `HLS stream works, up to ${h.top}p (preferred by the site rules)` : `HLS stream refused (${h.reason})`);
      if (h.ok) return { ...info, formats: [], hlsOnly: true, hlsTop: h.top, preferHls: true, note: null, attempts };
    }
    // Some clients return links that YouTube then refuses (403): keep what works, and only
    // settle for a partial result when no other client does better.
    if (formats.length) {
      const pr = await probeApp(formats, client.userAgent);
      if ((!pr.formats.length || pr.limited) && !isLive) {
        // Direct links refused: YouTube's HLS stream for the same client often still works.
        const h = await tryHls(client, sd.hlsManifestUrl);
        if (h) hlsFallback = { ...info, formats: [], hlsOnly: true, hlsTop: h.top, note: null };
      }
      if (!pr.formats.length) {
        note(client.name, `YouTube refused the stream links [${pr.summary}]`, { formats: formats.length });
        continue;
      }
      if (pr.limited) {
        note(client.name, `partly refused, up to ${topHeight(pr.formats)}p left [${pr.summary}]`, { formats: formats.length, kept: pr.formats.length });
        const lim = { ...info, formats: pr.formats, limited: true, note: pr.note };
        if (!fallback || topHeight(lim.formats) > topHeight(fallback.formats)) fallback = lim;
        continue;
      }
      note(client.name, `OK, ${formats.length} formats, links work [${pr.summary}]`);
    } else if (isLive) {
      note(client.name, 'OK (live, HLS)');
    } else {
      // No direct links at all, only HLS: use it unless another client does better.
      const h = await tryHls(client, sd.hlsManifestUrl);
      if (h) hlsFallback = { ...info, formats: [], hlsOnly: true, hlsTop: h.top, note: null };
      continue;
    }
    return { ...info, attempts };
  }
  const best = [fallback, hlsFallback].filter(Boolean).sort((a, b) => rank(b) - rank(a))[0];
  if (best) return { ...best, attempts };
  const err = new Error(attempts.length ? attempts[attempts.length - 1].result : 'No YouTube client available');
  err.partial = partial;
  err.attempts = attempts;
  throw err;
}

/** Turns resolved info into item fields (variants, audio tracks, subtitles). */
export function youtubeItemFields(info) {
  const f = info.formats.filter((x) => !x.drm);
  const audio = f.filter((x) => x.kind === 'audio' && !x.isDrc);
  const audioAll = audio.length ? audio : f.filter((x) => x.kind === 'audio');
  const bestAudio = (cont) => [...audioAll].filter((a) => !cont || a.container === cont).sort((a, b) => (b.audioTrack?.isDefault ? 1 : 0) - (a.audioTrack?.isDefault ? 1 : 0) || (b.bitrate || 0) - (a.bitrate || 0))[0];
  const m4a = bestAudio('mp4');
  const opus = bestAudio('webm');

  // One variant per (height, fps, container): best bitrate.
  const groups = new Map();
  for (const v of f.filter((x) => x.kind === 'video' || x.kind === 'av')) {
    const key = `${v.height}|${Math.round(v.fps || 30)}|${v.container}|${v.kind}|${v.hdr ? 'hdr' : ''}`;
    const cur = groups.get(key);
    // Prefer H.264 within MP4 at equal resolution (best compatibility), then bitrate.
    const better = !cur ||
      (codecFamily(v.codecs) === 'h264' && codecFamily(cur.codecs) !== 'h264') ||
      (codecFamily(v.codecs) === codecFamily(cur.codecs) && (v.bitrate || 0) > (cur.bitrate || 0));
    if (better) groups.set(key, v);
  }
  const variants = [];
  for (const v of groups.values()) {
    const pair = v.kind === 'av' ? null : (v.container === 'webm' ? (opus || m4a) : (m4a || opus));
    variants.push({
      id: `yt:${v.itag}`,
      kind: v.kind === 'av' ? 'av' : 'video',
      itag: v.itag,
      width: v.width,
      height: v.height,
      fps: v.fps,
      hdr: v.hdr,
      codecs: pair ? `${v.codecs},${pair.codecs}` : v.codecs,
      container: v.container,
      bitrate: v.bitrate,
      size: (v.size || 0) + (pair?.size || 0) || null,
      muxed: v.kind === 'av',
    });
  }
  for (const a of [m4a, opus].filter(Boolean)) {
    variants.push({
      id: `yt:${a.itag}`,
      kind: 'audio',
      itag: a.itag,
      codecs: a.codecs,
      container: a.container === 'webm' ? 'webm' : 'm4a',
      bitrate: a.bitrate,
      size: a.size,
    });
  }
  variants.forEach((v) => { v.label = variantLabel(v); });

  const tracks = new Map();
  for (const a of audioAll) {
    if (!a.audioTrack) continue;
    if (!tracks.has(a.audioTrack.id)) {
      tracks.set(a.audioTrack.id, {
        id: a.audioTrack.id,
        lang: normalizeLang(a.audioTrack.id),
        name: a.audioTrack.name,
        isDefault: a.audioTrack.isDefault,
        isOriginal: typeof a.audioTrack.isOriginal === 'boolean' ? a.audioTrack.isOriginal : /original/i.test(a.audioTrack.name || ''),
      });
    }
  }

  return {
    variants: finalizeVariants(variants),
    audioTracks: [...tracks.values()],
    subtitles: info.captions,
    formats: info.formats, // kept for download-time selection
  };
}

/** Picks the concrete audio format for a download. */
export function pickYouTubeAudio(formats, { container, trackId }) {
  let audio = formats.filter((x) => x.kind === 'audio' && !x.drm);
  const nonDrc = audio.filter((a) => !a.isDrc);
  if (nonDrc.length) audio = nonDrc;
  if (trackId) {
    const t = audio.filter((a) => a.audioTrack?.id === trackId);
    if (t.length) audio = t;
  } else {
    const def = audio.filter((a) => !a.audioTrack || a.audioTrack.isDefault);
    if (def.length) audio = def;
  }
  const want = container === 'webm' ? 'webm' : 'mp4';
  const same = audio.filter((a) => a.container === want);
  const pool = same.length ? same : audio;
  return [...pool].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] || null;
}

export { sourceContainer };
