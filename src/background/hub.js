// Background hub: detection, media store, download orchestration, menus, icons, notifications.
// Chrome/Edge: MV3 service worker. Firefox: persistent background page (also hosts the engine).

import { api, action, menus, isFirefox } from '../lib/api.js';
import { expose, emit } from '../lib/rpc.js';
import * as store from './store.js';
import { initDetector } from './detector.js';
import { analyzeHls, analyzeDash } from './analyzer.js';
import { resolveYouTube, youtubeItemFields, pickYouTubeAudio, youtubeIdFromUrl } from './sites/youtube.js';
import { fetchVimeoConfig, parseVimeoConfig } from './sites/vimeo.js';
import { acquireHeaders, releaseHeaders, resetHeaderRules } from './headers.js';
import { ensureEngine, engineCall, engineRunning } from './engine-bridge.js';
import { getSettings, onSettingsChanged, siteDefaultsFor } from '../lib/settings.js';
import { getRules, refreshRules, siteRuleFor, invalidateRules } from '../lib/rules.js';
import { parseSmartNaming, buildName, sanitizeSegment, findRule, DEFAULT_SMART_NAMING } from '../lib/naming.js';
import { pickVariant, pickAudioTrack, pickSubtitles, variantLabel, sourceContainer, qualityOf, finalizeVariants } from '../lib/formats.js';
import * as history from './history.js';
import { uid, hostnameOf, isHttpUrl, debounce, stripQuery } from '../lib/util.js';
import { APP_NAME } from '../lib/config.js';
import { VIDEO_EXTS } from '../lib/detect.js';
import { setLogSink, becomeCollector, logger } from '../lib/log.js';

// ---------------------------------------------------------------------------------------------
// Diagnostic log collector (entries from every context end up here)

becomeCollector();
const LOG_MAX = 2000;
let diag = [];
let debugOn = false;
getSettings().then((s) => { debugOn = !!s.debugLog; }).catch(() => {});
const persistLog = debounce(() => { api.storage.session.set({ diagLog: diag }).catch(() => {}); }, 600);
function appendLog(entries) {
  for (const e of entries) {
    if (!e || typeof e !== 'object' || typeof e.msg !== 'string') continue;
    if (e.level === 'debug' && !debugOn) continue;
    diag.push(e);
  }
  if (diag.length > LOG_MAX) diag.splice(0, diag.length - LOG_MAX);
  persistLog();
}
api.storage.session.get('diagLog').then(({ diagLog }) => {
  if (Array.isArray(diagLog) && diagLog.length) diag = [...diagLog, ...diag].slice(-LOG_MAX);
}).catch(() => {}).finally(() => setLogSink(appendLog));
const L = logger('hub');
const LY = logger('youtube');

let rulesCache = null;
getRules().then((r) => { rulesCache = r; }).catch(() => {});

// Reload rules whenever an update lands in storage.
api.storage.onChanged.addListener(async (changes, area) => {
  if (area !== 'local' || !changes.remoteRules) return;
  invalidateRules();
  rulesCache = await getRules();
  rebuildMenus();
});

// ---------------------------------------------------------------------------------------------
// Tabs

const tabCache = new Map();
async function getTab(tabId) {
  try {
    const t = await api.tabs.get(tabId);
    tabCache.set(tabId, t);
    return t;
  } catch {
    return tabCache.get(tabId) || null;
  }
}

// ---------------------------------------------------------------------------------------------
// Detection → store

const analyzing = new Map(); // itemId -> promise

function fileVariant(c) {
  const v = {
    id: 'file',
    kind: c.media === 'audio' ? 'audio' : 'av',
    url: c.url,
    ext: c.ext,
    size: c.size,
    container: sourceContainer({ mimeType: c.mime, ext: c.ext }),
    width: c.width || null,
    height: c.height || null,
  };
  v.label = variantLabel(v);
  return v;
}

async function baseFields(tabId, c) {
  const tab = await getTab(tabId);
  const page = await store.getPageInfo(tabId);
  const title = c.title || page.ogTitle || page.title || tab?.title || '';
  return {
    pageUrl: c.pageUrl || tab?.url || '',
    pageTitle: page.title || tab?.title || '',
    title,
    titleSource: c.title ? 'site' : (page.title ? 'page' : 'tab'),
    thumbnail: c.thumbnail || page.poster || page.ogImage || null,
    incognito: !!tab?.incognito,
  };
}

async function onCandidate(tabId, c) {
  const existing = await store.getItems(tabId, { includeDismissed: true });
  if (c.kind === 'hls' || c.kind === 'dash') {
    const bare = stripQuery(c.url, true);
    if (existing.some((i) => i.childUrls?.some((u) => u === c.url || stripQuery(u, true) === bare))) return;
  }
  if (c.kind === 'file') {
    // Skip fMP4/TS fragments of streams we already know about (same directory as a manifest).
    const dir = c.url.replace(/[^/]*$/, '');
    if (existing.some((i) => (i.kind === 'hls' || i.kind === 'dash') && i.url.replace(/[^/?]*(\?.*)?$/, '') === dir && (c.size || 0) < 8e6)) return;
  }
  const base = await baseFields(tabId, c);
  const item = {
    ...base,
    key: c.key,
    kind: c.kind,
    tag: c.tag,
    url: c.url,
    mime: c.mime,
    ext: c.ext,
    size: c.size,
    media: c.media,
    headers: c.headers,
    originHost: c.originHost,
    frameId: c.frameId,
    frameUrl: c.frameUrl,
    audioOnly: c.audioOnly,
    source: c.source,
    site: c.site || null,
    skipPreview: !!c.rule?.skipPreview,
    discoveryOrder: !!c.rule?.discoveryOrder,
    status: c.kind === 'file' ? 'ready' : 'detecting',
    variants: c.kind === 'file' ? [fileVariant(c)] : [],
  };
  if (c.filename && !c.title) {
    item.title = c.filename.replace(/\.[a-z0-9]{1,5}$/i, '');
    item.titleSource = 'file';
  }
  const { item: it, isNew } = await store.addItem(tabId, item);
  if (isNew) {
    logger('detect').debug(`Found ${c.kind}`, { tabId, url: c.url, mime: c.mime, size: c.size, frame: c.frameId, source: c.source });
    analyze(tabId, it);
  }
}

