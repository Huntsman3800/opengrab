// Download engine: queue, concurrency, progress, stop/cancel/retry.
// Runs in the offscreen document (Chrome/Edge) or the background page (Firefox).
// Only uses web APIs + runtime messaging, so it works in both places.

import { expose, call, emit } from '../lib/rpc.js';
import { runJob, canDownloadNatively, DrmError } from './jobs.js';
import { SpeedMeter } from './net.js';
import { clearAllTemp } from './tempfs.js';
import { probeMedia } from './probe.js';
import { ytjsResolve } from './ytjs.js';
import { throttle, sleep, isAbort } from '../lib/util.js';
import { joinPath } from '../lib/naming.js';
import { logger } from '../lib/log.js';

const LOG = logger('engine');

const jobs = new Map();
let config = { maxConcurrent: 6, throttleYouTube: true };
const order = [];

const ACTIVE = new Set(['queued', 'downloading', 'finalizing', 'saving', 'recording']);

function snapshot(j) {
  return {
    id: j.id,
    key: j.key,
    itemId: j.spec.itemId,
    tabId: j.spec.tabId,
    pageUrl: j.spec.pageUrl,
    title: j.spec.title,
    thumbnail: j.spec.thumbnail || null,
    filename: j.filename || joinPath(j.spec.directory, j.spec.filename, ''),
    requestedFilename: j.requested || null,
    type: j.spec.type,
    youtube: !!j.spec.youtube,
    live: !!j.spec.live,
    state: j.state,
    phase: j.phase,
    progress: j.progress,
    bytes: j.meter.total,
    totalBytes: j.spec.expectedBytes || null,
    speed: j.state === 'downloading' || j.state === 'recording' ? j.meter.speed : 0,
    recorded: j.recorded || 0,
    error: j.error || null,
    errorKind: j.errorKind || null,
    warning: j.warning || null,
    downloadId: j.downloadId ?? null,
    created: j.created,
    finished: j.finished || null,
    incognito: !!j.spec.incognito,
    size: j.size || null,
  };
}

const publish = throttle(() => {
  const list = order.map((id) => jobs.get(id)).filter(Boolean).map(snapshot);
  emit('jobs', list);
}, 350);

function setState(j, state, extra = {}) {
  j.state = state;
  Object.assign(j, extra);
  publish();
}

function runningCount() {
  let n = 0; let yt = 0;
  for (const j of jobs.values()) {
    if (j.state === 'downloading' || j.state === 'finalizing' || j.state === 'saving' || j.state === 'recording') {
      n++;
      if (j.spec.youtube) yt++;
    }
  }
  return { n, yt };
}

function schedule() {
  for (const id of order) {
    const j = jobs.get(id);
    if (!j || j.state !== 'queued') continue;
    const { n, yt } = runningCount();
    if (n >= config.maxConcurrent) break;
    if (j.spec.youtube && config.throttleYouTube && yt >= 1) continue;
    start(j);
  }
}

