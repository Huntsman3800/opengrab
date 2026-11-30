// Shared helpers for extension pages.

import { api, isFirefox } from '../lib/api.js';
import { getSettings, onSettingsChanged } from '../lib/settings.js';
import { t } from './i18n.js';

export function applyAppearance(s) {
  const root = document.documentElement;
  if (s.theme === 'system') root.removeAttribute('data-theme');
  else root.setAttribute('data-theme', s.theme);
  root.setAttribute('data-text', s.textSize || 'default');
  root.setAttribute('data-size', s.windowSize || 'medium');
}

export async function initAppearance() {
  const s = await getSettings();
  applyAppearance(s);
  onSettingsChanged(applyAppearance);
  return s;
}

let toastTimer = null;
export function toast(msg, ms = 2600) {
  let el = document.querySelector('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.appendChild(el);
  }
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), ms);
}

/** Promise-based confirm dialog. */
export function confirmDialog(message, { ok = t('ok', 'OK'), cancel = t('cancel', 'Cancel'), danger = false } = {}) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    const p = document.createElement('p');
    p.style.margin = '0';
    p.style.whiteSpace = 'pre-line';
    p.textContent = message;
    const actions = document.createElement('div');
    actions.className = 'actions';
    const bc = document.createElement('button');
    bc.className = 'btn';
    bc.textContent = cancel;
    const bo = document.createElement('button');
    bo.className = `btn ${danger ? 'danger' : 'primary'}`;
    bo.textContent = ok;
    actions.append(bc, bo);
    d.append(p, actions);
    document.body.appendChild(d);
    const done = (v) => { d.close(); d.remove(); resolve(v); };
    bc.onclick = () => done(false);
    bo.onclick = () => done(true);
    d.addEventListener('cancel', () => done(false));
    d.showModal();
    bo.focus();
  });
}

export function openPage(path) {
  return api.tabs.create({ url: api.runtime.getURL(path) });
}

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}

export function downloadsSettingsUrl() {
  if (isFirefox) return null;
  return /Edg\//.test(navigator.userAgent) ? 'edge://settings/downloads' : 'chrome://settings/downloads';
}

export function extensionSettingsUrl() {
  if (isFirefox) return null;
  return /Edg\//.test(navigator.userAgent) ? `edge://extensions/?id=${api.runtime.id}` : `chrome://extensions/?id=${api.runtime.id}`;
}

export function fmtDate(ts) {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(ts));
  } catch {
    return new Date(ts).toLocaleString();
  }
}
