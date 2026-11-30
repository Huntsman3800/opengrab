// Verifies real on-disk file names (subfolder, Smart Naming directory, duplicate suffixes).
// Playwright always redirects downloads to GUID-named files, so this test drives Chromium over
// a plain CDP websocket instead.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ext = join(root, 'dist', 'chrome');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { server, port: httpPort } = await startServer();
const ud = mkdtempSync(join(tmpdir(), 'og-n-'));
const dl = mkdtempSync(join(tmpdir(), 'og-ndl-'));
mkdirSync(join(ud, 'Default'), { recursive: true });
writeFileSync(join(ud, 'Default', 'Preferences'), JSON.stringify({ download: { default_directory: dl, prompt_for_download: false } }));
const proc = spawn(chromium.executablePath(), [`--user-data-dir=${ud}`, '--headless=new', '--remote-debugging-port=0', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res) => { proc.stderr.on('data', (d) => { const m = /DevTools listening on (ws:\/\/\S+)/.exec(String(d)); if (m) res(m[1]); }); });

const ws = new WebSocket(wsUrl);
await new Promise((r) => ws.addEventListener('open', r));
let seq = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});
const send = (method, params = {}, sessionId) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, (m) => (m.error ? rej(new Error(`${method}: ${m.error.message}`)) : res(m.result)));
  ws.send(JSON.stringify({ id, method, params, sessionId }));
});

async function targets() { return (await send('Target.getTargets')).targetInfos; }
let hub;
for (let i = 0; i < 50 && !hub; i++) { hub = (await targets()).find((t) => t.url.endsWith('/background/hub.js')); if (!hub) await sleep(200); }
const extId = new URL(hub.url).host;
const { targetId: pageT } = await send('Target.createTarget', { url: `chrome-extension://${extId}/pages/help.html` });
const { sessionId } = await send('Target.attachToTarget', { targetId: pageT, flatten: true });
await sleep(800);
async function evaluate(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval error');
  return r.result.value;
}
const rpc = async (target, method, ...args) => {
  const r = await evaluate(`chrome.runtime.sendMessage(${JSON.stringify({ __rpc: 1, target, method, args })})`);
  if (r?.__error) throw new Error(r.__error);
  return r?.result;
};

async function openTab(path) {
  const url = `http://127.0.0.1:${httpPort}${path}`;
  await send('Target.createTarget', { url });
  await sleep(1500);
  return evaluate(`chrome.tabs.query({}).then(ts => ts.find(t => t.url === ${JSON.stringify(url)})?.id)`);
}
async function downloadFirst(tabId, kind, opts = {}) {
  let item;
  for (let i = 0; i < 60 && !item; i++) {
    const st = await rpc('hub', 'getTabState', tabId);
    item = st.items.find((x) => x.kind === kind && x.status === 'ready');
    if (!item) await sleep(250);
  }
  const r = await rpc('hub', 'download', tabId, item.id, opts);
  for (let i = 0; i < 240; i++) {
    const j = (await rpc('hub', 'engineList')).find((x) => x.id === r.jobId);
    if (j && ['complete', 'error'].includes(j.state)) return j;
    await sleep(250);
  }
  console.log(JSON.stringify((await rpc('hub', 'engineList')).map(j => [j.state, j.error, j.downloadId])), JSON.stringify(await evaluate('chrome.downloads.search({})')).slice(0, 600));
  throw new Error('timeout');
}

const results = [];
const check = (name, cond, extra = '') => { results.push(cond); console.log(`${cond ? '✔' : '✘'} ${name}${extra ? ` — ${extra}` : ''}`); };
const files = () => readdirSync(dl, { recursive: true }).map((f) => f.split('\\').join('/')).filter((f) => !f.endsWith('.crdownload')).sort();

try {
  const t1 = await openTab('/page/direct.html');
  const j1 = await downloadFirst(t1, 'file');
  check('plain name in download folder', files().includes('Direct MP4 test (og).mp4'), j1.filename);

  await downloadFirst(t1, 'file');
  await sleep(500);
  check('duplicate name gets a suffix', files().some((f) => /^Direct MP4 test \(og\) ?\(1\)\.mp4$/.test(f)), files().join(', '));

  await evaluate(`chrome.storage.local.get('settings').then(({settings}) => chrome.storage.local.set({ settings: { ...(settings||{}), subdir: 'OpenGrab', smartNaming: '[default]\\ntemplate = "%title"\\nmax_length = 64\\n[[rule]]\\nurl = "127.0.0.1"\\ntemplate = "%hostname - %title"\\ndirectory = "Local"\\nreplace = [[" \\\\\\\\(og\\\\\\\\)", ""]]\\n' } }))`);
  await sleep(300);
  const t2 = await openTab('/page/hls.html');
  const j3 = await downloadFirst(t2, 'hls');
  check('subfolder + Smart Naming rule (directory, template, replace)', files().includes('OpenGrab/Local/127.0.0.1 - HLS master test.mp4'), `${j3.state} ${files().join(', ')}`);
} catch (e) {
  console.log('✘ error:', e.message);
  results.push(false);
} finally {
  ws.close();
  proc.kill();
  server.close();
  await sleep(500);
  try { rmSync(ud, { recursive: true, force: true }); rmSync(dl, { recursive: true, force: true }); } catch { /* locked */ }
}
console.log(`${results.filter(Boolean).length}/${results.length} passed`);
process.exit(results.every(Boolean) ? 0 : 1);
