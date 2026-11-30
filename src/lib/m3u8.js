// HLS playlist parser (RFC 8216 + common extensions).

import { resolveUrl } from './util.js';

// Key formats that indicate real DRM (as opposed to clear-key AES-128 / SAMPLE-AES with an
// openly served key, which ordinary HLS players and ffmpeg decrypt themselves).
const DRM_KEYFORMATS = [
  'com.apple.streamingkeydelivery', // FairPlay
  'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed', // Widevine
  'urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95', // PlayReady
  'com.microsoft.playready',
  'urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e', // W3C ClearKey via EME
  'urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2', // FairPlay (uuid form)
];

/** Parses an attribute list: KEY=VALUE,KEY="quoted, value",... */
export function parseAttributes(str) {
  const out = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/gi;
  let m;
  while ((m = re.exec(str))) {
    let v = m[2];
    if (v.startsWith('"')) v = v.slice(1, -1);
    out[m[1].toUpperCase()] = v;
  }
  return out;
}

function parseResolution(s) {
  const m = /^(\d+)x(\d+)$/i.exec(s || '');
  return m ? { width: +m[1], height: +m[2] } : null;
}

function parseByteRange(s, prevEnd) {
  // "<n>[@<o>]"
  const m = /^(\d+)(?:@(\d+))?$/.exec((s || '').trim());
  if (!m) return null;
  const length = +m[1];
  const offset = m[2] != null ? +m[2] : prevEnd ?? 0;
  return { length, offset };
}

export function isDrmKey(key) {
  if (!key || key.method === 'NONE') return false;
  const fmt = (key.keyformat || 'identity').toLowerCase();
  if (DRM_KEYFORMATS.includes(fmt)) return true;
  if (/^skd:/i.test(key.uri || '')) return true;
  if (key.method === 'SAMPLE-AES-CTR' || key.method === 'SAMPLE-AES-CENC') return true;
  if (key.uri && /^data:text\/plain;base64,/i.test(key.uri) && fmt !== 'identity') return true;
  return false;
}

/**
 * @param {string} text
 * @param {string} baseUrl
 */
export function parseM3U8(text, baseUrl) {
  if (typeof text !== 'string' || !/^\s*(﻿)?#EXTM3U/.test(text)) {
    throw new Error('Not an M3U8 playlist');
  }
  const lines = text.split(/\r?\n/);
  const isMaster = lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'));
  return isMaster ? parseMaster(lines, baseUrl) : parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const media = [];
  const iframes = [];
  const sessionKeys = [];
  let pending = null;
  let independentSegments = false;
  for (let raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttributes(line.slice(18));
      pending = {
        bandwidth: +a.BANDWIDTH || 0,
        averageBandwidth: +a['AVERAGE-BANDWIDTH'] || 0,
        resolution: parseResolution(a.RESOLUTION),
        codecs: a.CODECS || '',
        frameRate: a['FRAME-RATE'] ? parseFloat(a['FRAME-RATE']) : null,
        audio: a.AUDIO || null,
        video: a.VIDEO || null,
        subtitles: a.SUBTITLES || null,
        closedCaptions: a['CLOSED-CAPTIONS'] || null,
        hdcp: a['HDCP-LEVEL'] || null,
        videoRange: a['VIDEO-RANGE'] || null,
      };
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice(13));
      media.push({
        type: (a.TYPE || '').toUpperCase(),
        groupId: a['GROUP-ID'] || '',
        language: a.LANGUAGE || '',
        assocLanguage: a['ASSOC-LANGUAGE'] || '',
        name: a.NAME || '',
        default: a.DEFAULT === 'YES',
        autoselect: a.AUTOSELECT === 'YES',
        forced: a.FORCED === 'YES',
        characteristics: a.CHARACTERISTICS || '',
        channels: a.CHANNELS || '',
        uri: a.URI ? resolveUrl(a.URI, baseUrl) : null,
      });
    } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      const a = parseAttributes(line.slice(26));
      if (a.URI) iframes.push({ uri: resolveUrl(a.URI, baseUrl), bandwidth: +a.BANDWIDTH || 0, resolution: parseResolution(a.RESOLUTION) });
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      const a = parseAttributes(line.slice(19));
      sessionKeys.push({ method: a.METHOD, uri: a.URI || null, keyformat: a.KEYFORMAT || '' });
    } else if (line === '#EXT-X-INDEPENDENT-SEGMENTS') {
      independentSegments = true;
    } else if (!line.startsWith('#') && pending) {
      pending.uri = resolveUrl(line, baseUrl);
      variants.push(pending);
      pending = null;
    }
  }
  const drm = sessionKeys.some(isDrmKey);
  return { type: 'master', variants, media, iframes, sessionKeys, drm, independentSegments };
}

