// OpenGrab panel (toolbar popup, Firefox sidebar, Chrome side panel).

import { api, isFirefox } from '../lib/api.js';
import { call, on } from '../lib/rpc.js';
import { getSettings, onSettingsChanged, setSettings, siteDefaultsFor, setSiteDefault } from '../lib/settings.js';
import { pickVariant } from '../lib/formats.js';
import { formatBytes, formatDuration, formatSpeed, hostnameOf, escapeHtml, isHttpUrl } from '../lib/util.js';
import { ISSUES_URL, TRANSLATE_URL } from '../lib/config.js';
import { t, localize } from './i18n.js';
import { icon, hydrateIcons } from './icons.js';
import { applyAppearance, toast, confirmDialog, openPage, copyText } from './common.js';

const params = new URLSearchParams(location.search);
const isSidebar = params.get('mode') === 'sidebar';
const $ = (s) => document.querySelector(s);

const state = {
  tabId: null,
  tab: null,
  settings: null,
  items: [],
  page: {},
  jobs: [],
  selected: {}, // itemId -> variantId
  renamed: {}, // itemId -> name
  editing: null,
  itemEls: new Map(),
  jobEls: new Map(),
  dismissedNotices: new Set(),
};

// ---------------------------------------------------------------------------------------------
// Boot

async function currentTabId() {
  if (params.get('tabId')) return +params.get('tabId');
  const [tab] = await api.tabs.query({ active: true, currentWindow: true });
  return tab?.id ?? null;
}

async function init() {
  if (isSidebar) document.documentElement.classList.add('sidebar');
  state.settings = await getSettings();
  applyAppearance(state.settings);
  document.documentElement.dataset.preview = state.settings.preview;
  hydrateIcons();
  localize();
  $('#btn-panel').innerHTML = icon(isSidebar ? 'popup' : 'sidebar');
  try {
    const { dismissedNotices } = await api.storage.session.get('dismissedNotices');
    state.dismissedNotices = new Set(dismissedNotices || []);
  } catch { /* ignore */ }
  bindToolbar();
  try { state.windowId = (await api.windows.getCurrent()).id; } catch { /* ignore */ }
  state.tabId = await currentTabId();
  await Promise.all([loadMedia(), loadJobs()]);
  renderNotices();

  on('media', ({ tabId }) => { if (tabId === state.tabId) scheduleMedia(); });
  on('jobs', (list) => { state.jobs = list; renderJobs(); });
  on('notice', () => renderNotices());
  onSettingsChanged((s) => {
    state.settings = s;
    applyAppearance(s);
    document.documentElement.dataset.preview = s.preview;
    state.itemEls.clear();
    $('#media-list').innerHTML = '';
    renderMedia();
    renderJobs();
  });
  if (isSidebar) {
    api.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
      const w = await api.windows.getCurrent();
      if (w.id !== windowId) return;
      switchTab(tabId);
    });
    api.tabs.onUpdated.addListener((tabId, info) => {
      if (tabId === state.tabId && (info.url || info.status === 'complete')) scheduleMedia();
    });
  }
  // Keep the list fresh while detection/analysis is running.
  setInterval(() => { if (state.items.some((i) => i.status === 'detecting')) scheduleMedia(); }, 1500);
}

function switchTab(tabId) {
  state.tabId = tabId;
  state.itemEls.clear();
  $('#media-list').innerHTML = '';
  loadMedia();
}

let mediaTimer = null;
function scheduleMedia() {
  clearTimeout(mediaTimer);
  mediaTimer = setTimeout(loadMedia, 120);
}

async function loadMedia() {
  if (state.tabId == null) { renderMedia(); return; }
  const tabId = state.tabId;
  try {
    const st = await call('hub', 'getTabState', tabId);
    if (tabId !== state.tabId) return; // the sidebar switched tabs meanwhile
    state.items = st.items;
    state.page = st.page || {};
    state.tab = st.tab;
  } catch (e) {
    console.warn(e);
    if (tabId !== state.tabId) return;
    state.items = [];
  }
  renderMedia();
  renderNotices();
}