async function analyze(tabId, item) {
  if (analyzing.has(item.id)) return analyzing.get(item.id);
  const p = (async () => {
    try {
      if (item.kind === 'hls') {
        const patch = await analyzeHls(item);
        await store.updateItem(tabId, item.id, patch);
        if (patch.childUrls?.length) {
          const set = new Set(patch.childUrls.map((u) => stripQuery(u, true)));
          for (const other of await store.getItems(tabId, { includeDismissed: true })) {
            if (other.id !== item.id && other.kind === 'hls' && (set.has(stripQuery(other.url, true)) || patch.childUrls.includes(other.url))) {
              await store.removeItem(tabId, other.id);
            }
          }
        } else if (patch.isMediaPlaylist) {
          // A media playlist detected on its own. Drop it if a master listing it appears later
          // (handled above); also skip tiny "ad" playlists.
          if (!patch.live && patch.duration != null && patch.duration < 3) await store.removeItem(tabId, item.id);
        }
      } else if (item.kind === 'dash') {
        const patch = await analyzeDash(item, item.manifestText || null);
        await store.updateItem(tabId, item.id, patch);
      } else if (item.kind === 'file') {
        const v = item.variants[0];
        if (!v.width && item.media !== 'audio') {
          try {
            await ensureEngine();
            const info = await engineCall('probe', item.url, item.headers, item.originHost);
            if (info) {
              const variants = item.variants.map((x) => (x.id === 'file' ? { ...x, width: info.width, height: info.height, kind: info.audioOnly ? 'audio' : x.kind } : x));
              variants.forEach((x) => { x.label = variantLabel(x); });
              await store.updateItem(tabId, item.id, { variants, duration: item.duration || info.duration, media: info.audioOnly ? 'audio' : item.media });
            }
          } catch (e) { /* probing is best effort */ }
        }
      }
    } catch (e) {
      logger('analyze').warn(`Could not analyse ${item.kind}: ${e.message}`, { url: item.url, status: e.status });
      await store.updateItem(tabId, item.id, { status: 'error', error: String(e.message || e) });
    } finally {
      analyzing.delete(item.id);
    }
  })();
  analyzing.set(item.id, p);
  return p;
}

async function onNavigate(tabId, url, startTs) {
  const items = await store.getItems(tabId, { includeDismissed: true });
  for (const i of items) if (i.discovered < startTs - 50) await store.removeItem(tabId, i.id);
  await store.setPageInfo(tabId, { url, title: '', ogTitle: '', ogImage: null, poster: null, drm: null });
}

// ---------------------------------------------------------------------------------------------
// YouTube / Vimeo / site reports

async function addYouTube(tabId, videoId, extra = {}) {
  if (!/^[\w-]{11}$/.test(videoId)) return;
  const base = await baseFields(tabId, {});
  const { item, isNew } = await store.addItem(tabId, {
    ...base,
    key: `yt:${videoId}`,
    kind: 'youtube',
    tag: 'fmt',
    site: 'youtube',
    url: `https://www.youtube.com/watch?v=${videoId}`,
    videoId,
    title: extra.title || (extra.embedded ? '' : base.title),
    titleSource: extra.title ? 'site' : base.titleSource,
    thumbnail: extra.thumbnail || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    duration: extra.duration || null,
    ytCtx: { visitorData: extra.visitorData || null, hl: extra.hl || null, gl: extra.gl || null },
    ytFrame: extra.frame || null,
    status: 'detecting',
    variants: [],
    skipPreview: true,
  });
  let current = item;
  if (!isNew && extra.frame && !item.ytFrame) current = await store.updateItem(tabId, item.id, { ytFrame: extra.frame }) || current;
  if (!isNew && extra.visitorData && !item.ytCtx?.visitorData) {
    // Session data arrived after the item was created from the tab URL; some clients need it.
    current = await store.updateItem(tabId, item.id, { ytCtx: { visitorData: extra.visitorData, hl: extra.hl || null, gl: extra.gl || null } }) || item;
  }
  if (isNew || current.status === 'error' || (current.expires && Date.now() > current.expires)) resolveYt(tabId, current);
}

async function resolveYt(tabId, item, force = false) {
  if (analyzing.has(item.id)) return analyzing.get(item.id);
  const p = (async () => {
    try {
      // A YouTube frame that is open right now (the one the item was found in may be gone).
      const frame = (await youtubeFrameFor(tabId)) || item.ytFrame || null;
      const ytjs = async (videoId, opts) => {
        const r = await engineCall('ytResolve', videoId, { ...opts, frame });
        if (r?.failed) { const err = new Error(r.error); err.attempts = r.attempts; throw err; }
        return r;
      };
      const info = await resolveYouTube(item.videoId, item.ytCtx || {}, { force, ytjs });
      if (info.drm && !info.formats?.length) {
        await store.updateItem(tabId, item.id, { drm: true, status: 'ready', title: info.title || item.title });
        return;
      }
      const common = {
        title: info.title || item.title,
        titleSource: info.title ? 'site' : item.titleSource,
        duration: info.duration || item.duration,
        thumbnail: info.thumbnail || item.thumbnail,
        ytUA: info.userAgent,
        ytClient: info.client,
        expires: info.expires,
        chunkSize: info.chunkSize,
        notice: info.note || null,
        perHost: { 'googlevideo.com': [...(info.userAgent ? [['User-Agent', info.userAgent]] : []), ['Origin', 'https://www.youtube.com'], ['Referer', 'https://www.youtube.com/']] },
        credentials: 'omit',
        error: null,
      };
      if (info.isLive && info.hls) {
        const pseudo = { url: info.hls, headers: [], perHost: common.perHost, credentials: 'omit' };
        const patch = await analyzeHls(pseudo);
        await store.updateItem(tabId, item.id, { ...common, ...patch, hlsUrl: info.hls, live: true, ytLive: true, status: 'ready', subtitles: [] });
        return;
      }
      if (info.hlsOnly && info.hls) {
        // The direct links were refused but YouTube's HLS stream works: download that.
        const pseudo = { url: info.hls, headers: [], perHost: common.perHost, credentials: 'omit' };
        const patch = await analyzeHls(pseudo);
        const captions = youtubeItemFields({ ...info, formats: [] }).subtitles;
        LY.info(`Resolved ${item.videoId} via ${info.client} (HLS, up to ${info.hlsTop}p)`, { variants: patch.variants?.length, audioTracks: patch.audioTracks?.length });
        await store.updateItem(tabId, item.id, {
          ...common, ...patch, hlsUrl: info.hls, live: false, ytHls: true, status: 'ready',
          duration: info.duration || patch.duration, subtitles: captions.length ? captions : patch.subtitles || [],
        });
        return;
      }
      const f = youtubeItemFields(info);
      LY.info(`Resolved ${item.videoId} via ${info.client}${info.limited ? ' (partial)' : ''}`, { formats: info.formats.length, variants: f.variants.length, audioTracks: f.audioTracks.length, subtitles: f.subtitles.length, frame });
      await store.updateItem(tabId, item.id, {
        ...common,
        variants: f.variants,
        audioTracks: f.audioTracks,
        subtitles: f.subtitles,
        ytFormats: f.formats,
        live: false,
        status: 'ready',
        size: pickVariant(f.variants, (await getSettings()).preferredQuality)?.size || null,
      });
    } catch (e) {
      LY.error(`Could not resolve ${item.videoId}: ${e.message}`, { attempts: e.attempts, frame: !!(item.ytFrame) });
      await store.updateItem(tabId, item.id, { status: 'error', error: `YouTube: ${e.message}`, title: item.title || e.partial?.title || '' });
    } finally {
      analyzing.delete(item.id);
    }
  })();
  analyzing.set(item.id, p);
  return p;
}

