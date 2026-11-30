import { test } from 'node:test';
import assert from 'node:assert/strict';

// rpc.js registers a runtime message listener on import.
const sent = [];
globalThis.chrome = {
  runtime: {
    getURL: (p) => p,
    id: 'x',
    onMessage: { addListener() {} },
    sendMessage: async (msg) => { sent.push(msg); return { result: true }; },
  },
};

const { redact, redactUrl, log, setLogSink } = await import('../../src/lib/log.js');
const { planProbes, applyProbes, probeUrl } = await import('../../src/lib/ytprobe.js');

test('redactUrl masks signatures, tokens and the IP inside stream links', () => {
  const u = redactUrl('https://rr1---sn-abc.googlevideo.com/videoplayback?expire=1&ip=203.0.113.9&itag=137&sig=SECRET&n=abc&pot=TOKEN&lsig=X&mime=video%2Fmp4');
  assert.ok(!u.includes('203.0.113.9'));
  assert.ok(!u.includes('SECRET'));
  assert.ok(!u.includes('TOKEN'));
  assert.ok(u.includes('itag=137'));
  assert.ok(u.includes('mime=video%2Fmp4'));
  const cf = redactUrl('https://d1.cloudfront.net/a.m3u8?Policy=P&Signature=S&Key-Pair-Id=K&x=1');
  assert.ok(!/=P&|=S&|=K&/.test(cf));
  assert.ok(cf.includes('x=1'));
});

test('redactUrl also masks path-style parameters and IP addresses anywhere in the link', () => {
  // YouTube's HLS segment links carry their parameters in the path.
  const hls = redactUrl('https://rr4---sn-x.googlevideo.com/videoplayback/id/90940fee/itag/234/expire/1795949399/ip/2001:db8:85a3:8d3:1319:8a2e:370:7348/requiressl/yes/sig/SECRETSIG/lsig/LSIG/sq/49/file/seg.ts');
  assert.ok(!hls.includes('2001:db8'), hls);
  assert.ok(!hls.includes('SECRETSIG') && !hls.includes('LSIG'), hls);
  assert.ok(hls.includes('/itag/234/') && hls.includes('/sq/49/'), hls);
  const v4 = redactUrl('https://cdn.example/hls/ip/198.51.100.23/seg_1.ts');
  assert.ok(!v4.includes('198.51.100.23'), v4);
  const enc = redactUrl('https://cdn.example/v.m3u8?client=2001%3Adb8%3A85a3%3A8d3%3A1319%3A8a2e%3A370%3A7348');
  assert.ok(!/2001%3Adb8/i.test(enc), enc);
  assert.ok(redactUrl('http://127.0.0.1:8080/media/x.ts').includes('127.0.0.1'), 'local test server stays readable');
});

test('redact masks secret keys and header lists, trims big values, keeps errors readable', () => {
  const err = new Error('boom');
  err.status = 403;
  const out = redact({
    headers: [['Cookie', 'SID=1'], ['Authorization', 'SAPISIDHASH x'], ['Referer', 'https://example.com/']],
    visitorData: 'CgtA',
    poToken: 'abc',
    nested: { password: 'p', ok: 'fine', deep: { a: { b: { c: { d: { e: { f: 1 } } } } } } },
    long: 'x'.repeat(2000),
    list: Array.from({ length: 60 }, (_, i) => i),
    cause: err,
  });
  assert.deepEqual(out.headers, [['Cookie', '•••'], ['Authorization', '•••'], ['Referer', 'https://example.com/']]);
  assert.equal(out.visitorData, '•••');
  assert.equal(out.poToken, '•••');
  assert.equal(out.nested.password, '•••');
  assert.equal(out.nested.ok, 'fine');
  assert.ok(out.long.length < 700);
  assert.equal(out.list.length, 41);
  assert.equal(out.cause.error, 'boom');
  assert.equal(out.cause.status, 403);
  assert.ok(JSON.stringify(out).includes('…'));
});

test('log entries reach the sink, or are forwarded to the hub before it exists', async () => {
  log('warn', 'test', 'before sink', { sig: 'S' });
  await new Promise((r) => setTimeout(r, 20));
  const fwd = sent.find((m) => m.method === 'logAppend');
  assert.ok(fwd, 'forwarded to the hub');
  assert.equal(fwd.args[0][0].msg, 'before sink');
  assert.equal(fwd.args[0][0].data.sig, '•••');
  const got = [];
  setLogSink((entries) => got.push(...entries));
  log('info', 'test', 'after sink');
  assert.equal(got.at(-1).msg, 'after sink');
  assert.equal(got.at(-1).level, 'info');
});

const F = (itag, kind, height, extra = {}) => ({ itag, kind, height, url: `https://gv.example/videoplayback?itag=${itag}`, size: 1000, bitrate: height * 1000 || 128000, ...extra });
const formats = [F(313, 'video', 2160), F(137, 'video', 1080), F(136, 'video', 720), F(134, 'video', 360), F(251, 'audio', 0), F(140, 'audio', 0), F(18, 'av', 360)];
const run = (okGroups) => applyProbes(formats, planProbes(formats).map((p) => ({ ...p, ok: okGroups.includes(p.group), status: okGroups.includes(p.group) ? 200 : 403 })));

test('link checks keep every format when all tests pass', () => {
  const plan = planProbes(formats);
  assert.deepEqual(plan.map((p) => p.group), ['video-top', 'video-mid', 'audio', 'av']);
  assert.equal(plan[0].f.itag, 313);
  assert.equal(plan[1].f.itag, 136);
  assert.ok(probeUrl(plan[0].f).includes('&range=600-1623'));
  const r = run(['video-top', 'video-mid', 'audio', 'av']);
  assert.equal(r.formats.length, formats.length);
  assert.equal(r.limited, false);
});

test('link checks drop only the refused groups', () => {
  // Only the 360p combined file works (typical for popular videos without a token).
  let r = run(['av']);
  assert.deepEqual(r.formats.map((f) => f.itag), [18]);
  assert.equal(r.limited, true);
  assert.match(r.note, /360p/);
  // Top quality refused, 720p and audio fine.
  r = run(['video-mid', 'audio', 'av']);
  assert.deepEqual(r.formats.map((f) => f.itag).sort((a, b) => a - b), [18, 134, 136, 140, 251]);
  // Everything refused.
  r = run([]);
  assert.equal(r.formats.length, 0);
  // Audio works but no video at all: not usable as a video result.
  r = run(['audio']);
  assert.equal(r.formats.length, 0);
});