async function loadJobs() {
  try { state.jobs = await call('hub', 'engineList'); } catch { state.jobs = []; }
  renderJobs();
}

// ---------------------------------------------------------------------------------------------
// Toolbar

function bindToolbar() {
  const helpUrl = (anchor) => `pages/help.html?tabId=${state.tabId ?? ''}${anchor ? `#${anchor}` : ''}`;
  $('#btn-novideo').onclick = () => openPage(helpUrl('novideo'));
  $('#empty-novideo').onclick = () => openPage(helpUrl('novideo'));
  $('#btn-help').onclick = () => openPage(helpUrl(''));
  $('#btn-history').onclick = () => openPage('pages/history.html');
  $('#btn-settings').onclick = () => api.runtime.openOptionsPage();
  $('#btn-translate').onclick = () => api.tabs.create({ url: TRANSLATE_URL });
  $('#btn-folder').onclick = () => api.downloads.showDefaultFolder();
  $('#btn-clear').onclick = async () => {
    await call('hub', 'engine', 'clearCompleted').catch(() => {});
    loadJobs();
  };
  $('#btn-panel').onclick = togglePanel;
}

function togglePanel() {
  const next = isSidebar ? 'popup' : 'sidebar';
  // Opening the sidebar / side panel is only allowed synchronously inside the click handler,
  // so do it first, before anything is awaited.
  let opening = null;
  try {
    if (isFirefox) {
      opening = next === 'sidebar' ? browser.sidebarAction.open() : browser.sidebarAction.close();
    } else if (next === 'sidebar' && api.sidePanel && state.windowId != null) {
      opening = api.sidePanel.open({ windowId: state.windowId });
    }
  } catch (e) { console.warn(e); }
  (async () => {
    try { await opening; } catch (e) { console.warn(e); }
    await setSettings({ panel: next });
    await call('hub', 'applyPanelMode', next).catch(() => {});
    if (next === 'sidebar' || isSidebar) window.close();
  })();
}

// ---------------------------------------------------------------------------------------------
// Notices

async function renderNotices() {
  const box = $('#notices');
  const notices = [];
  // Players often play DRM-protected ads around normal videos: only warn when nothing on the page
  // is downloadable.
  const hasDownloadable = state.items.some((i) => !i.drm && i.variants?.length);
  if (state.page?.drm && !hasDownloadable) {
    notices.push({ id: `drm:${state.tabId}`, kind: 'warn', icon: 'lock', msg: t('noticeDrm', 'This page uses DRM-protected playback ($1). Protected videos cannot be downloaded.', [state.page.drm]) });
  }
  try {
    const { notice } = await api.storage.session.get('notice');
    if (notice?.kind === 'askWhereToSave') {
      notices.push({
        id: 'askWhereToSave', kind: 'warn', icon: 'warn',
        msg: t('noticeAskWhere', 'Your browser is set to ask where to save each file. Turn that off in the browser\'s download settings for one-click downloads.'),
      });
    }
  } catch { /* ignore */ }
  if (state.tab && !isHttpUrl(state.tab.url)) {
    notices.push({ id: 'restricted', kind: 'info', icon: 'info', msg: t('noticeRestricted', 'OpenGrab cannot run on this page. Open a website with a video.') });
  }
  const visible = notices.filter((n) => n.fixed || !state.dismissedNotices.has(n.id));
  box.innerHTML = '';
  for (const n of visible) {
    const el = document.createElement('div');
    el.className = `notice ${n.kind}`;
    el.innerHTML = `${icon(n.icon)}<div class="msg"></div>${n.fixed ? '' : `<button class="icon-btn" title="${escapeHtml(t('dismiss', 'Dismiss'))}">${icon('close')}</button>`}`;
    el.querySelector('.msg').textContent = n.msg;
    if (!n.fixed) el.querySelector('button').onclick = () => dismissNotice(n.id);
    box.appendChild(el);
  }
  if (visible.filter((n) => !n.fixed).length > 1) {
    const all = document.createElement('div');
    all.className = 'notice-all';
    all.innerHTML = `<button>${escapeHtml(t('dismissAll', 'Dismiss all'))}</button>`;
    all.querySelector('button').onclick = () => visible.filter((n) => !n.fixed).forEach((n) => dismissNotice(n.id));
    box.appendChild(all);
  }
}

