// User settings (persisted in storage.local).

import { api } from './api.js';
import { DEFAULT_SMART_NAMING } from './naming.js';

function browserLang() {
  try { return (api.i18n?.getUILanguage?.() || globalThis.navigator?.language || 'en').replace('_', '-'); } catch { return 'en'; }
}

export function defaultSettings() {
  const lang = browserLang();
  return {
    // Downloads
    mkv: false,
    notifyComplete: true,
    maxConcurrent: 6,
    preferredQuality: '1080', // 'highest' | '1080' | '720' | '480'
    subdir: '',
    // YouTube
    throttleYouTube: true,
    // Languages
    preferOriginalAudio: true,
    audioLangs: [lang],
    includeSubtitles: true,
    subtitleLangs: [lang],
    // Private browsing
    notifyPrivate: false,
    // History
    showCompleted: true,
    historyEnabled: false,
    historyDays: 30, // 0 = keep forever
    // Appearance
    preview: 'video', // 'off' | 'video' | 'image'
    theme: 'system', // 'system' | 'dark' | 'light'
    windowSize: 'medium', // 'small' | 'medium' | 'big'
    textSize: 'default', // 'default' | 'large' | 'xlarge'
    panel: 'popup', // 'popup' | 'sidebar'
    // Behavior
    contextMenu: true,
    sorting: 'smart', // 'smart' | 'newest' | 'oldest'
    // Diagnostics
    debugLog: false, // detailed diagnostic log
    // Smart naming (TOML)
    smartNaming: DEFAULT_SMART_NAMING,
    // Per-site "Always" defaults: { [hostname]: { action: 'saveAs'|'copy'|null, audioOnly: bool, mkv: bool } }
    siteDefaults: {},
  };
}

let cache = null;

export async function getSettings() {
  if (cache) return cache;
  const { settings } = await api.storage.local.get('settings');
  cache = { ...defaultSettings(), ...(settings || {}) };
  return cache;
}

export async function setSettings(patch) {
  const cur = await getSettings();
  const next = { ...cur, ...patch };
  cache = next;
  await api.storage.local.set({ settings: next });
  return next;
}

export async function resetSettings() {
  cache = defaultSettings();
  await api.storage.local.set({ settings: cache });
  return cache;
}

export function onSettingsChanged(cb) {
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      cache = { ...defaultSettings(), ...(changes.settings.newValue || {}) };
      cb(cache, changes.settings.oldValue || {});
    }
  });
}

export function siteDefaultsFor(settings, hostname) {
  const h = String(hostname || '').replace(/^www\./, '');
  return settings.siteDefaults?.[h] || {};
}

export async function setSiteDefault(hostname, patch) {
  const s = await getSettings();
  const h = String(hostname || '').replace(/^www\./, '');
  const cur = { ...(s.siteDefaults?.[h] || {}), ...patch };
  for (const k of Object.keys(cur)) if (cur[k] == null || cur[k] === false) delete cur[k];
  const siteDefaults = { ...(s.siteDefaults || {}) };
  if (Object.keys(cur).length) siteDefaults[h] = cur; else delete siteDefaults[h];
  return setSettings({ siteDefaults });
}
