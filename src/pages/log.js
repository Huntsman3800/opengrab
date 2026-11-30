// Diagnostic log viewer.

import { api } from '../lib/api.js';
import { call } from '../lib/rpc.js';
import { getSettings, setSettings, onSettingsChanged } from '../lib/settings.js';
import { t, localize } from '../ui/i18n.js';
import { initAppearance, toast, confirmDialog, copyText } from '../ui/common.js';

const $ = (s) => document.querySelector(s);
const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const MAX_SHOWN = 1500;

let entries = [];
let sig = '';
let timer = null;

function pad(n, w = 2) { return String(n).padStart(w, '0'); }
function stamp(ts) {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}
function dataText(d) {
  if (d === undefined) return '';
  try { return typeof d === 'string' ? d : JSON.stringify(d, null, 2); } catch { return String(d); }
}

function filtered() {
  const min = LEVELS[$('#level').value] ?? 1;
  const src = $('#source').value;
  const q = $('#q').value.trim().toLowerCase();
  return entries.filter((e) => (LEVELS[e.level] ?? 1) >= min
    && (!src || e.source === src)
    && (!q || `${e.source} ${e.msg} ${dataText(e.data)}`.toLowerCase().includes(q)));
}

function updateSources() {
  const sel = $('#source');
  const have = new Set([...sel.options].map((o) => o.value));
  for (const s of [...new Set(entries.map((e) => e.source))].sort()) {
    if (have.has(s)) continue;
    const o = document.createElement('option');
    o.value = s;
    o.textContent = s;
    sel.append(o);
  }
}

function render() {
  const list = $('#list');
  const shown = filtered().slice(-MAX_SHOWN).reverse(); // newest first
  list.textContent = '';
  const frag = document.createDocumentFragment();
  for (const e of shown) {
    const row = document.createElement('div');
    row.className = `log-row ${e.level}`;
    const head = document.createElement('div');
    head.className = 'log-head';
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = stamp(e.t);
    const lvl = document.createElement('span');
    lvl.className = `tag ${e.level === 'error' ? 'err' : e.level === 'warn' ? 'warn' : ''}`;
    lvl.textContent = e.level;
    const src = document.createElement('span');
    src.className = 'log-src';
    src.textContent = e.source;
    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = e.msg;
    head.append(time, lvl, src, msg);
    row.append(head);
    if (e.data !== undefined) {
      const det = document.createElement('details');
      const sum = document.createElement('summary');
      sum.textContent = t('logDetails', 'Details');
      const pre = document.createElement('pre');
      pre.textContent = dataText(e.data);
      det.append(sum, pre);
      row.append(det);
    }
    frag.append(row);
  }
  list.append(frag);
  $('#none').classList.toggle('hidden', shown.length > 0);
}

async function load(force = false) {
  let next;
  try { next = await call('hub', 'logGet'); } catch { return; }
  if (!Array.isArray(next)) return;
  const s = `${next.length}:${next[next.length - 1]?.t || 0}`;
  if (!force && s === sig) return;
  // Keep any expanded details open while refreshing.
  const busy = document.querySelector('#list details[open]') && !force;
  entries = next;
  sig = s;
  updateSources();
  if (!busy) render();
}

async function asText() {
  const s = await getSettings();
  let env = {};
  try { env = await call('hub', 'logEnv'); } catch { /* hub not reachable */ }
  const lines = [
    `OpenGrab ${api.runtime.getManifest().version} diagnostic log`,
    `Created: ${new Date().toISOString()}`,
    `Browser: ${navigator.userAgent}`,
    `Language: ${navigator.language}`,
    `Rules: ${env.rulesUpdated || '?'}${env.remoteRules ? ` (online copy from ${env.remoteRules})` : ' (built-in)'}`,
    `YouTube strategies: ${(env.strategies || []).join(', ') || '?'} | app clients: ${(env.appClients || []).join(', ') || '?'} | YouTube.js clients: ${(env.ytjsClients || []).join(', ') || '?'}`,
    `Settings: quality=${s.preferredQuality} mkv=${s.mkv} concurrent=${s.maxConcurrent} throttleYouTube=${s.throttleYouTube} detailedLog=${s.debugLog} panel=${s.panel}`,
    `Entries: ${entries.length}`,
    ''.padEnd(80, '-'),
  ];
  for (const e of entries) {
    lines.push(`${new Date(e.t).toISOString()} ${e.level.toUpperCase().padEnd(5)} [${e.source}] ${e.msg}`);
    if (e.data !== undefined) lines.push(dataText(e.data).split('\n').map((l) => `    ${l}`).join('\n'));
  }
  return lines.join('\n');
}

function setLive(on) {
  clearInterval(timer);
  timer = on ? setInterval(() => load(), 1500) : null;
}

async function init() {
  await initAppearance();
  localize(document);
  const s = await getSettings();
  $('#debug').checked = !!s.debugLog;
  $('#debug').onchange = (e) => setSettings({ debugLog: e.target.checked });
  onSettingsChanged((n) => { $('#debug').checked = !!n.debugLog; });
  if (s.debugLog) $('#level').value = 'debug';
  for (const id of ['#level', '#source']) $(id).onchange = render;
  $('#q').oninput = render;
  $('#live').onchange = (e) => setLive(e.target.checked);
  $('#copy').onclick = async () => {
    await load(true);
    toast(await copyText(await asText()) ? t('logCopied', 'Log copied') : t('copyFailed', 'Could not copy'));
  };
  $('#save').onclick = async () => {
    await load(true);
    const blob = new Blob([await asText()], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const d = new Date();
    const a = document.createElement('a');
    a.href = url;
    a.download = `opengrab-log-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.txt`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  };
  $('#clear').onclick = async () => {
    if (!(await confirmDialog(t('logClearConfirm', 'Clear the diagnostic log?'), { ok: t('logClear', 'Clear'), danger: true }))) return;
    await call('hub', 'logClear').catch(() => {});
    await load(true);
  };
  await load(true);
  setLive(true);
}

init();