function parseMedia(lines, baseUrl) {
  const segments = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let discontinuitySequence = 0;
  let endList = false;
  let playlistType = null;
  let key = null;
  let map = null;
  let duration = null;
  let title = '';
  let byterange = null;
  let discontinuity = false;
  let programDateTime = null;
  let gap = false;
  const lastEndByUri = new Map();
  const keys = [];
  let iframesOnly = false;

  for (let raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const v = line.slice(8);
      const c = v.indexOf(',');
      duration = parseFloat(c >= 0 ? v.slice(0, c) : v) || 0;
      title = c >= 0 ? v.slice(c + 1) : '';
    } else if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.slice(22)) || 0;
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.slice(22), 10) || 0;
    } else if (line.startsWith('#EXT-X-DISCONTINUITY-SEQUENCE:')) {
      discontinuitySequence = parseInt(line.slice(30), 10) || 0;
    } else if (line === '#EXT-X-ENDLIST') {
      endList = true;
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.slice(21).trim().toUpperCase();
    } else if (line === '#EXT-X-I-FRAMES-ONLY') {
      iframesOnly = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttributes(line.slice(11));
      const method = (a.METHOD || 'NONE').toUpperCase();
      key = method === 'NONE' ? null : {
        method,
        uri: a.URI ? (a.URI.startsWith('data:') || a.URI.startsWith('skd:') ? a.URI : resolveUrl(a.URI, baseUrl)) : null,
        iv: a.IV || null,
        keyformat: a.KEYFORMAT || '',
        keyformatVersions: a.KEYFORMATVERSIONS || '',
      };
      if (key) keys.push(key);
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttributes(line.slice(11));
      const uri = resolveUrl(a.URI, baseUrl);
      map = { uri, byterange: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null, key };
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      byterange = line.slice(17);
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      programDateTime = line.slice(25);
    } else if (line === '#EXT-X-GAP') {
      gap = true;
    } else if (!line.startsWith('#')) {
      const uri = resolveUrl(line, baseUrl);
      let br = null;
      if (byterange) {
        br = parseByteRange(byterange, lastEndByUri.get(uri));
        if (br) lastEndByUri.set(uri, br.offset + br.length);
      }
      segments.push({
        uri,
        duration: duration ?? targetDuration,
        title,
        byterange: br,
        key,
        map,
        discontinuity,
        programDateTime,
        gap,
        seq: mediaSequence + segments.length,
      });
      duration = null; title = ''; byterange = null; discontinuity = false; programDateTime = null; gap = false;
    }
  }

  const totalDuration = segments.reduce((s, x) => s + (x.duration || 0), 0);
  const drm = keys.some(isDrmKey);
  const encrypted = keys.length > 0;
  const live = !endList && playlistType !== 'VOD';
  const first = segments[0];
  let container = 'ts';
  if (first?.map || /\.(m4s|mp4|m4v|m4a|cmfv|cmfa|fmp4)(\?|$)/i.test(first?.uri || '')) container = 'fmp4';
  else if (/\.(aac|adts)(\?|$)/i.test(first?.uri || '')) container = 'aac';
  else if (/\.(mp3)(\?|$)/i.test(first?.uri || '')) container = 'mp3';
  else if (/\.(vtt|webvtt)(\?|$)/i.test(first?.uri || '')) container = 'vtt';

  return {
    type: 'media',
    targetDuration,
    mediaSequence,
    discontinuitySequence,
    endList,
    playlistType,
    live,
    iframesOnly,
    segments,
    totalDuration,
    keys,
    encrypted,
    drm,
    container,
  };
}

/** Parses a CODECS attribute into { video, audio } codec families. */
export function splitCodecs(codecs) {
  const list = String(codecs || '').split(',').map((s) => s.trim()).filter(Boolean);
  const video = list.find((c) => /^(avc|hvc|hev|vp0?8|vp0?9|av01|dvh|dvhe|mp4v)/i.test(c)) || null;
  const audio = list.find((c) => /^(mp4a|ac-3|ec-3|opus|vorbis|flac|mp3|alac|dts)/i.test(c)) || null;
  return { video, audio, list };
}