async function dismissNotice(id) {
  state.dismissedNotices.add(id);
  if (id === 'askWhereToSave') await api.storage.session.remove('notice').catch(() => {});
  await api.storage.session.set({ dismissedNotices: [...state.dismissedNotices] }).catch(() => {});
  renderNotices();
}

// ---------------------------------------------------------------------------------------------
// Media list

function siteDefaults(item) {
  return siteDefaultsFor(state.settings, hostnameOf(item.pageUrl || item.url));
}

function selectedVariant(item) {
  const vs = item.variants || [];
  let v = vs.find((x) => x.id === state.selected[item.id]);
  if (!v) {
    const sd = siteDefaults(item);
    v = pickVariant(vs, state.settings.preferredQuality, { audioOnly: !!sd.audioOnly });
    if (v) state.selected[item.id] = v.id;
  }
  return v;
}

function tagFor(item) {
  return { file: 'http', hls: 'hls', dash: 'mpd', youtube: 'fmt', av: 'http' }[item.kind] || item.tag || 'http';
}

function renderMedia() {
  const list = $('#media-list');
  const items = state.items;
  $('#empty').classList.toggle('hidden', items.length > 0);
  const seen = new Set();
  let prev = null;
  for (const item of items) {
    seen.add(item.id);
    const sig = JSON.stringify([item.status, item.title, item.thumbnail, item.duration, item.size, item.error, item.notice, item.drm, item.live, item.variants?.map((v) => v.label + v.size), item.subtitles?.length, state.renamed[item.id], state.selected[item.id]]);
    let el = state.itemEls.get(item.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'item';
      el.dataset.id = item.id;
      state.itemEls.set(item.id, el);
    }
    if (el.dataset.sig !== sig && state.editing !== item.id) {
      el.dataset.sig = sig;
      fillItem(el, item);
    }
    // Keep DOM order in sync with sort order.
    const want = prev ? prev.nextSibling : list.firstChild;
    if (want !== el) list.insertBefore(el, want);
    prev = el;
  }
  for (const [id, el] of state.itemEls) {
    if (!seen.has(id)) { el.remove(); state.itemEls.delete(id); }
  }
}

