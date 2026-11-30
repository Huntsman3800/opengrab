// Reads duration, resolution and track kinds from an MP4/MOV "moov" box.

function u32(b, o) { return ((b[o] << 24) >>> 0) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]; }
function type(b, o) { return String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]); }

/** Lists top-level boxes found in `bytes` (which starts at file offset `base`). */
export function scanBoxes(bytes, base = 0) {
  const out = [];
  let o = 0;
  while (o + 8 <= bytes.length) {
    let size = u32(bytes, o);
    let header = 8;
    if (size === 1) {
      if (o + 16 > bytes.length) break;
      size = u32(bytes, o + 8) * 2 ** 32 + u32(bytes, o + 12);
      header = 16;
    }
    const t = type(bytes, o + 4);
    if (!/^[\w ©]{4}$/.test(t)) break;
    out.push({ type: t, offset: base + o, size: size || null, header });
    if (!size) break;
    o += size;
  }
  return out;
}

function children(b, start, end, cb) {
  let o = start;
  while (o + 8 <= end) {
    const size = u32(b, o);
    if (size < 8 || o + size > end) break;
    cb(type(b, o + 4), o + 8, o + size);
    o += size;
  }
}

/** Parses a complete moov box payload (bytes of the box including its header). */
export function parseMoov(b) {
  const info = { duration: null, width: null, height: null, hasVideo: false, hasAudio: false };
  children(b, 8, b.length, (t, s, e) => {
    if (t === 'mvhd') {
      const v = b[s];
      if (v === 1) info.duration = (u32(b, s + 24) * 2 ** 32 + u32(b, s + 28)) / u32(b, s + 20);
      else info.duration = u32(b, s + 16) / u32(b, s + 12);
    } else if (t === 'trak') {
      let w = 0; let h = 0; let handler = '';
      children(b, s, e, (t2, s2, e2) => {
        if (t2 === 'tkhd') {
          w = u32(b, e2 - 8) / 65536;
          h = u32(b, e2 - 4) / 65536;
        } else if (t2 === 'mdia') {
          children(b, s2, e2, (t3, s3) => { if (t3 === 'hdlr') handler = type(b, s3 + 8); });
        }
      });
      if (handler === 'vide') {
        info.hasVideo = true;
        if (w && h && w * h > (info.width || 0) * (info.height || 0)) { info.width = Math.round(w); info.height = Math.round(h); }
      } else if (handler === 'soun') info.hasAudio = true;
    }
  });
  return info;
}
