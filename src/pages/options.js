// Settings page.

import { api, isFirefox, isMac } from '../lib/api.js';
import { call } from '../lib/rpc.js';
import { getSettings, setSettings, resetSettings } from '../lib/settings.js';
import { LANGUAGE_CODES, languageName } from '../lib/languages.js';
import { REPO_URL, REPO_CONFIGURED } from '../lib/config.js';
import { escapeHtml } from '../lib/util.js';
import { t, localize } from '../ui/i18n.js';
import { icon } from '../ui/icons.js';
import { initAppearance, toast, confirmDialog, openPage, downloadsSettingsUrl, extensionSettingsUrl } from '../ui/common.js';
import { clearHistory } from '../background/history.js';

const sel = (pairs) => pairs.map(([v, l]) => ({ value: v, label: l }));

function sections() {
  const mac = isMac();
  return [
    {
      id: 'downloads', title: t('secDownloads', 'Downloads'), rows: [
        { key: 'mkv', type: 'switch', label: t('optMkv', 'Download as MKV when possible'), hint: t('optMkvHint', 'MKV keeps every stream (including VP9/Opus and subtitles) without conversion. Otherwise MP4 is used.') },
        { key: 'notifyComplete', type: 'switch', label: t('optNotify', 'Show a notification when a download is complete') },
        { key: 'maxConcurrent', type: 'number', min: 1, max: 20, label: t('optConcurrent', 'Maximum simultaneous downloads') },
        { key: 'preferredQuality', type: 'select', label: t('optQuality', 'Preferred video quality'), options: sel([['highest', t('qHighest', 'Highest')], ['1080', '1080p'], ['720', '720p'], ['480', '480p']]) },
        { key: 'subdir', type: 'text', label: t('optSubdir', 'Download subfolder'), hint: t('optSubdirHint', 'Created inside your browser\'s download folder. Leave empty to save directly there.'), placeholder: 'OpenGrab' },
        { type: 'button', label: t('optChangeDir', 'Change browser download folder'), hint: isFirefox ? t('optChangeDirFx', 'In Firefox: Settings → General → Files and Applications → Downloads.') : '', button: t('openBtn', 'Open'), disabled: isFirefox, action: () => api.tabs.create({ url: downloadsSettingsUrl() }) },
        { type: 'button', label: t('smartNaming', 'Smart Naming…'), hint: t('optSmartHint', 'Rules for file names and per-site folders.'), button: t('edit', 'Edit'), action: () => openPage('pages/smartnaming.html') },
      ],
    },
    {
      id: 'youtube', title: 'YouTube', rows: [
        { key: 'throttleYouTube', type: 'switch', label: t('optThrottle', 'Throttle YouTube'), hint: t('optThrottleHint', 'Download one YouTube video at a time, which lowers the chance of being rate-limited.') },
      ],
    },
    {
      id: 'languages', title: t('secLanguages', 'Audio & subtitles'), rows: [
        { key: 'preferOriginalAudio', type: 'switch', label: t('optOrigAudio', 'Prefer original audio'), hint: t('optOrigAudioHint', 'When a video has dubbed tracks, pick the original language.') },
        { key: 'audioLangs', type: 'langlist', label: t('optAudioLangs', 'Preferred audio tracks'), hint: t('optLangsHint', 'The first language available in the video is used.') },
        { key: 'includeSubtitles', type: 'switch', label: t('optSubs', 'Include subtitles'), hint: t('optSubsHint', 'Embeds subtitles in the video file when the site provides them.') },
        { key: 'subtitleLangs', type: 'langlist', label: t('optSubLangs', 'Preferred subtitle languages'), hint: t('optSubLangsHint', 'Every listed language that is available gets embedded, in this order.') },
      ],
    },
    {
      id: 'private', title: t('secPrivate', 'Private browsing'), rows: [
        { type: 'button', label: t('optPrivate', 'Allow OpenGrab in private windows'), hint: isFirefox ? t('optPrivateFx', 'Firefox: Add-ons and themes → OpenGrab → "Run in Private Windows".') : t('optPrivateChrome', 'Turn on "Allow in Incognito" on the extension\'s details page.'), button: t('openBtn', 'Open'), disabled: isFirefox, action: () => api.tabs.create({ url: extensionSettingsUrl() }) },
        { key: 'notifyPrivate', type: 'switch', label: t('optNotifyPrivate', 'Show notifications for private-window downloads') },
      ],
    },
    {
      id: 'history', title: t('secHistory', 'History'), rows: [
        { key: 'showCompleted', type: 'switch', label: t('optShowCompleted', 'Show completed downloads in the panel') },
        { key: 'historyEnabled', type: 'switch', label: t('optHistory', 'Keep a download history'), hint: t('optHistoryHint', 'Stored only on this computer. Never sent anywhere.') },
        { key: 'historyDays', type: 'number', min: 0, max: 3650, label: t('optHistoryDays', 'Forget history after (days)'), hint: t('optHistoryDaysHint', '0 keeps it forever.') },
        { type: 'button', label: t('btnHistory', 'Download history'), button: t('openBtn', 'Open'), action: () => openPage('pages/history.html') },
        { type: 'button', label: t('clearHistory', 'Clear history'), button: t('clear', 'Clear'), danger: true, action: async () => { if (await confirmDialog(t('confirmClearHistory', 'Delete the whole download history? Downloaded files are kept.'), { danger: true, ok: t('clear', 'Clear') })) { await clearHistory(); toast(t('historyCleared', 'History cleared')); } } },
      ],
    },
    {
      id: 'appearance', title: t('secAppearance', 'Appearance'), rows: [
        { key: 'preview', type: 'select', label: t('optPreview', 'Media preview'), options: sel([['video', t('pvVideo', 'Short video')], ['image', t('pvImage', 'Image')], ['off', t('pvOff', 'Disabled')]]) },
        { key: 'theme', type: 'select', label: t('optTheme', 'Theme'), options: sel([['system', t('thSystem', 'System')], ['dark', t('thDark', 'Dark')], ['light', t('thLight', 'Light')]]) },
        { key: 'windowSize', type: 'select', label: t('optSize', 'Window size'), options: sel([['small', t('szSmall', 'Small')], ['medium', t('szMedium', 'Medium')], ['big', t('szBig', 'Big')]]) },
        { key: 'textSize', type: 'select', label: t('optText', 'Text size'), options: sel([['default', t('txDefault', 'Default')], ['large', t('txLarge', 'Large')], ['xlarge', t('txXLarge', 'Very large')]]) },
        { key: 'panel', type: 'select', label: t('optPanel', 'Panel position'), hint: isFirefox ? t('optPanelFx', 'Sidebar uses Firefox\'s native sidebar.') : t('optPanelChrome', 'Sidebar uses the browser\'s side panel.'), options: sel([['popup', t('pnPopup', 'Popup')], ['sidebar', t('pnSidebar', 'Sidebar')]]), after: (v) => call('hub', 'applyPanelMode', v) },
      ],
    },
    {
      id: 'behavior', title: t('secBehavior', 'Behavior'), rows: [
        { key: 'contextMenu', type: 'switch', label: t('optContext', 'Access commands from the right-click menu') },
        { key: 'sorting', type: 'select', label: t('optSorting', 'Media sorting'), options: sel([['smart', t('sortSmart', 'Smart')], ['newest', t('sortNewest', 'Newest first')], ['oldest', t('sortOldest', 'Oldest first')]]) },
        { type: 'info', label: t('optShortcuts', 'Keyboard shortcuts'), html: `<span class="kbd">${mac ? 'Ctrl+Shift+↓' : 'Alt+↓'}</span> ${escapeHtml(t('scDefault', 'download the best media'))} &nbsp; <span class="kbd">${mac ? 'Ctrl+Shift+↑' : 'Alt+↑'}</span> ${escapeHtml(t('scPanel', 'open the panel'))}` },
      ],
    },
    {
      id: 'diagnostics', title: t('secDiagnostics', 'Diagnostics'), rows: [
        { type: 'button', label: t('optLog', 'Diagnostic log'), hint: t('optLogHint', 'Step-by-step record of detection, YouTube clients and download errors. Secrets are masked; nothing leaves your computer unless you copy it.'), button: t('openBtn', 'Open'), action: () => openPage('pages/log.html') },
        { key: 'debugLog', type: 'switch', label: t('optDebugLog', 'Detailed logging'), hint: t('optDebugLogHint', 'Also records every detected stream and other routine steps. Turn on while reproducing a problem.') },
      ],
    },
    {
      id: 'controls', title: t('secControls', 'Controls'), rows: [
        { type: 'button', label: t('optRules', 'Update site rules now'), hint: REPO_CONFIGURED ? t('optRulesHint', 'Site rules and YouTube settings update automatically twice a day.') : t('optRulesOff', 'Remote updates are not configured in this build.'), button: t('update', 'Update'), disabled: !REPO_CONFIGURED, action: async () => { const r = await call('hub', 'refreshRules'); toast(r.updated ? t('rulesUpdated', 'Site rules updated') : `${t('rulesNotUpdated', 'Not updated')}: ${r.reason}`); } },
        { type: 'button', label: t('optReload', 'Reload add-on'), button: t('reload', 'Reload'), action: () => api.runtime.reload() },
        { type: 'button', label: t('optReset', 'Reset settings'), hint: t('optResetHint', 'Restores every setting, including Smart Naming rules, to its default.'), button: t('reset', 'Reset'), danger: true, action: async () => { if (await confirmDialog(t('confirmReset', 'Reset all settings to their defaults?'), { danger: true, ok: t('reset', 'Reset') })) { await resetSettings(); render(); toast(t('settingsReset', 'Settings reset')); } } },
      ],
    },
    {
      id: 'about', title: t('secAbout', 'About'), rows: [
        { type: 'info', label: `OpenGrab ${api.runtime.getManifest().version}`, html: `${escapeHtml(t('aboutText', 'Free and open-source (GPL-3.0). No tracking, no accounts, no premium tier.'))} <a href="${REPO_URL}" target="_blank" rel="noopener">GitHub</a>` },
      ],
    },
  ];
}