function fillItem(el, item) {
  const v = selectedVariant(item);
  const sd = siteDefaults(item);
  const host = hostnameOf(item.pageUrl || item.url);
  const title = state.renamed[item.id] || item.title || host || t('untitled', 'Untitled');
  const isAudio = item.media === 'audio' || (item.variants || []).every((x) => x.kind === 'audio');
  el.classList.toggle('drm', !!item.drm);

  const thumbStyle = item.thumbnail && state.settings.preview !== 'off' ? `style="background-image:url('${escapeHtml(item.thumbnail.replace(/'/g, '%27'))}')"` : '';
  const size = v?.size || item.size;
  const meta = [];
  meta.push(`<span class="tag">${escapeHtml(tagFor(item))}</span>`);
  if (item.drm) meta.push(`<span class="tag warn">⚠️ DRM</span>`);
  if (size) meta.push(`<span>${(v?.size && item.kind !== 'file' ? '~' : '')}${formatBytes(size)}</span>`);
  if (item.subtitles?.length) meta.push(`<span title="${escapeHtml(t('hasSubtitles', 'Subtitles available'))}">${icon('cc')}</span>`);
  meta.push(`<span>${escapeHtml(host)}</span>`);
  if (item.status === 'detecting') meta.push(`<span><span class="spinner"></span> ${escapeHtml(t('analyzing', 'Analyzing…'))}</span>`);

  const opts = (item.variants || []).map((x) => `<option value="${escapeHtml(x.id)}" ${x.id === v?.id ? 'selected' : ''}>${escapeHtml(x.label || x.id)}${x.size ? ` (${x.kind !== 'audio' && item.kind !== 'file' ? '~' : ''}${formatBytes(x.size)})` : ''}</option>`).join('');
  let primaryLabel = t('download', 'Download');
  if (item.live) primaryLabel = t('record', 'Record');
  if (sd.action === 'saveAs') primaryLabel = t('downloadAs', 'Download As…');
  if (sd.action === 'copy') primaryLabel = t('copyUrl', 'Copy URL');
  const disabled = item.drm || (item.status === 'detecting' && !item.variants?.length) || (!item.variants?.length);

  el.innerHTML = `
    <div class="thumb" ${thumbStyle}>
      ${item.thumbnail ? '' : icon(isAudio ? 'music' : 'film')}
      ${item.live ? `<span class="live">${escapeHtml(t('live', 'LIVE'))}</span>` : ''}
      ${item.duration ? `<span class="dur">${formatDuration(item.duration)}</span>` : ''}
    </div>
    <div class="body">
      <div class="title" title="${escapeHtml(title)}"></div>
      <div class="meta">${meta.join('')}</div>
      ${item.error && !item.variants?.length ? `<div class="err"><span></span> <a href="#" class="loglink">${escapeHtml(t('viewLog', 'View log'))}</a></div>` : ''}
      ${item.notice && item.variants?.length ? '<div class="note"></div>' : ''}
      <div class="actions">
        <select ${item.variants?.length ? '' : 'disabled'} aria-label="${escapeHtml(t('quality', 'Quality'))}">${opts || `<option>${escapeHtml(item.status === 'detecting' ? t('analyzing', 'Analyzing…') : '—')}</option>`}</select>
        <button class="btn primary dl" ${disabled ? 'disabled' : ''}>${icon(sd.action === 'copy' ? 'copy' : item.live ? 'live' : 'download')}<span>${escapeHtml(primaryLabel)}</span></button>
        <button class="icon-btn more" title="${escapeHtml(t('moreActions', 'More actions'))}" aria-haspopup="menu">${icon('more')}</button>
      </div>
    </div>`;
  el.querySelector('.title').textContent = title;
  if (el.querySelector('.err')) {
    el.querySelector('.err span').textContent = item.error;
    el.querySelector('.loglink').onclick = (e) => { e.preventDefault(); openDiagnostics(); };
  }
  if (el.querySelector('.note')) el.querySelector('.note').textContent = item.notice;

  el.querySelector('select').onchange = (e) => {
    state.selected[item.id] = e.target.value;
    const nv = (item.variants || []).find((x) => x.id === e.target.value);
    const metaSize = el.querySelector('.meta span:nth-child(2)');
    if (nv?.size && metaSize && !metaSize.classList.contains('tag')) metaSize.textContent = formatBytes(nv.size);
  };
  el.querySelector('.dl').onclick = () => primaryAction(item);
  el.querySelector('.more').onclick = (e) => openItemMenu(e.currentTarget, item);
  const thumb = el.querySelector('.thumb');
  if (state.settings.preview === 'video' && item.kind === 'file' && !item.skipPreview && !isAudio) {
    thumb.onmouseenter = () => {
      if (thumb.querySelector('video')) return;
      const vid = document.createElement('video');
      vid.muted = true;
      vid.autoplay = true;
      vid.loop = true;
      vid.playsInline = true;
      vid.src = `${(v?.url || item.url)}#t=${Math.min(30, Math.max(2, (item.duration || 20) / 5))}`;
      vid.onerror = () => vid.remove();
      thumb.appendChild(vid);
    };
    thumb.onmouseleave = () => { thumb.querySelector('video')?.remove(); };
  }
}

async function primaryAction(item) {
  const sd = siteDefaults(item);
  if (sd.action === 'copy') return copyUrl(item);
  return startDownload(item, { saveAs: sd.action === 'saveAs' });
}

async function startDownload(item, opts = {}) {
  const payload = {
    variantId: state.selected[item.id],
    filename: state.renamed[item.id] || undefined,
    ...opts,
  };
  try {
    const r = await call('hub', 'download', state.tabId, item.id, payload);
    if (!r.ok && r.reason === 'duplicate') toast(t('alreadyQueued', 'This item is already being downloaded.'));
    else toast(item.live ? t('recordingStarted', 'Recording started') : t('addedToQueue', 'Download started'));
    loadJobs();
  } catch (e) {
    toast(String(e.message || e), 4000);
  }
}

