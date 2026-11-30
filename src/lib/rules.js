// Site rules: bundled defaults plus an optional remote copy that updates without a new release.
// Remote data is strictly validated — unknown keys are dropped and values type-checked — so a
// bad or tampered file can never inject anything other than these well-defined switches.

import { api } from './api.js';
import { RULES_URL, RULES_REFRESH_HOURS } from './config.js';
import { domainMatches } from './util.js';

const SITE_FLAGS = ['audioOnly', 'disabled', 'allowSmall', 'dashAsHls', 'dedupe', 'discoveryOrder', 'skipPreview'];
const SAFE_STR = /^[\x20-\x7e]{1,300}$/;

let bundled = null;
let active = null;

function validDomain(d) {
  return typeof d === 'string' && /^[a-z0-9.-]{1,253}$/i.test(d);
}

export function validateRules(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.sites)) throw new Error('Invalid rules: missing "sites"');
  const sites = [];
  for (const s of raw.sites.slice(0, 2000)) {
    if (!s || typeof s !== 'object') continue;
    const match = (Array.isArray(s.match) ? s.match : [s.match]).filter(validDomain).slice(0, 100);
    if (!match.length) continue;
    const out = { match };
    for (const f of SITE_FLAGS) if (typeof s[f] === 'boolean') out[f] = s[f];
    if (s.stripQuery === true) out.stripQuery = true;
    else if (Array.isArray(s.stripQuery)) out.stripQuery = s.stripQuery.filter((x) => typeof x === 'string' && /^[\w.-]{1,64}$/.test(x)).slice(0, 50);
    if (Array.isArray(s.keepQuery)) out.keepQuery = s.keepQuery.filter((x) => typeof x === 'string' && /^[\w.-]{1,64}$/.test(x)).slice(0, 50);
    if (s.dashAsHls && typeof s.dashAsHls === 'object' && typeof s.dashAsHls.from === 'string' && typeof s.dashAsHls.to === 'string') {
      try { new RegExp(s.dashAsHls.from); out.dashAsHls = { from: s.dashAsHls.from.slice(0, 300), to: s.dashAsHls.to.slice(0, 300) }; } catch { /* drop */ }
    }
    sites.push(out);
  }
  const clients = [];
  for (const c of raw.youtube?.clients || []) {
    if (!c || typeof c !== 'object') continue;
    if (!/^[A-Z_]{2,40}$/.test(c.name || '') || !Number.isInteger(c.id) || !SAFE_STR.test(c.version || '') || !SAFE_STR.test(c.userAgent || '')) continue;
    const context = {};
    for (const [k, v] of Object.entries(c.context || {})) {
      if (!/^[a-zA-Z]{1,40}$/.test(k)) continue;
      if (typeof v === 'number' && Number.isFinite(v)) context[k] = v;
      else if (typeof v === 'string' && SAFE_STR.test(v)) context[k] = v;
    }
    clients.push({ name: c.name, id: c.id, version: c.version, userAgent: c.userAgent, context, needsVisitorData: c.needsVisitorData === true, preferHls: c.preferHls === true, disabled: c.disabled === true });
  }
  const STRATEGIES = ['app', 'ytjs'];
  let strategies = (Array.isArray(raw.youtube?.strategies) ? raw.youtube.strategies : []).filter((x) => STRATEGIES.includes(x));
  if (!strategies.length) strategies = ['app', 'ytjs'];
  strategies = [...new Set(strategies)];
  let ytjsClients = (Array.isArray(raw.youtube?.ytjsClients) ? raw.youtube.ytjsClients : []).filter((x) => typeof x === 'string' && /^[A-Z_]{2,40}$/.test(x)).slice(0, 12);
  if (!ytjsClients.length) ytjsClients = ['TV_SIMPLY', 'IOS', 'ANDROID_VR', 'TV', 'WEB_EMBEDDED'];
  const chunk = Number(raw.youtube?.chunkSize);
  return {
    version: Number(raw.version) || 1,
    updated: typeof raw.updated === 'string' ? raw.updated.slice(0, 40) : '',
    sites,
    youtube: {
      clients: clients.filter((c) => !c.disabled),
      strategies,
      ytjsClients,
      chunkSize: Number.isFinite(chunk) && chunk >= 1 << 20 && chunk <= 64 << 20 ? chunk : 10 << 20,
    },
  };
}

async function loadBundled() {
  if (bundled) return bundled;
  const res = await fetch(api.runtime.getURL('rules/rules.json'));
  bundled = validateRules(await res.json());
  return bundled;
}

export async function getRules() {
  if (active) return active;
  const base = await loadBundled();
  let rules = base;
  try {
    const { remoteRules } = await api.storage.local.get('remoteRules');
    if (remoteRules?.data) {
      const remote = validateRules(remoteRules.data);
      // Remote app clients replace bundled ones only when there is at least one; the strategy
      // order and YouTube.js client list always come from the remote copy.
      rules = { ...remote, youtube: { ...remote.youtube, clients: remote.youtube.clients.length ? remote.youtube.clients : base.youtube.clients } };
    }
  } catch { /* fall back to bundled */ }
  active = rules;
  return active;
}

/** Forgets cached rules so the next getRules() re-reads storage. */
export function invalidateRules() {
  active = null;
}

/** Fetches the remote rules if stale. Never throws. */
export async function refreshRules(force = false) {
  if (!RULES_URL) return { updated: false, reason: 'not-configured' };
  const result = { updated: false };
  try {
    const { remoteRules } = await api.storage.local.get('remoteRules');
    if (!force && remoteRules?.fetched && Date.now() - remoteRules.fetched < RULES_REFRESH_HOURS * 3600e3) {
      return { updated: false, reason: 'fresh' };
    }
    const res = await fetch(RULES_URL, { cache: 'no-cache', credentials: 'omit', signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    validateRules(data); // throws if unusable
    await api.storage.local.set({ remoteRules: { fetched: Date.now(), data } });
    result.updated = true;
  } catch (e) {
    result.reason = String(e.message || e);
  }
  active = null;
  return result;
}

/** Merges every site rule whose domains match the page or media hostname. */
export function siteRuleFor(rules, ...hostnames) {
  const out = {};
  for (const s of rules?.sites || []) {
    if (s.match.some((d) => hostnames.some((h) => h && domainMatches(h, d)))) Object.assign(out, s);
  }
  delete out.match;
  return out;
}
