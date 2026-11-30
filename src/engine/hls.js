// HLS stream downloader: VOD and live, AES-128 decryption, SAMPLE-AES via FFmpeg,
// in-order assembly of parallel segment downloads, broken-segment skipping.
//
// A long download must never run to 99% and then fail for a reason that was true from the start:
//  - the first segment is downloaded and checked on its own; if it doesn't work, the download
//    stops right away and says why (HTTP status, error page, decryption key…);
//  - the container is decided from the first segment's bytes, not from file extensions or tags;
//  - links that stop working mid-download (expired tokens) are replaced with fresh ones from a
//    re-fetched playlist, and network hiccups are waited out;
//  - a stream whose segments keep failing stops early, with the actual reason.

import { parseM3U8 } from '../lib/m3u8.js';
import { fetchBytes, fetchText, runParallel } from './net.js';
import { TempFile } from './tempfs.js';
import {
  getKey, ivFor, decryptAes128, validateSegment, sniffContainer,
  SegmentError, segmentDataError, failureInfo, failureHint, FailureTracker, TRANSIENT_WAITS, maxWaits,
} from './segments.js';
import { sleep, uid, isAbort, pause } from '../lib/util.js';
import { logger } from '../lib/log.js';

const LOG = logger('hls');

export class DrmError extends Error {
  constructor(msg = 'DRM protected') { super(msg); this.name = 'DrmError'; }
}

const pathOf = (u) => { const q = u.indexOf('?'); return q < 0 ? u : u.slice(0, q); };

/** Picks the variant to download: the same one as before when refreshing, else the best. */
function pickVariant(variants, prev) {
  if (prev) {
    const same = variants.find((v) => pathOf(v.uri) === pathOf(prev.uri))
      || variants.find((v) => v.bandwidth === prev.bandwidth && JSON.stringify(v.resolution) === JSON.stringify(prev.resolution));
    if (same) return same;
  }
  return [...variants].sort((a, b) => (b.bandwidth || 0) - (a.bandwidth || 0))[0];
}

/** Resolves a playlist URL to a media playlist (picks the best variant if given a master). */
export async function loadMediaPlaylist(url, opts, prevVariant = null) {
  let text = await fetchText(url, opts);
  let pl = parseM3U8(text, url);
  let finalUrl = url;
  let variant = null;
  if (pl.type === 'master') {
    if (pl.drm) throw new DrmError();
    variant = pickVariant(pl.variants, prevVariant);
    if (!variant) throw new Error('Empty master playlist');
    finalUrl = variant.uri;
    text = await fetchText(finalUrl, opts);
    pl = parseM3U8(text, finalUrl);
  }
  return { pl, text, url: finalUrl, variant };
}

/**
 * Downloads one HLS media playlist into a single file.
 * @returns {Promise<{file: Blob, container: string, duration: number, skipped: number, sampleAes?: object}>}
 */
