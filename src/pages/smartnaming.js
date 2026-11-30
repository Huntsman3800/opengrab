// Smart Naming editor: TOML with syntax highlighting, live validation and auto-save.

import { getSettings, setSettings } from '../lib/settings.js';
import { parseSmartNaming, buildName, DEFAULT_SMART_NAMING, joinPath } from '../lib/naming.js';
import { escapeHtml, debounce } from '../lib/util.js';
import { t, localize } from '../ui/i18n.js';
import { icon } from '../ui/icons.js';
import { initAppearance, confirmDialog } from '../ui/common.js';

const src = document.getElementById('src');
const hl = document.getElementById('hl');
const status = document.getElementById('status');

function highlightLine(line) {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#')) return `<span class="hl-comment">${escapeHtml(line)}</span>`;
  if (/^\s*\[\[?[^\]]*\]\]?\s*(#.*)?$/.test(line)) {
    const m = /^(\s*)(\[\[?[^\]]*\]\]?)(\s*)(#.*)?$/.exec(line);
    return `${m[1]}<span class="hl-table">${escapeHtml(m[2])}</span>${m[3]}${m[4] ? `<span class="hl-comment">${escapeHtml(m[4])}</span>` : ''}`;
  }
  // key = value  (tokenize the value part)
  const km = /^(\s*)([\w.-]+|"[^"]*")(\s*=\s*)(.*)$/.exec(line);
  if (!km) return escapeHtml(line);
  let out = `${km[1]}<span class="hl-key">${escapeHtml(km[2])}</span>${escapeHtml(km[3])}`;
  const v = km[4];
  let i = 0;
  while (i < v.length) {
    const ch = v[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < v.length && v[j] !== ch) { if (v[j] === '\\' && ch === '"') j++; j++; }
      const str = escapeHtml(v.slice(i, j + 1)).replace(/%(title|hostname|selector|quality|date)/g, '<span class="hl-var">%$1</span>');
      out += `<span class="hl-string">${str}</span>`;
      i = j + 1;
    } else if (ch === '#') {
      out += `<span class="hl-comment">${escapeHtml(v.slice(i))}</span>`;
      break;
    } else {
      const m = /^(true|false|[+-]?\d[\d_]*(\.\d+)?)/.exec(v.slice(i));
      if (m && (i === 0 || /[\s,[=]/.test(v[i - 1]))) {
        out += `<span class="${/true|false/.test(m[0]) ? 'hl-bool' : 'hl-number'}">${m[0]}</span>`;
        i += m[0].length;
      } else {
        out += escapeHtml(ch);
        i++;
      }
    }
  }
  return out;
}

function highlight() {
  hl.innerHTML = src.value.split('\n').map(highlightLine).join('\n') + '\n';
  hl.scrollTop = src.scrollTop;
}

function preview(config) {
  const box = document.getElementById('preview');
  const url = document.getElementById('testurl').value.trim() || 'https://www.example.com/watch';
  const title = document.getElementById('testtitle').value.trim() || t('snSampleTitle', 'My video title');
  getSettings().then((s) => {
    const r = buildName({ title, pageUrl: url, selectorText: '(selector text)', quality: '1080p' }, config, s.subdir);
    box.textContent = `→ ${joinPath(r.directory, r.name, 'mp4')}`;
  });
}

const save = debounce(async () => {
  const r = parseSmartNaming(src.value);
  if (r.ok) {
    await setSettings({ smartNaming: src.value });
    status.className = 'sn-status ok';
    status.innerHTML = `${icon('check')}<span>${escapeHtml(t('snValid', 'Valid & saved'))}</span>`;
    preview(r.config);
  } else {
    status.className = 'sn-status bad';
    status.innerHTML = `${icon('warn')}<span></span>`;
    status.querySelector('span').textContent = `${t('snInvalid', 'Not saved')}: ${r.error}`;
  }
}, 350);

await initAppearance();
localize();
const s = await getSettings();
src.value = s.smartNaming || DEFAULT_SMART_NAMING;
highlight();
save();
src.addEventListener('input', () => { highlight(); save(); });
src.addEventListener('scroll', () => { hl.scrollTop = src.scrollTop; });
src.addEventListener('keydown', (e) => {
  if (e.key === 'Tab') {
    e.preventDefault();
    document.execCommand('insertText', false, '  ');
  }
});
for (const id of ['testurl', 'testtitle']) document.getElementById(id).addEventListener('input', () => { const r = parseSmartNaming(src.value); if (r.ok) preview(r.config); });
document.getElementById('docs').onclick = () => document.getElementById('doc').classList.toggle('hidden');
document.getElementById('reset').onclick = async () => {
  if (!(await confirmDialog(t('snConfirmReset', 'Replace your rules with the default configuration?'), { danger: true, ok: t('reset', 'Reset') }))) return;
  src.value = DEFAULT_SMART_NAMING;
  highlight();
  save();
};
