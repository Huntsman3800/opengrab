// DASH stream downloader: fetches one Representation (init + media segments, or a single
// self-contained file) into one file. Segment failures follow the same rules as HLS (see hls.js):
// the first media segment is checked on its own, expired links are replaced from a re-fetched
// manifest, network hiccups are waited out, and a stream whose segments keep failing stops early
// with the reason.

import { fetchBytes, fetchRanged, probeSize, runParallel } from './net.js';
import { TempFile } from './tempfs.js';
import { uid, resolveUrl, isAbort, pause } from '../lib/util.js';
import { fillTemplate } from '../lib/mpd.js';
import { SegmentError, segmentDataError, failureInfo, failureHint, FailureTracker, TRANSIENT_WAITS, maxWaits, textKind } from './segments.js';
import { logger } from '../lib/log.js';

const LOG = logger('dash');

/** A response that is an error page (or empty) rather than media. */
function checkMedia(bytes, response) {
  if (!bytes?.byteLength || textKind(bytes)) throw segmentDataError(bytes, { response });
  return bytes;
}

/**
 * @param {object} p
 * @param {() => Promise<object|null>} [p.refresh] re-reads the manifest and returns this
 *   Representation again (with fresh segment links), or null.
 */
export async function downloadDashStream({ stream, scope, signal, stop, onBytes, onProgress, concurrency = 6, label = 'stream', refresh = null }) {
  const sink = await TempFile.create(`${uid()}-${label}`);
  let skipped = 0;
  try {
    const seg = stream.segments;
    if (seg.single) {
      const url = seg.media[0].url;
      const { size } = await probeSize(url, { scope, signal });
      let got = 0;
      await fetchRanged(url, {
        size, sink, scope, signal, stop, parallel: 2, chunkSize: 8 << 20,
        onBytes: (n) => { got += n; onBytes?.(n); if (size) onProgress?.({ ratio: Math.min(1, got / size) }); },
      });
    } else {
      if (seg.init) {
        const r = seg.init.range ? { start: seg.init.range.start, end: seg.init.range.end } : null;
        let init;
        try {
          let response = null;
          init = checkMedia(await fetchBytes(seg.init.url, { range: r, scope, signal, onBytes, onResponse: (x) => { response = x; } }), response);
        } catch (e) {
          if (isAbort(e) || signal?.aborted) throw e;
          const info = failureInfo(e);
          LOG.warn(`${label}: initialization segment failed — ${info.text}`, { url: seg.init.url, status: info.status || undefined, ...e.detail });
          throw new SegmentError(`The ${label} stream's initialization segment couldn't be downloaded: ${info.text}.${failureHint(info)}`, { status: info.status, code: info.code, url: seg.init.url });
        }
        await sink.write(init);
      }
      if (seg.unbounded) {
        // Length unknown: fetch numbered segments until the server says there are no more.
        const u = seg.unbounded;
        for (let k = 0; k < 200000 && !stop?.stopped; k++) {
          const number = u.startNumber + k;
          const url = resolveUrl(fillTemplate(u.template, { RepresentationID: u.repId, Bandwidth: u.bandwidth, Number: number, Time: u.pto + k * u.duration }), u.base);
          let b;
          try {
            let response = null;
            b = checkMedia(await fetchBytes(url, { scope, signal, onBytes, retries: 2, onResponse: (x) => { response = x; } }), response);
          } catch (e) {
            if (e.name === 'AbortError' || signal?.aborted) throw e;
            if (k > 0 && (e.status === 404 || e.status === 410 || e.status === 416)) break; // past the end
            const info = failureInfo(e);
            throw new SegmentError(`${k ? `Segment ${k + 1}` : 'The first segment'} of the ${label} stream couldn't be downloaded: ${info.text}.${failureHint(info)}`, { status: info.status, code: info.code, url });
          }
          await sink.write(b);
          onProgress?.({ ratio: null });
        }
      }
      const media = seg.media;
      if (media.length) skipped = await downloadSegments({ media, sink, scope, signal, stop, onBytes, onProgress, concurrency, label, refresh });
    }
    if (sink.size === 0) throw new Error('No data received');
    const file = await sink.close();
    return { file, sink, skipped };
  } catch (e) {
    await sink.discard();
    throw e;
  }
}