function langListControl(row, value, save) {
  const wrap = document.createElement('div');
  wrap.className = 'langlist';
  const ol = document.createElement('ol');
  const draw = () => {
    ol.innerHTML = '';
    value.forEach((code, i) => {
      const li = document.createElement('li');
      li.innerHTML = `<span></span>
        <button class="icon-btn" title="${escapeHtml(t('moveUp', 'Move up'))}" ${i === 0 ? 'disabled' : ''}>${icon('up')}</button>
        <button class="icon-btn" title="${escapeHtml(t('moveDown', 'Move down'))}" ${i === value.length - 1 ? 'disabled' : ''}>${icon('downArrow')}</button>
        <button class="icon-btn" title="${escapeHtml(t('remove', 'Remove'))}">${icon('close')}</button>`;
      li.querySelector('span').textContent = `${languageName(code)} (${code})`;
      const [up, down, rm] = li.querySelectorAll('button');
      up.onclick = () => { [value[i - 1], value[i]] = [value[i], value[i - 1]]; draw(); save(value); };
      down.onclick = () => { [value[i + 1], value[i]] = [value[i], value[i + 1]]; draw(); save(value); };
      rm.onclick = () => { value.splice(i, 1); draw(); save(value); };
      ol.appendChild(li);
    });
  };
  draw();
  const add = document.createElement('div');
  add.className = 'add';
  const s = document.createElement('select');
  s.setAttribute('aria-label', t('addLanguage', 'Add language'));
  // Named languages first (alphabetical), then any codes the browser has no name for.
  const opts = LANGUAGE_CODES.map((c) => [c, languageName(c)]).sort((a, b) => (a[1] === a[0]) - (b[1] === b[0]) || a[1].localeCompare(b[1]));
  s.innerHTML = `<option value="" selected disabled>${escapeHtml(t('chooseLanguage', 'Choose a language…'))}</option>` + opts.map(([c, n]) => `<option value="${c}">${escapeHtml(n)} (${c})</option>`).join('');
  const b = document.createElement('button');
  b.className = 'btn';
  b.innerHTML = `${icon('plus')}<span>${escapeHtml(t('add', 'Add'))}</span>`;
  b.onclick = () => { if (s.value && !value.includes(s.value)) { value.push(s.value); draw(); save(value); } s.selectedIndex = 0; };
  add.append(s, b);
  wrap.append(ol, add);
  return wrap;
}

