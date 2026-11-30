// End-to-end tests: loads the built Chrome extension in Playwright's Chromium, opens test pages
// served locally (plus optional real sites), downloads through the extension and verifies files.
//
//   node tests/e2e/run.mjs [filter] [--online] [--headed]
import { chromium } from 'playwright';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';
import { inspectFile } from './verify.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const ext = join(root, 'dist', 'chrome');
const args = process.argv.slice(2);
const filter = args.find((a) => !a.startsWith('--'));
const online = args.includes('--online');
const headed = args.includes('--headed');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { server, port, log, state } = await startServer();
const base = `http://127.0.0.1:${port}`;
const ud = mkdtempSync(join(tmpdir(), 'og-e2e-'));
const dlDir = mkdtempSync(join(tmpdir(), 'og-dl-'));
const ctx = await chromium.launchPersistentContext(ud, {
  headless: !headed,
  channel: 'chromium',
  acceptDownloads: true,
  downloadsPath: dlDir,
  args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--autoplay-policy=no-user-gesture-required'],
});
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
const extId = sw.url().split('/')[2];
const swLogs = [];
sw.on('console', (m) => swLogs.push(`[sw:${m.type()}] ${m.text()}`));

const harness = await ctx.newPage();
try {
  const cdp = await ctx.newCDPSession(harness);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir, eventsEnabled: true });
} catch (e) { console.log('CDP download behavior:', e.message); }
await harness.goto(`chrome-extension://${extId}/pages/help.html`);

async function rpc(target, method, ...a) {
  const r = await harness.evaluate(([target, method, a]) => chrome.runtime.sendMessage({ __rpc: 1, target, method, args: a }), [target, method, a]);
  if (r?.__error) throw new Error(r.__error);
  return r?.result;
}

async function tabIdOf(page) {
  const url = page.url();
  return sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, url);
}

async function waitFor(fn, timeout = 20000, every = 300) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(every);
  }
  throw new Error('timeout');
}

async function waitItem(tabId, pred = () => true, timeout = 20000) {
  return waitFor(async () => {
    const st = await rpc('hub', 'getTabState', tabId);
    return st.items.find((i) => i.status !== 'detecting' && pred(i)) || null;
  }, timeout);
}

async function waitJob(jobId, timeout = 90000) {
  return waitFor(async () => {
    const list = await rpc('hub', 'engineList');
    const j = list.find((x) => x.id === jobId);
    return j && ['complete', 'error', 'cancelled'].includes(j.state) ? j : null;
  }, timeout, 500);
}

async function downloadedFile(downloadId) {
  return waitFor(async () => {
    const [d] = await sw.evaluate((id) => chrome.downloads.search({ id }), downloadId);
    return d && d.state === 'complete' && d.filename && existsSync(d.filename) ? d : null;
  }, 15000);
}

const results = [];
async function test(name, fn) {
  if (filter && !name.toLowerCase().includes(filter.toLowerCase())) return;
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push({ name, ok: true, ms: Date.now() - t0, info });
    console.log(`✔ ${name} (${Date.now() - t0} ms)${info ? ` — ${info}` : ''}`);
  } catch (e) {
    results.push({ name, ok: false, ms: Date.now() - t0, error: e.message });
    console.log(`✘ ${name}: ${e.message}`);
  }
}

async function openPage(path) {
  const p = await ctx.newPage();
  await p.goto(path.startsWith('http') ? path : `${base}${path}`, { waitUntil: 'load' });
  await sleep(600);
  return p;
}