/** A frame of this tab showing YouTube (for signature decoding), or null. */
async function youtubeFrameFor(tabId) {
  try {
    const tab = await getTab(tabId);
    if (tab?.url && /^https:\/\/([a-z0-9-]+\.)?youtube(-nocookie)?\.com\//.test(tab.url)) return { tabId, frameId: 0 };
    const frames = await api.webNavigation?.getAllFrames({ tabId });
    const f = (frames || []).find((x) => /^https:\/\/([a-z0-9-]+\.)?youtube(-nocookie)?\.com\/embed\//.test(x.url));
    return f ? { tabId, frameId: f.frameId } : null;
  } catch {
    return null;
  }
}

async function addVimeo(tabId, cfg, pageUrl) {
  if (!cfg) return;
  if (cfg.drm) {
    await store.addItem(tabId, { ...(await baseFields(tabId, { title: cfg.title })), key: `vimeo:${cfg.id}`, kind: 'hls', tag: 'hls', site: 'vimeo', url: pageUrl, title: cfg.title, drm: true, status: 'ready', variants: [] });
    return;
  }
  const headers = [['Referer', 'https://player.vimeo.com/']];
  if (cfg.hls) {
    const base = await baseFields(tabId, { title: cfg.title, thumbnail: cfg.thumbnail });
    const { item, isNew } = await store.addItem(tabId, {
      ...base, key: `vimeo:${cfg.id}`, kind: 'hls', tag: 'hls', site: 'vimeo', url: cfg.hls, headers, originHost: hostnameOf(cfg.hls),
      duration: cfg.duration, status: 'detecting', variants: [], extraSubs: cfg.subtitles, live: cfg.live,
    });
    if (isNew) {
      await analyze(tabId, item);
      const it = await store.getItem(tabId, item.id);
      if (it && cfg.subtitles.length) await store.updateItem(tabId, item.id, { subtitles: [...(it.subtitles || []), ...cfg.subtitles] });
    }
  } else if (cfg.progressive.length) {
    await reportSiteMedia(tabId, [{ site: 'vimeo', id: cfg.id, kind: 'file', title: cfg.title, thumbnail: cfg.thumbnail, duration: cfg.duration, variants: cfg.progressive, subtitles: cfg.subtitles, headers }], pageUrl);
  }
}

/** Normalizes media reported by site extractors running in the page. */
async function reportSiteMedia(tabId, list, pageUrl, frameId = 0) {
  for (const m of list.slice(0, 30)) {
    try {
      const site = String(m.site || 'page').slice(0, 30);
      // Reports come from page context, so they may only set Referer/Origin (never cookies or auth).
      const headers = Array.isArray(m.headers)
        ? m.headers.filter((h) => Array.isArray(h) && h.length === 2 && /^(referer|origin)$/i.test(h[0]) && isHttpUrl(h[1])).slice(0, 2)
        : [];
      const base = await baseFields(tabId, { title: m.title, thumbnail: isHttpUrl(m.thumbnail) ? m.thumbnail : null, pageUrl });
      const id = String(m.id || m.url || m.variants?.[0]?.url || '').slice(0, 300);
      if (!id) continue;
      if (m.kind === 'youtube') { await addYouTube(tabId, String(m.id), { ...m, frame: { tabId, frameId } }); continue; }
      if (m.kind === 'vimeoConfig') { await addVimeo(tabId, parseVimeoConfig(m.config), pageUrl); continue; }
      if (m.kind === 'hls' || m.kind === 'dash') {
        if (!isHttpUrl(m.url) && !m.manifestText) continue;
        const { item, isNew } = await store.addItem(tabId, {
          ...base, key: `${site}:${id}`, kind: m.kind, tag: m.kind === 'hls' ? 'hls' : 'mpd', site, url: m.url || pageUrl,
          manifestText: typeof m.manifestText === 'string' ? m.manifestText.slice(0, 2_000_000) : null,
          headers, originHost: hostnameOf(m.url || ''), duration: m.duration || null, status: 'detecting', variants: [], skipPreview: true,
        });
        if (isNew) analyze(tabId, item);
        continue;
      }
      const vids = (m.variants || []).filter((v) => isHttpUrl(v.url)).slice(0, 40);
      const auds = (m.audio || []).filter((a) => isHttpUrl(a.url)).slice(0, 20);
      if (!vids.length && !auds.length && !isHttpUrl(m.url)) continue;
      const separate = m.kind === 'av' && auds.length > 0 && vids.length > 0;
      const videoList = vids.length ? vids : (isHttpUrl(m.url) ? [{ url: m.url }] : auds.map((a) => ({ ...a, audioOnly: true })));
      const variants = videoList.map((v, i) => {
        const ext = v.ext || (/webm/.test(v.mime || '') ? 'webm' : 'mp4');
        const x = {
          id: `site:${i}`,
          kind: separate ? 'video' : (v.audioOnly ? 'audio' : 'av'),
          url: v.url,
          width: +v.width || null,
          height: +v.height || null,
          fps: +v.fps || null,
          bitrate: +v.bitrate || null,
          codecs: v.codecs || '',
          ext,
          container: sourceContainer({ mimeType: v.mime || '', ext }),
          size: +v.size || null,
        };
        x.label = variantLabel(x);
        return x;
      });
      if (separate) {
        const best = [...auds].sort((a, b) => (+b.bitrate || 0) - (+a.bitrate || 0))[0];
        variants.push({ id: 'site:audio', kind: 'audio', url: best.url, bitrate: +best.bitrate || null, codecs: best.codecs || '', container: 'm4a', ext: 'm4a', label: variantLabel({ kind: 'audio', container: 'm4a', bitrate: +best.bitrate || null }) });
      }
      await store.addItem(tabId, {
        ...base,
        key: `${site}:${id}`,
        kind: separate ? 'av' : 'file',
        tag: 'http',
        site,
        url: variants[0].url,
        ext: variants[0].ext,
        headers,
        originHost: hostnameOf(variants[0].url),
        duration: +m.duration || null,
        status: 'ready',
        variants: finalizeVariants(variants),
        audio: auds.map((a) => ({ url: a.url, bitrate: +a.bitrate || null, lang: a.lang || '', codecs: a.codecs || '' })),
        subtitles: (m.subtitles || []).filter((s) => isHttpUrl(s.url)).map((s, i) => ({ id: `sites:${i}`, url: s.url, lang: s.lang || '', name: s.name || s.lang || '', kind: 'vtt', autoGenerated: !!s.autoGenerated })),
        skipPreview: true,
      });
    } catch (e) {
      console.warn('site report failed', e);
    }
  }
}

async function onEmbed(tabId, e) {
  if (e.site === 'youtube') await addYouTube(tabId, e.id, { embedded: true, frame: e.frameId != null ? { tabId, frameId: e.frameId } : null });
  if (e.site === 'vimeo') {
    try {
      const tab = await getTab(tabId);
      await addVimeo(tabId, await fetchVimeoConfig(e.id, tab?.url), tab?.url);
    } catch { /* network detection still catches the stream */ }
  }
}

// ---------------------------------------------------------------------------------------------
// Sorting

export function sortItems(items, mode, currentUrl) {
  const arr = [...items];
  if (mode === 'newest') return arr.sort((a, b) => b.order - a.order);
  if (mode === 'oldest' || arr.some((i) => i.discoveryOrder)) return arr.sort((a, b) => a.order - b.order);
  const score = (i) => {
    let s = 0;
    if (i.kind === 'youtube' || i.site) s += 40;
    if (i.kind === 'hls' || i.kind === 'dash' || i.kind === 'av') s += 15;
    if (i.duration) s += Math.min(30, i.duration / 20);
    const maxQ = Math.max(0, ...(i.variants || []).map(qualityOf));
    s += maxQ / 108;
    if (i.frameId) s -= 5;
    if (i.status === 'error') s -= 50;
    if (i.drm) s -= 30;
    if (currentUrl && i.pageUrl === currentUrl) s += 10;
    if (i.media === 'audio' && !i.duration) s -= 5;
    return s;
  };
  return arr.sort((a, b) => score(b) - score(a) || b.order - a.order);
}

// ---------------------------------------------------------------------------------------------
// Downloads

async function selectorText(tabId, selector) {
  try {
    const r = await api.tabs.sendMessage(tabId, { type: 'og:selector', selector }, { frameId: 0 });
    return r?.text || '';
  } catch {
    return '';
  }
}

async function buildSpec(tabId, item, opts = {}) {
  const settings = await getSettings();
  const host = hostnameOf(item.pageUrl || item.url);
  const sd = siteDefaultsFor(settings, host);
  const rule = siteRuleFor(rulesCache || (await getRules()), host, hostnameOf(item.url));
  const audioOnly = opts.audioOnly ?? (opts.forceAV ? false : (sd.audioOnly || rule.audioOnly || item.audioOnly || false));
  const mkv = opts.mkv ?? (sd.mkv || settings.mkv);
  const saveAs = opts.saveAs ?? !!(sd.action === 'saveAs');

  if (item.kind === 'youtube' && item.expires && Date.now() > item.expires - 120e3) {
    await resolveYt(tabId, item, true);
    item = await store.getItem(tabId, item.id);
    if (!item || item.status === 'error') throw new Error(item?.error || 'Could not refresh this YouTube video — reload the page and try again.');
  }

  const variants = item.variants || [];
  let variant = opts.variantId ? variants.find((v) => v.id === opts.variantId) : null;
  if (variant && audioOnly && variant.kind !== 'audio') {
    // Explicit "Download Audio" picks an audio variant when there is one.
    variant = variants.find((v) => v.kind === 'audio') || variant;
  }
  if (!variant) variant = pickVariant(variants, settings.preferredQuality, { audioOnly });
  if (!variant) throw new Error('Nothing to download yet — still analyzing');

  // Name
  const smart = parseSmartNaming(settings.smartNaming || DEFAULT_SMART_NAMING);
  const config = smart.ok ? smart.config : parseSmartNaming(DEFAULT_SMART_NAMING).config;
  const page = await store.getPageInfo(tabId);
  let selText = '';
  const namingRule = findRule(config, item.pageUrl || '');
  if (namingRule?.selector) selText = await selectorText(tabId, namingRule.selector);
  const quality = variant.height ? `${qualityOf(variant)}p` : '';
  const named = buildName({
    // The title captured when the item was found — on single-page sites the page's current
    // title may belong to a different video by now.
    title: item.title || page.ogTitle,
    docTitle: item.pageTitle || page.title,
    ogTitle: page.ogTitle,
    pageUrl: item.pageUrl || item.url,
    selectorText: selText,
    quality,
    fallback: item.site || hostnameOf(item.url),
  }, config, settings.subdir);
  const filename = opts.filename ? sanitizeSegment(opts.filename) : named.name;

  const spec = {
    id: uid('j'),
    key: `${item.key}|${variant.id}|${audioOnly ? 'a' : 'av'}|${mkv ? 'mkv' : ''}`,
    tabId,
    itemId: item.id,
    pageUrl: item.pageUrl,
    title: item.title,
    thumbnail: item.thumbnail,
    filename,
    directory: named.directory,
    saveAs,
    incognito: !!item.incognito,
    headers: item.headers || [],
    originHost: item.originHost || hostnameOf(item.url),
    perHost: item.perHost || null,
    credentials: item.credentials || 'include',
    output: { audioOnly, mkv },
    duration: item.duration || null,
    live: !!item.live,
    quality,
  };

  const subsWanted = settings.includeSubtitles && !audioOnly;
  const prefs = { preferOriginal: settings.preferOriginalAudio, langs: settings.audioLangs };

  if (item.kind === 'youtube' && !item.ytLive && !item.ytHls) {
    const formats = item.ytFormats || [];
    const track = pickAudioTrack(item.audioTracks || [], prefs);
    spec.youtube = true;
    spec.chunkSize = item.chunkSize;
    const fmt = formats.find((f) => f.itag === variant.itag);
    if (!fmt) throw new Error('This YouTube format is no longer available — reopen the panel and try again.');
    if (variant.kind === 'audio') {
      const a = pickYouTubeAudio(formats, { container: fmt.container === 'webm' ? 'webm' : 'mp4', trackId: track?.id });
      if (!a) throw new Error('No downloadable audio format for this video.');
      Object.assign(spec, { type: 'av', video: null, audio: { url: a.url, size: a.size, container: a.container, codecs: a.codecs } });
      spec.output.audioOnly = true;
      spec.expectedBytes = a.size;
    } else if (variant.kind === 'av') {
      Object.assign(spec, { type: 'file', url: fmt.url, size: fmt.size, ext: 'mp4', codecs: fmt.codecs, forceFetch: true });
      spec.expectedBytes = fmt.size;
    } else {
      const a = pickYouTubeAudio(formats, { container: fmt.container, trackId: track?.id });
      Object.assign(spec, {
        type: 'av',
        video: { url: fmt.url, size: fmt.size, container: fmt.container, codecs: fmt.codecs },
        audio: a ? { url: a.url, size: a.size, container: a.container, codecs: a.codecs } : null,
      });
      spec.expectedBytes = (fmt.size || 0) + (a?.size || 0) || null;
    }
    if (subsWanted) spec.subs = pickSubtitles(item.subtitles || [], settings.subtitleLangs);
    return spec;
  }

  switch (item.kind) {
    case 'file': {
      Object.assign(spec, { type: 'file', url: variant.url || item.url, size: variant.size || item.size, ext: variant.ext || item.ext || 'mp4', codecs: variant.codecs || '' });
      spec.expectedBytes = spec.size || null;
      if (audioOnly && (variant.kind === 'audio' || item.media === 'audio') && ['mp3'].includes(spec.ext)) spec.output.audioOnly = false; // already MP3
      if (subsWanted && item.subtitles?.length) spec.subs = pickSubtitles(item.subtitles, settings.subtitleLangs);
      break;
    }
    case 'av': {
      const audio = item.audio?.length ? [...item.audio].sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0] : null;
      if (variant.kind === 'audio' || audioOnly) {
        Object.assign(spec, { type: 'av', video: null, audio: { url: (audio || variant).url, container: 'mp4', codecs: (audio || variant).codecs || '' } });
        spec.output.audioOnly = true;
      } else {
        Object.assign(spec, {
          type: 'av',
          video: { url: variant.url, size: variant.size, container: variant.container === 'webm' ? 'webm' : 'mp4', codecs: variant.codecs },
          audio: audio ? { url: audio.url, container: /webm/.test(audio.codecs || '') ? 'webm' : 'mp4', codecs: audio.codecs } : null,
        });
      }
      if (subsWanted && item.subtitles?.length) spec.subs = pickSubtitles(item.subtitles, settings.subtitleLangs);
      break;
    }
    case 'youtube': // live, or YouTube's HLS stream
    case 'hls': {
      const tracks = item.audioTracks || [];
      let playlist = variant.playlist;
      let audioPlaylist = null;
      if (variant.audioOnlyFromGroup) {
        playlist = pickAudioTrack(tracks, prefs)?.uri;
        spec.output.audioOnly = true;
      } else if (variant.audioGroup) {
        const group = tracks.filter((t) => t.groupId === variant.audioGroup);
        audioPlaylist = pickAudioTrack(group.length ? group : tracks, prefs)?.uri || null;
      }
      if (variant.kind === 'audio') spec.output.audioOnly = true;
      if (spec.output.audioOnly && audioPlaylist) { playlist = audioPlaylist; audioPlaylist = null; }
      Object.assign(spec, { type: 'hls', playlist, audioPlaylist, codecs: variant.codecs || '' });
      if (item.kind === 'youtube') spec.youtube = true;
      if (subsWanted && item.subtitles?.length) {
        const subs = item.subtitles.filter((s) => !variant.subGroup || !s.groupId || s.groupId === variant.subGroup);
        spec.subs = pickSubtitles(subs, settings.subtitleLangs);
      }
      spec.expectedBytes = null;
      break;
    }
    case 'dash': {
      const track = pickAudioTrack(item.audioTracks || [], prefs);
      Object.assign(spec, {
        type: 'dash',
        mpdUrl: item.manifestUrl || item.url,
        manifestText: item.manifestText || null,
        videoId: variant.kind === 'video' ? variant.repId : null,
        audioId: track?.repId || (variant.kind === 'audio' ? variant.repId : null),
      });
      if (variant.kind === 'audio') spec.output.audioOnly = true;
      if (subsWanted && item.subtitles?.length) spec.subs = pickSubtitles(item.subtitles, settings.subtitleLangs);
      break;
    }
    default:
      throw new Error(`Cannot download ${item.kind}`);
  }
  return spec;
}

async function startDownload(tabId, itemId, opts = {}) {
  let item = await store.getItem(tabId, itemId);
  if (!item) throw new Error('Item not found');
  if (analyzing.has(itemId)) { await analyzing.get(itemId); item = await store.getItem(tabId, itemId); }
  if (item.drm) throw new Error('DRM protected — cannot be downloaded');
  if (item.status === 'error' && !item.variants?.length) throw new Error(item.error || 'Detection failed');
  const spec = await buildSpec(tabId, item, opts);
  const settings = await getSettings();
  await ensureEngine();
  await engineCall('configure', { maxConcurrent: settings.maxConcurrent, throttleYouTube: settings.throttleYouTube });
  logger('download').info(`Start ${spec.type}: ${spec.filename}`, { kind: item.kind, site: item.site, variant: opts.variantId, output: spec.output, url: spec.url || spec.playlist || spec.mpdUrl || spec.video?.url || spec.audio?.url, youtube: !!spec.youtube, live: spec.live });
  const res = await engineCall('enqueue', spec);
  if (!res.ok && res.reason === 'duplicate') return { ok: false, reason: 'duplicate', jobId: res.jobId };
  return { ok: true, jobId: res.jobId };
}

// downloadId -> { jobId, native, scope }. Kept in memory and mirrored to storage.session (so it
// survives service-worker restarts). All updates go through one queue, so concurrent saves and
// completions can't overwrite each other's entries.
let dlCache = null;
let dlQueue = Promise.resolve();
function dlUpdate(fn) {
  const run = dlQueue.then(async () => {
    if (!dlCache) dlCache = (await api.storage.session.get('dlMap')).dlMap || {};
    const result = fn(dlCache);
    await api.storage.session.set({ dlMap: dlCache });
    return result;
  });
  dlQueue = run.catch(() => {});
  return run;
}
const setDl = (id, v) => dlUpdate((m) => { if (v) m[id] = v; else delete m[id]; });

/** Handles a finished download exactly once (from onChanged, or right after registering). */
async function finishDownload(id) {
  const [it] = await api.downloads.search({ id });
  if (!it || (it.state !== 'complete' && it.state !== 'interrupted')) return false;
  const entry = await dlUpdate((m) => { const e = m[id]; delete m[id]; return e; });
  if (!entry) return true; // already handled
  if (entry.scope) await releaseHeaders(entry.scope);
  if (!entry.native) {
    try { await engineCall('downloadDone', entry.jobId, { state: it.state, filename: it.filename || '', error: it.error || null }); } catch (e) { console.warn(e); }
  }
  return true;
}

async function downloadsDownload(opts) {
  const o = { url: opts.url, filename: opts.filename, saveAs: !!opts.saveAs, conflictAction: 'uniquify' };
  if (isFirefox && opts.incognito) o.incognito = true;
  try {
    return await api.downloads.download(o);
  } catch (e) {
    // Invalid filename? Retry with a plain one.
    if (/filename/i.test(String(e.message))) {
      o.filename = opts.filename.split('/').pop().replace(/[^\w .()-]/g, '_') || 'video.mp4';
      return api.downloads.download(o);
    }
    throw e;
  }
}

api.downloads.onChanged.addListener((delta) => {
  const st = delta.state?.current;
  if (st === 'complete' || st === 'interrupted') finishDownload(delta.id).catch((e) => console.warn(e));
});

// ---------------------------------------------------------------------------------------------
// Icon, badge, context menu

// Leading "/" matters: Firefox resolves relative paths against the calling page (background/),
// Chrome against the extension root. Root-relative paths work in both.
const ICON_IDLE = { 16: '/icons/idle-16.png', 32: '/icons/idle-32.png', 48: '/icons/idle-48.png' };
const ICON_ACTIVE = { 16: '/icons/active-16.png', 32: '/icons/active-32.png', 48: '/icons/active-48.png' };
const POPUP = '/ui/popup.html';

const refreshTabUi = async (tabId) => {
  const items = (await store.getItems(tabId)).filter((i) => i.status !== 'error' || i.variants?.length);
  try {
    await action.setIcon({ tabId, path: items.length ? ICON_ACTIVE : ICON_IDLE });
    await action.setBadgeText({ tabId, text: items.length ? String(Math.min(99, items.length)) : '' });
    await action.setBadgeBackgroundColor?.({ tabId, color: '#6b4cff' });
    action.setBadgeTextColor?.({ tabId, color: '#ffffff' });
  } catch { /* tab gone */ }
};

const rebuildMenus = debounce(async () => {
  if (!menus) return;
  try {
    await menus.removeAll();
    const s = await getSettings();
    if (!s.contextMenu) return;
    const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true });
    const items = tab ? sortItems((await store.getItems(tab.id)).filter((i) => !i.drm && i.status !== 'error'), s.sorting, tab.url).slice(0, 12) : [];
    const contexts = ['page', 'video', 'audio', 'frame', 'link', 'image', 'selection'];
    menus.create({ id: 'og-root', title: APP_NAME, contexts });
    if (!items.length) {
      menus.create({ id: 'og-none', parentId: 'og-root', title: api.i18n.getMessage('menuNoMedia') || 'No media detected', enabled: false, contexts });
    }
    for (const i of items) {
      const v = pickVariant(i.variants || [], s.preferredQuality);
      const t = (i.title || i.url).slice(0, 60);
      menus.create({ id: `og-item:${i.id}`, parentId: 'og-root', title: `${t}${v?.label ? ` — ${v.label}` : ''}`, contexts });
    }
  } catch (e) {
    console.warn('menus', e);
  }
}, 250);