async function copyUrl(item) {
  const v = selectedVariant(item);
  const url = item.kind === 'youtube' ? item.url : (item.kind === 'file' || item.kind === 'av' ? v?.url || item.url : item.url);
  if (await copyText(url)) toast(t('copied', 'URL copied to clipboard'));
}

function startRename(item) {
  const el = state.itemEls.get(item.id);
  const tEl = el?.querySelector('.title');
  if (!tEl) return;
  state.editing = item.id;
  tEl.contentEditable = 'true';
  tEl.focus();
  document.getSelection().selectAllChildren(tEl);
  const finish = (save) => {
    tEl.contentEditable = 'false';
    state.editing = null;
    if (save) {
      const name = tEl.textContent.trim();
      if (name) state.renamed[item.id] = name; else delete state.renamed[item.id];
    }
    el.dataset.sig = '';
    renderMedia();
  };
  tEl.onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  };
  tEl.onblur = () => { if (state.editing === item.id) finish(true); };
}

// ---------------------------------------------------------------------------------------------
// Menu

function closeMenu() {
  const m = $('#menu');
  m.classList.add('hidden');
  m.innerHTML = '';
}

function showMenu(anchor, entries) {
  const m = $('#menu');
  m.innerHTML = '';
  for (const e of entries) {
    if (e === '-') { m.appendChild(document.createElement('hr')); continue; }
    if (e.header) { const h = document.createElement('div'); h.className = 'hdr'; h.textContent = e.header; m.appendChild(h); continue; }
    const b = document.createElement('button');
    b.setAttribute('role', e.check != null ? 'menuitemcheckbox' : 'menuitem');
    if (e.check != null) { b.className = `check ${e.check ? 'on' : ''}`; b.setAttribute('aria-checked', String(!!e.check)); }
    b.innerHTML = `${icon(e.check != null ? 'check' : e.icon)}<span></span>`;
    b.querySelector('span').textContent = e.label;
    if (e.disabled) b.disabled = true;
    b.onclick = () => { closeMenu(); e.run(); };
    m.appendChild(b);
  }
  m.classList.remove('hidden');
  const r = anchor.getBoundingClientRect();
  const mw = m.offsetWidth; const mh = m.offsetHeight;
  let left = Math.min(r.right - mw, window.innerWidth - mw - 8);
  left = Math.max(8, left);
  let top = r.bottom + 4;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 4);
  m.style.left = `${left}px`;
  m.style.top = `${top}px`;
  m.querySelector('button')?.focus();
}

