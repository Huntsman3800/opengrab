// Builds the FFmpeg command that turns downloaded streams into the final file.

import { runFFmpeg } from './ffmpeg.js';
import { toIso639_2 } from '../lib/languages.js';

const WEBM_CODECS = /vp0?8|vp0?9|opus|vorbis/i;

export function isWebmLike(s) {
  if (!s) return false;
  return s.container === 'webm' || s.container === 'mkv' || WEBM_CODECS.test(s.codecs || '');
}

/** Decides the output container. */
export function outputContainer({ audioOnly, mkv }, video, audio) {
  if (audioOnly) return 'mp3';
  if (mkv) return 'mkv';
  if (isWebmLike(video) || isWebmLike(audio)) return 'mkv';
  return 'mp4';
}

function inputExt(s) {
  const known = { ts: 'ts', fmp4: 'mp4', aac: 'aac', mp3: 'mp3', webm: 'webm', mkv: 'mkv', mp4: 'mp4', m4a: 'm4a', vtt: 'vtt' }[s.container];
  if (known) return known;
  const raw = String(s.ext || s.container || '');
  return /^[a-z0-9]{1,5}$/i.test(raw) ? raw.toLowerCase() : 'bin';
}

function escapeMeta(v) {
  return String(v || '').replace(/[\r\n]+/g, ' ').slice(0, 120);
}

/**
 * @param {object} p
 * @param {{blob:Blob, container:string, codecs?:string, sampleAes?:object}} p.video  main input (may be muxed A/V or audio-only)
 * @param {{blob:Blob, container:string, codecs?:string}|null} p.audio  separate audio input
 * @param {{text:string, lang:string, name:string}[]} p.subs
 * @param {{audioOnly:boolean, mkv:boolean}} p.output
 * @param {string} p.title  metadata title
 */
export async function finalize({ video, audio, subs = [], output, title, duration, onProgress, signal }) {
  const { args, inputs, container, outName } = buildFFmpegCommand({ video, audio, subs, output, title });
  const res = await runFFmpeg({ args, inputs, outputName: outName, duration, onProgress, signal });
  return { blob: res.file, ext: container, cleanup: res.cleanup, size: res.size };
}

/** Pure: the FFmpeg arguments and input files for a finalize step. */
export function buildFFmpegCommand({ video, audio, subs = [], output, title }) {
  const container = outputContainer(output, video, audio);
  const inputs = [];
  const args = ['-hide_banner', '-loglevel', 'info'];
  let n = 0;
  const main = n++;
  if (video.sampleAes) {
    inputs.push({ name: 'media.bin', blob: video.blob });
    inputs.push({ name: 'local.m3u8', blob: video.sampleAes.playlist });
    for (const k of video.sampleAes.keys) inputs.push(k);
    // Input options must come right before their -i. fMP4 SAMPLE-AES (cbcs) is decrypted by
    // the MP4 demuxer, which needs the key directly.
    if (video.sampleAes.hexKey && video.container === 'fmp4') args.push('-decryption_key', video.sampleAes.hexKey);
    args.push('-allowed_extensions', 'ALL', '-protocol_whitelist', 'file,crypto,data', '-i', '{in}/local.m3u8');
  } else {
    const name = `v.${inputExt(video)}`;
    inputs.push({ name, blob: video.blob });
    args.push('-i', `{in}/${name}`);
  }
  let aIdx = null;
  if (audio && !output.audioOnly) {
    aIdx = n++;
    const name = `a.${inputExt(audio)}`;
    inputs.push({ name, blob: audio.blob });
    args.push('-i', `{in}/${name}`);
  }
  const subIdx = [];
  const useSubs = container !== 'mp3';
  if (useSubs) {
    subs.forEach((s, i) => {
      const name = `s${i}.vtt`;
      inputs.push({ name, blob: new Blob([s.text], { type: 'text/vtt' }) });
      args.push('-i', `{in}/${name}`);
      subIdx.push(n++);
    });
  }

  if (container === 'mp3') {
    args.push('-map', `${main}:a:0`, '-vn', '-sn', '-dn', '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '48000');
    if (title) args.push('-metadata', `title=${escapeMeta(title)}`);
    args.push('-id3v2_version', '3');
  } else {
    args.push('-map', `${main}:v:0?`);
    if (aIdx != null) args.push('-map', `${aIdx}:a:0`);
    else args.push('-map', `${main}:a?`);
    subIdx.forEach((idx) => args.push('-map', `${idx}:0`));
    args.push('-c:v', 'copy', '-c:a', 'copy');
    if (subIdx.length) args.push('-c:s', container === 'mp4' ? 'mov_text' : 'webvtt');
    subs.slice(0, subIdx.length).forEach((s, i) => {
      args.push(`-metadata:s:s:${i}`, `language=${toIso639_2(s.lang)}`);
      if (s.name) args.push(`-metadata:s:s:${i}`, `title=${escapeMeta(s.name)}`);
    });
    if (subIdx.length) args.push('-disposition:s:0', 'default');
    if (title) args.push('-metadata', `title=${escapeMeta(title)}`);
    if (container === 'mp4') args.push('-movflags', '+faststart');
  }
  const outName = `out.${container}`;
  args.push('-y', `{out}/${outName}`);
  return { args, inputs, container, outName };
}
