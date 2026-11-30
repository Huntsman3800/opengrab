// Generates test media (MP4, HLS TS/AES/fMP4, DASH, WebM, MP3) with the bundled FFmpeg
// WebAssembly build, running inside Playwright's Chromium. Output: tests/fixtures/media/
import http from 'node:http';
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const out = join(here, 'media');
const core = join(root, 'node_modules', '@ffmpeg', 'core', 'dist', 'esm');

const force = process.argv.includes('--force');
const haveBase = !force && existsSync(join(out, 'video.mp4'));
// A one-minute stream in six-second segments (tiny picture and sound). The test server repeats it
// with shifted timestamps to serve a 2.5-hour, 1489-segment stream (tests/e2e/longstream.mjs).
const haveLong = !force && existsSync(join(out, 'longbase', 'index.m3u8'));
if (haveBase && haveLong) {
  console.log('Fixtures already exist (use --force to regenerate).');
  process.exit(0);
}
if (!haveBase) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
}

const KEY = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
const IV = '00000000000000000000000000000abc';

const workerJs = `
import createFFmpegCore from '/core/ffmpeg-core.js';
const c = await createFFmpegCore({ mainScriptUrlOrBlob: '/core/ffmpeg-core.js#' + btoa(JSON.stringify({ wasmURL: '/core/ffmpeg-core.wasm', workerURL: '' })) });
const logs = [];
c.setLogger(({ message }) => { logs.push(message); });
self.onmessage = ({ data }) => {
  const { cmds, files, dirs } = data;
  for (const d of dirs) try { c.FS.mkdir(d); } catch {}
  for (const [name, bytes] of Object.entries(files)) c.FS.writeFile(name, new Uint8Array(bytes));
  const results = [];
  for (const args of cmds) {
    console.log('start', args.slice(-1)[0]);
    c.reset();
    const ret = c.exec(...args);
    results.push({ args: args.join(' '), ret, tail: ret ? logs.slice(-15).join('\\n') : '' });
    logs.length = 0;
  }
  const outFiles = {};
  const walk = (dir) => {
    for (const n of c.FS.readdir(dir)) {
      if (n === '.' || n === '..') continue;
      const p = dir === '/' ? '/' + n : dir + '/' + n;
      if (['/dev', '/proc', '/tmp', '/home'].includes(p)) continue;
      const st = c.FS.stat(p);
      if (c.FS.isDir(st.mode)) walk(p); else outFiles[p.slice(1)] = c.FS.readFile(p);
    }
  };
  walk('/');
  postMessage({ results, outFiles });
};
postMessage({ ready: true });
`;