async function downloadSegments({ media, sink, scope, signal, stop, onBytes, onProgress, concurrency, label, refresh }) {
  const fails = new FailureTracker({ label, total: media.length, log: LOG });
  let current = media;
  const results = new Map();
  let nextWrite = 0;
  let done = 0;
  let writing = Promise.resolve();
  const flush = () => {
    writing = writing.then(async () => {
      while (results.has(nextWrite)) {
        const b = results.get(nextWrite);
        results.delete(nextWrite);
        if (b) await sink.write(b);
        nextWrite++;
      }
    });
    return writing;
  };
  const get = async (m, sig) => {
    let response = null;
    const b = await fetchBytes(m.url, { range: m.range ? { start: m.range.start, end: m.range.end } : null, scope, signal: sig, onBytes, onResponse: (x) => { response = x; } });
    return checkMedia(b, response);
  };
  const progress = () => { done++; onProgress?.({ ratio: done / media.length }); };

  // Expired links (long downloads): re-read the manifest, at most every 15 s.
  let refreshing = null;
  let lastRefresh = 0;
  let refreshes = 0;
  const refreshLinks = () => {
    if (!refresh) return Promise.resolve(false);
    if (refreshing) return refreshing;
    if (refreshes >= 30 || Date.now() - lastRefresh < 15_000) return Promise.resolve(false);
    lastRefresh = Date.now();
    refreshes++;
    refreshing = (async () => {
      try {
        const next = (await refresh())?.segments?.media;
        if (!next || next.length !== media.length) {
          LOG.warn(`${label}: refreshed manifest doesn't match (${next?.length ?? 0} vs ${media.length} segments)`);
          return false;
        }
        const changed = next.some((x, i) => x.url !== current[i].url);
        current = next;
        LOG.info(`${label}: manifest refreshed (${changed ? 'new links' : 'links unchanged'})`);
        return changed;
      } catch (e) {
        if (isAbort(e)) throw e;
        LOG.warn(`${label}: manifest refresh failed: ${e.message}`, { status: e.status });
        return false;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  };

  // The first segment goes alone: a stream that doesn't work fails now, with the reason.
  try {
    results.set(0, await get(current[0], signal));
  } catch (e) {
    if (isAbort(e) || signal?.aborted) throw e;
    const info = failureInfo(e);
    LOG.warn(`${label}: first segment failed — ${info.text}`, { url: current[0].url, status: info.status || undefined, ...e.detail });
    throw new SegmentError(`The first ${label} segment couldn't be downloaded: ${info.text}.${failureHint(info)}`, { status: info.status, code: info.code, url: current[0].url });
  }
  progress();
  await flush();

  await runParallel(media.length, concurrency, async (i, sig) => {
    if (stop?.stopped || i === 0) return;
    let m = current[i];
    let b = null;
    for (let waits = 0, refreshed = false; ;) {
      try {
        b = await get(m, sig);
        fails.success();
        break;
      } catch (e) {
        if (isAbort(e) || sig.aborted) throw e;
        const info = failureInfo(e);
        if (info.refreshable && refresh && !refreshed) {
          refreshed = true;
          await refreshLinks();
          if (current[i].url !== m.url) { m = current[i]; continue; }
        }
        if (waits < maxWaits(info)) {
          await pause(TRANSIENT_WAITS[waits++], sig);
          continue;
        }
        fails.failure(i, info, { url: m.url, ...e.detail });
        fails.check(info, (100 * done) / media.length);
        b = null;
        break;
      }
    }
    results.set(i, b);
    progress();
    await flush();
  }, signal);
  await flush();
  if (fails.count > fails.limit) {
    throw new SegmentError(`Too many broken segments (${fails.count} of ${media.length}, mostly: ${fails.main}).`);
  }
  if (fails.count) LOG.warn(`${label}: finished with ${fails.count} of ${media.length} segments skipped`, { reasons: fails.summary() });
  return fails.count;
}