menus?.onClicked.addListener(async (info, tab) => {
  const m = /^og-item:(.+)$/.exec(String(info.menuItemId));
  if (!m) return;
  const tabId = tab?.id ?? +m[1].split('_')[0].slice(1);
  try { await startDownload(tabId, m[1], {}); } catch (e) { notify('og-err', api.i18n.getMessage('downloadFailed') || 'Download failed', e.message); }
});

store.onStoreChanged(async (tabId) => {
  refreshTabUi(tabId);
  emit('media', { tabId });
  const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
  if (tab?.id === tabId) rebuildMenus();
});

api.tabs.onActivated.addListener(() => rebuildMenus());
api.tabs.onRemoved.addListener((tabId) => { store.forgetTab(tabId); tabCache.delete(tabId); });
api.tabs.onUpdated.addListener((tabId, change, tab) => {
  tabCache.set(tabId, tab);
  // YouTube watch/shorts/live pages: detect from the URL as well (works even if the page script
  // couldn't be injected, and on single-page navigations).
  if (change.url || change.status === 'complete') {
    const u = change.url || tab.url || '';
    const id = youtubeIdFromUrl(u);
    if (id && /youtube\.com\/(watch|shorts\/|live\/)/.test(u)) addYouTube(tabId, id, { title: change.status === 'complete' ? (tab.title || '').replace(/ - YouTube$/, '') : '', frame: { tabId, frameId: 0 } }).catch(() => {});
  }
  if (change.status === 'complete' || change.title) refreshTabUi(tabId);
});
api.windows?.onFocusChanged.addListener(() => rebuildMenus());

