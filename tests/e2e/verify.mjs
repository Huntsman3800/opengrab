// Lightweight output verification without native ffprobe: inspects MP4 boxes, Matroska codec
// IDs and MP3 headers.
import { readFileSync } from 'node:fs';

function boxes(buf, start, end, out = [], depth = 0) {
  let o = start;
  while (o + 8 <= end) {
    let size = buf.readUInt32BE(o);
    const type = buf.toString('latin1', o + 4, o + 8);
    let header = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(o + 8)); header = 16; }
    if (size === 0) size = end - o;
    if (size < header || o + size > end) break;
    out.push({ type, start: o, size, header, depth });
    if (['moov', 'trak', 'mdia', 'minf', 'stbl', 'udta', 'edts', 'dinf', 'moof', 'traf', 'mvex'].includes(type)) {
      boxes(buf, o + header, o + size, out, depth + 1);
    }
    o += size;
  }
  return out;
}

export function inspectMp4(buf) {
  const list = boxes(buf, 0, buf.length);
  const types = list.filter((b) => b.depth === 0).map((b) => b.type);
  const handlers = list.filter((b) => b.type === 'hdlr').map((b) => buf.toString('latin1', b.start + b.header + 8, b.start + b.header + 12));
  const mvhd = list.find((b) => b.type === 'mvhd');
  let duration = null;
  if (mvhd) {
    const v = buf[mvhd.start + mvhd.header];
    if (v === 1) {
      const ts = buf.readUInt32BE(mvhd.start + mvhd.header + 20);
      duration = Number(buf.readBigUInt64BE(mvhd.start + mvhd.header + 24)) / ts;
    } else {
      const ts = buf.readUInt32BE(mvhd.start + mvhd.header + 12);
      duration = buf.readUInt32BE(mvhd.start + mvhd.header + 16) / ts;
    }
  }
  const fragmented = types.includes('moof');
  const moovIdx = types.indexOf('moov');
  const mdatIdx = types.indexOf('mdat');
  // Track headers carry the picture size (16.16 fixed point); audio tracks have 0×0.
  let width = null;
  let height = null;
  for (const t of list.filter((b) => b.type === 'tkhd')) {
    const body = t.start + t.header;
    const at = buf[body] === 1 ? body + 88 : body + 76;
    if (at + 8 > t.start + t.size) continue;
    const w = buf.readUInt32BE(at) >>> 16;
    const h = buf.readUInt32BE(at + 4) >>> 16;
    if (h > (height || 0)) { width = w; height = h; }
  }
  return {
    format: 'mp4', topLevel: types, handlers, duration, fragmented, faststart: moovIdx >= 0 && moovIdx < mdatIdx, width, height,
    video: handlers.filter((h) => h === 'vide').length,
    audio: handlers.filter((h) => h === 'soun').length,
    subtitle: handlers.filter((h) => h === 'sbtl' || h === 'text' || h === 'subt').length,
  };
}

export function inspectFile(path) {
  const buf = readFileSync(path);
  if (buf.length < 16) return { format: 'tiny', size: buf.length };
  if (buf.readUInt32BE(0) === 0x1a45dfa3) {
    const s = buf.toString('latin1', 0, Math.min(buf.length, 4096));
    const all = buf.toString('latin1');
    return {
      format: s.includes('webm') ? 'webm' : 'mkv',
      size: buf.length,
      video: (all.match(/V_MPEG4\/ISO\/AVC|V_VP9|V_VP8|V_AV1|V_MPEGH\/ISO\/HEVC/g) || []).length,
      audio: (all.match(/A_AAC|A_OPUS|A_VORBIS|A_MPEG\/L3/g) || []).length,
      subtitle: (all.match(/S_TEXT\/WEBVTT|D_WEBVTT\/SUBTITLES|S_TEXT\/UTF8/g) || []).length,
    };
  }
  if (buf.toString('latin1', 0, 3) === 'ID3' || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0)) {
    return { format: 'mp3', size: buf.length };
  }
  if (buf[0] === 0x47 && buf[188] === 0x47) return { format: 'ts', size: buf.length };
  const t = buf.toString('latin1', 4, 8);
  if (['ftyp', 'moov', 'mdat', 'free', 'styp', 'moof'].includes(t)) return { ...inspectMp4(buf), size: buf.length };
  return { format: 'unknown', size: buf.length, head: buf.subarray(0, 16).toString('hex') };
}
