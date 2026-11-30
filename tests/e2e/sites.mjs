// Real-world smoke test (needs internet). Runs in Microsoft Edge (has H.264/AAC, unlike
// Playwright's Chromium) when available. For each site: wait for detection, then download.
// Streams are stopped after ~15 s and the partial file is saved; big files are cancelled once
// data is flowing.
//
//   node tests/e2e/sites.mjs [filter] [--chromium]
import { chromium } from 'playwright';
import { mkdtempSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';
import { inspectFile } from './verify.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ext = join(root, 'dist', 'chrome');
const args = process.argv.slice(2);
const filter = args.find((a) => !a.startsWith('--'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { server, port } = await startServer();

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'og-sites-')), {
  headless: !args.includes('--headed'),
  channel: args.includes('--chromium') ? 'chromium' : 'msedge',
  acceptDownloads: true,
  downloadsPath: mkdtempSync(join(tmpdir(), 'og-sites-dl-')),
  viewport: { width: 1280, height: 800 },
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--autoplay-policy=no-user-gesture-required', '--mute-audio'],
});
const isOurs = (w) => w.url().endsWith('/background/hub.js');
let sw = ctx.serviceWorkers().find(isOurs);
if (!sw) sw = await ctx.waitForEvent('serviceworker', { predicate: isOurs, timeout: 20000 });
const extId = sw.url().split('/')[2];
const harness = await ctx.newPage();
await harness.goto(`chrome-extension://${extId}/pages/help.html`);
const rpc = async (target, method, ...a) => {
  const r = await harness.evaluate(([t, m, a]) => chrome.runtime.sendMessage({ __rpc: 1, target: t, method: m, args: a }), [target, method, a]);
  if (r?.__error) throw new Error(r.__error);
  return r?.result;
};