async function downloadAndVerify(tabId, item, opts, check) {
  const r = await rpc('hub', 'download', tabId, item.id, opts);
  if (!r.ok) throw new Error(`enqueue failed: ${r.reason}`);
  const job = await waitJob(r.jobId, opts.timeout || 120000);
  if (job.state !== 'complete') throw new Error(`job ${job.state}: ${job.error}`);
  const d = await downloadedFile(job.downloadId);
  const info = inspectFile(d.filename);
  check(info, job, d);
  return `${(job.requestedFilename || job.filename).split(/[\\/]/).pop()} ${info.format} v${info.video ?? '-'} a${info.audio ?? '-'} s${info.subtitle ?? '-'}${info.duration ? ` ${info.duration.toFixed(1)}s` : ''} ${(info.size / 1e6).toFixed(2)}MB${job.warning ? ` WARN:${job.warning}` : ''}`;
}

function expect(cond, msg) { if (!cond) throw new Error(msg); }

/** Starts a download that is expected to fail; returns the finished job and how long it took. */
async function downloadExpectingError(tabId, item, opts = {}) {
  const r = await rpc('hub', 'download', tabId, item.id, opts);
  if (!r.ok) throw new Error(`enqueue failed: ${r.reason}`);
  const t0 = Date.now();
  const job = await waitJob(r.jobId, opts.timeout || 90000);
  expect(job.state === 'error', `expected an error, got ${job.state}`);
  return { job, ms: Date.now() - t0 };
}

// ------------------------------------------------------------------------------------------

await test('toolbar button opens the panel page', async () => {
  const popup = await sw.evaluate(() => chrome.action.getPopup({}));
  expect(popup === `chrome-extension://${extId}/ui/popup.html`, `popup is ${popup}`);
  const pg = await ctx.newPage();
  const resp = await pg.goto(popup);
  expect(resp.ok() && (await pg.locator('.top .brand').count()) === 1, 'panel page did not load');
  await pg.close();
  return popup.split('/').slice(3).join('/');
});

await test('direct mp4: detect + probe + native download', async () => {
  const p = await openPage('/page/direct.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'file' && i.variants?.[0]?.width);
  expect(item.variants[0].label === 'MP4 - 1280x720', `label ${item.variants[0].label}`);
  expect(/Direct MP4 test/.test(item.title), `title ${item.title}`);
  const out = await downloadAndVerify(tabId, item, {}, (i) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
  });
  await p.close();
  return out;
});

await test('hls master: variants, subtitles, 720p download with embedded subs', async () => {
  const p = await openPage('/page/hls.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  expect(item.variants.length === 2, `variants ${item.variants.map((v) => v.label)}`);
  expect(item.subtitles?.length === 1, 'subtitles');
  expect(Math.abs(item.duration - 12) < 1.5, `duration ${item.duration}`);
  const st = await rpc('hub', 'getTabState', tabId);
  expect(st.items.filter((i) => i.kind === 'hls').length === 1, 'variant playlists must not be listed separately');
  const out = await downloadAndVerify(tabId, item, { variantId: 'hls:0' }, (i) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(i.subtitle === 1, `subtitle tracks: ${i.subtitle}`);
    expect(Math.abs(i.duration - 12) < 1.5, `duration ${i.duration}`);
  });
  await p.close();
  return out;
});

await test('hls aes-128: decrypt + remux', async () => {
  const p = await openPage('/page/aes.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  expect(item.encrypted && !item.drm, 'should be encrypted but not DRM');
  const out = await downloadAndVerify(tabId, item, {}, (i) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(Math.abs(i.duration - 12) < 1.5, `duration ${i.duration}`);
  });
  await p.close();
  return out;
});

await test('hls fmp4', async () => {
  const p = await openPage('/page/fmp4.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  const out = await downloadAndVerify(tabId, item, {}, (i) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1 && !i.fragmented, JSON.stringify(i));
  });
  await p.close();
  return out;
});

