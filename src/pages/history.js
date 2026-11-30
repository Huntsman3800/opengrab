// Download history page.

import { api } from '../lib/api.js';
import { getSettings, setSettings } from '../lib/settings.js';
import { formatBytes, hostnameOf, isHttpUrl } from '../lib/util.js';
import { getHistory, deleteHistory } from '../background/history.js';
import { t, localize } from '../ui/i18n.js';
import { icon } from '../ui/icons.js';
import { initAppearance, toast, confirmDialog, fmtDate } from '../ui/common.js';

const PAGE = 100;
const $ = (s) => document.querySelector(s);

function btn(name, title, fn) {
  const b = document.createElement('button');
  b.className = 'icon-btn';
  b.title = title;
  b.setAttribute('aria-label', title);
  b.innerHTML = icon(name);
  b.onclick = fn;
  return b;
}

/**
 * The browser's download entry for a history entry — or null. Download ids are not stable
 * (Firefox reuses them after a restart), so the file path must match before we act on it.
 */
async function findDownload(e) {
  if (e.downloadId != null) {
    const [d] = await api.downloads.search({ id: e.downloadId }).catch(() => []);
    if (d && d.state === 'complete' && d.exists !== false && (!e.filename || d.filename === e.filename)) return d;
  }
  if (e.filename) {
    const found = await api.downloads.search({ filename: e.filename }).catch(() => []);
    const d = found.find((x) => x.filename === e.filename && x.state === 'complete' && x.exists !== false);
    if (d) return d;
  }
  return null;
}

async function render() {
  const s = await getSettings();
  $('#off').classList.toggle('hidden', !!s.historyEnabled);
  const q = $('#q').value.trim().toLowerCase();
  let list = await getHistory();
  if (q) list = list.filter((e) => `${e.title} ${e.filename} ${e.pageUrl}`.toLowerCase().includes(q));
  const total = list.length;
  if (!$('#all').checked) list = list.slice(0, PAGE);
  const box = $('#list');
  box.innerHTML = '';
  $('#none').classList.toggle('hidden', total > 0);
  $('#moreinfo').classList.toggle('hidden', total <= list.length);
  $('#moreinfo').textContent = t('historyMore', 'Showing $1 of $2 — turn on "Show all" to see everything.', [list.length, total]);
  for (const e of list) {
    const row = document.createElement('div');
    row.className = 'hist';
    const th = document.createElement('div');
    th.className = 'th';
    if (isHttpUrl(e.thumbnail)) th.style.backgroundImage = `url("${e.thumbnail.replace(/"/g, '%22')}")`;
    const info = document.createElement('div');
    info.className = 'info';
    info.innerHTML = '<b></b><small class="f"></small><small class="m"></small>';
    info.querySelector('b').textContent = e.title || (e.filename || '').split(/[\\/]/).pop();
    info.querySelector('.f').textContent = e.filename || '';
    info.querySelector('.m').textContent = [fmtDate(e.at), hostnameOf(e.pageUrl), e.size ? formatBytes(e.size) : ''].filter(Boolean).join(' · ');
    const btns = document.createElement('div');
    btns.className = 'btns';
    if (e.downloadId != null || e.filename) {
      btns.append(btn('play', t('open', 'Play / open'), async () => {
        const d = await findDownload(e);
        if (!d) { toast(t('fileMissing', 'The file was moved or deleted.')); return; }
        try { await api.downloads.open(d.id); } catch { toast(t('fileMissing', 'The file was moved or deleted.')); }
      }));
      btns.append(btn('folder', t('showInFolder', 'Show in folder'), async () => {
        const d = await findDownload(e);
        if (!d) { toast(t('fileMissing', 'The file was moved or deleted.')); return; }
        try { await api.downloads.show(d.id); } catch { toast(t('fileMissing', 'The file was moved or deleted.')); }
      }));
    }
    if (isHttpUrl(e.pageUrl)) {
      btns.append(btn('tab', t('retryFromSource', 'Open the source page (to download it again)'), () => api.tabs.create({ url: e.pageUrl })));
    }
    btns.append(btn('trash', t('deleteEntry', 'Delete'), async () => {
      const d = await findDownload(e);
      const both = d && await confirmDialog(t('confirmDeleteHistory', 'Also delete the file from your computer?'), { ok: t('deleteFileToo', 'Delete file too'), cancel: t('keepFile', 'Keep file') });
      if (both) {
        try { await api.downloads.removeFile(d.id); } catch { /* gone */ }
        try { await api.downloads.erase({ id: d.id }); } catch { /* ignore */ }
      }
      await deleteHistory(e.id);
      render();
    }));
    row.append(th, info, btns);
    box.appendChild(row);
  }
}

await initAppearance();
localize();
$('#q').addEventListener('input', render);
$('#all').addEventListener('change', render);
$('#enable').onclick = async () => { await setSettings({ historyEnabled: true }); render(); };
api.storage.onChanged.addListener((c, area) => { if (area === 'local' && (c.history || c.settings)) render(); });
render();