// ---------------------------------------------------------------------------------------------
// Notifications

function notify(id, title, message, extra = {}) {
  try {
    api.notifications?.create(id, { type: 'basic', iconUrl: api.runtime.getURL('icons/active-128.png'), title, message: String(message || '').slice(0, 250), ...extra });
  } catch { /* ignore */ }
}

api.notifications?.onClicked.addListener(async (id) => {
  const m = /^og-done:(\d+)$/.exec(id);
  if (m) { try { await api.downloads.show(+m[1]); } catch { /* removed */ } }
  api.notifications.clear(id);
});

// ---------------------------------------------------------------------------------------------
// Panel mode (popup vs sidebar / side panel)

async function applyPanelMode(mode) {
  try {
    if (isFirefox) {
      await action.setPopup({ popup: mode === 'sidebar' ? '' : POPUP });
    } else if (api.sidePanel) {
      await api.sidePanel.setOptions({ path: 'ui/popup.html?mode=sidebar', enabled: true });
      await api.sidePanel.setPanelBehavior({ openPanelOnActionClick: mode === 'sidebar' });
      await action.setPopup({ popup: mode === 'sidebar' ? '' : POPUP });
    }
  } catch (e) { console.warn('panel mode', e); }
}

if (isFirefox) {
  action.onClicked.addListener(() => { api.sidebarAction?.open(); });
}

