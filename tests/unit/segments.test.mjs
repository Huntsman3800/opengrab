import { test } from 'node:test';
import assert from 'node:assert/strict';

const {
  validateSegment, sniffContainer, textKind, describeBytes, failureInfo, failureHint, FailureTracker, SegmentError, segmentDataError,
} = await import('../../src/engine/segments.js');
// Same shape as net.js's HttpError (net.js itself needs the extension runtime).
class HttpError extends Error {
  constructor(status, url) { super(`HTTP ${status}`); this.name = 'HttpError'; this.status = status; this.url = url; }
}

const enc = (s) => new TextEncoder().encode(s);
function ts(packets = 4, prefix = new Uint8Array()) {
  const b = new Uint8Array(prefix.length + packets * 188);
  b.set(prefix, 0);
  for (let p = 0; p < packets; p++) b[prefix.length + p * 188] = 0x47;
  return b;
}
function box(type, size = 16) {
  const b = new Uint8Array(size);
  new DataView(b.buffer).setUint32(0, size);
  b.set(enc(type), 4);
  return b;
}
function id3(then) {
  const tag = new Uint8Array(10 + 20);
  tag.set(enc('ID3'), 0);
  tag[3] = 4; tag[9] = 20; // 20-byte body
  const out = new Uint8Array(tag.length + then.length);
  out.set(tag, 0);
  out.set(then, tag.length);
  return out;
}
const adts = () => Uint8Array.from([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc, 0x21, 0, 0, 0, 0]);

test('sniffContainer reads the format from the bytes, not the file name', () => {
  assert.equal(sniffContainer(ts()), 'ts');
  assert.equal(sniffContainer(box('moof')), 'fmp4');
  assert.equal(sniffContainer(box('styp')), 'fmp4');
  assert.equal(sniffContainer(id3(adts())), 'aac');
  assert.equal(sniffContainer(id3(ts(4))), 'ts', 'ID3-prefixed TS');
  assert.equal(sniffContainer(adts()), 'aac');
  assert.equal(sniffContainer(Uint8Array.from([0x0b, 0x77, 1, 2, 3, 4, 5, 6, 7, 8])), 'ac3');
  assert.equal(sniffContainer(Uint8Array.from([0xff, 0xfb, 0x90, 0x64, 0, 0, 0, 0, 0, 0])), 'mp3');
  assert.equal(sniffContainer(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0])), 'webm');
  // A fake PNG header before the TS packets (some hosts disguise segments as images).
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  assert.equal(sniffContainer(ts(4, png)), 'ts');
  assert.equal(sniffContainer(enc('<!DOCTYPE html><html><body>Access denied</body></html>')), null);
});

test('validateSegment keeps media, strips junk, rejects error pages', () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const clean = validateSegment(ts(4, png), 'ts');
  assert.equal(clean[0], 0x47);
  assert.equal(clean.byteLength, 4 * 188);
  assert.equal(validateSegment(enc('<html><body>403 Forbidden</body></html>'), 'ts'), null);
  assert.ok(validateSegment(id3(adts()), 'aac'));
  assert.ok(validateSegment(Uint8Array.from([0x0b, 0x77, 1, 2, 3, 4, 5, 6, 7, 8]), 'ac3'));
  assert.equal(validateSegment(ts(), 'aac'), null, 'TS is not packed audio');
  // Unknown containers: anything binary is kept, text is not.
  assert.ok(validateSegment(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 0xff]), 'bin'));
  assert.equal(validateSegment(enc('{"error":"token expired"}'), 'bin'), null);
});

test('textKind and describeBytes name what a server sent instead of video', () => {
  assert.equal(textKind(enc('  <!doctype html><html>')), 'html');
  assert.equal(textKind(enc('{"code":403}')), 'json');
  assert.equal(textKind(enc('<?xml version="1.0"?><Error/>')), 'xml');
  assert.equal(textKind(enc('Forbidden')), 'text');
  assert.equal(textKind(ts()), null);
  assert.match(describeBytes(enc('<html>no</html>')), /web page/);
  assert.match(describeBytes(new Uint8Array()), /empty/);
  assert.match(describeBytes(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9])), /isn't a video segment/);
});

test('failureInfo classifies failures and says what may help', () => {
  const f403 = failureInfo(new HttpError(403, 'https://x/'));
  assert.equal(f403.code, 'http403');
  assert.ok(f403.refreshable && !f403.transient);
  assert.match(f403.text, /HTTP 403 — access denied/);
  assert.match(failureHint(f403), /reload the page/);
  const f503 = failureInfo(new HttpError(503, 'https://x/'));
  assert.ok(f503.transient && !f503.refreshable);
  assert.ok(failureInfo(new TypeError('NetworkError when attempting to fetch resource.')).transient);
  assert.ok(failureInfo(new TypeError('Failed to fetch')).transient);
  assert.equal(failureInfo(new TypeError("Cannot read properties of undefined (reading 'x')")).code, 'other', 'bugs are not network errors');
  assert.equal(failureInfo(new Error('stalled')).code, 'stalled');
  const key = new HttpError(401, 'https://x/key');
  key.keyError = true;
  const fk = failureInfo(key);
  assert.equal(fk.code, 'key-http401');
  assert.match(fk.text, /decryption key couldn't be downloaded \(HTTP 401/);
  const data = failureInfo(segmentDataError(enc('<html></html>'), { response: { type: 'text/html', status: 200 } }));
  assert.equal(data.code, 'data');
  assert.match(data.text, /web page/);
  const bad = failureInfo(segmentDataError(Uint8Array.from([9, 8, 7, 6, 5, 4, 3, 2, 1]), { decrypted: true }));
  assert.match(bad.text, /decrypted data isn't video/);
});

test('FailureTracker gives up on a broken stream early, not at the end', () => {
  const log = { warn() {} };
  const t = new FailureTracker({ label: 'video', total: 1489, log });
  assert.equal(t.limit, 74);
  const info = failureInfo(new HttpError(404, 'u'));
  for (let i = 0; i < 9; i++) { t.failure(i, info); t.check(info, 10); }
  assert.throws(() => { t.failure(9, info); t.check(info, 10); }, (e) => e instanceof SegmentError && /10 segments in a row failed \(HTTP 404/.test(e.message) && /at 10%/.test(e.message));
  // Scattered failures: skipped until 5% of the stream is missing.
  const s = new FailureTracker({ label: 'video', total: 100, log });
  for (let i = 0; i < 5; i++) { s.failure(i, info); s.success(); s.check(info, 50); }
  assert.throws(() => { s.failure(6, info); s.check(info, 50); }, /Too many broken segments \(6 of 100, mostly: HTTP 404/);
  // Live streams have no total: only failures in a row count.
  const live = new FailureTracker({ label: 'stream', live: true, log });
  for (let i = 0; i < 29; i++) { live.failure(i, info); live.check(info, null); }
  assert.throws(() => { live.failure(29, info); live.check(info, null); }, /30 segments in a row/);
});
