// Serves a long HLS stream — by default 1489 six-second segments, about 2 h 29 min, like a movie —
// built on the fly from a one-minute base stream (tests/fixtures/media/longbase) by shifting the
// MPEG-TS timestamps (PTS/DTS/PCR) and continuity counters of each repetition. The result is a
// valid continuous stream, without gigabytes of fixture files.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const PKT = 188;
const WRAP = 2 ** 33;
const GAP = 0.2; // seconds between repetitions (the base's audio runs a few ms past its video)

function getPts(b, o) {
  return ((b[o] >> 1) & 7) * 2 ** 30 + b[o + 1] * 2 ** 22 + ((b[o + 2] >> 1) & 0x7f) * 2 ** 15 + b[o + 3] * 2 ** 7 + ((b[o + 4] >> 1) & 0x7f);
}
function setPts(b, o, v) {
  b[o] = (b[o] & 0xf1) | ((Math.floor(v / 2 ** 30) & 7) << 1);
  b[o + 1] = Math.floor(v / 2 ** 22) & 0xff;
  b[o + 2] = ((Math.floor(v / 2 ** 15) & 0x7f) << 1) | 1;
  b[o + 3] = Math.floor(v / 2 ** 7) & 0xff;
  b[o + 4] = ((v % 128) << 1) | 1;
}
function shiftPcr(b, o, off) {
  const base = b[o] * 2 ** 25 + b[o + 1] * 2 ** 17 + b[o + 2] * 2 ** 9 + b[o + 3] * 2 + (b[o + 4] >> 7);
  const v = (base + off) % WRAP;
  b[o] = Math.floor(v / 2 ** 25) & 0xff;
  b[o + 1] = Math.floor(v / 2 ** 17) & 0xff;
  b[o + 2] = Math.floor(v / 2 ** 9) & 0xff;
  b[o + 3] = Math.floor(v / 2) & 0xff;
  b[o + 4] = ((v % 2) << 7) | (b[o + 4] & 0x7f);
}

/** Walks the TS packets of `buf`, calling fn(packetOffset, pid, hasPayload, payloadStart). */
function eachPacket(buf, fn) {
  for (let p = 0; p + PKT <= buf.length; p += PKT) {
    if (buf[p] !== 0x47) continue;
    const pid = ((buf[p + 1] & 0x1f) << 8) | buf[p + 2];
    const afc = (buf[p + 3] >> 4) & 3;
    const payloadAt = afc & 2 ? p + 5 + buf[p + 4] : p + 4;
    fn(p, pid, (afc & 1) === 1, payloadAt);
  }
}

export function longStream(media, { segments = 1489 } = {}) {
  const dir = join(media, 'longbase');
  if (!existsSync(join(dir, 'index.m3u8'))) return null;
  const files = readdirSync(dir).filter((f) => /^seg_\d+\.ts$/.test(f)).sort();
  const base = files.map((f) => readFileSync(join(dir, f)));
  const lines = readFileSync(join(dir, 'index.m3u8'), 'utf8').split('\n');
  const durs = lines.filter((l) => l.startsWith('#EXTINF:')).map((l) => parseFloat(l.slice(8)));
  const cycleDur = durs.reduce((a, b) => a + b, 0) + GAP;
  // Payload packets per PID in one repetition, to keep continuity counters running across them.
  const perPid = new Map();
  for (const b of base) eachPacket(b, (p, pid, has) => { if (has) perPid.set(pid, (perPid.get(pid) || 0) + 1); });

  const n = base.length;
  const durationOf = (k) => durs[k % n] + (k % n === n - 1 ? GAP : 0);
  const total = Array.from({ length: segments }, (_, k) => durationOf(k)).reduce((a, b) => a + b, 0);

  function segment(k) {
    const cycle = Math.floor(k / n);
    const buf = Buffer.from(base[k % n]);
    if (!cycle) return buf;
    const off = Math.round(cycle * cycleDur * 90000);
    eachPacket(buf, (p, pid, has, at) => {
      if (has) buf[p + 3] = (buf[p + 3] & 0xf0) | (((buf[p + 3] & 0x0f) + cycle * (perPid.get(pid) || 0)) & 0x0f);
      if ((buf[p + 3] >> 4) & 2 && buf[p + 4] >= 7 && buf[p + 5] & 0x10) shiftPcr(buf, p + 6, off);
      // PES header at the start of a payload: shift PTS (and DTS).
      if (has && buf[p + 1] & 0x40 && buf[at] === 0 && buf[at + 1] === 0 && buf[at + 2] === 1) {
        const sid = buf[at + 3];
        if ((sid >= 0xc0 && sid <= 0xef) || sid === 0xbd) {
          const flags = buf[at + 7] >> 6;
          if (flags & 2) setPts(buf, at + 9, (getPts(buf, at + 9) + off) % WRAP);
          if (flags === 3) setPts(buf, at + 14, (getPts(buf, at + 14) + off) % WRAP);
        }
      }
    });
    return buf;
  }

  function playlist() {
    const out = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...durs) + GAP)}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
    for (let k = 0; k < segments; k++) out.push(`#EXTINF:${durationOf(k).toFixed(6)},`, `seg_${k}.ts`);
    out.push('#EXT-X-ENDLIST');
    return out.join('\n') + '\n';
  }

  return { playlist, segment, segments, duration: total };
}