const SITES = [
  { name: 'YouTube watch', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', kind: 'youtube', mode: 'cancel' },
  { name: 'YouTube short video (full download)', url: 'https://www.youtube.com/watch?v=jNQXAC9IVRw', kind: 'youtube', mode: 'full' },
  { name: 'YouTube embedded on another site', url: `http://127.0.0.1:${port}/page/ytembed.html`, kind: 'youtube', mode: 'none' },
  { name: 'Vimeo (DRM-protected video must be flagged, not downloaded)', url: 'https://player.vimeo.com/video/76979871', kind: null, mode: 'none', expectDrm: true },
  { name: 'hls.js demo', url: 'https://hlsjs.video-dev.org/demo/', kind: 'hls', mode: 'stop' },
  { name: 'dash.js sample', url: 'https://reference.dashif.org/dash.js/latest/samples/getting-started/auto-load-single-video.html', kind: 'dash', mode: 'stop' },
  { name: 'archive.org', url: 'https://archive.org/details/BigBuckBunny_124', kind: 'file', mode: 'cancel', click: 'video' },
  { name: 'Wikimedia Commons', url: 'https://commons.wikimedia.org/wiki/File:Big_Buck_Bunny_4K.webm', kind: null, mode: 'cancel', click: 'a.mw-tmh-play' },
  { name: 'Bilibili', url: 'https://www.bilibili.com/video/BV1xx411c7mu', kind: null, mode: 'cancel' },
  { name: 'TED', url: 'https://www.ted.com/talks/sir_ken_robinson_do_schools_kill_creativity', kind: null, mode: 'stop', click: 'button[aria-label*="Play" i]' },
];

const results = [];
for (const site of SITES) {
  if (filter && !site.name.toLowerCase().includes(filter.toLowerCase())) continue;
  const t0 = Date.now();
  let page;
  try {
    page = await ctx.newPage();
    await page.goto(site.url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    if (site.click) {
      await sleep(6000);
      try { await page.locator(site.click).first().click({ timeout: 4000 }); } catch { /* autoplay may have started */ }
      await page.evaluate(() => { for (const v of document.querySelectorAll('video')) { v.muted = true; v.play().catch(() => {}); } }).catch(() => {});
    }
    const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u || t.url.startsWith(u.split('#')[0]))?.id, page.url());
    let items = [];
    for (let i = 0; i < 60; i++) {
      items = (await rpc('hub', 'getTabState', tabId)).items;
      const ready = items.filter((x) => (!site.kind || x.kind === site.kind) && x.status !== 'detecting' && x.variants?.length && !x.drm);
      if (ready.length && i > 6) break;
      await sleep(500);
    }
    if (site.expectDrm) {
      const drmItems = items.filter((x) => x.drm);
      if (!drmItems.length) throw new Error(`expected DRM flag. Items: ${items.map((x) => x.kind).join(',') || 'none'}`);
      results.push(true);
      console.log(`✔ ${site.name} — ${drmItems.length} item(s) flagged DRM`);
      continue;
    }
    const cands = items.filter((x) => (!site.kind || x.kind === site.kind) && x.variants?.length && !x.drm);
    const summary = items.map((x) => `${x.kind}${x.site ? `/${x.site}` : ''}:${x.status}${x.drm ? ':DRM' : ''}[${(x.variants || []).length}v${x.audioTracks?.length ? ` ${x.audioTracks.length}a` : ''}${x.subtitles?.length ? ` ${x.subtitles.length}s` : ''}]${x.error ? `(${x.error.slice(0, 60)})` : ''}`).join(' ');
    if (!cands.length) throw new Error(`nothing downloadable. Items: ${summary || 'none'}`);
    const item = cands[0];
    let dl = '';
    if (site.mode !== 'none') {
      const r = await rpc('hub', 'download', tabId, item.id, {});
      if (!r.ok) throw new Error(`enqueue: ${r.reason}`);
      let j;
      const limit = site.mode === 'full' ? 120 : 15;
      for (let s = 0; s < limit * 2; s++) {
        j = (await rpc('hub', 'engineList')).find((x) => x.id === r.jobId);
        if (['complete', 'error', 'cancelled'].includes(j.state)) break;
        if (site.mode === 'cancel' && j.bytes > 3e6) break;
        await sleep(500);
      }
      if (j.state === 'error') throw new Error(`download error: ${j.error}`);
      if (site.mode === 'cancel' && !['complete'].includes(j.state)) {
        await rpc('hub', 'engine', 'cancel', j.id);
        if (j.bytes < 1e5) throw new Error(`no data flowing (${j.state}, ${j.bytes} bytes)`);
        dl = `${(j.bytes / 1e6).toFixed(1)} MB received (${j.type}), cancelled`;
      } else {
        if (site.mode === 'stop' && j.state !== 'complete') await rpc('hub', 'engine', 'stop', j.id);
        for (let s = 0; s < 240 && !['complete', 'error', 'cancelled'].includes(j.state); s++) {
          await sleep(500);
          j = (await rpc('hub', 'engineList')).find((x) => x.id === r.jobId);
        }
        if (j.state !== 'complete') throw new Error(`job ${j.state}: ${j.error}`);
        const [d] = await sw.evaluate((id) => chrome.downloads.search({ id }), j.downloadId);
        const info = d && existsSync(d.filename) ? inspectFile(d.filename) : { format: 'missing' };
        dl = `${(j.requestedFilename || '').split('/').pop()} → ${info.format} v${info.video ?? '-'} a${info.audio ?? '-'} s${info.subtitle ?? '-'} ${info.duration ? `${info.duration.toFixed(1)}s ` : ''}${((info.size || 0) / 1e6).toFixed(1)}MB${j.warning ? ` (${j.warning})` : ''}`;
        if (!['mp4', 'mkv', 'webm', 'mp3'].includes(info.format) || (info.video === 0 && info.format !== 'mp3')) throw new Error(`bad output: ${dl}`);
      }
    }
    results.push(true);
    console.log(`✔ ${site.name} (${((Date.now() - t0) / 1000).toFixed(0)}s) — "${item.title.slice(0, 50)}" ${item.kind} ${item.variants.length} formats [${item.variants.slice(0, 3).map((v) => v.label).join(', ')}] ${dl}`);
  } catch (e) {
    results.push(false);
    console.log(`✘ ${site.name}: ${e.message.split('\n')[0]}`);
  } finally {
    await page?.close().catch(() => {});
  }
}
console.log(`\n${results.filter(Boolean).length}/${results.length} sites OK`);
await ctx.close();
server.close();
process.exit(0);
