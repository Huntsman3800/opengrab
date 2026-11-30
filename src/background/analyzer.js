// Fetches and inspects HLS / DASH manifests to list qualities, audio tracks, subtitles,
// duration, live status and DRM.

import { parseM3U8, splitCodecs } from '../lib/m3u8.js';
import { parseMPD } from '../lib/mpd.js';
import { variantLabel, sourceContainer, finalizeVariants } from '../lib/formats.js';
import { languageName, normalizeLang } from '../lib/languages.js';
import { withHeaders } from './headers.js';
import { uid, hostnameOf } from '../lib/util.js';

function scopedHeaders(item, url) {
  const host = hostnameOf(url);
  const list = (item.headers || []).filter(([n]) => {
    const k = n.toLowerCase();
    return (k !== 'cookie' && k !== 'authorization') || host === item.originHost;
  });
  const extra = item.perHost ? Object.entries(item.perHost).filter(([d]) => host === d || host.endsWith(`.${d}`)).flatMap(([, v]) => v) : [];
  return { [host]: [...list, ...extra] };
}

export async function fetchManifest(item, url) {
  return withHeaders(uid('an'), scopedHeaders(item, url), async () => {
    // A hanging server must not leave the item "Analyzing…" (and a download waiting) forever.
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20_000);
    try {
      const res = await fetch(url, { credentials: item.credentials || 'include', cache: 'no-store', signal: ctrl.signal });
      if (!res.ok) {
        const e = new Error(`HTTP ${res.status}`);
        e.status = res.status;
        throw e;
      }
      return { text: await res.text(), finalUrl: res.url || url };
    } catch (e) {
      if (e.name === 'AbortError') throw new Error('The server did not respond (timed out)');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  });
}

function isOriginalName(name = '', characteristics = '') {
  return /original|\borig\b|originale|original audio/i.test(name) || /original/i.test(characteristics);
}