document.addEventListener('click', (e) => {
  if (!$('#menu').contains(e.target) && !e.target.closest('.more')) closeMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

function openItemMenu(anchor, item) {
  const host = hostnameOf(item.pageUrl || item.url).replace(/^www\./, '');
  const sd = siteDefaults(item);
  const dl = !item.drm && item.variants?.length;
  const hasAudio = (item.variants || []).some((v) => v.kind === 'audio') || item.kind !== 'file' || item.media !== 'audio';
  const setDef = async (patch) => { await setSiteDefault(host, patch); state.settings = await getSettings(); state.itemEls.clear(); $('#media-list').innerHTML = ''; renderMedia(); };
  showMenu(anchor, [
    { icon: 'save', label: t('downloadAs', 'Download As…'), run: () => startDownload(item, { saveAs: true }), disabled: !dl },
    { icon: 'music', label: t('downloadAudio', 'Download Audio'), run: () => startDownload(item, { audioOnly: true }), disabled: !dl || !hasAudio },
    { icon: 'film', label: t('downloadAudioVideo', 'Download Audio & Video'), run: () => startDownload(item, { audioOnly: false, forceAV: true }), disabled: !dl || item.media === 'audio' },
    { icon: 'copy', label: t('copyUrl', 'Copy URL'), run: () => copyUrl(item) },
    { icon: 'edit', label: t('rename', 'Rename'), run: () => startRename(item) },
    { icon: 'naming', label: t('smartNaming', 'Smart Naming…'), run: () => openPage('pages/smartnaming.html') },
    { icon: 'info', label: t('details', 'Details'), run: () => openPage(`pages/details.html?tabId=${state.tabId}&itemId=${encodeURIComponent(item.id)}`) },
    ...(item.status === 'error' ? [{ icon: 'retry', label: t('retryDetection', 'Retry detection'), run: () => call('hub', 'reanalyze', state.tabId, item.id).then(loadMedia) }] : []),
    { icon: 'close', label: t('dismissItem', 'Dismiss'), run: async () => { await call('hub', 'dismiss', state.tabId, item.id); loadMedia(); } },
    '-',
    { header: t('alwaysFor', 'Always on $1', [host]) },
    { check: sd.action === 'saveAs', label: t('alwaysDownloadAs', 'Always Download As…'), run: () => setDef({ action: sd.action === 'saveAs' ? null : 'saveAs' }) },
    { check: sd.action === 'copy', label: t('alwaysCopy', 'Always copy URL'), run: () => setDef({ action: sd.action === 'copy' ? null : 'copy' }) },
    { check: !!sd.audioOnly, label: t('alwaysAudio', 'Always audio only for this website'), run: () => { delete state.selected[item.id]; return setDef({ audioOnly: !sd.audioOnly }); } },
    { check: !!sd.mkv, label: t('alwaysMkv', 'Always download as MKV'), run: () => setDef({ mkv: !sd.mkv }) },
  ]);
}

// ---------------------------------------------------------------------------------------------
// Downloads

const ACTIVE = new Set(['queued', 'downloading', 'finalizing', 'saving', 'recording']);

function jobStatus(j) {
  const pct = j.progress != null ? `${Math.floor(j.progress * 100)}%` : '';
  switch (j.state) {
    case 'queued': return { text: t('stQueued', 'Queued') };
    case 'downloading': return { text: [pct, formatSpeed(j.speed), j.bytes ? formatBytes(j.bytes) : ''].filter(Boolean).join(' · ') || t('stStarting', 'Starting…') };
    case 'recording': return { text: [`● ${t('stRecording', 'Recording')}`, formatDuration(j.recorded) || '0:00', j.bytes ? formatBytes(j.bytes) : '', formatSpeed(j.speed)].filter(Boolean).join(' · ') };
    case 'finalizing': return { text: `${t('stFinalizing', 'Finalizing')} ${pct}` };
    case 'saving': return { text: t('stSaving', 'Saving…') };
    case 'complete': return { text: [(j.filename || '').split(/[\\/]/).pop(), formatBytes(j.size || j.bytes)].filter(Boolean).join(' · '), warn: j.warning };
    case 'error': return { text: j.error || t('stFailed', 'Download failed'), err: true };
    case 'cancelled': return { text: t('stCancelled', 'Cancelled') };
    default: return { text: j.state };
  }
}

function renderJobs() {
  const active = state.jobs.filter((j) => ACTIVE.has(j.state));
  const done = state.jobs.filter((j) => !ACTIVE.has(j.state) && (state.settings.showCompleted || j.state === 'error'));
  $('#sec-active').classList.toggle('hidden', !active.length);
  $('#sec-done').classList.toggle('hidden', !done.length);
  renderJobList($('#active-list'), active);
  renderJobList($('#done-list'), done);
}

function renderJobList(list, jobs) {
  const ids = new Set(jobs.map((j) => j.id));
  for (const el of [...list.children]) if (!ids.has(el.dataset.id)) el.remove();
  jobs.forEach((j, idx) => {
    let el = list.querySelector(`[data-id="${CSS.escape(j.id)}"]`);
    const btnSig = `${j.state}|${j.live}|${j.type}|${j.downloadId}`;
    if (!el) {
      el = document.createElement('div');
      el.className = 'job';
      el.dataset.id = j.id;
      el.innerHTML = '<div class="name"></div><div class="bar"><div></div></div><div class="status"></div><div class="btns"></div>';
    }
    const want = list.children[idx];
    if (want !== el) list.insertBefore(el, want || null);
    el.classList.toggle('done', !ACTIVE.has(j.state));
    el.querySelector('.name').textContent = j.title || (j.filename || '').split(/[\\/]/).pop() || t('untitled', 'Untitled');
    el.querySelector('.name').title = j.filename || j.title || '';
    const bar = el.querySelector('.bar');
    bar.classList.toggle('hidden', !ACTIVE.has(j.state));
    const indet = j.state === 'recording' || j.state === 'queued' || j.state === 'saving' || (j.state === 'downloading' && !j.progress && !j.totalBytes);
    bar.classList.toggle('indeterminate', indet);
    bar.firstElementChild.style.width = indet ? '' : `${Math.round((j.progress || 0) * 100)}%`;
    const st = jobStatus(j);
    const stEl = el.querySelector('.status');
    stEl.textContent = st.warn ? `${st.text} — ${st.warn}` : st.text;
    stEl.className = `status${st.err ? ' err' : ''}${st.warn ? ' warn' : ''}`;
    if (el.dataset.btn !== btnSig) {
      el.dataset.btn = btnSig;
      fillJobButtons(el.querySelector('.btns'), j);
    }
  });
}

function jbtn(name, title, fn) {
  const b = document.createElement('button');
  b.className = 'icon-btn';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = icon(name);
  b.onclick = fn;
  return b;
}

function fillJobButtons(box, j) {
  box.innerHTML = '';
  const eng = (m) => call('hub', 'engine', m, j.id).then(loadJobs).catch((e) => toast(e.message));
  if (ACTIVE.has(j.state)) {
    if (j.state === 'recording' || ((j.type === 'hls' || j.type === 'dash') && j.state === 'downloading')) {
      box.append(jbtn('stop', j.state === 'recording' ? t('stopRecording', 'Stop and save') : t('stopSave', 'Stop and save what was downloaded'), () => eng('stop')));
    }
    box.append(jbtn('close', t('cancel', 'Cancel'), () => eng('cancel')));
    box.append(jbtn('tab', t('openSource', 'Open source tab'), () => call('hub', 'openSourceTab', j.tabId, j.pageUrl)));
    return;
  }
  if (j.state === 'complete' && j.downloadId != null) {
    box.append(jbtn('play', t('open', 'Play / open'), async () => { try { await api.downloads.open(j.downloadId); } catch (e) { toast(e.message); } }));
    box.append(jbtn('folder', t('showInFolder', 'Show in folder'), () => api.downloads.show(j.downloadId)));
    box.append(jbtn('trash', t('deleteFile', 'Delete file'), async () => {
      if (!(await confirmDialog(t('confirmDelete', 'Delete this file from your computer?'), { ok: t('delete', 'Delete'), danger: true }))) return;
      try { await api.downloads.removeFile(j.downloadId); } catch { /* already gone */ }
      try { await api.downloads.erase({ id: j.downloadId }); } catch { /* ignore */ }
      eng('remove');
    }));
  }
  if (j.state === 'error' || j.state === 'cancelled' || j.state === 'complete') {
    box.append(jbtn('retry', t('retry', 'Retry'), () => eng('retry')));
  }
  if (j.state === 'error') {
    box.append(jbtn('bug', t('report', 'Report a problem'), () => reportFailure(j)));
  }
  box.append(jbtn('close', t('removeFromList', 'Remove from list'), () => eng('remove')));
}

function openDiagnostics() {
  openPage('pages/log.html');
}

function reportFailure(j) {
  const host = hostnameOf(j.pageUrl);
  const body = `**What happened**\nDownload failed.\n\n**Site**: ${host}\n**Type**: ${j.type}${j.youtube ? ' (YouTube)' : ''}\n**Error**: ${j.error}\n**Browser**: ${navigator.userAgent}\n**OpenGrab**: ${api.runtime.getManifest().version}\n\n<!-- Add the page URL only if you are comfortable sharing it. -->\n<!-- Diagnostic log: OpenGrab settings → Testing & diagnostics → Diagnostic log → Copy log, then paste it here. -->`;
  const url = `${ISSUES_URL}?labels=download-failed&title=${encodeURIComponent(`Download failed on ${host}`)}&body=${encodeURIComponent(body)}`;
  api.tabs.create({ url });
}

init();
