// Captures screenshots of the UI (light + dark) for visual review: tests/e2e/screens/*.png
import { chromium } from 'playwright';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ext = join(root, 'dist', 'chrome');
const out = join(root, 'tests', 'e2e', 'screens');
mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { server, port } = await startServer();

for (const scheme of ['light', 'dark']) {
  const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'og-s-')), {
    headless: true, channel: 'chromium', colorScheme: scheme, acceptDownloads: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  const isOurs = (w) => w.url().endsWith('/background/hub.js');
  let sw = ctx.serviceWorkers().find(isOurs);
  if (!sw) sw = await ctx.waitForEvent('serviceworker', { predicate: isOurs });
  const id = sw.url().split('/')[2];
  const p = await ctx.newPage();
  await p.goto(`http://127.0.0.1:${port}/page/multi.html`);
  await sleep(500);
  const p2 = await ctx.newPage();
  await p2.goto(`http://127.0.0.1:${port}/page/live.html`);
  await sleep(2500);
  const tabId = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, p.url());
  // Start one download so the progress section shows.
  const ui = await ctx.newPage();
  await ui.setViewportSize({ width: 460, height: 600 });
  await ui.goto(`chrome-extension://${id}/ui/popup.html?tabId=${tabId}`);
  await ui.waitForSelector('.item .dl');
  const liveTab = await sw.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, p2.url());
  const st = await ui.evaluate((t) => chrome.runtime.sendMessage({ __rpc: 1, target: 'hub', method: 'getTabState', args: [t] }), liveTab);
  const live = st.result.items.find((i) => i.live);
  if (live) await ui.evaluate(([t, i]) => chrome.runtime.sendMessage({ __rpc: 1, target: 'hub', method: 'download', args: [t, i, {}] }), [liveTab, live.id]);
  await ui.locator('.item .dl').first().click();
  await sleep(3500);
  await ui.screenshot({ path: join(out, `popup-${scheme}.png`) });
  await ui.locator('.item .more').first().click();
  await sleep(300);
  await ui.screenshot({ path: join(out, `popup-menu-${scheme}.png`) });
  if (scheme === 'light') {
    for (const [name, path] of [['options', 'pages/options.html'], ['smartnaming', 'pages/smartnaming.html'], ['help', 'pages/help.html'], ['history', 'pages/history.html']]) {
      const pg = await ctx.newPage();
      await pg.setViewportSize({ width: 1000, height: 900 });
      await pg.goto(`chrome-extension://${id}/${path}`);
      await sleep(600);
      await pg.screenshot({ path: join(out, `${name}.png`), fullPage: name === 'options' });
      await pg.close();
    }
  }
  await ctx.close();
}
server.close();
console.log('Screenshots in', out);
