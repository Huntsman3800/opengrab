// Help page: "No video?" helper, "Video not playing?" tips, shortcuts.

import { api, isFirefox, isMac } from '../lib/api.js';
import { call } from '../lib/rpc.js';
import { ISSUES_URL } from '../lib/config.js';
import { hostnameOf, isHttpUrl } from '../lib/util.js';
import { t, localize } from '../ui/i18n.js';
import { initAppearance, confirmDialog, toast } from '../ui/common.js';

await initAppearance();
localize();

const tabId = parseInt(new URLSearchParams(location.search).get('tabId'), 10);
let tab = null;
try { if (Number.isFinite(tabId)) tab = await api.tabs.get(tabId); } catch { /* closed */ }

const info = document.getElementById('tabinfo');
const usable = tab && isHttpUrl(tab.url);
document.getElementById('force').disabled = !usable;
document.getElementById('report').disabled = !usable;
info.textContent = usable
  ? t('helpForTab', 'These buttons act on: $1', [tab.title || tab.url])
  : t('helpNoTab', 'Open this page from the OpenGrab panel on the page with the video to use these buttons.');

document.getElementById('force').onclick = async () => {
  const ok = await confirmDialog(t('confirmForce', 'Force detection reloads "$1" and clears its cookies and cached data.\n\nYou may be signed out of that site.', [hostnameOf(tab.url)]), { ok: t('forceDetection', 'Force detection'), danger: true });
  if (!ok) return;
  await call('hub', 'forceDetection', tab.id);
  await api.tabs.update(tab.id, { active: true });
  toast(t('forceDone', 'Page reloaded. Start the video again.'));
};

document.getElementById('report').onclick = async () => {
  const includeUrl = await confirmDialog(t('confirmReportUrl', 'Include the page address in the report?\n\n$1\n\nYou can still edit the report before submitting it on GitHub.', [tab.url]), { ok: t('includeUrl', 'Include address'), cancel: t('siteOnly', 'Site name only') });
  const body = `**Site**: ${includeUrl ? tab.url : hostnameOf(tab.url)}\n**Browser**: ${navigator.userAgent}\n**OpenGrab**: ${api.runtime.getManifest().version}\n\n**What did you expect to be detected?**\n\n`;
  api.tabs.create({ url: `${ISSUES_URL}?labels=missing-media&title=${encodeURIComponent(`Missing media on ${hostnameOf(tab.url)}`)}&body=${encodeURIComponent(body)}` });
};

if (isMac()) {
  document.getElementById('k1').textContent = 'Ctrl+Shift+↓';
  document.getElementById('k2').textContent = 'Ctrl+Shift+↑';
}
document.getElementById('k3').textContent = isFirefox
  ? t('scChangeFx', 'Change shortcuts in Firefox: Add-ons and themes → ⚙ → Manage Extension Shortcuts.')
  : t('scChange', 'Change shortcuts at chrome://extensions/shortcuts (edge://extensions/shortcuts in Edge).');

document.getElementById('openlog').onclick = () => api.tabs.create({ url: api.runtime.getURL('pages/log.html') });
