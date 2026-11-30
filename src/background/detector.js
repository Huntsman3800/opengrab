// Watches network traffic for media: direct files, HLS and DASH manifests, YouTube/Vimeo embeds.

import { api, isFirefox } from '../lib/api.js';
import { classify, headerMap, filterReplayHeaders } from '../lib/detect.js';
import { hostnameOf, stripQuery, extOf } from '../lib/util.js';
import { siteRuleFor } from '../lib/rules.js';
import { youtubeIdFromUrl } from './sites/youtube.js';

const pendingHeaders = new Map(); // requestId -> { headers, at }
const navStart = new Map(); // tabId -> timestamp of last main-frame navigation start
const tabUrls = new Map(); // tabId -> url (cached)
const TYPES = ['main_frame', 'sub_frame', 'xmlhttprequest', 'media', 'other', 'object'];

let onCandidate = () => {};
let onNavigate = () => {};
let onEmbed = () => {};
let getRulesSync = () => null;

export function initDetector(hooks) {
  ({ onCandidate, onNavigate, onEmbed, getRulesSync } = hooks);
  const filter = { urls: ['http://*/*', 'https://*/*'], types: TYPES };

  api.webRequest.onBeforeRequest.addListener((d) => {
    if (d.type === 'main_frame' && d.tabId >= 0) {
      navStart.set(d.tabId, d.timeStamp || Date.now());
    }
    if (d.type === 'sub_frame' && d.tabId >= 0) {
      const yt = youtubeIdFromUrl(d.url);
      if (yt && /\/embed\//.test(d.url)) safe(onEmbed(d.tabId, { site: 'youtube', id: yt, url: d.url, frameId: d.frameId }));
      const vm = /^https:\/\/player\.vimeo\.com\/video\/(\d+)/.exec(d.url);
      if (vm) safe(onEmbed(d.tabId, { site: 'vimeo', id: vm[1], url: d.url, frameId: d.frameId }));
    }
  }, filter);

  const sendOpts = ['requestHeaders'];
  if (!isFirefox) sendOpts.push('extraHeaders');
  api.webRequest.onSendHeaders.addListener((d) => {
    if (d.tabId < 0 && !isFirefox) return;
    pendingHeaders.set(d.requestId, { headers: d.requestHeaders, at: Date.now() });
    if (pendingHeaders.size > 2000) {
      const cutoff = Date.now() - 60_000;
      for (const [k, v] of pendingHeaders) if (v.at < cutoff) pendingHeaders.delete(k);
    }
  }, filter, sendOpts);

  api.webRequest.onHeadersReceived.addListener((d) => {
    try { handleResponse(d); } catch (e) { console.warn('detector', e); }
  }, filter, ['responseHeaders']);

  const cleanup = (d) => { setTimeout(() => pendingHeaders.delete(d.requestId), 5000); };
  api.webRequest.onCompleted.addListener(cleanup, filter);
  api.webRequest.onErrorOccurred.addListener(cleanup, filter);

  // Also mark navigation starts that make no network request (back/forward cache restores).
  api.webNavigation?.onBeforeNavigate.addListener((d) => {
    if (d.frameId === 0) navStart.set(d.tabId, d.timeStamp || Date.now());
  });
  api.webNavigation?.onCommitted.addListener((d) => {
    if (d.frameId !== 0) return;
    tabUrls.set(d.tabId, d.url);
    safe(onNavigate(d.tabId, d.url, navStart.get(d.tabId) || d.timeStamp || Date.now(), d.transitionType));
  });
  api.tabs.onRemoved.addListener((tabId) => { navStart.delete(tabId); tabUrls.delete(tabId); });
}

function isOwnRequest(d) {
  const base = api.runtime.getURL('');
  const init = d.initiator || d.originUrl || d.documentUrl || '';
  return init.startsWith(base.replace(/\/$/, '')) || init.startsWith('chrome-extension://') && init.includes(api.runtime.id);
}

function handleResponse(d) {
  if (d.tabId < 0) return;
  if (isOwnRequest(d)) return;
  const h = headerMap(d.responseHeaders);
  const pageHost = hostnameOf(d.documentUrl || d.initiator || tabUrls.get(d.tabId) || '');
  const mediaHost = hostnameOf(d.url);
  const rules = getRulesSync();
  const tabHost = hostnameOf(tabUrls.get(d.tabId) || '');
  const rule = rules ? siteRuleFor(rules, pageHost, mediaHost, tabHost) : {};
  if (rule.disabled) return;
  const c = classify({ url: d.url, type: d.type, statusCode: d.statusCode, headers: h, allowSmall: !!rule.allowSmall });
  if (!c) return;
  const sent = pendingHeaders.get(d.requestId);
  const headers = filterReplayHeaders(sent?.headers);

  let url = d.url;
  if (rule.stripQuery) url = stripQuery(url, rule.stripQuery);
  // Normalized key for de-duplication: same file requested with different byte ranges or
  // cache-busting tokens counts once.
  let key = url;
  if (c.kind === 'file' && rule.dedupe) key = stripQuery(url, true);
  if (c.kind === 'dash' && rule.dashAsHls) {
    // Site rule: fetch DASH as HLS.
    if (typeof rule.dashAsHls === 'object') {
      try { url = url.replace(new RegExp(rule.dashAsHls.from), rule.dashAsHls.to); } catch { /* ignore */ }
    } else {
      url = url.replace(/\.mpd(\?|$)/, '.m3u8$1');
    }
    c.kind = 'hls';
    key = url;
  }

  safe(onCandidate(d.tabId, {
    key: `${c.kind}:${key}`,
    kind: c.kind,
    tag: c.kind === 'file' ? 'http' : c.kind === 'hls' ? 'hls' : 'mpd',
    url,
    mime: c.mime,
    ext: c.ext || extOf(url),
    size: c.size,
    media: c.media,
    filename: c.filename || null,
    headers,
    originHost: mediaHost,
    frameId: d.frameId,
    frameUrl: d.frameId ? d.documentUrl || null : null,
    requestType: d.type,
    audioOnly: c.media === 'audio' || !!rule.audioOnly,
    source: 'network',
    rule,
  }));
}

/** Hooks are async; never let one of their errors become an unhandled rejection. */
function safe(p) {
  Promise.resolve(p).catch((e) => console.warn('detector hook failed', e));
}

