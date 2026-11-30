// Per-tab store of detected media. Persisted to storage.session so it survives service-worker
// restarts (Chrome stops idle workers after ~30 s) but never touches the disk.

import { api } from '../lib/api.js';
import { hash, debounce } from '../lib/util.js';
import { MAX_ITEMS_PER_TAB } from '../lib/config.js';

const tabs = new Map(); // tabId -> { items: Map, seq, page: {} }
const loading = new Map();
const listeners = [];
const dirty = new Set();

const flush = debounce(async () => {
  const batch = {};
  const removals = [];
  for (const tabId of dirty) {
    const t = tabs.get(tabId);
    if (t) batch[`media:${tabId}`] = { items: [...t.items.values()], seq: t.seq, page: t.page };
    else removals.push(`media:${tabId}`);
  }
  dirty.clear();
  try {
    if (Object.keys(batch).length) await api.storage.session.set(batch);
    if (removals.length) await api.storage.session.remove(removals);
  } catch (e) {
    console.warn('store flush failed', e);
  }
}, 120);

function changed(tabId) {
  dirty.add(tabId);
  flush();
  for (const cb of listeners) {
    try { cb(tabId); } catch (e) { console.error(e); }
  }
}

export function onStoreChanged(cb) { listeners.push(cb); }

async function load(tabId) {
  if (tabs.has(tabId)) return tabs.get(tabId);
  if (loading.has(tabId)) return loading.get(tabId);
  const p = (async () => {
    let t = { items: new Map(), seq: 0, page: {} };
    try {
      const key = `media:${tabId}`;
      const data = (await api.storage.session.get(key))[key];
      if (data) t = { items: new Map(data.items.map((i) => [i.id, i])), seq: data.seq || 0, page: data.page || {} };
    } catch { /* ignore */ }
    if (!tabs.has(tabId)) tabs.set(tabId, t);
    loading.delete(tabId);
    return tabs.get(tabId);
  })();
  loading.set(tabId, p);
  return p;
}

export function itemId(tabId, key) {
  return `m${tabId}_${hash(key)}`;
}

/**
 * Adds or merges an item. `item.key` identifies duplicates.
 * Returns { item, isNew }.
 */
export async function addItem(tabId, item) {
  const t = await load(tabId);
  const id = itemId(tabId, item.key);
  const existing = t.items.get(id);
  if (existing) {
    if (existing.dismissed) return { item: existing, isNew: false };
    // Re-detection (e.g. another range request for the same file): only fill in what's missing,
    // so analysis results (probed resolution, variants…) aren't overwritten. Headers are
    // refreshed because cookies/tokens may have changed.
    let touched = false;
    for (const [k, v] of Object.entries(item)) {
      if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
      if (k === 'discovered' || k === 'order') continue;
      const cur = existing[k];
      const missing = cur == null || cur === '' || (Array.isArray(cur) && !cur.length);
      if (missing || k === 'headers' || (k === 'size' && v > (cur || 0))) {
        if (JSON.stringify(cur) !== JSON.stringify(v)) { existing[k] = v; touched = true; }
      }
    }
    if (touched) changed(tabId);
    return { item: existing, isNew: false };
  }
  const full = { ...item, id, tabId, discovered: Date.now(), order: ++t.seq };
  t.items.set(id, full);
  // Cap per-tab items (drop the oldest non-dismissed ones).
  if (t.items.size > MAX_ITEMS_PER_TAB) {
    const oldest = [...t.items.values()].sort((a, b) => a.order - b.order)[0];
    t.items.delete(oldest.id);
  }
  changed(tabId);
  return { item: full, isNew: true };
}

export async function updateItem(tabId, id, patch) {
  const t = await load(tabId);
  const it = t.items.get(id);
  if (!it) return null;
  Object.assign(it, patch);
  changed(tabId);
  return it;
}

export async function removeItem(tabId, id) {
  const t = await load(tabId);
  if (t.items.delete(id)) changed(tabId);
}

export async function dismissItem(tabId, id) {
  const t = await load(tabId);
  const it = t.items.get(id);
  if (it) { it.dismissed = true; changed(tabId); }
}

export async function getItems(tabId, { includeDismissed = false } = {}) {
  const t = await load(tabId);
  const all = [...t.items.values()];
  return includeDismissed ? all : all.filter((i) => !i.dismissed);
}

export async function getItem(tabId, id) {
  const t = await load(tabId);
  return t.items.get(id) || null;
}

export async function clearTab(tabId) {
  const t = await load(tabId);
  t.items.clear();
  t.seq = 0;
  t.page = {};
  changed(tabId);
}

export async function forgetTab(tabId) {
  tabs.delete(tabId);
  dirty.add(tabId);
  flush();
}

export async function setPageInfo(tabId, info) {
  const t = await load(tabId);
  t.page = { ...t.page, ...info };
  changed(tabId);
  return t.page;
}

export async function getPageInfo(tabId) {
  const t = await load(tabId);
  return t.page;
}
