// Makes sure the download engine is running: an offscreen document on Chrome/Edge,
// or the engine module loaded right here in the Firefox background page.

import { api, isFirefox } from '../lib/api.js';
import { call, isLocal } from '../lib/rpc.js';
import { sleep } from '../lib/util.js';

let starting = null;

async function hasOffscreen() {
  if (api.runtime.getContexts) {
    const ctx = await api.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
    return ctx.length > 0;
  }
  return api.offscreen.hasDocument ? api.offscreen.hasDocument() : false;
}

export async function ensureEngine() {
  if (isLocal('engine')) return;
  if (starting) return starting;
  starting = (async () => {
    if (isFirefox || !api.offscreen) {
      await import('../engine/engine.js');
      return;
    }
    if (!(await hasOffscreen())) {
      try {
        await api.offscreen.createDocument({
          url: 'engine/engine.html',
          reasons: ['BLOBS', 'WORKERS'],
          justification: 'Download and convert media files (HLS/DASH assembly, FFmpeg remuxing) in the background.',
        });
      } catch (e) {
        if (!/single offscreen|already exists/i.test(String(e?.message))) throw e;
      }
    }
    // Wait until the engine answers.
    for (let i = 0; i < 50; i++) {
      try { if ((await call('engine', 'ping')) === 'pong') return; } catch { /* not ready yet */ }
      await sleep(100);
    }
    throw new Error('Download engine did not start');
  })();
  try { await starting; } finally { starting = null; }
}

export async function engineCall(method, ...args) {
  await ensureEngine();
  return call('engine', method, ...args);
}

export async function engineRunning() {
  if (isLocal('engine')) return true;
  if (isFirefox || !api.offscreen) return false;
  return hasOffscreen();
}