export async function analyzeHls(item) {
  const { text, finalUrl } = await fetchManifest(item, item.url);
  const pl = parseM3U8(text, finalUrl);
  const patch = { status: 'ready', manifestUrl: finalUrl };
  if (pl.type === 'master') {
    const audioMedia = pl.media.filter((m) => m.type === 'AUDIO');
    const subMedia = pl.media.filter((m) => m.type === 'SUBTITLES' && m.uri);
    const variants = pl.variants
      .filter((v) => v.uri)
      .map((v, i) => {
        const c = splitCodecs(v.codecs);
        const audioOnly = !v.resolution && !c.video && (!!c.audio || /audio|aac|mp3/i.test(v.uri));
        const group = audioMedia.filter((m) => m.groupId === v.audio && m.uri);
        return {
          id: `hls:${i}`,
          kind: audioOnly ? 'audio' : 'av',
          width: v.resolution?.width || null,
          height: v.resolution?.height || null,
          fps: v.frameRate,
          bitrate: v.averageBandwidth || v.bandwidth || null,
          codecs: v.codecs,
          container: sourceContainer({ codecs: v.codecs }),
          playlist: v.uri,
          audioGroup: group.length ? v.audio : null,
          subGroup: v.subtitles,
          hdr: v.videoRange === 'PQ' || v.videoRange === 'HLG',
        };
      });
    // Drop duplicate variants (same resolution & bitrate, e.g. CDN alternates).
    const seen = new Set();
    const uniq = variants.filter((v) => {
      const k = `${v.width}x${v.height}|${v.bitrate}|${v.codecs}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    // Audio-only option when the stream has separate audio renditions.
    const tracks = [];
    for (const m of audioMedia.filter((x) => x.uri)) {
      if (tracks.some((t) => t.uri === m.uri)) continue;
      tracks.push({
        id: `hlsa:${tracks.length}`,
        groupId: m.groupId,
        lang: normalizeLang(m.language),
        name: m.name || languageName(m.language),
        isDefault: m.default,
        isOriginal: isOriginalName(m.name, m.characteristics),
        uri: m.uri,
        channels: m.channels,
      });
    }
    if (tracks.length && !uniq.some((v) => v.kind === 'audio')) {
      uniq.push({ id: 'hls:audio', kind: 'audio', container: 'm4a', codecs: '', bitrate: null, audioOnlyFromGroup: true });
    }
    const subtitles = subMedia.map((m, i) => ({
      id: `hlss:${i}`, lang: normalizeLang(m.language), name: m.name || languageName(m.language), url: m.uri, kind: 'hls', forced: m.forced, groupId: m.groupId,
    }));
    // Inspect the best variant's media playlist for duration, live status and keys.
    const best = [...uniq].filter((v) => v.playlist).sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
    let duration = null; let live = false; let drm = false; let encrypted = false;
    if (best) {
      try {
        const media = await fetchManifest(item, best.playlist);
        const mp = parseM3U8(media.text, media.finalUrl);
        if (mp.type === 'media') {
          duration = mp.live ? null : mp.totalDuration;
          live = mp.live;
          drm = mp.drm;
          encrypted = mp.encrypted;
        }
      } catch { /* keep partial info */ }
    }
    for (const v of uniq) {
      if (duration && v.bitrate) v.size = Math.round((v.bitrate * duration) / 8);
      v.label = variantLabel(v);
    }
    return {
      ...patch,
      variants: finalizeVariants(uniq),
      audioTracks: tracks,
      subtitles,
      duration,
      live,
      drm: pl.drm || drm,
      encrypted,
      size: uniq[0]?.size || null,
      childUrls: [...pl.variants.map((v) => v.uri), ...pl.media.map((m) => m.uri).filter(Boolean)],
    };
  }
  // Media playlist detected directly.
  const v = {
    id: 'hls:0',
    kind: pl.container === 'aac' || pl.container === 'mp3' ? 'audio' : 'av',
    playlist: finalUrl,
    container: 'mp4',
  };
  v.label = v.kind === 'audio' ? 'M4A - audio' : 'MP4';
  if (item.width && item.height) { v.width = item.width; v.height = item.height; v.label = variantLabel(v); }
  return {
    ...patch,
    variants: [v],
    duration: pl.live ? null : pl.totalDuration,
    live: pl.live,
    drm: pl.drm,
    encrypted: pl.encrypted,
    isMediaPlaylist: true,
    segmentCount: pl.segments.length,
  };
}

export async function analyzeDash(item, text = null) {
  let manifest = text;
  let url = item.url;
  if (!manifest) {
    const r = await fetchManifest(item, item.url);
    manifest = r.text;
    url = r.finalUrl;
  }
  const mpd = parseMPD(manifest, url);
  const variants = mpd.video.map((s) => ({
    id: `dash:${s.id}`,
    repId: s.id,
    kind: 'video',
    width: s.width,
    height: s.height,
    fps: s.frameRate,
    bitrate: s.bandwidth,
    codecs: s.codecs,
    container: /webm/.test(s.mimeType) ? 'webm' : 'mp4',
    size: mpd.duration ? Math.round((s.bandwidth * mpd.duration) / 8) : null,
  }));
  // Group audio by language+label, best bandwidth first.
  const groups = new Map();
  for (const a of mpd.audio) {
    const k = `${a.lang}|${a.label}|${a.roles.join(',')}`;
    const cur = groups.get(k);
    if (!cur || a.bandwidth > cur.bandwidth) groups.set(k, a);
  }
  const audioTracks = [...groups.values()].map((a) => ({
    id: `dasha:${a.id}`,
    repId: a.id,
    lang: normalizeLang(a.lang),
    name: a.label || (a.lang ? languageName(a.lang) : 'Audio'),
    isDefault: a.roles.includes('main'),
    isOriginal: isOriginalName(a.label) || (a.roles.includes('main') && groups.size > 1 && /original/i.test(a.label || '')),
    bitrate: a.bandwidth,
    codecs: a.codecs,
  }));
  const bestAudio = [...mpd.audio].sort((a, b) => b.bandwidth - a.bandwidth)[0];
  if (bestAudio) {
    variants.push({
      id: `dash-audio:${bestAudio.id}`,
      repId: bestAudio.id,
      kind: 'audio',
      bitrate: bestAudio.bandwidth,
      codecs: bestAudio.codecs,
      container: /webm/.test(bestAudio.mimeType) ? 'webm' : 'm4a',
      size: mpd.duration ? Math.round((bestAudio.bandwidth * mpd.duration) / 8) : null,
    });
    // Video sizes include audio for display.
    for (const v of variants) if (v.kind === 'video' && v.size) v.size += Math.round((bestAudio.bandwidth * mpd.duration) / 8);
  }
  variants.forEach((v) => { v.label = variantLabel(v); });
  const sortedVariants = finalizeVariants(variants);
  const subtitles = mpd.text
    .filter((t) => (/vtt/.test(t.mimeType) || /wvtt/.test(t.codecs) || /ttml/.test(t.mimeType)) && t.segments.single)
    .map((t, i) => ({ id: `dashs:${i}`, lang: normalizeLang(t.lang), name: t.label || languageName(t.lang), url: t.segments.media[0].url, kind: 'vtt' }));
  return {
    status: 'ready',
    variants: sortedVariants,
    audioTracks,
    subtitles,
    duration: mpd.duration,
    live: mpd.live,
    drm: mpd.drm,
    drmInfo: mpd.drm ? mpd.drmSystems.join(', ') : undefined,
    size: variants.find((v) => v.kind === 'video')?.size || null,
    manifestUrl: url,
  };
}
