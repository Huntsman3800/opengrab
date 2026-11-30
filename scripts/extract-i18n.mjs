// Collects English UI strings from the source (t('key', 'text') calls and data-i18n markup)
// into src/_locales/en/messages.json. Translators copy that file to _locales/<lang>/.
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src');

const manual = {
  extName: 'OpenGrab — Video Downloader',
  extDescription: 'Free and open-source: download videos and audio from almost any website, including HLS and DASH streams.',
  cmdOpenPanel: 'Open the OpenGrab panel',
  cmdDefaultAction: 'Download the best media on this page',
  menuNoMedia: 'No media detected',
  downloadFailed: 'Download failed',
  noMediaHere: 'No media detected on this page',
  notifDone: 'Download complete',
};

function walk(dir, out = []) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (n !== 'vendor' && n !== '_locales') walk(p, out); } else out.push(p);
  }
  return out;
}

const found = new Map();
const add = (k, v, file) => {
  v = v.replace(/\\'/g, "'").replace(/\\"/g, '"').replace(/\\n/g, '\n').trim();
  if (found.has(k) && found.get(k) !== v) console.warn(`! "${k}" has different texts:\n   ${found.get(k)}\n   ${v}  (${file})`);
  if (!found.has(k)) found.set(k, v);
};
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\s+/g, ' ');

for (const f of walk(src)) {
  const ext = extname(f);
  const text = readFileSync(f, 'utf8');
  if (ext === '.js') {
    for (const m of text.matchAll(/\bt\(\s*'(\w+)'\s*,\s*'((?:[^'\\]|\\.)*)'/g)) add(m[1], m[2], f);
    for (const m of text.matchAll(/\bt\(\s*'(\w+)'\s*,\s*"((?:[^"\\]|\\.)*)"/g)) add(m[1], m[2], f);
  } else if (ext === '.html') {
    for (const m of text.matchAll(/<(\w+)([^>]*?)\sdata-i18n="(\w+)"([^>]*)>([^<]*)</g)) add(m[3], decode(m[5]), f);
    for (const m of text.matchAll(/<\w+([^>]*)>/g)) {
      const attrs = m[1];
      for (const a of ['title', 'placeholder', 'aria-label']) {
        const key = new RegExp(`data-i18n-${a}="(\\w+)"`).exec(attrs)?.[1];
        const val = new RegExp(`\\s${a}="([^"]*)"`).exec(attrs)?.[1];
        if (key && val) add(key, decode(val), f);
      }
    }
  }
}

const out = {};
for (const [k, v] of Object.entries(manual)) out[k] = { message: v };
for (const k of [...found.keys()].sort()) out[k] = { message: found.get(k) };
writeFileSync(join(src, '_locales', 'en', 'messages.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`Wrote ${Object.keys(out).length} messages`);
