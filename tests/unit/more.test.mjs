import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeVtt, toVtt } from '../../src/engine/vtt.js';
import { finalizeVariants } from '../../src/lib/formats.js';
import { scanBoxes, parseMoov } from '../../src/lib/mp4info.js';
import { isDrmKey } from '../../src/lib/m3u8.js';
import { validateSegment, ivFor } from '../../src/engine/segments.js';

// rules.js imports the extension API shim; give it a harmless global first.
globalThis.chrome = { runtime: { getURL: (p) => p } };
const { validateRules, siteRuleFor } = await import('../../src/lib/rules.js');

test('vtt: merge segmented WebVTT with X-TIMESTAMP-MAP and duplicates', () => {
  const a = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:900000,LOCAL:00:00:00.000\n\n00:00:01.000 --> 00:00:02.000\nHello\n';
  const b = 'WEBVTT\nX-TIMESTAMP-MAP=MPEGTS:1080000,LOCAL:00:00:00.000\n\n00:00:00.500 --> 00:00:01.500\nWorld\n\n00:00:01.000 --> 00:00:02.000\nWorld\n';
  const out = mergeVtt([a, b]);
  assert.match(out, /^WEBVTT/);
  assert.match(out, /00:00:01\.000 --> 00:00:02\.000\nHello/);
  assert.match(out, /00:00:02\.500 --> 00:00:03\.500\nWorld/);
});

test('vtt: converts SRT, YouTube srv3 and TTML', () => {
  assert.match(toVtt('1\n00:00:01,000 --> 00:00:02,500\nHi\n'), /00:00:01\.000 --> 00:00:02\.500\nHi/);
  assert.match(toVtt('<?xml version="1.0"?><timedtext><body><p t="1500" d="1000">Yo &amp; you</p></body></timedtext>'), /00:00:01\.500 --> 00:00:02\.500\nYo & you/);
  assert.match(toVtt('<tt><body><div><p begin="00:00:03.000" end="00:00:04.000">TT<br/>ML</p></div></body></tt>'), /00:00:03\.000 --> 00:00:04\.000\nTT\nML/);
  assert.throws(() => toVtt('garbage'));
});

test('rules: validation drops unknown/unsafe data', () => {
  const r = validateRules({
    sites: [
      { match: ['example.com', 'bad domain!'], audioOnly: true, evil: 'x', stripQuery: ['a', 'b c'] },
      { match: 'solo.com', dashAsHls: { from: '(', to: 'x' } },
    ],
    youtube: { clients: [{ name: 'IOS', id: 5, version: '1', userAgent: 'ua', context: { osName: 'iPhone', bad: { x: 1 } } }, { name: 'x', id: 'no' }], chunkSize: 5 },
  });
  assert.deepEqual(r.sites[0], { match: ['example.com'], audioOnly: true, stripQuery: ['a'] });
  assert.deepEqual(r.sites[1], { match: ['solo.com'] });
  assert.equal(r.youtube.clients.length, 1);
  assert.deepEqual(r.youtube.clients[0].context, { osName: 'iPhone' });
  assert.equal(r.youtube.chunkSize, 10 << 20);
  assert.deepEqual(r.youtube.strategies, ['app', 'ytjs'], 'default strategy order');
  assert.ok(r.youtube.ytjsClients.includes('TV_SIMPLY'));
  const r2 = validateRules({ sites: [], youtube: { strategies: ['ytjs', 'evil', 'ytjs'], ytjsClients: ['IOS', 'bad name', 'TV_SIMPLY'] } });
  assert.deepEqual(r2.youtube.strategies, ['ytjs']);
  assert.deepEqual(r2.youtube.ytjsClients, ['IOS', 'TV_SIMPLY']);
  assert.deepEqual(siteRuleFor(r, 'www.example.com'), { audioOnly: true, stripQuery: ['a'] });
  assert.throws(() => validateRules({}));
});

test('formats: variants sorted best-first, duplicate labels disambiguated', () => {
  const v = finalizeVariants([
    { id: 'a', kind: 'video', width: 640, height: 360, codecs: 'avc1', label: 'MP4 - 640x360', bitrate: 1e5 },
    { id: 'audio', kind: 'audio', label: 'M4A - audio', bitrate: 1e5 },
    { id: 'b', kind: 'video', width: 1280, height: 720, codecs: 'avc1', label: 'MP4 - 1280x720', bitrate: 2e6 },
    { id: 'c', kind: 'video', width: 640, height: 360, codecs: 'hev1', label: 'MP4 - 640x360', bitrate: 9e4 },
    { id: 'd', kind: 'video', width: 640, height: 360, codecs: 'avc1', label: 'MP4 - 640x360', bitrate: 3e5 },
  ]);
  assert.deepEqual(v.map((x) => x.id), ['b', 'd', 'a', 'c', 'audio']);
  assert.equal(v[1].label, 'MP4 - 640x360 H.264 300kbps');
  assert.equal(v[3].label, 'MP4 - 640x360 HEVC');
});

test('mp4info: parses moov for resolution, duration and tracks', () => {
  const box = (type, ...parts) => {
    const body = Buffer.concat(parts.map((p) => (Buffer.isBuffer(p) ? p : Buffer.from(p))));
    const h = Buffer.alloc(8);
    h.writeUInt32BE(body.length + 8, 0);
    h.write(type, 4, 'latin1');
    return Buffer.concat([h, body]);
  };
  const mvhd = Buffer.alloc(100); mvhd.writeUInt32BE(1000, 12); mvhd.writeUInt32BE(12500, 16);
  const tkhd = Buffer.alloc(84); tkhd.writeUInt32BE(1920 * 65536, 76); tkhd.writeUInt32BE(1080 * 65536, 80);
  const hdlr = (t) => { const b = Buffer.alloc(24); b.write(t, 8, 'latin1'); return b; };
  const moov = box('moov', box('mvhd', mvhd), box('trak', box('tkhd', tkhd), box('mdia', box('hdlr', hdlr('vide')))), box('trak', box('mdia', box('hdlr', hdlr('soun')))));
  const file = Buffer.concat([box('ftyp', 'isom0000'), moov]);
  const boxes = scanBoxes(new Uint8Array(file));
  assert.deepEqual(boxes.map((b) => b.type), ['ftyp', 'moov']);
  const info = parseMoov(new Uint8Array(moov));
  assert.deepEqual(info, { duration: 12.5, width: 1920, height: 1080, hasVideo: true, hasAudio: true });
});

test('segments: TS junk prefix stripped, IV from sequence', () => {
  const ts = new Uint8Array(188 * 4 + 37);
  for (let i = 0; i < 4; i++) ts[37 + i * 188] = 0x47;
  const clean = validateSegment(ts, 'ts');
  assert.equal(clean[0], 0x47);
  assert.equal(clean.byteLength, 188 * 4);
  assert.equal(validateSegment(new Uint8Array(400), 'ts'), null);
  assert.deepEqual(Array.from(ivFor({}, 258).slice(14)), [1, 2]);
  assert.equal(isDrmKey({ method: 'AES-128', uri: 'https://x', keyformat: 'identity' }), false);
});
