import { test } from 'node:test';
import assert from 'node:assert/strict';

// Minimal fake extension API (Chrome flavour) for modules that touch browser APIs.
const session = {
  headerState: { hosts: [['old.example', { ruleId: 1000, headers: [['Referer', 'https://old.example/']], refs: ['scope-old'] }]], scopes: [['scope-old', ['old.example']]], nextRuleId: 1000 },
};
const dnrCalls = [];
globalThis.chrome = {
  runtime: { getURL: (p) => `chrome-extension://x/${p}`, id: 'x' },
  tabs: { TAB_ID_NONE: -1 },
  storage: {
    session: {
      get: async (k) => { await new Promise((r) => setTimeout(r, 5)); return { [k]: session[k] && JSON.parse(JSON.stringify(session[k])) }; },
      set: async (o) => { Object.assign(session, JSON.parse(JSON.stringify(o))); },
    },
  },
  declarativeNetRequest: {
    updateSessionRules: async (u) => { await new Promise((r) => setTimeout(r, Math.random() * 5)); dnrCalls.push(u); },
    getSessionRules: async () => [],
  },
};

const { buildFFmpegCommand } = await import('../../src/engine/finalize.js');
const { acquireHeaders, releaseHeaders } = await import('../../src/background/headers.js');

test('ffmpeg: SAMPLE-AES fMP4 key is an input option right before -i, loglevel intact', () => {
  const blob = new Blob(['x']);
  const { args, container } = buildFFmpegCommand({
    video: { blob, container: 'fmp4', sampleAes: { playlist: blob, keys: [{ name: 'key0.bin', blob }], hexKey: '00112233445566778899aabbccddeeff' } },
    audio: null,
    subs: [],
    output: { audioOnly: false, mkv: false },
    title: 'T',
  });
  assert.equal(container, 'mp4');
  assert.deepEqual(args.slice(0, 3), ['-hide_banner', '-loglevel', 'info']);
  const k = args.indexOf('-decryption_key');
  assert.ok(k > 2, 'key present after loglevel');
  assert.equal(args[k + 1], '00112233445566778899aabbccddeeff');
  assert.ok(k < args.indexOf('-i'), 'key precedes the input');
});

test('ffmpeg: separate audio, subtitles and MP3 conversion', () => {
  const blob = new Blob(['x']);
  const av = buildFFmpegCommand({
    video: { blob, container: 'mp4', codecs: 'avc1' },
    audio: { blob, container: 'mp4', codecs: 'mp4a' },
    subs: [{ text: 'WEBVTT\n', lang: 'en', name: 'English' }],
    output: { audioOnly: false, mkv: false },
  });
  assert.deepEqual(av.args.filter((a, i) => av.args[i - 1] === '-map'), ['0:v:0?', '1:a:0', '2:0']);
  assert.ok(av.args.includes('mov_text'));
  assert.ok(av.args.includes('language=eng'));
  const webm = buildFFmpegCommand({ video: { blob, container: 'webm', codecs: 'vp9' }, audio: { blob, container: 'webm', codecs: 'opus' }, output: {} });
  assert.equal(webm.container, 'mkv');
  const mp3 = buildFFmpegCommand({ video: { blob, container: 'ts' }, audio: null, subs: [{ text: 'x', lang: 'en' }], output: { audioOnly: true } });
  assert.equal(mp3.container, 'mp3');
  assert.ok(mp3.args.includes('libmp3lame'));
  assert.equal(mp3.inputs.length, 1, 'subtitles are not passed to an MP3');
  const odd = buildFFmpegCommand({ video: { blob, container: 'mov' }, output: {} });
  assert.equal(odd.inputs[0].name, 'v.mov');
});

test('headers: concurrent acquisitions after a restart never reuse a live rule id', async () => {
  const hosts = ['a.test', 'b.test', 'c.test', 'd.test', 'e.test', 'f.test'];
  await Promise.all(hosts.map((h, i) => acquireHeaders(`s${i}`, h, [['Referer', `https://${h}/`]])));
  const ids = new Map();
  for (const c of dnrCalls) for (const r of c.addRules || []) ids.set(r.id, r.condition.regexFilter);
  const all = [...ids.keys()];
  assert.equal(all.length, hosts.length, 'one rule per host');
  assert.ok(!all.includes(1000), 'rule 1000 still belongs to old.example');
  assert.ok(!dnrCalls.some((c) => (c.removeRuleIds || []).includes(1000) && !(c.addRules || []).length), 'old rule not removed');
  // Same host, two scopes: the rule stays until both are released.
  dnrCalls.length = 0;
  await acquireHeaders('x1', 'shared.test', [['Referer', 'https://one/']]);
  await acquireHeaders('x2', 'shared.test', [['Origin', 'https://two']]);
  const shared = dnrCalls.at(-1).addRules[0];
  assert.deepEqual(shared.action.requestHeaders.map((h) => h.header).sort(), ['Origin', 'Referer']);
  await releaseHeaders('x1');
  assert.ok(!dnrCalls.some((c) => (c.removeRuleIds || []).includes(shared.id) && !(c.addRules || []).length), 'removed too early');
  await releaseHeaders('x2');
  assert.ok(dnrCalls.some((c) => (c.removeRuleIds || []).includes(shared.id) && !(c.addRules || []).length), 'removed after last release');
});
