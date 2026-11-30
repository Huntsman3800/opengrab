// Link checks for resolved YouTube formats. YouTube sometimes hands out links it then refuses
// (HTTP 403) — for all formats, or only for some (e.g. every adaptive stream of a popular video
// while the 360p combined file still works). A few representative formats are test-fetched and
// only the groups that failed are dropped, so a partial result is still usable.

/** Representative formats to test: best video, a ≤720p video, best audio, best combined. */
export function planProbes(formats) {
  const withUrl = formats.filter((f) => f.url);
  const videos = withUrl.filter((f) => f.kind === 'video').sort((a, b) => (b.height || 0) - (a.height || 0) || (b.bitrate || 0) - (a.bitrate || 0));
  const audios = withUrl.filter((f) => f.kind === 'audio').sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  const avs = withUrl.filter((f) => f.kind === 'av').sort((a, b) => (b.height || 0) - (a.height || 0));
  const picks = [
    { group: 'video-top', f: videos[0] },
    { group: 'video-mid', f: videos.find((f) => (f.height || 0) <= 720 && f !== videos[0]) },
    { group: 'audio', f: audios.find((f) => !f.isDrc) || audios[0] },
    { group: 'av', f: avs[0] },
  ];
  return picks.filter((p) => p.f);
}

/** Byte range in the middle of a format (links that only fail later are caught too). */
export function probeUrl(f) {
  const at = f.size ? Math.floor(f.size * 0.6) : 0;
  const sep = f.url.includes('?') ? '&' : '?';
  return `${f.url}${sep}range=${at}-${at + 1023}`;
}

/**
 * Drops the format groups whose test failed.
 * @param {object[]} formats
 * @param {{group:string, f:object, ok:boolean, status?:number}[]} results
 * @returns {{ formats: object[], limited: boolean, note: string, summary: string }}
 */
export function applyProbes(formats, results) {
  const r = Object.fromEntries(results.map((x) => [x.group, x]));
  const summary = results.map((x) => `${x.group}(${x.f.itag}${x.f.height ? ` ${x.f.height}p` : ''})=${x.ok ? 'ok' : x.status || 'fail'}`).join(' ');
  if (!results.length) return { formats, limited: false, note: '', summary: 'nothing to test' };
  if (results.every((x) => x.ok)) return { formats, limited: false, note: '', summary };
  let keep = formats;
  let videoCap = Infinity;
  if (r['video-top'] && !r['video-top'].ok) {
    videoCap = r['video-mid']?.ok ? r['video-mid'].f.height || 0 : -1;
  }
  if (videoCap !== Infinity) keep = keep.filter((f) => f.kind !== 'video' || (videoCap >= 0 && (f.height || 0) <= videoCap));
  if (r.audio && !r.audio.ok) keep = keep.filter((f) => f.kind !== 'audio');
  if (r.av && !r.av.ok) keep = keep.filter((f) => f.kind !== 'av');
  // Separate video without any audio (or the reverse) can't make a normal download.
  const hasAudio = keep.some((f) => f.kind === 'audio' || f.kind === 'av');
  if (!hasAudio) keep = keep.filter((f) => f.kind === 'av');
  if (!keep.some((f) => f.kind !== 'audio')) keep = []; // audio only → treat as failed
  const best = Math.max(0, ...keep.filter((f) => f.kind !== 'audio').map((f) => f.height || 0));
  return {
    formats: keep,
    limited: keep.length > 0,
    note: keep.length ? `YouTube refused the higher-quality links for this video — up to ${best}p is available.` : '',
    summary,
  };
}

/** Highest video height in a set of formats (used to pick the best partial result). */
export function topHeight(formats) {
  return Math.max(0, ...(formats || []).filter((f) => f.kind !== 'audio').map((f) => f.height || 0));
}
