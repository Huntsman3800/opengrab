// Job runners. Each runner downloads the job's streams and returns the final Blob + extension.

import { HeaderScope, fetchRanged, probeSize, fetchText, fetchBytes } from './net.js';
import { TempFile } from './tempfs.js';
import { downloadHls, downloadHlsSubtitles, DrmError } from './hls.js';
import { downloadDashStream } from './dash.js';
import { finalize, outputContainer } from './finalize.js';
import { toVtt } from './vtt.js';
import { parseMPD } from '../lib/mpd.js';
import { uid, hostnameOf, isAbort } from '../lib/util.js';

export { DrmError };

function needsConversion(job) {
  const o = job.output || {};
  if (o.audioOnly) return true;
  if (o.mkv && job.ext !== 'mkv') return true;
  if (job.subs?.length) return true;
  return false;
}

/** Whether a "file" job can go straight to the browser's download manager. */
export function canDownloadNatively(job) {
  return job.type === 'file' && !needsConversion(job) && !job.youtube && !job.forceFetch;
}

async function fetchSubs(job, scope, signal) {
  const out = [];
  for (const s of job.subs || []) {
    try {
      let text;
      if (s.kind === 'hls') text = await downloadHlsSubtitles(s.url, { scope, signal });
      else text = new TextDecoder().decode(await fetchBytes(s.url, { scope, signal, retries: 2 }));
      out.push({ text: toVtt(text), lang: s.lang, name: s.name });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      console.warn('Subtitle download failed', s, e);
    }
  }
  return out;
}

/**
 * Runs a job's parallel downloads (video + audio). The first failure cancels the others and waits
 * for them to clean up, so nothing keeps downloading after the job has failed; the error that
 * caused it is the one reported. Each entry is `(signal) => Promise` or null.
 */
