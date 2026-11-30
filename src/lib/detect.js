// Pure classification of network responses into media candidates.

import { extOf, domainMatches } from './util.js';

export const VIDEO_EXTS = ['mp4', 'm4v', 'webm', 'mkv', 'mov', 'flv', 'f4v', 'avi', 'wmv', '3gp', '3g2', 'ogv', 'mpg', 'mpeg', 'asf'];
export const AUDIO_EXTS = ['m4a', 'mp3', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac', 'weba', 'wma', 'mka'];
const SEGMENT_EXTS = ['ts', 'm4s', 'm4f', 'cmfv', 'cmfa', 'cmft', 'vtt', 'webvtt', 'key', 'mp2t', 'fmp4', 'm2ts', 'jpg', 'png', 'gif', 'js', 'css', 'json', 'html', 'xml', 'svg', 'woff', 'woff2'];
const HLS_MIMES = ['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl', 'application/mpegurl', 'video/mpegurl', 'video/x-mpegurl'];
const DASH_MIMES = ['application/dash+xml', 'video/vnd.mpeg.dash.mpd'];
const SEGMENT_MIMES = ['video/mp2t', 'video/iso.segment', 'audio/iso.segment', 'text/vtt', 'video/vnd.dlna.mpeg-tts'];
const GENERIC_MIMES = ['application/octet-stream', 'binary/octet-stream', 'application/binary', 'application/force-download', 'application/x-download', 'application/download', ''];

// Ad / analytics hosts whose media is never what the user wants.
export const AD_HOSTS = [
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'imasdk.googleapis.com', 'adservice.google.com',
  'g.doubleclick.net', 'ads.yahoo.com', 'advertising.com', 'adnxs.com', 'moatads.com', 'innovid.com', 'springserve.com',
  'spotxchange.com', 'spotx.tv', 'teads.tv', 'tremorhub.com', 'adsrvr.org', 'serving-sys.com', 'flashtalking.com',
  'jwpltx.com', 'imrworldwide.com', 'scorecardresearch.com', 'vidazoo.com', 'connatix.com', 'aniview.com',
  'pubmatic.com', 'rubiconproject.com', 'smartadserver.com', 'criteo.com', 'outbrain.com', 'taboola.com',
  'primis.tech', 'ex.co', 'playwire.com', 'adform.net', 'yieldmo.com', 'gumgum.com', 'sharethrough.com',
];

export function headerMap(list) {
  const h = Object.create(null);
  for (const x of list || []) {
    const k = String(x.name).toLowerCase();
    h[k] = h[k] ? `${h[k]}, ${x.value ?? ''}` : (x.value ?? '');
  }
  return h;
}

/** Total size from Content-Range ("bytes 0-99/1234") or Content-Length. */
export function totalSize(h, status) {
  const cr = h['content-range'];
  if (cr) {
    const m = /\/(\d+)\s*$/.exec(cr);
    if (m) return +m[1];
  }
  if (status === 206) return null;
  const cl = +h['content-length'];
  return Number.isFinite(cl) && cl > 0 ? cl : null;
}

export function filenameFromDisposition(cd) {
  if (!cd) return null;
  let m = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(cd);
  if (m) { try { return decodeURIComponent(m[1].trim()); } catch { /* fall through */ } }
  m = /filename\s*=\s*"([^"]+)"/.exec(cd) || /filename\s*=\s*([^;]+)/.exec(cd);
  return m ? m[1].trim() : null;
}

export function isAdHost(hostname) {
  return AD_HOSTS.some((d) => domainMatches(hostname, d));
}

/**
 * Classifies a response. Returns null or { kind: 'hls'|'dash'|'file', mime, ext, size, media: 'video'|'audio' }.
 * @param {{url:string, type?:string, statusCode?:number, headers:object, allowSmall?:boolean}} r
 */
