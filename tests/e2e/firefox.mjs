// Firefox end-to-end test. Drives an installed Firefox over WebDriver BiDi, installs the
// unsigned build as a temporary add-on, and repeats the core download scenarios.
//
//   node tests/e2e/firefox.mjs [--online] [--firefox=C:\path\to\firefox.exe]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, existsSync, rmSync, readdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';
import { inspectFile } from './verify.mjs';
import { readFileSync } from 'node:fs';
const require_rules = () => readFileSync(join(root, 'rules', 'rules.json'), 'utf8');

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ext = join(root, 'dist', 'firefox-test');
const args = process.argv.slice(2);
const online = args.includes('--online');
const widevine = args.includes('--widevine');
const only = args.includes('--only-drm');
const ffArg = args.find((a) => a.startsWith('--firefox='));
const firefox = ffArg ? ffArg.slice(10) : ['C:/Program Files/Mozilla Firefox/firefox.exe', '/usr/bin/firefox', '/Applications/Firefox.app/Contents/MacOS/firefox'].find(existsSync);
if (!firefox) { console.log('Firefox not found; pass --firefox=PATH'); process.exit(0); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const UUID = '6f0b3a2e-0d5c-4b2a-9f43-0c1e9a7d2b11';

const { server, port: httpPort, log, state } = await startServer();
const base = `http://127.0.0.1:${httpPort}`;
const profile = mkdtempSync(join(tmpdir(), 'og-ff-'));
const dl = mkdtempSync(join(tmpdir(), 'og-ffdl-'));
const prefs = {
  'extensions.webextensions.uuids': JSON.stringify({ 'opengrab@opengrab': UUID }),
  'browser.download.dir': dl,
  'browser.download.folderList': 2,
  'browser.download.useDownloadDir': true,
  'browser.download.always_ask_before_handling_new_types': false,
  'browser.download.alwaysOpenPanel': false,
  'media.autoplay.default': 0,
  'browser.shell.checkDefaultBrowser': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'browser.aboutwelcome.enabled': false,
  'remote.prefs.recommended': true,
};
// --widevine: copy Google's Widevine module from an installed Firefox profile into the
// throwaway test profile (so YouTube behaves as it does for real users with DRM support).
if (widevine) {
  const profilesDir = join(process.env.APPDATA || '', 'Mozilla', 'Firefox', 'Profiles');
  let found = null;
  for (const p of existsSync(profilesDir) ? readdirSync(profilesDir) : []) {
    const gmp = join(profilesDir, p, 'gmp-widevinecdm');
    if (existsSync(gmp)) { const v = readdirSync(gmp)[0]; if (v) { found = { dir: join(gmp, v), version: v }; break; } }
  }
  if (!found) { console.log('No Widevine module found; skipping --widevine'); } else {
    cpSync(found.dir, join(profile, 'gmp-widevinecdm', found.version), { recursive: true });
    Object.assign(prefs, {
      'media.eme.enabled': true,
      'media.gmp-widevinecdm.enabled': true,
      'media.gmp-widevinecdm.visible': true,
      'media.gmp-widevinecdm.version': found.version,
      'media.gmp-widevinecdm.abi': 'x86_64-msvc-x64',
      'media.gmp-widevinecdm.autoupdate': false,
      'media.gmp-manager.updateEnabled': false,
    });
    console.log('Widevine', found.version, 'installed in the test profile');
  }
}
writeFileSync(join(profile, 'user.js'), Object.entries(prefs).map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`).join('\n'));

const port = await new Promise((r) => { const s = net.createServer().listen(0, () => { const p = s.address().port; s.close(() => r(p)); }); });
const proc = spawn(firefox, ['-headless', '-no-remote', '-profile', profile, '--remote-debugging-port', String(port), 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let stderr = '';
proc.stderr.on('data', (d) => { stderr += d; });
for (let i = 0; i < 100 && !/WebDriver BiDi listening/.test(stderr); i++) await sleep(150);

const ws = new WebSocket(`ws://127.0.0.1:${port}/session`);
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
let seq = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, (m) => (m.type === 'error' ? rej(new Error(`${method}: ${m.error} ${m.message}`)) : res(m.result)));
  ws.send(JSON.stringify({ id, method, params }));
});

await send('session.new', { capabilities: { alwaysMatch: { acceptInsecureCerts: true } } });
await send('webExtension.install', { extensionData: { type: 'path', path: ext } });
await sleep(1500);
const { context: harness } = await send('browsingContext.create', { type: 'tab' });
await send('browsingContext.navigate', { context: harness, url: `${base}/page/harness.html`, wait: 'complete' });
await sleep(500);