// ---------------------------------------------------------------------------------------------
// Keyboard shortcuts

api.commands?.onCommand.addListener(async (cmd) => {
  if (cmd !== 'default-action') return;
  const [tab] = await api.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) return;
  const s = await getSettings();
  const items = sortItems((await store.getItems(tab.id)).filter((i) => !i.drm && i.status !== 'error'), s.sorting, tab.url);
  if (!items.length) { notify('og-none', APP_NAME, api.i18n.getMessage('noMediaHere') || 'No media detected on this page'); return; }
  try { await startDownload(tab.id, items[0].id, {}); } catch (e) { notify('og-err', api.i18n.getMessage('downloadFailed') || 'Download failed', e.message); }
});

// ---------------------------------------------------------------------------------------------
// RPC

expose('hub', {
  // --- from content scripts ---
  async pageMeta(meta, sender) {
    const tabId = sender?.tab?.id;
    if (tabId == null || !meta || sender.frameId !== 0) return false;
    const page = await store.setPageInfo(tabId, {
      title: String(meta.title || '').slice(0, 500),
      ogTitle: String(meta.ogTitle || '').slice(0, 500),
      ogImage: isHttpUrl(meta.ogImage) ? meta.ogImage : null,
      poster: isHttpUrl(meta.poster) ? meta.poster : null,
      url: sender.tab.url,
    });
    // Back-fill titles/thumbnails for items found before the page metadata arrived.
    for (const i of await store.getItems(tabId)) {
      const patch = {};
      // Only items that never got a real page title (found before the page's metadata arrived).
      // Items from earlier "pages" of a single-page site keep the title they were found under.
      if ((i.titleSource === 'tab' || !i.title) && (page.ogTitle || page.title)) { patch.title = page.ogTitle || page.title; patch.titleSource = 'page'; patch.pageTitle = page.title; }
      if (!i.thumbnail && (page.poster || page.ogImage)) patch.thumbnail = page.poster || page.ogImage;
      if (Object.keys(patch).length) await store.updateItem(tabId, i.id, patch);
    }
    // og:video / <video src> found in the DOM.
    for (const u of (meta.videos || []).slice(0, 10)) {
      if (!isHttpUrl(u.src)) continue;
      const ext = (/\.([a-z0-9]{2,4})(\?|$)/i.exec(u.src)?.[1] || '').toLowerCase();
      if (/m3u8/.test(ext)) await onCandidate(tabId, { key: `hls:${u.src}`, kind: 'hls', tag: 'hls', url: u.src, headers: [['Referer', sender.tab.url]], originHost: hostnameOf(u.src), source: 'dom', frameId: 0 });
      else if (/mpd/.test(ext)) await onCandidate(tabId, { key: `dash:${u.src}`, kind: 'dash', tag: 'mpd', url: u.src, headers: [['Referer', sender.tab.url]], originHost: hostnameOf(u.src), source: 'dom', frameId: 0 });
      else if (VIDEO_EXTS.includes(ext) && u.width >= 200) {
        // A visible <video> whose file hasn't been requested yet (preload="none").
        await onCandidate(tabId, { key: `file:${u.src}`, kind: 'file', tag: 'http', url: u.src, ext, media: 'video', mime: '', size: null, headers: [['Referer', sender.tab.url]], originHost: hostnameOf(u.src), source: 'dom', frameId: 0 });
      }
    }
    return true;
  },

  async reportMedia(list, sender) {
    const tabId = sender?.tab?.id;
    if (tabId == null || !Array.isArray(list)) return false;
    await reportSiteMedia(tabId, list, sender.tab.url, sender.frameId || 0);
    return true;
  },

  async drmDetected(info, sender) {
    const tabId = sender?.tab?.id;
    if (tabId == null) return false;
    logger('detect').info(`Page requested a DRM licence (${info?.keySystem})`, { page: sender.tab.url });
    await store.setPageInfo(tabId, { drm: String(info?.keySystem || 'unknown').slice(0, 80) });
    return true;
  },

  // --- from the UI ---
  async getTabState(tabId) {
    const s = await getSettings();
    const tab = await getTab(tabId);
    const items = sortItems(await store.getItems(tabId), s.sorting, tab?.url);
    const page = await store.getPageInfo(tabId);
    return { items, page, tab: tab ? { id: tab.id, url: tab.url, title: tab.title, incognito: tab.incognito } : null };
  },

  async getItem(tabId, itemId) { return store.getItem(tabId, itemId); },

  async download(tabId, itemId, opts) { return startDownload(tabId, itemId, opts || {}); },

  async dismiss(tabId, itemId) { await store.dismissItem(tabId, itemId); return true; },

  async reanalyze(tabId, itemId) {
    const item = await store.getItem(tabId, itemId);
    if (!item) return false;
    await store.updateItem(tabId, itemId, { status: 'detecting', error: null });
    if (item.kind === 'youtube') await resolveYt(tabId, item, true);
    else await analyze(tabId, { ...item });
    return true;
  },

  async forceDetection(tabId) {
    const tab = await getTab(tabId);
    if (!tab?.url || !isHttpUrl(tab.url)) return false;
    const origin = new URL(tab.url).origin;
    // One call per data type: if a browser rejects one type with a site filter, the others
    // (above all cookies) are still cleared. The HTTP cache is skipped — it can't be cleared for
    // a single site, and the reload below bypasses it anyway.
    const filter = isFirefox ? { hostnames: [new URL(tab.url).hostname] } : { origins: [origin] };
    const types = isFirefox ? ['cookies', 'serviceWorkers', 'localStorage'] : ['cookies', 'cacheStorage', 'serviceWorkers'];
    for (const type of types) {
      try { await api.browsingData.remove(filter, { [type]: true }); } catch (e) { console.warn('browsingData', type, e); }
    }
    await store.clearTab(tabId);
    await api.tabs.reload(tabId, { bypassCache: true });
    return true;
  },

  async openSourceTab(tabId, pageUrl) {
    try {
      const t = await api.tabs.get(tabId);
      if (t && (!pageUrl || t.url === pageUrl || hostnameOf(t.url) === hostnameOf(pageUrl))) {
        await api.tabs.update(t.id, { active: true });
        await api.windows.update(t.windowId, { focused: true });
        return true;
      }
    } catch { /* closed */ }
    if (isHttpUrl(pageUrl)) await api.tabs.create({ url: pageUrl });
    return true;
  },

  async engineList() {
    if (!(await engineRunning())) return [];
    return engineCall('list');
  },

  async engine(method, ...args) {
    if (!['stop', 'cancel', 'retry', 'remove', 'clearCompleted', 'list'].includes(method)) throw new Error('bad method');
    if (!(await engineRunning()) && method === 'list') return [];
    return engineCall(method, ...args);
  },

  async refreshRules() { const r = await refreshRules(true); rulesCache = await getRules(); return r; },

  async applyPanelMode(mode) { await applyPanelMode(mode); return true; },

  // --- diagnostics ---
  logAppend(entries) { if (Array.isArray(entries)) appendLog(entries.slice(0, 500)); return true; },
  logGet() { return diag; },
  logClear() { diag = []; persistLog(); return true; },
  async logEnv() {
    const rules = await getRules();
    const { remoteRules } = await api.storage.local.get('remoteRules').catch(() => ({}));
    return {
      rulesUpdated: rules.updated || null,
      remoteRules: remoteRules?.fetched ? new Date(remoteRules.fetched).toISOString() : null,
      strategies: rules.youtube?.strategies || [],
      appClients: (rules.youtube?.clients || []).map((c) => `${c.name} ${c.version}`),
      ytjsClients: rules.youtube?.ytjsClients || [],
    };
  },

  // --- from the engine ---
  async ytEval(frame, code) {
    if (!frame || typeof code !== 'string') throw new Error('no YouTube frame');
    let r;
    try {
      r = await api.tabs.sendMessage(frame.tabId, { type: 'og:yt-eval', code }, { frameId: frame.frameId ?? 0 });
    } catch (e) {
      throw new Error(`the YouTube page is no longer open (${e.message})`);
    }
    if (!r) throw new Error('the YouTube page did not answer');
    if (r.error) throw new Error(`decoding failed in the YouTube page: ${r.error}`);
    return r.result;
  },

  acquireHeaders(scopeId, host, headers) { return acquireHeaders(scopeId, host, headers); },
  releaseHeaders(scopeId) { return releaseHeaders(scopeId); },

  async saveFile({ jobId, url, filename, saveAs, incognito }) {
    const id = await downloadsDownload({ url, filename, saveAs, incognito });
    await setDl(id, { jobId, native: false });
    // A small file can finish before the mapping above existed; handle that now.
    finishDownload(id).catch(() => {});
    // Heuristic: if the browser shows a "Save as" dialog we didn't ask for, warn the user.
    if (!saveAs) {
      setTimeout(async () => {
        const [it] = await api.downloads.search({ id });
        if (it && it.state === 'in_progress' && !it.filename) {
          await api.storage.session.set({ notice: { kind: 'askWhereToSave', at: Date.now() } });
          emit('notice', { kind: 'askWhereToSave' });
        }
      }, 4000);
    }
    return { downloadId: id };
  },

  async nativeDownload({ jobId, url, filename, headers, originHost, saveAs, incognito }) {
    const scope = `native:${jobId}`;
    const host = hostnameOf(url);
    const hs = (headers || []).filter(([n]) => !/^(cookie|authorization)$/i.test(n) || host === originHost);
    if (hs.length) await acquireHeaders(scope, host, hs);
    let id;
    try {
      id = await downloadsDownload({ url, filename, saveAs, incognito });
    } catch (e) {
      await releaseHeaders(scope);
      throw e;
    }
    await setDl(id, { jobId, native: true, scope });
    finishDownload(id).catch(() => {});
    return { downloadId: id };
  },

  async downloadStatus(downloadId) {
    const [it] = await api.downloads.search({ id: downloadId });
    if (!it) return { state: 'interrupted', error: 'NOT_FOUND' };
    return { state: it.state, bytesReceived: it.bytesReceived, totalBytes: it.totalBytes, filename: it.filename, error: it.error || null };
  },

  async cancelDownload(downloadId) {
    try { await api.downloads.cancel(downloadId); } catch { /* finished */ }
    return true;
  },

  async jobFinished(snap) {
    const s = await getSettings();
    if (snap.state === 'complete') logger('download').info(`Finished: ${(snap.filename || '').split(/[\\/]/).pop()}`, { type: snap.type, size: snap.size || snap.bytes, warning: snap.warning });
    // Failures are logged by the engine with full details.
    if (snap.state === 'complete') {
      if (s.notifyComplete && (!snap.incognito || s.notifyPrivate)) {
        notify(`og-done:${snap.downloadId ?? 0}`, api.i18n.getMessage('notifDone') || 'Download complete', (snap.filename || snap.title || '').split(/[\\/]/).pop());
      }
      if (!snap.incognito) {
        await history.addHistory({ id: snap.id, title: snap.title, filename: snap.filename, downloadId: snap.downloadId, pageUrl: snap.pageUrl, size: snap.size || snap.bytes, thumbnail: snap.thumbnail });
      }
    }
    return true;
  },
});