export function classify(r) {
  const { url } = r;
  if (!/^https?:/i.test(url)) return null;
  const status = r.statusCode ?? 200;
  if (status && !(status >= 200 && status < 300) && status !== 304) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const host = u.hostname;
  if (isAdHost(host)) return null;
  // YouTube's own streaming is handled by the YouTube extractor.
  if (domainMatches(host, 'googlevideo.com') || /\/videoplayback\b/.test(u.pathname) && domainMatches(host, 'youtube.com')) return null;

  const h = r.headers || {};
  const mime = String(h['content-type'] || '').split(';')[0].trim().toLowerCase();
  const ext = extOf(url);
  const cdName = filenameFromDisposition(h['content-disposition']);
  const cdExt = cdName ? (/\.([a-z0-9]{1,5})$/i.exec(cdName)?.[1] || '').toLowerCase() : '';
  const size = totalSize(h, status);

  if (HLS_MIMES.includes(mime) || ext === 'm3u8' || (ext === 'm3u' && mime.includes('mpegurl'))) {
    if (mime.startsWith('text/html') || mime.startsWith('image/')) return null;
    return { kind: 'hls', mime, ext: 'm3u8', size: null, media: 'video' };
  }
  if (DASH_MIMES.includes(mime) || ext === 'mpd') {
    if (mime.startsWith('text/html') || mime.startsWith('image/')) return null;
    return { kind: 'dash', mime, ext: 'mpd', size: null, media: 'video' };
  }
  if (SEGMENT_MIMES.includes(mime)) return null;
  if (SEGMENT_EXTS.includes(ext) && !mime.startsWith('video/') && !mime.startsWith('audio/')) return null;
  if (ext === 'ts' || ext === 'm4s') return null;

  const fileExt = VIDEO_EXTS.includes(cdExt) || AUDIO_EXTS.includes(cdExt) ? cdExt : ext;
  let media = null;
  if (mime.startsWith('video/')) media = 'video';
  else if (mime.startsWith('audio/')) media = 'audio';
  else if (mime === 'application/ogg' || mime === 'application/mp4' || mime === 'application/x-matroska') media = AUDIO_EXTS.includes(fileExt) ? 'audio' : 'video';
  else if (GENERIC_MIMES.includes(mime) || mime === 'text/plain') {
    if (VIDEO_EXTS.includes(fileExt)) media = 'video';
    else if (AUDIO_EXTS.includes(fileExt)) media = 'audio';
  }
  if (!media) return null;

  // Small files are usually UI sounds, previews or ad pixels.
  if (!r.allowSmall && size != null) {
    const min = media === 'audio' ? 150 * 1024 : 400 * 1024;
    if (size < min) return null;
  }
  let outExt = fileExt;
  if (!outExt || (!VIDEO_EXTS.includes(outExt) && !AUDIO_EXTS.includes(outExt))) {
    outExt = mimeToExt(mime) || (media === 'audio' ? 'mp3' : 'mp4');
  }
  return { kind: 'file', mime, ext: outExt, size, media, filename: cdName };
}

export function mimeToExt(mime) {
  return {
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv', 'video/quicktime': 'mov', 'video/x-flv': 'flv',
    'video/x-msvideo': 'avi', 'video/x-ms-wmv': 'wmv', 'video/3gpp': '3gp', 'video/ogg': 'ogv', 'video/mpeg': 'mpg',
    'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/aac': 'aac', 'audio/ogg': 'ogg',
    'audio/opus': 'opus', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav', 'audio/flac': 'flac', 'audio/webm': 'weba',
    'audio/x-flac': 'flac', 'application/ogg': 'ogg', 'application/mp4': 'mp4',
  }[mime] || '';
}

const SKIP_HEADERS = new Set([
  'host', 'connection', 'content-length', 'range', 'accept-encoding', 'if-range', 'if-modified-since', 'if-none-match',
  'upgrade-insecure-requests', 'cache-control', 'pragma', 'priority', 'te', 'keep-alive', 'proxy-connection',
  'transfer-encoding', 'expect', 'upgrade', 'accept', 'user-agent', 'content-type', 'dnt',
]);

/** Keeps request headers worth replaying (Referer, Origin, Cookie, Authorization, custom X-* …). */
export function filterReplayHeaders(requestHeaders) {
  const out = [];
  for (const { name, value } of requestHeaders || []) {
    const k = String(name).toLowerCase();
    if (SKIP_HEADERS.has(k) || k.startsWith('sec-') || k.startsWith(':')) continue;
    if (value == null) continue;
    out.push([name, String(value)]);
  }
  return out;
}
