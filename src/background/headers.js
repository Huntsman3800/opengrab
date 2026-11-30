// Header replay for requests made by the extension itself (engine downloads, manifest fetches,
// YouTube API calls). Chrome/Edge use declarativeNetRequest session rules; Firefox uses a
// blocking webRequest listener. Rules only match requests that don't belong to a tab.

import { api, isFirefox } from '../lib/api.js';

const RULE_BASE = 1000;
const RULE_SPAN = 4000;
const scopes = new Map(); // scopeId -> Set(host)
const hosts = new Map(); // host -> { ruleId, headers, refs:Set(scopeId) }
let loading = null;
let nextRuleId = RULE_BASE;

// Every state change runs through this queue, so no two updates interleave across awaits and
// rule ids / DNR updates can't race (for example right after a service-worker restart).
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

function load() {
  loading ||= (async () => {
    try {
      const { headerState } = await api.storage.session.get('headerState');
      if (headerState) {
        for (const [h, v] of headerState.hosts) hosts.set(h, { ...v, refs: new Set(v.refs) });
        for (const [s, hs] of headerState.scopes) scopes.set(s, new Set(hs));
        nextRuleId = headerState.nextRuleId || RULE_BASE;
      }
    } catch { /* first run */ }
  })();
  return loading;
}

async function save() {
  try {
    await api.storage.session.set({
      headerState: {
        hosts: [...hosts].map(([h, v]) => [h, { ruleId: v.ruleId, headers: v.headers, refs: [...v.refs] }]),
        scopes: [...scopes].map(([s, hs]) => [s, [...hs]]),
        nextRuleId,
      },
    });
  } catch { /* ignore */ }
}

/** Next free rule id (never one that is still in use). */
function allocRuleId() {
  const used = new Set([...hosts.values()].map((e) => e.ruleId));
  for (let i = 0; i < RULE_SPAN; i++) {
    const id = nextRuleId;
    nextRuleId = nextRuleId + 1 >= RULE_BASE + RULE_SPAN ? RULE_BASE : nextRuleId + 1;
    if (!used.has(id)) return id;
  }
  throw new Error('Too many simultaneous header rules');
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

async function applyRule(host, entry) {
  if (isFirefox) return; // handled by the webRequest listener below
  const rule = {
    id: entry.ruleId,
    priority: 2,
    condition: {
      regexFilter: `^https?://${escapeRe(host)}(:\\d+)?/`,
      tabIds: [api.tabs.TAB_ID_NONE ?? -1],
      resourceTypes: ['xmlhttprequest', 'media', 'other', 'sub_frame', 'main_frame', 'object', 'ping', 'websocket', 'image', 'font', 'script', 'stylesheet'],
    },
    action: {
      type: 'modifyHeaders',
      requestHeaders: entry.headers.map(([name, value]) => ({ header: name, operation: value === null ? 'remove' : 'set', ...(value === null ? {} : { value }) })),
    },
  };
  await api.declarativeNetRequest.updateSessionRules({ removeRuleIds: [entry.ruleId], addRules: [rule] });
}

async function removeRule(entry) {
  if (isFirefox) return;
  try { await api.declarativeNetRequest.updateSessionRules({ removeRuleIds: [entry.ruleId] }); } catch { /* ignore */ }
}

function mergeHeaders(a, b) {
  const map = new Map();
  for (const [n, v] of [...a, ...b]) map.set(n.toLowerCase(), [n, v]);
  return [...map.values()];
}

function cleanHeaders(headers) {
  return (headers || [])
    .filter((h) => Array.isArray(h) && typeof h[0] === 'string' && /^[\w-]+$/.test(h[0]) && (h[1] === null || typeof h[1] === 'string'))
    .slice(0, 40);
}

/**
 * Registers headers for `host` on behalf of `scopeId`. When two scopes use the same host, the
 * rule carries the union of their headers (later values win for the same header name).
 */
export function acquireHeaders(scopeId, host, headers) {
  const clean = cleanHeaders(headers);
  if (!clean.length) return Promise.resolve(false);
  return serial(async () => {
    await load();
    const h = String(host).toLowerCase();
    let entry = hosts.get(h);
    if (!entry) {
      entry = { ruleId: allocRuleId(), headers: clean, refs: new Set() };
      hosts.set(h, entry);
    } else {
      entry.headers = mergeHeaders(entry.headers, clean);
    }
    entry.refs.add(scopeId);
    if (!scopes.has(scopeId)) scopes.set(scopeId, new Set());
    scopes.get(scopeId).add(h);
    await applyRule(h, entry);
    await save();
    return true;
  });
}

export function releaseHeaders(scopeId) {
  return serial(async () => {
    await load();
    const hs = scopes.get(scopeId);
    if (!hs) return false;
    scopes.delete(scopeId);
    for (const host of hs) {
      const entry = hosts.get(host);
      if (!entry) continue;
      entry.refs.delete(scopeId);
      if (!entry.refs.size) {
        hosts.delete(host);
        await removeRule(entry);
      }
    }
    await save();
    return true;
  });
}

/** Runs `fn` with headers applied for the given hosts. */
export async function withHeaders(scopeId, perHost, fn) {
  try {
    for (const [host, headers] of Object.entries(perHost)) await acquireHeaders(scopeId, host, headers);
    return await fn();
  } finally {
    await releaseHeaders(scopeId);
  }
}

/** Removes stale rules left over from a previous session/crash. */
export function resetHeaderRules() {
  return serial(async () => {
    hosts.clear();
    scopes.clear();
    loading = Promise.resolve();
    nextRuleId = RULE_BASE;
    if (!isFirefox) {
      try {
        const rules = await api.declarativeNetRequest.getSessionRules();
        const ids = rules.filter((r) => r.id >= RULE_BASE && r.id < RULE_BASE + RULE_SPAN).map((r) => r.id);
        if (ids.length) await api.declarativeNetRequest.updateSessionRules({ removeRuleIds: ids });
      } catch { /* ignore */ }
    }
    await save();
  });
}

// ---- Firefox: blocking webRequest for our own requests ----------------------------------------
if (isFirefox) {
  const base = api.runtime.getURL('');
  api.webRequest.onBeforeSendHeaders.addListener((details) => {
    if (details.tabId !== -1) return {};
    const origin = details.originUrl || details.documentUrl || '';
    if (origin && !origin.startsWith(base)) return {};
    let host;
    try { host = new URL(details.url).hostname.toLowerCase(); } catch { return {}; }
    const entry = hosts.get(host);
    if (!entry) return {};
    const reqHeaders = details.requestHeaders.slice();
    for (const [name, value] of entry.headers) {
      const k = name.toLowerCase();
      const idx = reqHeaders.findIndex((h) => h.name.toLowerCase() === k);
      if (value === null) { if (idx >= 0) reqHeaders.splice(idx, 1); continue; }
      if (idx >= 0) reqHeaders[idx] = { name, value };
      else reqHeaders.push({ name, value });
    }
    return { requestHeaders: reqHeaders };
  }, { urls: ['<all_urls>'] }, ['blocking', 'requestHeaders']);
}