async function saveBlob(j, blob, ext, suffix = '') {
  const url = URL.createObjectURL(blob);
  const filename = joinPath(j.spec.directory, j.spec.filename + suffix, ext);
  if (!suffix) j.requested = filename;
  try {
    const done = new Promise((resolve) => { j.onSaved = resolve; });
    const { downloadId } = await call('hub', 'saveFile', {
      jobId: j.id, url, filename, saveAs: !!j.spec.saveAs, incognito: !!j.spec.incognito,
    });
    j.downloadId = downloadId;
    publish();
    const res = await done;
    if (res.state !== 'complete') {
      const err = new Error(res.error === 'USER_CANCELED' ? 'Save cancelled' : `Saving failed (${res.error || res.state})`);
      err.kind = res.error === 'USER_CANCELED' ? 'cancelled' : 'interrupted';
      throw err;
    }
    j.filename = res.filename || filename;
    return res;
  } finally {
    // Give the download manager a moment before revoking (Firefox may still be reading).
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
}

async function runNative(j) {
  j.requested = joinPath(j.spec.directory, j.spec.filename, j.spec.ext || 'mp4');
  const { downloadId } = await call('hub', 'nativeDownload', {
    jobId: j.id,
    url: j.spec.url,
    filename: joinPath(j.spec.directory, j.spec.filename, j.spec.ext || 'mp4'),
    headers: j.spec.headers || [],
    originHost: j.spec.originHost,
    saveAs: !!j.spec.saveAs,
    incognito: !!j.spec.incognito,
  });
  j.downloadId = downloadId;
  let last = 0;
  for (;;) {
    if (j.abort.signal.aborted) {
      await call('hub', 'cancelDownload', downloadId).catch(() => {});
      throw new DOMException('Aborted', 'AbortError');
    }
    const st = await call('hub', 'downloadStatus', downloadId).catch(() => null);
    if (st) {
      if (st.bytesReceived > last) { j.meter.add(st.bytesReceived - last); last = st.bytesReceived; }
      if (st.totalBytes > 0) { j.spec.expectedBytes = st.totalBytes; j.progress = st.bytesReceived / st.totalBytes; }
      if (st.filename) j.filename = st.filename;
      if (st.state === 'complete') return;
      if (st.state === 'interrupted') {
        const err = new Error(st.error === 'USER_CANCELED' ? 'Save cancelled' : `Download interrupted (${st.error})`);
        err.kind = st.error === 'USER_CANCELED' ? 'cancelled' : 'interrupted';
        err.retryFetch = /SERVER_FORBIDDEN|SERVER_UNAUTHORIZED|SERVER_BAD_CONTENT|NETWORK_FAILED|SERVER_FAILED/.test(st.error || '');
        throw err;
      }
    }
    publish();
    await sleep(800);
  }
}

async function start(j) {
  j.abort = new AbortController();
  j.stop = { stopped: false };
  j.meter = new SpeedMeter();
  j.error = null; j.errorKind = null; j.warning = null;
  setState(j, j.spec.live ? 'recording' : 'downloading', { progress: 0, phase: 'downloading', started: Date.now() });
  let result = null;
  try {
    const native = canDownloadNatively(j.spec) && !j.spec.noNative;
    if (native) {
      try {
        await runNative(j);
        j.progress = 1;
        setState(j, 'complete', { finished: Date.now() });
        notifyFinished(j);
        return;
      } catch (e) {
        if (!e.retryFetch) throw e;
        // The download manager couldn't get it (missing headers/cookies) — fetch it ourselves.
        j.spec.noNative = true;
        j.meter = new SpeedMeter();
      }
    }
    result = await runJob(j.spec, {
      signal: j.abort.signal,
      stop: j.stop,
      onBytes: (n) => {
        j.meter.add(n);
        if (j.spec.expectedBytes && j.phase === 'downloading' && !j.spec.live) j.progress = Math.min(0.999, j.meter.total / j.spec.expectedBytes);
        publish();
      },
      progress: (p) => {
        if (p.phase === 'finalizing' && j.state !== 'finalizing') setState(j, 'finalizing');
        if (p.phase === 'recording') j.recorded = p.duration;
        if (p.duration) j.recorded = p.duration;
        j.phase = p.phase || j.phase;
        if (p.ratio != null) j.progress = p.ratio;
        publish();
      },
    });
    if (j.abort.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    setState(j, 'saving', { progress: 1, warning: result.warning || null });
    j.size = result.blob.size;
    await saveBlob(j, result.blob, result.ext);
    for (const extra of result.extraFiles || []) {
      await saveBlob(j, extra.blob, extra.ext, extra.suffix || '');
    }
    setState(j, 'complete', { finished: Date.now() });
    notifyFinished(j);
  } catch (e) {
    if (isAbort(e) || j.abort.signal.aborted) {
      if (j.state !== 'cancelled') setState(j, 'cancelled', { finished: Date.now() });
    } else {
      let kind = e.kind || 'failed';
      let msg = String(e.message || e);
      if (e instanceof DrmError || e.name === 'DrmError') { kind = 'drm'; msg = 'This media is DRM-protected and cannot be downloaded.'; }
      else if (j.spec.youtube && (e.status === 403 || e.status === 429)) { kind = 'ratelimited'; msg = `YouTube refused the download (HTTP ${e.status}). You may be rate-limited — try again later.`; }
      else if (e.name === 'HttpError' && e.status) { msg = `Server responded with HTTP ${e.status}`; }
      LOG.error(`Job failed (${j.spec.type}, ${j.phase || j.state}): ${msg}`, {
        cause: e, status: e.status, url: e.url, bytes: j.bytes, progress: j.progress,
        youtube: !!j.spec.youtube, client: j.spec.youtube?.client, live: !!j.spec.live, output: j.spec.output,
      });
      setState(j, 'error', { error: msg, errorKind: kind, finished: Date.now() });
      notifyFinished(j);
    }
  } finally {
    try { await result?.cleanup?.(); } catch { /* ignore */ }
    schedule();
  }
}

function notifyFinished(j) {
  call('hub', 'jobFinished', snapshot(j)).catch(() => {});
}

expose('engine', {
  ping() { return 'pong'; },

  configure(c) {
    config = { ...config, ...c };
    schedule();
    return true;
  },

  enqueue(spec) {
    for (const j of jobs.values()) {
      if (j.key === spec.key && ACTIVE.has(j.state)) {
        return { ok: false, reason: 'duplicate', jobId: j.id };
      }
    }
    const j = {
      id: spec.id,
      key: spec.key,
      spec,
      state: 'queued',
      progress: 0,
      phase: 'queued',
      created: Date.now(),
      meter: new SpeedMeter(),
    };
    jobs.set(j.id, j);
    order.unshift(j.id);
    publish();
    schedule();
    return { ok: true, jobId: j.id };
  },

  list() {
    return order.map((id) => jobs.get(id)).filter(Boolean).map(snapshot);
  },

  /** Stop: finish with what was downloaded so far (live recordings) or abort if nothing to keep. */
  stop(id) {
    const j = jobs.get(id);
    if (!j) return false;
    if (j.state === 'queued') { setState(j, 'cancelled', { finished: Date.now() }); return true; }
    if (j.spec.live || j.spec.type === 'hls' || j.spec.type === 'dash') {
      j.stop.stopped = true;
      publish();
      return true;
    }
    j.abort?.abort();
    return true;
  },

  cancel(id) {
    const j = jobs.get(id);
    if (!j) return false;
    if (j.state === 'queued') { setState(j, 'cancelled', { finished: Date.now() }); schedule(); return true; }
    j.abort?.abort();
    if (j.downloadId != null && (j.state === 'downloading' || j.state === 'saving')) call('hub', 'cancelDownload', j.downloadId).catch(() => {});
    return true;
  },

  retry(id) {
    const j = jobs.get(id);
    if (!j || ACTIVE.has(j.state)) return false;
    // YouTube stream links stop working after about 6 hours; retrying would only fail with 403.
    if (j.spec.youtube && Date.now() - j.created > 5 * 3600e3) {
      throw new Error('This YouTube link has expired. Open the video page and download it again.');
    }
    j.downloadId = null;
    setState(j, 'queued', { progress: 0, error: null, errorKind: null, finished: null, phase: 'queued' });
    order.splice(order.indexOf(id), 1);
    order.unshift(id);
    schedule();
    return true;
  },

  remove(id) {
    const j = jobs.get(id);
    if (!j) return false;
    if (ACTIVE.has(j.state)) j.abort?.abort();
    jobs.delete(id);
    order.splice(order.indexOf(id), 1);
    publish();
    return true;
  },

  clearCompleted() {
    for (const id of [...order]) {
      const j = jobs.get(id);
      if (j && !ACTIVE.has(j.state)) { jobs.delete(id); order.splice(order.indexOf(id), 1); }
    }
    publish();
    return true;
  },

  /** Called by the hub when a saved download finishes in the browser's download manager. */
  downloadDone(jobId, res) {
    const j = jobs.get(jobId);
    j?.onSaved?.(res);
    return true;
  },

  probe(url, headers, originHost) {
    return probeMedia(url, headers, originHost);
  },

  /** YouTube.js resolution (signature decoding happens in a YouTube frame via the hub). */
  // Failures come back as data so the per-client attempts survive the trip to the hub.
  async ytResolve(videoId, opts) {
    try {
      return await ytjsResolve(videoId, opts);
    } catch (e) {
      return { failed: true, error: String(e?.message || e), attempts: Array.isArray(e?.attempts) ? e.attempts : [] };
    }
  },
});

clearAllTemp();