export async function downloadHls({ url, scope, signal, stop, onBytes, onProgress, concurrency = 6, label = 'stream' }) {
  const opts = { scope, signal, cache: 'no-store' };
  const first = await loadMediaPlaylist(url, opts);
  let pl = first.pl;
  const playlistUrl = first.url;
  if (pl.drm) throw new DrmError();
  const sampleAes = pl.keys.some((k) => k.method === 'SAMPLE-AES');
  if (sampleAes) return downloadSampleAes({ pl, scope, signal, stop, onBytes, onProgress, concurrency, label });
  if (!pl.segments.length && !pl.live) throw new Error('The playlist has no segments');

  const sink = await TempFile.create(`${uid()}-${label}`);
  let container = pl.container;
  let done = 0;
  let durationDone = 0;
  const totalDuration = pl.live ? 0 : pl.totalDuration;
  const totalCount = pl.live ? 0 : pl.segments.length;
  const fails = new FailureTracker({ label, total: totalCount, log: LOG, live: pl.live });
  LOG.debug(`${label}: ${pl.live ? 'live' : 'VOD'} playlist, ${pl.segments.length} segments, ${Math.round(totalDuration)} s, ${container}${pl.encrypted ? ', AES-128' : ''}`, { url: playlistUrl });

  // Segments are identified by URI (+ byte range), not media sequence number: some live servers
  // reset the sequence number, which would otherwise make the recording stall silently. When
  // every segment has its own path, the query string is ignored, so links whose tokens change on
  // every playlist refresh aren't downloaded twice.
  const seen = new Set();
  let keyByPath = pl.segments.length >= 3 && new Set(pl.segments.map((s) => pathOf(s.uri))).size === pl.segments.length;
  const segKey = (sg) => `${keyByPath ? pathOf(sg.uri) : sg.uri}|${sg.byterange?.offset ?? ''}`;
  const mapKey = (m) => `${pathOf(m.uri)}|${m.byterange?.offset ?? ''}`;
  let lastMapKey = null;
  const initCache = new Map();

  const keyFetcher = (u) => fetchBytes(u, { scope, signal, retries: 3 });

  async function fetchSegment(seg, sig) {
    const range = seg.byterange ? { start: seg.byterange.offset, end: seg.byterange.offset + seg.byterange.length - 1 } : null;
    let response = null;
    let bytes = await fetchBytes(seg.uri, { range, scope, signal: sig, onBytes, retries: 4, onResponse: (r) => { response = r; } });
    let decrypted = false;
    if (seg.key?.method === 'AES-128') {
      let k;
      try {
        k = await getKey(seg.key.uri, keyFetcher);
      } catch (e) {
        if (!isAbort(e)) e.keyError = true;
        throw e;
      }
      bytes = await decryptAes128(bytes, k.key, ivFor(seg.key, seg.seq));
      decrypted = true;
    }
    return { bytes, response, decrypted };
  }

  /** Downloads a segment and returns its usable bytes; throws if it isn't usable media. */
  async function getSegment(seg, sig) {
    const r = await fetchSegment(seg, sig);
    const clean = validateSegment(r.bytes, container);
    if (!clean) throw segmentDataError(r.bytes, r);
    return clean;
  }

  async function fetchInit(map) {
    const id = mapKey(map);
    if (initCache.has(id)) return initCache.get(id);
    const range = map.byterange ? { start: map.byterange.offset, end: map.byterange.offset + map.byterange.length - 1 } : null;
    let bytes = await fetchBytes(map.uri, { range, scope, signal, retries: 4 });
    if (map.key?.method === 'AES-128') {
      const k = await getKey(map.key.uri, keyFetcher);
      bytes = await decryptAes128(bytes, k.key, ivFor(map.key, 0));
    }
    initCache.set(id, bytes);
    return bytes;
  }

  // ---- Fresh links for long downloads -------------------------------------------------------
  // Many CDNs sign segment links with tokens that expire (often after an hour or two). When
  // segments start failing with 401/403/404/410 or an error page, the playlist is fetched again
  // and the remaining segments use its links.
  let current = null; // latest segment list for the VOD batch (same length as the original)
  let refreshing = null;
  let lastRefresh = 0;
  let refreshes = 0;
  function refreshPlaylist() {
    if (refreshing) return refreshing;
    if (pl.live || refreshes >= 30 || Date.now() - lastRefresh < 15_000) return Promise.resolve(false);
    lastRefresh = Date.now();
    refreshes++;
    refreshing = (async () => {
      try {
        let next;
        try {
          next = parseM3U8(await fetchText(playlistUrl, { scope, signal, retries: 2, cache: 'no-store' }), playlistUrl);
        } catch (e) {
          if (isAbort(e) || url === playlistUrl) throw e;
          next = (await loadMediaPlaylist(url, opts, first.variant)).pl; // the media playlist link itself expired
        }
        if (next.type !== 'media' || next.segments.length !== pl.segments.length) {
          LOG.warn(`${label}: refreshed playlist doesn't match (${next.segments?.length ?? 0} vs ${pl.segments.length} segments)`);
          return false;
        }
        const changed = next.segments.some((s, i) => s.uri !== pl.segments[i].uri);
        current = next.segments;
        LOG.info(`${label}: playlist refreshed (${changed ? 'new links' : 'links unchanged'})`);
        return changed;
      } catch (e) {
        if (isAbort(e)) throw e;
        LOG.warn(`${label}: playlist refresh failed: ${e.message}`, { status: e.status });
        return false;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }

  const percent = () => (totalDuration ? (100 * durationDone) / totalDuration : totalCount ? (100 * done) / totalCount : null);

  async function processBatch(segments, isFirstBatch, isVodBatch = false) {
    const results = new Map();
    let nextWrite = 0;
    let writing = Promise.resolve();
    const write = () => {
      writing = writing.then(async () => {
        while (results.has(nextWrite)) {
          const { seg, bytes } = results.get(nextWrite);
          results.delete(nextWrite);
          if (bytes) {
            if (seg.map && mapKey(seg.map) !== lastMapKey) {
              let init;
              try {
                init = await fetchInit(seg.map);
              } catch (e) {
                if (isAbort(e)) throw e;
                const info = failureInfo(e);
                throw new SegmentError(`The stream's initialization segment couldn't be downloaded: ${info.text}.${failureHint(info)}`, { status: info.status, code: info.code, url: seg.map.uri });
              }
              await sink.write(init);
              lastMapKey = mapKey(seg.map);
            }
            await sink.write(bytes);
          }
          nextWrite++;
          done++;
          durationDone += seg.duration || 0;
          onProgress?.({
            ratio: totalDuration ? Math.min(1, durationDone / totalDuration) : totalCount ? done / totalCount : null,
            duration: durationDone,
            segments: done,
          });
        }
      });
      return writing;
    };
    const segAt = (i) => (isVodBatch && current ? current[i] : segments[i]);

    // The first segment goes alone: it settles the container, and a stream that doesn't work at
    // all fails here — in seconds, with the reason — instead of after every segment was tried.
    const pre = new Set();
    if (isFirstBatch) {
      const k = segments.findIndex((s) => !s.gap);
      if (k >= 0) {
        const seg = segAt(k);
        let bytes;
        try {
          const r = await fetchSegment(seg, signal);
          const sniffed = sniffContainer(r.bytes);
          if (sniffed && sniffed !== container) {
            LOG.info(`${label}: segments are ${sniffed}, not ${container} as the playlist suggests`);
            container = sniffed;
          }
          bytes = validateSegment(r.bytes, container);
          if (!bytes) throw segmentDataError(r.bytes, r);
        } catch (e) {
          if (isAbort(e) || signal?.aborted) throw e;
          const info = failureInfo(e);
          LOG.warn(`${label}: first segment failed — ${info.text}`, { url: seg.uri, status: info.status || undefined, ...e.detail });
          const which = label === 'video' || label === 'audio' ? `${label} ` : '';
          throw new SegmentError(`The first ${which}segment couldn't be downloaded: ${info.text}.${failureHint(info)}`, { status: info.status, code: info.code, url: seg.uri });
        }
        for (let g = 0; g < k; g++) { results.set(g, { seg: segments[g], bytes: null }); pre.add(g); }
        results.set(k, { seg, bytes });
        pre.add(k);
        await write();
      }
    }

    // The rest in parallel, written in order; a fatal error stops every worker.
    let taken = 0;
    await runParallel(segments.length, concurrency, async (i, sig) => {
      if (stop?.stopped) return;
      taken = Math.max(taken, i + 1);
      if (pre.has(i)) return;
      let seg = segAt(i);
      let bytes = null;
      if (!seg.gap) {
        for (let waits = 0, refreshed = false; ;) {
          try {
            bytes = await getSegment(seg, sig);
            fails.success();
            break;
          } catch (e) {
            if (isAbort(e) || sig.aborted) throw e;
            const info = failureInfo(e);
            if (info.refreshable && isVodBatch && !refreshed) {
              refreshed = true;
              await refreshPlaylist();
              const fresh = segAt(i);
              if (fresh.uri !== seg.uri || fresh.key?.uri !== seg.key?.uri) { seg = fresh; continue; }
            }
            if (waits < maxWaits(info)) {
              await pause(TRANSIENT_WAITS[waits++], sig);
              continue;
            }
            fails.failure(i, info, { url: seg.uri, ...e.detail });
            fails.check(info, percent());
            bytes = null;
            break;
          }
        }
      }
      results.set(i, { seg, bytes });
      await write();
    }, signal);
    await write();
    // Segments skipped because "Stop" was pressed stay unseen, so they aren't counted as done.
    for (let i = taken; i < segments.length; i++) seen.delete(segKey(segments[i]));
  }

  try {
    if (!pl.live) {
      // VOD: every listed segment, in order (a segment listed twice is downloaded twice).
      await processBatch(pl.segments, true, true);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    }
    let segments = pl.segments;
    let firstBatch = true;
    let maxSeq = -1;
    while (pl.live) {
      const fresh = segments.filter((sg) => !seen.has(segKey(sg)));
      fresh.forEach((sg) => { seen.add(segKey(sg)); if (sg.seq > maxSeq) maxSeq = sg.seq; });
      if (fresh.length) {
        await processBatch(fresh, firstBatch);
        firstBatch = false;
      }
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      if (stop?.stopped) break;
      // Live: poll for new segments.
      const wait = Math.max(1000, (pl.targetDuration || 4) * 500);
      for (let t = 0; t < wait && !stop?.stopped && !signal?.aborted; t += 250) await sleep(250);
      if (stop?.stopped) break;
      try {
        const text = await fetchText(playlistUrl, { scope, signal, retries: 6, cache: 'no-store' });
        pl = parseM3U8(text, playlistUrl);
        segments = pl.segments;
        if (keyByPath && new Set(segments.map((s) => pathOf(s.uri))).size !== segments.length) {
          // Paths aren't unique after all: switch to full links, keeping what was already recorded.
          const was = segments.filter((s) => seen.has(segKey(s)) && s.seq <= maxSeq);
          keyByPath = false;
          was.forEach((s) => seen.add(segKey(s)));
        }
        if (pl.endList || !pl.live) {
          const rest = segments.filter((sg) => !seen.has(segKey(sg)));
          rest.forEach((sg) => seen.add(segKey(sg)));
          if (rest.length) await processBatch(rest, firstBatch);
          break;
        }
      } catch (e) {
        if (e.name === 'AbortError') throw e;
        if (e.name === 'SegmentError') throw e;
        // Transient playlist error on a live stream: keep trying until stopped.
      }
    }
    if (fails.count > fails.limit) {
      throw new SegmentError(`Too many broken segments (${fails.count} of ${totalCount}, mostly: ${fails.main}).`);
    }
    if (sink.size === 0) throw new Error('No data received');
    if (fails.count) LOG.warn(`${label}: finished with ${fails.count} of ${done} segments skipped`, { reasons: fails.summary() });
    else LOG.debug(`${label}: all ${done} segments downloaded (${container})`);
    const file = await sink.close();
    return { file, container, duration: durationDone, skipped: fails.count, sink };
  } catch (e) {
    await sink.discard();
    throw e;
  }
}

/**
 * SAMPLE-AES (clear key): download segments verbatim into one file and build a local playlist
 * with byte ranges + local key files, so FFmpeg's HLS demuxer performs the sample decryption.
 */
async function downloadSampleAes({ pl, scope, signal, stop, onBytes, onProgress, concurrency, label }) {
  const sink = await TempFile.create(`${uid()}-${label}-saes`);
  const keyFiles = new Map(); // uri -> { name, raw }
  const lines = ['#EXTM3U', '#EXT-X-VERSION:4', `#EXT-X-TARGETDURATION:${Math.ceil(pl.targetDuration || 10)}`, `#EXT-X-MEDIA-SEQUENCE:${pl.mediaSequence}`];
  const segs = pl.segments;
  let done = 0;
  let durationDone = 0;
  const keyFetcher = (u) => fetchBytes(u, { scope, signal, retries: 3 });
  try {
    for (const k of pl.keys) {
      if (k.uri && !keyFiles.has(k.uri)) {
        let raw;
        try {
          ({ raw } = await getKey(k.uri, keyFetcher));
        } catch (e) {
          if (isAbort(e)) throw e;
          e.keyError = true;
          const info = failureInfo(e);
          throw new SegmentError(`The stream can't be decrypted: ${info.text}.${failureHint(info)}`, { status: info.status, code: info.code });
        }
        keyFiles.set(k.uri, { name: `key${keyFiles.size}.bin`, raw });
      }
    }
    // Segments are fetched in parallel and appended to the file in order as soon as possible,
    // so memory use stays bounded however long the stream is.
    const results = new Map();
    let nextWrite = 0;
    let offset = 0;
    let lastKey = null;
    let lastMap = null;
    let writing = Promise.resolve();
    const write = () => {
      writing = writing.then(async () => {
        while (results.has(nextWrite)) {
          const b = results.get(nextWrite);
          results.delete(nextWrite);
          const s = segs[nextWrite];
          nextWrite++;
          const mapId = s.map ? `${s.map.uri}|${s.map.byterange?.offset ?? ''}` : null;
          if (s.map && mapId !== lastMap) {
            const r = s.map.byterange ? { start: s.map.byterange.offset, end: s.map.byterange.offset + s.map.byterange.length - 1 } : null;
            const init = await fetchBytes(s.map.uri, { range: r, scope, signal });
            lines.push(`#EXT-X-MAP:URI="media.bin",BYTERANGE="${init.byteLength}@${offset}"`);
            await sink.write(init);
            offset += init.byteLength;
            lastMap = mapId;
          }
          const kid = s.key ? `${s.key.method}|${s.key.uri}|${s.key.iv}` : 'none';
          if (kid !== lastKey) {
            if (s.key) {
              const kf = keyFiles.get(s.key.uri);
              lines.push(`#EXT-X-KEY:METHOD=${s.key.method},URI="${kf.name}"${s.key.iv ? `,IV=${s.key.iv}` : ''}${s.key.keyformat ? `,KEYFORMAT="${s.key.keyformat}"` : ''}`);
            } else {
              lines.push('#EXT-X-KEY:METHOD=NONE');
            }
            lastKey = kid;
          }
          if (s.discontinuity) lines.push('#EXT-X-DISCONTINUITY');
          lines.push(`#EXTINF:${(s.duration || 0).toFixed(6)},`);
          lines.push(`#EXT-X-BYTERANGE:${b.byteLength}@${offset}`);
          lines.push('media.bin');
          await sink.write(b);
          offset += b.byteLength;
        }
      });
      return writing;
    };
    // Every segment is required here (the local playlist indexes them all), so a segment that
    // can't be downloaded stops the download immediately, with the reason.
    await runParallel(segs.length, concurrency, async (i, sig) => {
      if (stop?.stopped) return;
      const s = segs[i];
      const range = s.byterange ? { start: s.byterange.offset, end: s.byterange.offset + s.byterange.length - 1 } : null;
      let bytes;
      try {
        bytes = await fetchBytes(s.uri, { range, scope, signal: sig, onBytes });
      } catch (e) {
        if (isAbort(e) || sig.aborted) throw e;
        const info = failureInfo(e);
        throw new SegmentError(`Segment ${i + 1} of ${segs.length} couldn't be downloaded: ${info.text}.${failureHint(info)}`, { status: info.status, code: info.code, url: s.uri });
      }
      results.set(i, bytes);
      done++;
      durationDone += s.duration || 0;
      onProgress?.({ ratio: done / segs.length, duration: durationDone, segments: done });
      await write();
    }, signal);
    await write();
    if (sink.size === 0) throw new Error('No data received');
    lines.push('#EXT-X-ENDLIST');
    const file = await sink.close();
    return {
      file,
      container: pl.container,
      duration: durationDone,
      skipped: 0,
      sink,
      sampleAes: {
        playlist: new Blob([lines.join('\n') + '\n'], { type: 'application/vnd.apple.mpegurl' }),
        keys: [...keyFiles.values()].map((k) => ({ name: k.name, blob: new Blob([k.raw]) })),
        hexKey: [...keyFiles.values()][0] ? Array.from([...keyFiles.values()][0].raw, (x) => x.toString(16).padStart(2, '0')).join('') : null,
      },
    };
  } catch (e) {
    await sink.discard();
    throw e;
  }
}

/** Downloads a (possibly segmented) WebVTT subtitle playlist and merges it into one file. */
export async function downloadHlsSubtitles(url, { scope, signal }) {
  const text = await fetchText(url, { scope, signal, cache: 'no-store' });
  if (/^\s*WEBVTT/.test(text)) return text;
  const pl = parseM3U8(text, url);
  if (pl.type !== 'media') throw new Error('Unexpected subtitle playlist');
  const parts = [];
  for (const s of pl.segments) {
    try {
      parts.push(new TextDecoder().decode(await fetchBytes(s.uri, { scope, signal, retries: 2 })));
    } catch { /* skip */ }
  }
  const { mergeVtt } = await import('./vtt.js');
  return mergeVtt(parts);
}