const LONG = ['-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=2:duration=60', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=8000:duration=60', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '12', '-keyint_min', '12', '-sc_threshold', '0', '-b:v', '8k', '-c:a', 'aac', '-ac', '1', '-b:a', '8k', '-shortest', '-f', 'hls', '-hls_time', '6', '-hls_playlist_type', 'vod', '-hls_segment_filename', 'longbase/seg_%02d.ts', 'longbase/index.m3u8'];

const BASE = [
  ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=12', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=12', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '60', '-c:a', 'aac', '-b:a', '96k', '-shortest', 'video.mp4'],
  ['-i', 'video.mp4', '-vf', 'scale=640:360', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-c:a', 'copy', 'v360.mp4'],
  ['-i', 'video.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', 'hls/720_%03d.ts', 'hls/720.m3u8'],
  ['-i', 'v360.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_filename', 'hls/360_%03d.ts', 'hls/360.m3u8'],
  ['-i', 'video.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_key_info_file', 'keyinfo.txt', '-hls_segment_filename', 'aes/seg_%03d.ts', 'aes/index.m3u8'],
  ['-i', 'video.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', 'init.mp4', '-hls_segment_filename', 'fmp4/seg_%03d.m4s', 'fmp4/index.m3u8'],
  ['-i', 'video.mp4', '-map', '0:v', '-map', '0:a', '-c', 'copy', '-f', 'dash', '-seg_duration', '2', '-use_template', '1', '-use_timeline', '1', '-init_seg_name', 'init-$RepresentationID$.m4s', '-media_seg_name', 'chunk-$RepresentationID$-$Number%05d$.m4s', '-adaptation_sets', 'id=0,streams=v id=1,streams=a', 'dash/manifest.mpd'],
  ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=6', '-f', 'lavfi', '-i', 'sine=frequency=660:duration=6', '-c:v', 'libvpx', '-deadline', 'realtime', '-cpu-used', '8', '-b:v', '600k', '-threads', '1', '-c:a', 'libopus', '-shortest', 'clip.webm'],
  ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=20', '-c:a', 'libmp3lame', '-b:a', '128k', 'audio.mp3'],
  ['-i', 'video.mp4', '-an', '-c:v', 'copy', 'vonly.mp4'],
  ['-i', 'video.mp4', '-vn', '-c:a', 'copy', 'aonly.m4a'],
];
const cmds = [...(haveBase ? [] : BASE), ...(haveLong ? [] : [LONG])];
const dirs = [...(haveBase ? ['/aes'] : ['/hls', '/aes', '/fmp4', '/dash']), ...(haveLong ? [] : ['/longbase'])];

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    return res.end('<!doctype html><title>gen</title>');
  }
  if (url.pathname === '/save' && req.method === 'POST') {
    const name = url.searchParams.get('name');
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (name !== 'keyinfo.txt' && !name.includes('..')) {
        const p = join(out, name);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, Buffer.concat(chunks));
      }
      res.writeHead(200); res.end('ok');
    });
    return;
  }
  if (url.pathname === '/worker.js') {
    res.writeHead(200, { 'Content-Type': 'text/javascript' });
    return res.end(workerJs);
  }
  if (url.pathname.startsWith('/core/')) {
    const f = join(core, url.pathname.slice(6));
    res.writeHead(200, { 'Content-Type': f.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' });
    return res.end(readFileSync(f));
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const browser = await chromium.launch();
const page = await browser.newPage();
page.on('console', (m) => console.log('[page]', m.text().slice(0, 300)));
page.on('pageerror', (e) => console.log('[pageerror]', e.message));
await page.goto(`http://127.0.0.1:${port}/`);
const result = await page.evaluate(async ({ cmds, dirs, key, iv }) => {
  const w = new Worker('/worker.js', { type: 'module' });
  await new Promise((r) => { w.onmessage = (e) => { if (e.data.ready) r(); }; });
  const files = {
    'aes/key.bin': key,
    'keyinfo.txt': Array.from(new TextEncoder().encode(`key.bin\naes/key.bin\n${iv}\n`)),
  };
  return new Promise((resolve) => {
    w.onmessage = async (e) => {
      for (const [k, v] of Object.entries(e.data.outFiles)) {
        await fetch('/save?name=' + encodeURIComponent(k), { method: 'POST', body: v });
      }
      resolve({ results: e.data.results, outFiles: {} });
    };
    w.postMessage({ cmds, files, dirs });
  });
}, { cmds, dirs, key: Array.from(KEY), iv: IV });
await browser.close();
server.close();

let failed = false;
for (const r of result.results) {
  if (r.ret !== 0) { failed = true; console.error('FAILED:', r.args, '\n', r.tail); }
}
for (const [name, bytes] of Object.entries(result.outFiles)) {
  if (name === 'keyinfo.txt') continue;
  const p = join(out, name);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, Buffer.from(bytes));
}

if (haveBase) {
  console.log(failed ? 'Some fixtures failed' : 'Long-stream base written to', join(out, 'longbase'));
  process.exit(failed ? 1 : 0);
}

// Master playlist with subtitles, written by hand.
mkdirSync(join(out, 'hls', 'subs'), { recursive: true });
writeFileSync(join(out, 'hls', 'subs', 'en.vtt'), 'WEBVTT\n\n00:00:01.000 --> 00:00:04.000\nHello from OpenGrab\n\n00:00:05.000 --> 00:00:08.000\nSecond line\n');
writeFileSync(join(out, 'hls', 'subs', 'en.m3u8'), '#EXTM3U\n#EXT-X-TARGETDURATION:12\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:12,\nen.vtt\n#EXT-X-ENDLIST\n');
writeFileSync(join(out, 'hls', 'master.m3u8'), [
  '#EXTM3U',
  '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="subs/en.m3u8"',
  '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",SUBTITLES="subs"',
  '720.m3u8',
  '#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.64001e,mp4a.40.2",SUBTITLES="subs"',
  '360.m3u8',
  '',
].join('\n'));
writeFileSync(join(out, 'subs.vtt'), 'WEBVTT\n\n00:00:00.500 --> 00:00:03.000\nDirect file subtitle\n');
console.log(failed ? 'Some fixtures failed' : 'Fixtures written to', out);
process.exit(failed ? 1 : 0);
