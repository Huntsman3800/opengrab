// Renders the OpenGrab logo (SVG) to PNG icons with Playwright's Chromium.
// Usage: node scripts/icons.mjs
import { chromium } from 'playwright';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'src', 'icons');
mkdirSync(outDir, { recursive: true });

export function logoSvg(active) {
  const bg = active
    ? '<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8a5cff"/><stop offset="1" stop-color="#2b7bff"/></linearGradient>'
    : '<linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#9aa0aa"/><stop offset="1" stop-color="#6e747e"/></linearGradient>';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>${bg}</defs>
  <rect x="4" y="4" width="120" height="120" rx="30" fill="url(#g)"/>
  <path d="M51 28 L51 70 L84 49 Z" fill="#fff" stroke="#fff" stroke-width="10" stroke-linejoin="round"/>
  <path d="M30 84 V92 A10 10 0 0 0 40 102 H88 A10 10 0 0 0 98 92 V84" fill="none" stroke="#fff" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;
}

const browser = await chromium.launch();
const page = await browser.newPage({ deviceScaleFactor: 1 });
for (const active of [true, false]) {
  const svg = logoSvg(active);
  writeFileSync(join(outDir, active ? 'logo.svg' : 'logo-idle.svg'), svg);
  for (const size of active ? [16, 32, 48, 128] : [16, 32, 48]) {
    await page.setContent(`<html><body style="margin:0;background:transparent"><img id="i" width="${size}" height="${size}" src="data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}"></body></html>`);
    const el = await page.$('#i');
    const png = await el.screenshot({ omitBackground: true });
    writeFileSync(join(outDir, `${active ? 'active' : 'idle'}-${size}.png`), png);
  }
}
await browser.close();
console.log('Icons written to', outDir);
