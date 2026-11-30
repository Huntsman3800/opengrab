// UI localization. English text lives in the markup/code as the fallback; the build-time script
// scripts/extract-i18n.mjs collects it into _locales/en/messages.json for translators.

import { api } from '../lib/api.js';

export function t(key, fallback = '', subs) {
  let msg = '';
  try { msg = api.i18n.getMessage(key, subs); } catch { /* ignore */ }
  if (msg) return msg;
  let s = fallback;
  if (subs != null) [].concat(subs).forEach((v, i) => { s = s.replaceAll(`$${i + 1}`, String(v)); });
  return s;
}

/** Translates [data-i18n] text and [data-i18n-title|placeholder|aria-label] attributes. */
export function localize(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const m = api.i18n.getMessage(el.dataset.i18n);
    if (m) el.textContent = m;
  }
  for (const attr of ['title', 'placeholder', 'aria-label']) {
    for (const el of root.querySelectorAll(`[data-i18n-${attr}]`)) {
      const m = api.i18n.getMessage(el.getAttribute(`data-i18n-${attr}`));
      if (m) el.setAttribute(attr, m);
    }
  }
  try { document.documentElement.lang = api.i18n.getUILanguage(); } catch { /* ignore */ }
}