async function together(signal, tasks) {
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  try {
    const running = tasks.map((t) => (t ? Promise.resolve().then(() => t(ctrl.signal)) : Promise.resolve(null)));
    running.forEach((p) => p.catch(() => ctrl.abort()));
    const settled = await Promise.allSettled(running);
    const failed = settled.find((s) => s.status === 'rejected' && !isAbort(s.reason)) || settled.find((s) => s.status === 'rejected');
    if (failed) {
      for (const s of settled) if (s.status === 'fulfilled') await s.value?.sink?.discard();
      throw failed.reason;
    }
    return settled.map((s) => s.value);
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}

function makeScope(job) {
  return new HeaderScope(job.headers || [], job.originHost || hostnameOf(job.url || job.pageUrl), { perHost: job.perHost || {}, credentials: job.credentials });
}

async function downloadFile(url, { size, scope, signal, onBytes, label, chunkSize, parallel, rangeMode }) {
  const sink = await TempFile.create(`${uid()}-${label}`);
  try {
    let total = size;
    let ranges = true;
    if (!total) {
      const p = await probeSize(url, { scope, signal });
      total = p.size; ranges = p.ranges;
    }
    if (rangeMode === 'query' && total) {
      // YouTube-style: &range=a-b query parameter, sequential-ish chunks.
      const cs = chunkSize || (10 << 20);
      for (let s = 0; s < total; s += cs * parallel) {
        const batch = [];
        for (let k = 0; k < parallel && s + k * cs < total; k++) {
          const a = s + k * cs;
          const b = Math.min(total, a + cs) - 1;
          const sep = url.includes('?') ? '&' : '?';
          batch.push(fetchBytes(`${url}${sep}range=${a}-${b}`, { scope, signal, onBytes, retries: 5 }));
        }
        for (const bytes of await Promise.all(batch)) await sink.write(bytes);
      }
    } else {
      await fetchRanged(url, { size: ranges ? total : null, sink, scope, signal, onBytes, parallel: parallel || 3, chunkSize: chunkSize || (8 << 20) });
    }
    const file = await sink.close();
    return { file, sink };
  } catch (e) {
    await sink.discard();
    throw e;
  }
}

/**
 * Runs a job. ctx: { signal, stop, onBytes(n), progress({ratio, phase, duration}) }
 * Returns { blob, ext, cleanup, warning }.
 */
export async function runJob(job, ctx) {
  const scope = makeScope(job);
  const sinks = [];
  const cleanupAll = async () => {
    await scope.release();
    for (const s of sinks) await s.discard();
  };
  try {
    const result = await runInner(job, ctx, scope, sinks);
    const userCleanup = result.cleanup;
    result.cleanup = async () => { await userCleanup?.(); await cleanupAll(); };
    return result;
  } catch (e) {
    await cleanupAll();
    throw e;
  }
}

async function runInner(job, ctx, scope, sinks) {
  const { signal, stop, onBytes } = ctx;
  const output = job.output || {};
  const progress = (p) => ctx.progress(p);

  async function finish(video, audio, extra = {}) {
    const subs = output.audioOnly ? [] : await fetchSubs(job, scope, signal);
    const dur = job.duration || extra.duration || null;
    progress({ phase: 'finalizing', ratio: 0 });
    try {
      const r = await finalize({
        video, audio, subs, output, title: job.title, duration: dur, signal,
        onProgress: (ratio) => progress({ phase: 'finalizing', ratio }),
      });
      return { blob: r.blob, ext: r.ext, cleanup: r.cleanup, warning: extra.warning };
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      // Fall back to the raw stream so the user still gets their video.
      console.warn('FFmpeg failed, saving raw stream', e);
      const ext = { ts: 'ts', fmp4: 'mp4', aac: 'aac', webm: 'webm', mp4: 'mp4', mkv: 'mkv', mp3: 'mp3', m4a: 'm4a' }[video.container] || 'bin';
      return {
        blob: video.blob,
        ext,
        extraFiles: audio ? [{ blob: audio.blob, ext: { fmp4: 'm4a', mp4: 'm4a', webm: 'weba', ts: 'ts', aac: 'aac' }[audio.container] || 'audio', suffix: ' (audio)' }] : [],
        warning: `Saved without conversion: ${String(e.message).split('\n')[0]}`,
      };
    }
  }

  switch (job.type) {
    case 'file': {
      const r = await downloadFile(job.url, {
        size: job.size, scope, signal, label: 'file',
        onBytes: (n) => { onBytes(n); },
        chunkSize: job.chunkSize, parallel: job.youtube ? 2 : 3, rangeMode: job.youtube ? 'query' : null,
      });
      sinks.push(r.sink);
      if (!needsConversion(job)) return { blob: r.file, ext: job.ext || 'mp4' };
      return finish({ blob: r.file, container: job.ext, codecs: job.codecs || '' }, null);
    }

    case 'av': {
      const wantVideo = !output.audioOnly && job.video;
      const [v, a] = await together(signal, [
        wantVideo ? (sig) => downloadFile(job.video.url, {
          size: job.video.size, scope, signal: sig, onBytes, label: 'video',
          chunkSize: job.chunkSize, parallel: job.youtube ? 2 : 3, rangeMode: job.youtube ? 'query' : null,
        }) : null,
        job.audio ? (sig) => downloadFile(job.audio.url, {
          size: job.audio.size, scope, signal: sig, onBytes, label: 'audio',
          chunkSize: job.chunkSize, parallel: job.youtube ? 2 : 3, rangeMode: job.youtube ? 'query' : null,
        }) : null,
      ]);
      if (v) sinks.push(v.sink);
      if (a) sinks.push(a.sink);
      const vIn = v ? { blob: v.file, container: job.video.container, codecs: job.video.codecs } : null;
      const aIn = a ? { blob: a.file, container: job.audio.container, codecs: job.audio.codecs } : null;
      if (!vIn && aIn) return finish(aIn, null);
      if (!vIn) throw new Error('Nothing to download');
      return finish(vIn, aIn);
    }

    case 'hls': {
      const state = { v: 0, a: 0 };
      const report = () => {
        const r = job.audioPlaylist && !output.audioOnly ? state.v * 0.85 + state.a * 0.15 : state.v;
        progress({ phase: 'downloading', ratio: r, duration: state.dur });
      };
      const mainUrl = output.audioOnly && job.audioPlaylist ? job.audioPlaylist : job.playlist;
      const withAudio = job.audioPlaylist && !output.audioOnly;
      const [v, a] = await together(signal, [
        (sig) => downloadHls({
          // YouTube throttles bursts of HLS segment requests: fewer at a time.
          url: mainUrl, scope, signal: sig, stop, onBytes, concurrency: job.concurrency || (job.youtube ? 4 : 6), label: withAudio ? 'video' : 'stream',
          onProgress: (p) => { state.v = p.ratio ?? 0; state.dur = p.duration; if (p.ratio == null) progress({ phase: 'recording', ratio: null, duration: p.duration }); else report(); },
        }),
        withAudio ? (sig) => downloadHls({
          url: job.audioPlaylist, scope, signal: sig, stop, onBytes, concurrency: job.youtube ? 2 : 3, label: 'audio',
          onProgress: (p) => { state.a = p.ratio ?? 0; if (p.ratio != null) report(); },
        }) : null,
      ]);
      sinks.push(v.sink);
      if (a) sinks.push(a.sink);
      const skipped = (v.skipped || 0) + (a?.skipped || 0);
      const warning = skipped ? `${skipped} broken segment(s) skipped` : undefined;
      return finish(
        { blob: v.file, container: v.container, codecs: job.codecs || '', sampleAes: v.sampleAes },
        a ? { blob: a.file, container: a.container, codecs: job.audioCodecs || '' } : null,
        { duration: v.duration, warning },
      );
    }

    case 'dash': {
      const text = job.manifestText || await fetchText(job.mpdUrl, { scope, signal, cache: 'no-store' });
      const mpd = parseMPD(text, job.mpdUrl || job.pageUrl);
      if (mpd.drm) throw new DrmError();
      if (mpd.live) throw new Error('Live DASH streams are not supported yet');
      const v = output.audioOnly ? null : (mpd.video.find((s) => s.id === job.videoId) || [...mpd.video].sort((a, b) => b.bandwidth - a.bandwidth)[0]);
      const a = mpd.audio.find((s) => s.id === job.audioId) || [...mpd.audio].sort((x, y) => y.bandwidth - x.bandwidth)[0];
      const st = { v: 0, a: 0 };
      const report = () => progress({ phase: 'downloading', ratio: v && a ? st.v * 0.85 + st.a * 0.15 : (v ? st.v : st.a) });
      // Segment links can expire during a long download: re-read the manifest for fresh ones.
      const refreshFor = (rep) => (job.mpdUrl ? async () => {
        const fresh = parseMPD(await fetchText(job.mpdUrl, { scope, signal, cache: 'no-store', retries: 2 }), job.mpdUrl);
        return [...fresh.video, ...fresh.audio].find((s) => s.id === rep.id && s.bandwidth === rep.bandwidth) || null;
      } : null);
      const [vr, ar] = await together(signal, [
        v ? (sig) => downloadDashStream({ stream: v, scope, signal: sig, stop, onBytes, label: 'video', refresh: refreshFor(v), onProgress: (p) => { st.v = p.ratio; report(); } }) : null,
        a ? (sig) => downloadDashStream({ stream: a, scope, signal: sig, stop, onBytes, label: 'audio', concurrency: 3, refresh: refreshFor(a), onProgress: (p) => { st.a = p.ratio; report(); } }) : null,
      ]);
      if (vr) sinks.push(vr.sink);
      if (ar) sinks.push(ar.sink);
      const dashSkipped = (vr?.skipped || 0) + (ar?.skipped || 0);
      const dashWarning = dashSkipped ? `${dashSkipped} broken segment(s) skipped` : undefined;
      const cont = (s) => (/webm/.test(s.mimeType) ? 'webm' : 'fmp4');
      if (!vr && ar) return finish({ blob: ar.file, container: cont(a), codecs: a.codecs }, null, { duration: mpd.duration, warning: dashWarning });
      if (!vr) throw new Error('No playable streams in manifest');
      // DASH text tracks (WebVTT files) become subtitle inputs.
      if (!job.subs?.length && job.dashSubs) {
        job.subs = mpd.text.filter((t) => /vtt/.test(t.mimeType) && t.segments.single).map((t) => ({ url: t.segments.media[0].url, lang: t.lang, name: t.label, kind: 'vtt' }));
      }
      return finish(
        { blob: vr.file, container: cont(v), codecs: v.codecs },
        ar ? { blob: ar.file, container: cont(a), codecs: a.codecs } : null,
        { duration: mpd.duration, warning: dashWarning },
      );
    }

    default:
      throw new Error(`Unknown job type ${job.type}`);
  }
}

export { outputContainer };