for (const [name, page, pattern] of [
  ['every segment is an error page', 'brokenhtml', /first segment couldn't be downloaded: the server sent a web page instead of video\. .*reload the page/],
  ['every segment is missing (404)', 'broken404', /first segment couldn't be downloaded: HTTP 404 — not found/],
  ['the decryption key is refused', 'brokenkey', /first segment couldn't be downloaded: the decryption key couldn't be downloaded \(HTTP 401/],
]) {
  await test(`broken hls (${name}): fails within seconds with the reason, not at 99%`, async () => {
    const p = await openPage(`/page/${page}.html`);
    const tabId = await tabIdOf(p);
    const item = await waitItem(tabId, (i) => i.kind === 'hls');
    const before = state.brokenRequests;
    const { job, ms } = await downloadExpectingError(tabId, item);
    await p.close();
    expect(pattern.test(job.error), job.error);
    expect(ms < 20000, `took ${ms} ms`);
    expect(state.brokenRequests - before < 20, `${state.brokenRequests - before} broken segments were requested`);
    return `${(ms / 1000).toFixed(1)} s — ${job.error}`;
  });
}

await test('broken dash (segments missing): fails within seconds with the reason', async () => {
  const p = await openPage('/page/brokendash.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'dash');
  const { job, ms } = await downloadExpectingError(tabId, item);
  await p.close();
  expect(/first video segment couldn't be downloaded: HTTP 404/.test(job.error), job.error);
  expect(ms < 20000, `took ${ms} ms`);
  return `${(ms / 1000).toFixed(1)} s — ${job.error}`;
});

await test('hls: when the audio fails, the video download stops too', async () => {
  const p = await openPage('/page/avfail.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  const { job } = await downloadExpectingError(tabId, item);
  const failedAt = Date.now();
  await sleep(2500);
  await p.close();
  const late = state.avfailVideo.filter((t) => t > failedAt + 500).length;
  expect(/first audio segment|first segment/.test(job.error), job.error);
  expect(late === 0, `${late} video segments were still requested after the job failed`);
  return `${job.error} — ${state.avfailVideo.length} video requests, none after the failure`;
});

await test('hls links that expire mid-download are replaced from a fresh playlist', async () => {
  const p = await openPage('/page/expiring.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  await fetch(`${base}/expiring/reset`);
  const out = await downloadAndVerify(tabId, item, {}, (i, job) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(Math.abs(i.duration - 12) < 1.5, `duration ${i.duration}`);
    expect(!job.warning, `warning: ${job.warning}`);
  });
  await p.close();
  expect(state.expiring.refused > 0, 'the server never refused an old link (test is not testing anything)');
  return `${state.expiring.refused} expired links refused, then refreshed — ${out}`;
});

await test('hls: MPEG-TS segments with an EXT-X-MAP are recognized from their bytes', async () => {
  const p = await openPage('/page/tsmap.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  const out = await downloadAndVerify(tabId, item, {}, (i, job) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(Math.abs(i.duration - 12) < 1.5, `duration ${i.duration}`);
    expect(!job.warning, `warning: ${job.warning}`);
  });
  await p.close();
  return out;
});

await test('long hls (2 h 29 min, 1489 segments) downloads completely', async () => {
  if (!existsSync(join(root, 'tests', 'fixtures', 'media', 'longbase', 'index.m3u8'))) return 'skipped — run npm run fixtures';
  const p = await openPage('/page/long.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls', 30000);
  const want = state.long.duration;
  expect(Math.abs(item.duration - want) < 5, `duration ${item.duration}, expected ${want}`);
  const t0 = Date.now();
  const out = await downloadAndVerify(tabId, item, { timeout: 900000 }, (i, job) => {
    expect(i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(Math.abs(i.duration - want) < 15, `duration ${i.duration}, expected ${want.toFixed(0)}`);
    expect(!job.warning, `warning: ${job.warning}`);
  });
  await p.close();
  expect(state.longServed >= state.long.segments, `only ${state.longServed} of ${state.long.segments} segments were requested`);
  return `${state.long.segments} segments in ${((Date.now() - t0) / 1000).toFixed(0)} s — ${out}`;
});

await test('dash: separate audio/video combined', async () => {
  const p = await openPage('/page/dash.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'dash');
  expect(item.variants.some((v) => v.kind === 'video' && v.height === 720), 'video variant');
  const out = await downloadAndVerify(tabId, item, {}, (i) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(Math.abs(i.duration - 12) < 1.5, `duration ${i.duration}`);
  });
  await p.close();
  return out;
});

await test('dash single files: server ignoring Range + server capping range size', async () => {
  const p = await openPage('/page/dashsingle.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'dash');
  const out = await downloadAndVerify(tabId, item, {}, (i) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(Math.abs(i.duration - 12) < 1.5, 'duration ' + i.duration + ' (corrupted or duplicated data?)');
    expect(Math.abs(i.size - 11.4e6) < 0.6e6, 'size ' + i.size + ' - expected about the original 11.4 MB');
  });
  await p.close();
  return out;
});

await test('dash with unknown length: fetches segments until the end', async () => {
  const p = await openPage('/page/dashnodur.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'dash');
  const out = await downloadAndVerify(tabId, item, {}, (i) => {
    expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
    expect(Math.abs(i.duration - 12) < 1.5, 'duration ' + i.duration + ' (only part of the stream?)');
  });
  await p.close();
  return out;
});

await test('temp storage check is safe to call concurrently', async () => {
  const r = await harness.evaluate(async () => {
    const m = await import(chrome.runtime.getURL('engine/tempfs.js'));
    return Promise.all(new Array(6).fill(0).map(() => m.opfsAvailable()));
  });
  expect(r.every((x) => x === true), JSON.stringify(r));
});

await test('webm direct (native)', async () => {
  const p = await openPage('/page/webm.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'file');
  expect(/WEBM/.test(item.variants[0].label), item.variants[0].label);
  const out = await downloadAndVerify(tabId, item, {}, (i) => expect(i.format === 'webm', JSON.stringify(i)));
  await p.close();
  return out;
});

await test('mp3 direct (native)', async () => {
  const p = await openPage('/page/audio.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'file');
  const out = await downloadAndVerify(tabId, item, {}, (i) => expect(i.format === 'mp3', JSON.stringify(i)));
  await p.close();
  return out;
});

await test('audio only → mp3 conversion', async () => {
  const p = await openPage('/page/direct.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'file');
  const out = await downloadAndVerify(tabId, item, { audioOnly: true }, (i, job) => {
    expect(i.format === 'mp3', JSON.stringify(i));
    expect(/.mp3$/.test(job.requestedFilename), job.requestedFilename);
  });
  await p.close();
  return out;
});

await test('hls → mkv option', async () => {
  const p = await openPage('/page/hls.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  const out = await downloadAndVerify(tabId, item, { mkv: true, variantId: 'hls:1' }, (i) => {
    expect(i.format === 'mkv' && i.video >= 1 && i.audio >= 1, JSON.stringify(i));
  });
  await p.close();
  return out;
});

await test('protected file: referer + cookie replay', async () => {
  const p = await openPage('/page/protected.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'file');
  const before = log.length;
  const out = await downloadAndVerify(tabId, item, {}, (i) => expect(i.format === 'mp4' && i.video === 1, JSON.stringify(i)));
  const ours = log.slice(before).filter((l) => l.path === '/protected/video.mp4');
  expect(ours.some((l) => l.referer.includes('/page/protected.html') && l.cookie.includes('session=ok')), 'headers not replayed');
  await p.close();
  return out;
});

await test('live hls: record then stop', async () => {
  const p = await openPage('/page/live.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  expect(item.live, 'should be live');
  const r = await rpc('hub', 'download', tabId, item.id, {});
  await sleep(8000);
  const mid = (await rpc('hub', 'engineList')).find((j) => j.id === r.jobId);
  expect(mid.state === 'recording', `state ${mid.state}`);
  await rpc('hub', 'engine', 'stop', r.jobId);
  const job = await waitJob(r.jobId, 60000);
  expect(job.state === 'complete', `job ${job.state}: ${job.error}`);
  const d = await downloadedFile(job.downloadId);
  const info = inspectFile(d.filename);
  expect(info.format === 'mp4' && info.duration >= 4, JSON.stringify(info));
  await p.close();
  return `${info.duration.toFixed(1)}s recorded`;
});

await test('duplicate enqueue is rejected', async () => {
  const p = await openPage('/page/hls.html');
  const tabId = await tabIdOf(p);
  const item = await waitItem(tabId, (i) => i.kind === 'hls');
  const a = await rpc('hub', 'download', tabId, item.id, { variantId: 'hls:0' });
  const b = await rpc('hub', 'download', tabId, item.id, { variantId: 'hls:0' });
  expect(a.ok && !b.ok && b.reason === 'duplicate', JSON.stringify([a, b]));
  await waitJob(a.jobId);
  await p.close();
});

await test('five downloads finishing together all complete (none stuck saving)', async () => {
  const pages = ['/page/direct.html', '/page/hls.html', '/page/aes.html', '/page/fmp4.html', '/page/dash.html'];
  const opened = [];
  const jobs = [];
  for (const pth of pages) {
    const p = await openPage(pth);
    opened.push(p);
    const tabId = await tabIdOf(p);
    const item = await waitItem(tabId, (i) => i.kind !== 'youtube');
    jobs.push({ tabId, item });
  }
  const ids = [];
  for (const { tabId, item } of jobs) {
    const r = await rpc('hub', 'download', tabId, item.id, { mkv: true });
    expect(r.ok, JSON.stringify(r));
    ids.push(r.jobId);
  }
  const done = await Promise.all(ids.map((id) => waitJob(id, 120000)));
  for (const p of opened) await p.close();
  expect(done.every((j) => j.state === 'complete'), done.map((j) => j.state + ':' + j.error).join(', '));
  return done.length + ' complete';
});

await test('force detection clears the site cookies and reloads', async () => {
  const p = await openPage('/page/direct.html');
  await p.evaluate(() => { document.cookie = 'ogtest=1; path=/; max-age=3600'; });
  expect(/ogtest=1/.test(await p.evaluate(() => document.cookie)), 'cookie not set');
  const tabId = await tabIdOf(p);
  const nav = p.waitForNavigation({ timeout: 15000 });
  await rpc('hub', 'forceDetection', tabId);
  await nav;
  const after = await p.evaluate(() => document.cookie);
  await p.close();
  expect(!/ogtest=1/.test(after), 'cookie survived: ' + after);
});

await test('popup renders items', async () => {
  const p = await openPage('/page/multi.html');
  const tabId = await tabIdOf(p);
  await waitItem(tabId, (i) => i.kind === 'hls');
  const pop = await ctx.newPage();
  await pop.setViewportSize({ width: 460, height: 600 });
  await pop.goto(`chrome-extension://${extId}/ui/popup.html?tabId=${tabId}`);
  await pop.waitForSelector('.item .dl', { timeout: 8000 });
  const n = await pop.locator('.item').count();
  await pop.screenshot({ path: join(root, 'tests', 'e2e', 'popup.png') });
  await pop.close();
  await p.close();
  expect(n === 2, `items ${n}`);
  return `${n} items`;
});

if (online) {
  await test('youtube (online): resolve + download', async () => {
    const p = await openPage('https://www.youtube.com/watch?v=jNQXAC9IVRw');
    const tabId = await tabIdOf(p);
    const item = await waitItem(tabId, (i) => i.kind === 'youtube', 40000);
    expect(item.status === 'ready', `${item.status} ${item.error}`);
    const out = await downloadAndVerify(tabId, item, {}, (i) => expect((i.format === 'mp4' || i.format === 'mkv') && i.video >= 1 && i.audio >= 1, JSON.stringify(i)));
    await p.close();
    return `${item.title} [${item.ytClient}] ${out}`;
  });
}

if (online) {
  await test('youtube via YouTube.js only (signature decoding inside the YouTube page)', async () => {
    // Deliver rules like an online update: YouTube.js strategy only, a client whose links are
    // signature-protected, so the in-page decoding must work for the download to succeed.
    const bundled = await harness.evaluate(() => fetch(chrome.runtime.getURL('rules/rules.json')).then((r) => r.json()));
    bundled.youtube.strategies = ['ytjs'];
    bundled.youtube.ytjsClients = ['TV_SIMPLY'];
    await harness.evaluate((data) => chrome.storage.local.set({ remoteRules: { fetched: Date.now(), data } }), bundled);
    await sleep(800);
    try {
      const p = await openPage('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      const tabId = await tabIdOf(p);
      const item = await waitItem(tabId, (i) => i.kind === 'youtube', 60000);
      expect(item.status === 'ready', `${item.status} ${item.error}`);
      expect(item.ytClient === 'ytjs:TV_SIMPLY', `client ${item.ytClient}`);
      const out = await downloadAndVerify(tabId, item, { audioOnly: true }, (i) => expect(i.format === 'mp3' && i.size > 1e6, JSON.stringify(i)));
      await p.close();
      // Same, for a video embedded on another site: decoding runs inside the embed iframe.
      const e = await openPage('/page/ytembedsig.html');
      const eTab = await tabIdOf(e);
      const eItem = await waitItem(eTab, (i) => i.kind === 'youtube', 60000);
      await e.close();
      expect(eItem.status === 'ready' && eItem.ytClient === 'ytjs:TV_SIMPLY' && eItem.variants.length > 5, `embed: ${eItem.status} ${eItem.ytClient} ${eItem.error}`);
      return `${item.variants.length} formats, ${out}; embed: ${eItem.variants.length} formats`;
    } finally {
      await harness.evaluate(() => chrome.storage.local.remove('remoteRules'));
    }
  });
}

if (online) {
  await test('youtube (online): very popular video resolves in full quality (VisionOS client + visitor ID)', async () => {
    // Every other app client is refused HD links (or asked to "confirm you're not a bot") for this
    // video; the VisionOS client with a visitor ID issued by youtube.com gets working links.
    const p = await openPage('https://www.youtube.com/watch?v=6C-xmYnZ_Rc');
    const tabId = await tabIdOf(p);
    const item = await waitItem(tabId, (i) => i.kind === 'youtube' && i.status !== 'detecting', 90000);
    await p.close();
    expect(item.status === 'ready', `${item.status} ${item.error}`);
    const top = Math.max(...item.variants.map((v) => v.height || 0));
    expect(!item.notice && top >= 1080, `top ${top}p, notice: ${item.notice}`);
    return `${item.variants.length} variants up to ${top}p via ${item.ytClient}`;
  });

  await test('youtube (online): 1080p download of a popular video', async () => {
    const p = await openPage('https://www.youtube.com/watch?v=9bZkp7q19f0');
    const tabId = await tabIdOf(p);
    const item = await waitItem(tabId, (i) => i.kind === 'youtube' && i.status !== 'detecting', 90000);
    expect(item.status === 'ready', `${item.status} ${item.error}`);
    const v = item.variants.find((x) => x.height === 1080 && x.container === 'mp4') || item.variants.find((x) => x.height === 1080);
    expect(v, `no 1080p variant: ${item.variants.map((x) => x.label).join(', ')}`);
    const out = await downloadAndVerify(tabId, item, { variantId: v.id, timeout: 600000 }, (i) => {
      expect(i.video >= 1 && i.audio >= 1 && i.height === 1080 && Math.abs(i.duration - 252) < 3, JSON.stringify(i));
    });
    await p.close();
    return `[${item.ytClient}] ${out}`;
  });

  await test('youtube (online): HLS stream route (site rules prefer HLS)', async () => {
    const bundled = await harness.evaluate(() => fetch(chrome.runtime.getURL('rules/rules.json')).then((r) => r.json()));
    bundled.youtube.strategies = ['app'];
    bundled.youtube.clients = bundled.youtube.clients.filter((c) => c.name === 'VISIONOS').map((c) => ({ ...c, preferHls: true }));
    await harness.evaluate((data) => chrome.storage.local.set({ remoteRules: { fetched: Date.now(), data } }), bundled);
    await sleep(800);
    try {
      // (A video no other test resolved: results are cached for a few hours.)
      const p = await openPage('https://www.youtube.com/watch?v=kJQP7kiw5Fk');
      const tabId = await tabIdOf(p);
      const item = await waitItem(tabId, (i) => i.kind === 'youtube' && i.status !== 'detecting', 90000);
      expect(item.status === 'ready' && item.ytHls, `${item.status} ${item.error} hls=${item.ytHls}`);
      const v = item.variants.find((x) => x.height === 360) || item.variants[item.variants.length - 1];
      const out = await downloadAndVerify(tabId, item, { variantId: v.id, timeout: 600000 }, (i) => {
        expect(i.video >= 1 && i.audio >= 1 && Math.abs(i.duration - item.duration) < 3, JSON.stringify(i));
      });
      await p.close();
      if (/WARN/.test(out)) {
        const skipped = (await rpc('hub', 'logGet')).filter((e) => (e.source === 'hls' || e.source === 'dash') && e.level === 'warn');
        throw new Error(`segments were skipped: ${skipped.slice(-6).map((e) => `${e.msg} ${JSON.stringify(e.data || {})}`).join(' | ')}`);
      }
      return `${item.variants.length} HLS variants — ${out}`;
    } finally {
      await harness.evaluate(() => chrome.storage.local.remove('remoteRules'));
    }
  });
}

await test('diagnostic log: records steps, masks secrets, viewer page lists entries', async () => {
  const entries = await rpc('hub', 'logGet');
  expect(Array.isArray(entries) && entries.length > 0, 'log is empty');
  const text = JSON.stringify(entries);
  expect(!/[?&](sig|signature|lsig|pot)=[^&…"]{8,}/.test(text), 'unmasked signature in the log');
  expect(!/[?&]ip=\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/.test(text), 'IP address in the log');
  // Also path-style links (YouTube's HLS puts ".../ip/<address>/..." in the path) and IPv6.
  expect(!/\/ip\/(?!…)[0-9a-f:.%]{6,}/i.test(text) && !/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/i.test(text), 'IP address inside a stream link in the log');
  expect(entries.some((e) => e.source === 'download' && /^Start /.test(e.msg)), 'no download entries');
  if (online) expect(entries.some((e) => e.source === 'youtube' && /^(app|ytjs) /.test(e.msg)), 'no YouTube client attempts logged');
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${extId}/pages/log.html`);
  await page.waitForSelector('.log-row', { timeout: 10000 });
  const rows = await page.locator('.log-row').count();
  // Detailed logging adds the routine "Found …" detection entries.
  await page.locator('label:has(#debug) .switch span').click();
  await page.waitForTimeout(300);
  const settings = await harness.evaluate(() => chrome.storage.local.get('settings').then((r) => r.settings));
  expect(settings.debugLog === true, 'detailed logging switch did not save');
  await harness.evaluate(async () => { const { settings: st } = await chrome.storage.local.get('settings'); await chrome.storage.local.set({ settings: { ...st, debugLog: false } }); });
  await page.close();
  return `${entries.length} entries, ${rows} shown`;
});

console.log(`\n${results.filter((r) => r.ok).length}/${results.length} passed`);
const errs = swLogs.filter((l) => /error/i.test(l));
if (errs.length) console.log('Service worker errors:\n' + errs.slice(0, 20).join('\n'));
await ctx.close();
server.close();
try { rmSync(ud, { recursive: true, force: true }); rmSync(dlDir, { recursive: true, force: true }); } catch { /* ignore */ }
process.exit(results.every((r) => r.ok) ? 0 : 1);
