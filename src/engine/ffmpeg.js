// Main-thread wrapper around the FFmpeg worker. One worker, one job at a time (FFmpeg's
// global state is not re-entrant); jobs queue up behind each other.

import { tempPath, getTempFile, removeTemp, opfsAvailable } from './tempfs.js';
import { uid } from '../lib/util.js';

let worker = null;
let chain = Promise.resolve();
let idleTimer = null;

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('./ffmpeg-worker.js', import.meta.url), { type: 'module' });
  }
  clearTimeout(idleTimer);
  return worker;
}

function scheduleIdle() {
  clearTimeout(idleTimer);
  // Free the ~100 MB wasm instance when idle.
  idleTimer = setTimeout(() => { worker?.terminate(); worker = null; }, 90_000);
}

function killWorker() {
  try { worker?.terminate(); } catch { /* ignore */ }
  worker = null;
}

/**
 * Runs FFmpeg.
 * @param {object} p
 * @param {string[]} p.args  arguments; "{in}" and "{out}" expand to the mount points
 * @param {{name:string, blob:Blob}[]} p.inputs
 * @param {string} p.outputName  e.g. "out.mp4"
 * @param {number} [p.duration]  seconds, for progress
 * @param {(ratio:number)=>void} [p.onProgress]
 * @param {AbortSignal} [p.signal]
 * @returns {Promise<{file: Blob, cleanup: () => Promise<void>, logs: string[]}>}
 */
export function runFFmpeg(p) {
  const next = chain.then(() => runNow(p));
  chain = next.catch(() => {});
  return next;
}

async function runNow({ args, inputs, outputName, duration, onProgress, signal }) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const useOpfs = await opfsAvailable();
  const opfsPath = useOpfs ? tempPath(`ff-${uid()}-${outputName}`) : null;
  const w = getWorker();
  const id = uid();
  let result;
  try {
    result = await runInWorker(w, id, { args, inputs, outputName, opfsPath, duration, onProgress, signal });
  } catch (e) {
    // Cancelled or crashed: delete the partial output (retry once — the terminated worker may
    // still be releasing its file handle).
    if (opfsPath) {
      await removeTemp(opfsPath);
      setTimeout(() => removeTemp(opfsPath), 2000);
    }
    throw e;
  }
  scheduleIdle();
  if (result.ret !== 0) {
    killWorker(); // state may be inconsistent after a failure
    if (opfsPath) await removeTemp(opfsPath);
    const tail = (result.logs || []).filter((l) => !/^\s*(frame=|size=|Stream mapping|Press \[q\])/.test(l)).slice(-8).join('\n');
    const err = new Error(`FFmpeg failed (${result.error || `exit ${result.ret}`})${tail ? `:\n${tail}` : ''}`);
    err.logs = result.logs;
    throw err;
  }
  let file;
  if (result.opfs) {
    file = await getTempFile(opfsPath);
  } else {
    file = new Blob([result.data]);
    if (opfsPath) await removeTemp(opfsPath);
  }
  return {
    file,
    size: result.size,
    logs: result.logs,
    cleanup: async () => { if (opfsPath) await removeTemp(opfsPath); },
  };
}

function runInWorker(w, id, { args, inputs, outputName, opfsPath, duration, onProgress, signal }) {
  return new Promise((resolve, reject) => {
    const onMsg = (e) => {
      const m = e.data;
      if (m.id !== id) return;
      if (m.type === 'progress') { onProgress?.(m.ratio); return; }
      if (m.type === 'done') { cleanup(); resolve(m); }
    };
    const onErr = (e) => { cleanup(); killWorker(); reject(new Error(`FFmpeg worker crashed: ${e.message || 'unknown error'}`)); };
    const onAbort = () => { cleanup(); killWorker(); reject(new DOMException('Aborted', 'AbortError')); };
    function cleanup() {
      w.removeEventListener('message', onMsg);
      w.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    }
    w.addEventListener('message', onMsg);
    w.addEventListener('error', onErr);
    signal?.addEventListener('abort', onAbort);
    w.postMessage({ type: 'run', id, args, inputs, output: { name: outputName, opfsPath }, duration });
  });
}