// ---------------------------------------------------------------------------------------------
// Startup

initDetector({ onCandidate, onNavigate, onEmbed, getRulesSync: () => rulesCache });

onSettingsChanged(async (s, old) => {
  debugOn = !!s.debugLog;
  if (s.debugLog !== old.debugLog) L.info(`Detailed logging ${s.debugLog ? 'on' : 'off'}`);
  if (s.panel !== old.panel) applyPanelMode(s.panel);
  if (s.contextMenu !== old.contextMenu || s.sorting !== old.sorting) rebuildMenus();
  if (await engineRunning()) engineCall('configure', { maxConcurrent: s.maxConcurrent, throttleYouTube: s.throttleYouTube }).catch(() => {});
});

async function injectExisting() {
  // Content scripts aren't injected into tabs that were open before install/update.
  if (isFirefox || !api.scripting) return;
  const tabs = await api.tabs.query({ url: ['http://*/*', 'https://*/*'] });
  for (const t of tabs) {
    try {
      await api.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content/main.js'], world: 'MAIN' });
      await api.scripting.executeScript({ target: { tabId: t.id, allFrames: true }, files: ['content/content.js'] });
    } catch { /* restricted page */ }
  }
}

api.runtime.onInstalled.addListener(async () => {
  await resetHeaderRules();
  refreshRules();
  injectExisting();
  const s = await getSettings();
  applyPanelMode(s.panel);
  rebuildMenus();
});

api.runtime.onStartup?.addListener(async () => {
  await resetHeaderRules();
  refreshRules();
  const s = await getSettings();
  applyPanelMode(s.panel);
  rebuildMenus();
  history.pruneHistory();
});

// Create the maintenance alarm only once: re-creating it on every service-worker start would
// reset its timer, and the worker restarts far more often than every 6 hours.
Promise.resolve(api.alarms?.get('og-maint')).then((a) => {
  if (!a) api.alarms?.create('og-maint', { delayInMinutes: 5, periodInMinutes: 360 });
}).catch(() => {});
api.alarms?.onAlarm.addListener(async (a) => {
  if (a.name !== 'og-maint') return;
  await refreshRules();
  rulesCache = await getRules();
  await history.pruneHistory();
});

if (isFirefox) {
  // The Firefox background page is persistent: run startup work right away.
  resetHeaderRules().then(async () => {
    const s = await getSettings();
    applyPanelMode(s.panel);
    rebuildMenus();
    history.pruneHistory();
  });
}