async function render() {
  const s = await getSettings();
  const box = document.getElementById('sections');
  const toc = document.getElementById('toc');
  box.innerHTML = '';
  toc.innerHTML = '';
  for (const sec of sections()) {
    const a = document.createElement('a');
    a.href = `#${sec.id}`;
    a.textContent = sec.title;
    toc.appendChild(a);
    const h = document.createElement('h2');
    h.id = sec.id;
    h.textContent = sec.title;
    const card = document.createElement('div');
    card.className = 'card';
    for (const row of sec.rows) {
      const r = document.createElement('div');
      r.className = 'row';
      const label = document.createElement('div');
      label.className = 'label';
      label.innerHTML = `<label></label>${row.hint ? '<small></small>' : ''}${row.html ? `<small>${row.html}</small>` : ''}`;
      label.querySelector('label').textContent = row.label;
      if (row.hint) label.querySelector('small').textContent = row.hint;
      r.appendChild(label);
      const save = async (v) => { await setSettings({ [row.key]: v }); row.after?.(v); };
      const id = `opt-${row.key || Math.random().toString(36).slice(2)}`;
      label.querySelector('label').htmlFor = id;
      if (row.type === 'switch') {
        const w = document.createElement('label');
        w.className = 'switch';
        w.innerHTML = `<input type="checkbox" id="${id}" ${s[row.key] ? 'checked' : ''}><span></span>`;
        w.querySelector('input').onchange = (e) => save(e.target.checked);
        r.appendChild(w);
      } else if (row.type === 'select') {
        const el = document.createElement('select');
        el.id = id;
        el.innerHTML = row.options.map((o) => `<option value="${o.value}" ${String(s[row.key]) === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('');
        el.onchange = (e) => save(e.target.value);
        r.appendChild(el);
      } else if (row.type === 'number') {
        const el = document.createElement('input');
        el.type = 'number'; el.id = id; el.min = row.min; el.max = row.max; el.value = s[row.key]; el.style.width = '90px';
        el.onchange = (e) => { const v = Math.max(row.min, Math.min(row.max, parseInt(e.target.value, 10) || row.min)); e.target.value = v; save(v); };
        r.appendChild(el);
      } else if (row.type === 'text') {
        const el = document.createElement('input');
        el.type = 'text'; el.id = id; el.value = s[row.key] || ''; el.placeholder = row.placeholder || ''; el.style.width = '220px';
        el.onchange = (e) => save(e.target.value.trim());
        r.appendChild(el);
      } else if (row.type === 'langlist') {
        r.appendChild(langListControl(row, [...(s[row.key] || [])], save));
      } else if (row.type === 'button') {
        const b = document.createElement('button');
        b.className = `btn${row.danger ? ' danger' : ''}`;
        b.id = id;
        b.textContent = row.button;
        b.disabled = !!row.disabled;
        b.onclick = row.action;
        r.appendChild(b);
      }
      card.appendChild(r);
    }
    box.append(h, card);
  }
}

await initAppearance();
localize();
await render();
if (location.hash) document.getElementById(location.hash.slice(1))?.scrollIntoView();