async function evaluate(expr, context = harness) {
  const r = await send('script.evaluate', { expression: `(async () => JSON.stringify(await (${expr})))()`, target: { context }, awaitPromise: true });
  if (r.type === 'exception') throw new Error(r.exceptionDetails?.text || 'eval exception');
  return r.result.value === undefined || r.result.value === 'undefined' ? undefined : JSON.parse(r.result.value);
}
const rpc = async (target, method, ...a) => {
  const r = await evaluate(`window.ogcall(${JSON.stringify({ msg: { __rpc: 1, target, method, args: a } })})`);
  if (r?.__error) throw new Error(r.__error);
  return r?.result;
};
async function openTab(url) {
  const { context } = await send('browsingContext.create', { type: 'tab' });
  await send('browsingContext.navigate', { context, url, wait: 'complete' });
  await sleep(1500);
  const tabs = await evaluate(`window.ogcall({ api: { ns: 'tabs', fn: 'query', args: [{}] } })`);
  const tab = tabs.find((t) => t.url === url) || tabs.find((t) => t.url.split(/[?#]/)[0] === url.split(/[?#]/)[0]) || tabs.find((t) => new URL(t.url).hostname.endsWith(new URL(url).hostname.replace(/^www./, '')));
  if (!tab) console.log('  tab urls:', tabs.map((t) => t.url).join(' | '));
  const tabId = tab?.id;
  return { context, tabId };
}
async function waitItem(tabId, kind, timeout = 30000) {
  const end = Date.now() + timeout;
  let st = null;
  while (Date.now() < end) {
    st = await rpc('hub', 'getTabState', tabId);
    const it = st.items.find((i) => (!kind || i.kind === kind) && i.status !== 'detecting' && i.variants?.length);
    if (it) return it;
    await sleep(400);
  }
  throw new Error(`no item detected: ${JSON.stringify((st?.items || []).map((i) => [i.kind, i.status, i.error]))}`);
}
async function runDownload(tabId, item, opts = {}, timeout = 120000) {
  const r = await rpc('hub', 'download', tabId, item.id, opts);
  if (!r.ok) throw new Error(`enqueue: ${r.reason}`);
  const end = Date.now() + timeout;
  for (;;) {
    const j = (await rpc('hub', 'engineList')).find((x) => x.id === r.jobId);
    if (j && ['complete', 'error', 'cancelled'].includes(j.state)) {
      if (j.state !== 'complete') throw new Error(`job ${j.state}: ${j.error}`);
      return j;
    }
    if (Date.now() > end) throw new Error(`timeout (${j?.state} ${Math.round((j?.progress || 0) * 100)}%)`);
    await sleep(500);
  }
}
async function fileOf(job) {
  for (let i = 0; i < 40; i++) {
    const [d] = await evaluate(`window.ogcall({ api: { ns: 'downloads', fn: 'search', args: [{ id: ${job.downloadId} }] } })`);
    if (d?.state === 'complete' && existsSync(d.filename)) return d.filename;
    await sleep(250);
  }
  throw new Error('downloaded file not found');
}

const results = [];
async function test(name, fn) {
  const t0 = Date.now();
  try {
    const info = await fn();
    results.push(true);
    console.log(`✔ ${name} (${Date.now() - t0} ms)${info ? ` — ${info}` : ''}`);
  } catch (e) {
    results.push(false);
    console.log(`✘ ${name}: ${e.message}`);
  }
}
const expect = (c, m) => { if (!c) throw new Error(m); };
const describe = (f, i) => `${f.split(/[\\/]/).pop()} ${i.format} v${i.video ?? '-'} a${i.audio ?? '-'} s${i.subtitle ?? '-'}${i.duration ? ` ${i.duration.toFixed(1)}s` : ''}`;

if (widevine) await test('firefox: normal YouTube video is not flagged as DRM (Widevine present)', async () => {
  const { tabId } = await openTab('https://www.youtube.com/watch?v=jNQXAC9IVRw');
  await sleep(12000); // let the player start and probe DRM support
  const item = await waitItem(tabId, 'youtube', 45000);
  const st = await rpc('hub', 'getTabState', tabId);
  expect(!item.drm, 'item flagged DRM');
  expect(!st.page?.drm, 'page flagged DRM: ' + st.page?.drm);
  const j = await runDownload(tabId, item);
  const file = await fileOf(j);
  const i = inspectFile(file);
  expect(i.video >= 1 && i.audio >= 1, JSON.stringify(i));
  return 'not flagged; downloaded ' + describe(file, i);
});

if (!only) await test('firefox: toolbar button opens the panel page', async () => {
  const popup = await evaluate(`window.ogcall({ api: { ns: 'browserAction', fn: 'getPopup', args: [{}] } })`);
  expect(popup === `moz-extension://${UUID}/ui/popup.html`, `popup is ${popup}`);
  return popup;
});

if (!only) await test('firefox: direct mp4 (probe + native download, real filename)', async () => {
  const { tabId } = await openTab(`${base}/page/direct.html`);
  const item = await waitItem(tabId, 'file');
  const j = await runDownload(tabId, item);
  const f = await fileOf(j);
  const i = inspectFile(f);
  expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
  expect(/Direct MP4 test \(og\)\.mp4$/.test(f), f);
  return `${item.variants[0].label} → ${describe(f, i)}`;
});

await test('firefox: HLS master + subtitles (engine, FFmpeg in background page)', async () => {
  const { tabId } = await openTab(`${base}/page/hls.html`);
  const item = await waitItem(tabId, 'hls');
  const j = await runDownload(tabId, item, { variantId: item.variants[0].id });
  const f = await fileOf(j);
  const i = inspectFile(f);
  expect(i.format === 'mp4' && i.video === 1 && i.audio === 1 && i.subtitle === 1, JSON.stringify(i));
  return describe(f, i);
});

await test('firefox: AES-128 HLS', async () => {
  const { tabId } = await openTab(`${base}/page/aes.html`);
  const item = await waitItem(tabId, 'hls');
  const j = await runDownload(tabId, item);
  const f = await fileOf(j);
  const i = inspectFile(f);
  expect(i.format === 'mp4' && i.video === 1 && Math.abs(i.duration - 12) < 1.5, JSON.stringify(i));
  return describe(f, i);
});

if (!only) await test('firefox: long HLS (2 h 29 min, 1489 segments) downloads completely', async () => {
  const { tabId } = await openTab(`${base}/page/long.html`);
  const item = await waitItem(tabId, 'hls');
  const want = state.long?.duration;
  expect(want && Math.abs(item.duration - want) < 5, `duration ${item.duration}, expected ${want}`);
  const t0 = Date.now();
  const j = await runDownload(tabId, item, {}, 900000);
  const f = await fileOf(j);
  const i = inspectFile(f);
  expect(i.video === 1 && i.audio === 1 && Math.abs(i.duration - want) < 15, JSON.stringify(i));
  expect(!j.warning, `warning: ${j.warning}`);
  return `${state.long.segments} segments in ${((Date.now() - t0) / 1000).toFixed(0)} s — ${describe(f, i)}`;
});

if (!only) await test('firefox: broken HLS (every segment an error page) fails within seconds with the reason', async () => {
  const { tabId } = await openTab(`${base}/page/brokenhtml.html`);
  const item = await waitItem(tabId, 'hls');
  const before = state.brokenRequests;
  const t0 = Date.now();
  let err = null;
  try { await runDownload(tabId, item, {}, 60000); } catch (e) { err = e; }
  const ms = Date.now() - t0;
  expect(err && /first segment couldn't be downloaded: the server sent a web page/.test(err.message), err ? err.message : 'download did not fail');
  expect(ms < 20000, `took ${ms} ms`);
  expect(state.brokenRequests - before < 20, `${state.brokenRequests - before} broken segments requested`);
  return `${(ms / 1000).toFixed(1)} s — ${err.message.replace(/^job error: /, '')}`;
});

if (!only) await test('firefox: HLS links that expire mid-download are refreshed', async () => {
  const { tabId } = await openTab(`${base}/page/expiring.html`);
  const item = await waitItem(tabId, 'hls');
  await fetch(`${base}/expiring/reset`);
  const j = await runDownload(tabId, item);
  const f = await fileOf(j);
  const i = inspectFile(f);
  expect(i.video === 1 && i.audio === 1 && Math.abs(i.duration - 12) < 1.5, JSON.stringify(i));
  expect(state.expiring.refused > 0, 'server never refused an old link');
  return `${state.expiring.refused} expired links refused, then refreshed — ${describe(f, i)}`;
});

await test('firefox: DASH', async () => {
  const { tabId } = await openTab(`${base}/page/dash.html`);
  const item = await waitItem(tabId, 'dash');
  const j = await runDownload(tabId, item);
  const f = await fileOf(j);
  const i = inspectFile(f);
  expect(i.format === 'mp4' && i.video === 1 && i.audio === 1, JSON.stringify(i));
  return describe(f, i);
});

await test('firefox: protected file (referer + cookie replay via webRequest)', async () => {
  const { tabId } = await openTab(`${base}/page/protected.html`);
  const item = await waitItem(tabId, 'file');
  const before = log.length;
  const j = await runDownload(tabId, item);
  const f = await fileOf(j);
  const ok = log.slice(before).some((l) => l.path === '/protected/video.mp4' && l.referer.includes('/page/protected.html') && l.cookie.includes('session=ok'));
  expect(ok, 'headers not replayed');
  return describe(f, inspectFile(f));
});

await test('firefox: audio only → mp3', async () => {
  const { tabId } = await openTab(`${base}/page/direct.html`);
  const item = await waitItem(tabId, 'file');
  const j = await runDownload(tabId, item, { audioOnly: true });
  const f = await fileOf(j);
  expect(inspectFile(f).format === 'mp3', f);
  return f.split(/[\\/]/).pop();
});

await test('firefox: live HLS recording', async () => {
  const { tabId } = await openTab(`${base}/page/live.html`);
  const item = await waitItem(tabId, 'hls');
  expect(item.live, 'not live');
  const r = await rpc('hub', 'download', tabId, item.id, {});
  await sleep(7000);
  await rpc('hub', 'engine', 'stop', r.jobId);
  let j;
  for (let k = 0; k < 120; k++) {
    j = (await rpc('hub', 'engineList')).find((x) => x.id === r.jobId);
    if (['complete', 'error'].includes(j.state)) break;
    await sleep(500);
  }
  expect(j.state === 'complete', `${j.state} ${j.error}`);
  const i = inspectFile(await fileOf(j));
  expect(i.format === 'mp4' && i.duration >= 4, JSON.stringify(i));
  return `${i.duration.toFixed(1)}s`;
});

if (online) {
  await test('firefox: YouTube (online)', async () => {
    const { tabId } = await openTab('https://www.youtube.com/watch?v=jNQXAC9IVRw');
    const item = await waitItem(tabId, 'youtube', 45000);
    const j = await runDownload(tabId, item);
    const f = await fileOf(j);
    const i = inspectFile(f);
    expect(i.video >= 1 && i.audio >= 1, JSON.stringify(i));
    return `${item.ytClient} ${describe(f, i)}`;
  });
}

if (online) {
  await test('firefox: YouTube via YouTube.js only (in-page signature decoding)', async () => {
    const harnessCall = (ns, fn, args) => evaluate('window.ogcall(' + JSON.stringify({ api: { ns, fn, args } }) + ')');
    const bundled = JSON.parse(require_rules());
    bundled.youtube.strategies = ['ytjs'];
    bundled.youtube.ytjsClients = ['TV_SIMPLY'];
    await harnessCall('storage.local', 'set', [{ remoteRules: { fetched: Date.now(), data: bundled } }]);
    await sleep(800);
    try {
      const { tabId } = await openTab('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      const item = await waitItem(tabId, 'youtube', 60000);
      expect(item.ytClient === 'ytjs:TV_SIMPLY', 'client ' + item.ytClient);
      const j = await runDownload(tabId, item, { audioOnly: true });
      const file = await fileOf(j);
      expect(inspectFile(file).format === 'mp3', file);
      return item.variants.length + ' formats via ' + item.ytClient + ', ' + file.split(/[\\/]/).pop();
    } finally {
      await harnessCall('storage.local', 'remove', ['remoteRules']);
    }
  });
}

if (!only) await test('firefox: diagnostic log collects hub and engine entries, secrets masked', async () => {
  const entries = await rpc('hub', 'logGet');
  expect(Array.isArray(entries) && entries.some((e) => e.source === 'download' && /^Start /.test(e.msg)), 'no download entries');
  if (online) expect(entries.some((e) => e.source === 'youtube' && /^ytjs /.test(e.msg)), 'engine-side YouTube.js attempts missing');
  const text = JSON.stringify(entries);
  expect(!/[?&](sig|signature|lsig|pot)=[^&…"]{8,}/.test(text), 'unmasked signature in the log');
  // (WebDriver BiDi can't open moz-extension pages; the viewer itself is covered by the Chrome suite.)
  return `${entries.length} entries`;
});

console.log(`\n${results.filter(Boolean).length}/${results.length} passed (Firefox)`);
try { await send('session.end'); } catch { /* ignore */ }
ws.close();
proc.kill();
server.close();
await sleep(800);
try { rmSync(profile, { recursive: true, force: true }); rmSync(dl, { recursive: true, force: true }); } catch { /* locked */ }
process.exit(results.every(Boolean) ? 0 : 1);
