// Local test server: media fixtures with Range support, a referer+cookie protected route,
// a simulated live HLS stream, and small test pages that "play" each kind of media.
import http from 'node:http';
import { readFileSync, statSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { longStream } from './longstream.mjs';

const media = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'media');

const TYPES = {
  '.mp4': 'video/mp4', '.m4a': 'audio/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg', '.m3u8': 'application/vnd.apple.mpegurl',
  '.ts': 'video/mp2t', '.m4s': 'video/iso.segment', '.mpd': 'application/dash+xml', '.vtt': 'text/vtt', '.bin': 'application/octet-stream',
};

function page(title, body) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title>
<meta property="og:title" content="${title} (og)"></head><body><h1>${title}</h1>${body}</body></html>`;
}

const PAGES = {
  direct: () => page('Direct MP4 test', '<video src="/media/video.mp4" controls autoplay muted width="640"></video>'),
  hls: () => page('HLS master test', '<script>fetch("/media/hls/master.m3u8").then(r=>r.text())</script>'),
  aes: () => page('AES-128 HLS test', '<script>fetch("/media/aes/index.m3u8").then(r=>r.text())</script>'),
  fmp4: () => page('fMP4 HLS test', '<script>fetch("/media/fmp4/index.m3u8").then(r=>r.text())</script>'),
  dash: () => page('DASH test', '<script>fetch("/media/dash/manifest.mpd").then(r=>r.text())</script>'),
  dashnodur: () => page('DASH unknown length test', '<script>fetch("/nodur.mpd").then(r=>r.text())</script>'),
  dashsingle: () => page('DASH single-file test', '<script>fetch("/single.mpd").then(r=>r.text())</script>'),
  webm: () => page('WebM test', '<video src="/media/clip.webm" controls autoplay muted width="640"></video>'),
  audio: () => page('MP3 test', '<audio src="/media/audio.mp3" controls autoplay muted></audio>'),
  protected: () => page('Protected test', '<script>document.cookie="session=ok; path=/";</script><video src="/protected/video.mp4" controls autoplay muted width="640"></video>'),
  live: () => page('Live HLS test', '<script>fetch("/live/index.m3u8").then(r=>r.text())</script>'),
  ytembed: () => page('Embed test', '<iframe width="560" height="315" src="https://www.youtube-nocookie.com/embed/jNQXAC9IVRw" allowfullscreen></iframe>'),
  harness: () => page('Harness', '<script>let n=0;const w={};addEventListener("message",(e)=>{const r=e.data&&e.data.__ogtestReply;if(r&&w[r.id]){w[r.id](r.result);delete w[r.id];}});window.ogcall=(p)=>new Promise((res)=>{const id=++n;w[id]=res;postMessage({__ogtest:{id,...p}},location.origin);});</script>'),
  ytembedsig: () => page('Embed signature test', '<iframe width="560" height="315" src="https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ" allowfullscreen></iframe>'),
  multi: () => page('Multi test', '<video src="/media/video.mp4" muted autoplay width="320"></video><script>fetch("/media/hls/master.m3u8")</script>'),
  // Long and broken streams (robustness of long downloads).
  long: () => page('Long HLS test', '<script>fetch("/long/index.m3u8").then(r=>r.text())</script>'),
  brokenhtml: () => page('Broken HLS error pages', '<script>fetch("/broken/html/index.m3u8").then(r=>r.text())</script>'),
  broken404: () => page('Broken HLS 404', '<script>fetch("/broken/404/index.m3u8").then(r=>r.text())</script>'),
  brokenkey: () => page('Broken HLS key', '<script>fetch("/broken/key/index.m3u8").then(r=>r.text())</script>'),
  brokendash: () => page('Broken DASH', '<script>fetch("/broken/dash.mpd").then(r=>r.text())</script>'),
  expiring: () => page('Expiring links HLS', '<script>fetch("/expiring/index.m3u8").then(r=>r.text())</script>'),
  tsmap: () => page('TS with map HLS', '<script>fetch("/tsmap/index.m3u8").then(r=>r.text())</script>'),
  avfail: () => page('Audio fails HLS', '<script>fetch("/avfail/master.m3u8").then(r=>r.text())</script>'),
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hlsHead = (target) => ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${target}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
const segs720 = () => readdirSync(join(media, 'hls')).filter((f) => /^720_\d+\.ts$/.test(f)).sort();

/** Test routes for broken or tricky streams. Returns true when the request was handled. */
async function robustnessRoute(p, url, req, res, state) {
  const playlist = (lines) => {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
    res.end(lines.join('\n') + '\n');
    return true;
  };
  let m;
  if (p === '/long/index.m3u8' || p.startsWith('/long/seg_')) {
    state.long ||= longStream(media);
    if (!state.long) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('run npm run fixtures'); return true; }
    if (p === '/long/index.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      res.end(state.long.playlist());
      return true;
    }
    const k = Number(/^\/long\/seg_(\d+)\.ts$/.exec(p)?.[1] ?? -1);
    if (!(k >= 0 && k < state.long.segments)) { res.writeHead(404); res.end(); return true; }
    const data = state.long.segment(k);
    state.longServed = (state.longServed || 0) + 1;
    res.writeHead(200, { 'Content-Type': 'video/mp2t', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
    res.end(data);
    return true;
  }
  if ((m = /^\/broken\/(html|404|key)\/index\.m3u8$/.exec(p))) {
    // 1489 six-second segments (like a 2.5-hour video) that can never be downloaded.
    const lines = hlsHead(6);
    if (m[1] === 'key') lines.push('#EXT-X-KEY:METHOD=AES-128,URI="/broken/key/key.bin"');
    const aes = readdirSync(join(media, 'aes')).filter((f) => /^seg_\d+\.ts$/.test(f)).sort();
    for (let i = 0; i < 1489; i++) lines.push('#EXTINF:6.000000,', m[1] === 'key' ? `/media/aes/${aes[i % aes.length]}` : `/broken/${m[1]}/seg_${i}.ts`);
    lines.push('#EXT-X-ENDLIST');
    return playlist(lines);
  }
  if (p.startsWith('/broken/html/seg_')) {
    state.brokenRequests++;
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!DOCTYPE html><html><head><title>Access denied</title></head><body><h1>Access denied</h1></body></html>');
    return true;
  }
  if (p.startsWith('/broken/404/') || p.startsWith('/broken/dash/')) { state.brokenRequests++; res.writeHead(404); res.end(); return true; }
  if (p === '/broken/key/key.bin') { res.writeHead(401, { 'Content-Type': 'text/plain' }); res.end('unauthorized'); return true; }
  if (p === '/broken/dash.mpd') {
    res.writeHead(200, { 'Content-Type': 'application/dash+xml', 'Cache-Control': 'no-store' });
    res.end('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT2H29M"><Period>'
      + '<AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate timescale="1000" duration="6000" startNumber="1" initialization="/media/dash/init-0.m4s" media="/broken/dash/v-$Number$.m4s"/>'
      + '<Representation id="0" bandwidth="7000000" width="1280" height="720" codecs="avc1.64001f"/></AdaptationSet>'
      + '</Period></MPD>');
    return true;
  }
  if (p === '/expiring/reset') { state.expiring = { gen: 0, served: 0, refused: 0 }; res.writeHead(204); res.end(); return true; }
  if (p === '/expiring/index.m3u8') {
    // Segment links carry a token; after three segments the server only accepts the next token,
    // like CDN links that expire during a long download. A fresh playlist has the new token.
    const lines = hlsHead(2);
    for (const f of segs720()) lines.push('#EXTINF:2.000000,', `/expiring/${f}?tok=${state.expiring.gen}`);
    lines.push('#EXT-X-ENDLIST');
    return playlist(lines);
  }
  if ((m = /^\/expiring\/(720_\d+\.ts)$/.exec(p))) {
    if (url.searchParams.get('tok') !== String(state.expiring.gen)) {
      state.expiring.refused++;
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('token expired');
      return true;
    }
    if (++state.expiring.served === 3) state.expiring.gen++;
    serveFile(req, res, join(media, 'hls', m[1]));
    return true;
  }
  if (p === '/tsmap/index.m3u8') {
    // MPEG-TS segments with an EXT-X-MAP (allowed by the spec, used by some packagers).
    const lines = hlsHead(2);
    lines.push('#EXT-X-MAP:URI="/tsmap/init.ts"');
    for (const f of segs720()) lines.push('#EXTINF:2.000000,', `/media/hls/${f}`);
    lines.push('#EXT-X-ENDLIST');
    return playlist(lines);
  }
  if (p === '/tsmap/init.ts') {
    const first = readFileSync(join(media, 'hls', segs720()[0]));
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.end(first.subarray(0, 188 * 2)); // PAT + PMT
    return true;
  }
  if (p === '/avfail/master.m3u8') {
    return playlist(['#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",LANGUAGE="en",NAME="English",DEFAULT=YES,AUTOSELECT=YES,URI="/avfail/audio.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="aud"',
      '/avfail/video.m3u8']);
  }
  if (p === '/avfail/video.m3u8' || p === '/avfail/audio.m3u8') {
    const kind = p.includes('video') ? 'v' : 'a';
    const lines = hlsHead(2);
    for (let i = 0; i < 300; i++) lines.push('#EXTINF:2.000000,', `/avfail/${kind}/${i}.ts`);
    lines.push('#EXT-X-ENDLIST');
    return playlist(lines);
  }
  if (p.startsWith('/avfail/v/')) {
    // Video segments arrive slowly, so the video part is still running when the audio fails.
    state.avfailVideo.push(Date.now());
    await sleep(250);
    serveFile(req, res, join(media, 'hls', segs720()[0]));
    return true;
  }
  if (p.startsWith('/avfail/a/')) { res.writeHead(404); res.end(); return true; }
  return false;
}

function serveFile(req, res, file, extraHeaders = {}, { ignoreRange = false, cap = 0 } = {}) {
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); return res.end('not found'); }
  const size = statSync(file).size;
  const type = TYPES[extname(file)] || 'application/octet-stream';
  const range = ignoreRange ? null : /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  const data = readFileSync(file);
  const common = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store', ...extraHeaders };
  if (range) {
    let start = range[1] ? +range[1] : size - +range[2];
    let end = range[1] && range[2] ? +range[2] : size - 1;
    if (!range[1]) end = size - 1;
    end = Math.min(end, size - 1);
    if (cap) end = Math.min(end, start + cap - 1); // a server that caps the size of one range response
    if (start > end || start >= size) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { ...common, 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': end - start + 1 });
    return res.end(req.method === 'HEAD' ? undefined : data.subarray(start, end + 1));
  }
  res.writeHead(200, { ...common, 'Content-Length': size });
  res.end(req.method === 'HEAD' ? undefined : data);
}

export function startServer() {
  const started = Date.now();
  const log = [];
  const state = { brokenRequests: 0, expiring: { gen: 0, served: 0, refused: 0 }, avfailVideo: [] };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    log.push({ path: url.pathname, referer: req.headers.referer || '', cookie: req.headers.cookie || '', ua: req.headers['user-agent'] || '' });
    if (log.length > 5000) log.shift();
    const p = url.pathname;
    let m;
    if (await robustnessRoute(p, url, req, res, state)) return;
    if ((m = /^\/page\/(\w+)\.html$/.exec(p)) && PAGES[m[1]]) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(PAGES[m[1]](server.address().port));
    }
    if (p.startsWith('/media/')) return serveFile(req, res, join(media, decodeURIComponent(p.slice(7))));
    if (p.startsWith('/norange/')) return serveFile(req, res, join(media, decodeURIComponent(p.slice(9))), {}, { ignoreRange: true });
    if (p.startsWith('/capped/')) return serveFile(req, res, join(media, decodeURIComponent(p.slice(8))), {}, { cap: 40000 });
    if (p === '/nodur.mpd') {
      // No mediaPresentationDuration and a duration-based template: length is only known by
      // fetching segments until the server returns 404.
      res.writeHead(200, { 'Content-Type': 'application/dash+xml', 'Cache-Control': 'no-store' });
      return res.end('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period>'
        + '<AdaptationSet contentType="video" mimeType="video/mp4"><SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="/media/dash/init-$RepresentationID$.m4s" media="/media/dash/chunk-$RepresentationID$-$Number%05d$.m4s"/>'
        + '<Representation id="0" bandwidth="7000000" width="1280" height="720" codecs="avc1.64001f"/></AdaptationSet>'
        + '<AdaptationSet contentType="audio" mimeType="audio/mp4"><SegmentTemplate timescale="1000" duration="2000" startNumber="1" initialization="/media/dash/init-$RepresentationID$.m4s" media="/media/dash/chunk-$RepresentationID$-$Number%05d$.m4s"/>'
        + '<Representation id="1" bandwidth="96000" codecs="mp4a.40.2"/></AdaptationSet>'
        + '</Period></MPD>');
    }
    if (p === '/single.mpd') {
      // On-demand profile: each representation is one whole file (video from a server that ignores
      // Range, audio from one that caps range sizes).
      res.writeHead(200, { 'Content-Type': 'application/dash+xml', 'Cache-Control': 'no-store' });
      return res.end('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT12S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period>'
        + '<AdaptationSet contentType="video" mimeType="video/mp4"><Representation id="v" bandwidth="7000000" width="1280" height="720" codecs="avc1.64001f"><BaseURL>/norange/vonly.mp4</BaseURL><SegmentBase/></Representation></AdaptationSet>'
        + '<AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en"><Representation id="a" bandwidth="96000" codecs="mp4a.40.2"><BaseURL>/capped/aonly.m4a</BaseURL><SegmentBase/></Representation></AdaptationSet>'
        + '</Period></MPD>');
    }
    if (p.startsWith('/protected/')) {
      const ref = req.headers.referer || '';
      const ok = ref.includes('/page/protected.html') && /session=ok/.test(req.headers.cookie || '');
      if (!ok) { res.writeHead(403, { 'Content-Type': 'text/plain' }); return res.end('forbidden'); }
      return serveFile(req, res, join(media, decodeURIComponent(p.slice(11))));
    }
    if (p === '/live/index.m3u8') {
      // Sliding window over the 720p segments, one new 2 s segment every 2 s, looping.
      const segs = readdirSync(join(media, 'hls')).filter((f) => /^720_\d+\.ts$/.test(f)).sort();
      const now = Math.floor((Date.now() - started) / 2000) + 3;
      const first = Math.max(0, now - 3);
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-TARGETDURATION:2', `#EXT-X-MEDIA-SEQUENCE:${first}`];
      for (let s = first; s < now; s++) {
        if (s > 0 && s % segs.length === 0) lines.push('#EXT-X-DISCONTINUITY');
        lines.push('#EXTINF:2.000,', `/media/hls/${segs[s % segs.length]}`);
      }
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      return res.end(lines.join('\n') + '\n');
    }
    res.writeHead(404);
    res.end();
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, log, state }));
  });
}

if (import.meta.url === `file:///${process.argv[1].replace(/\\/g, '/')}`) {
  const { port } = await startServer();
  console.log(`Test server on http://127.0.0.1:${port}/page/direct.html`);
}
