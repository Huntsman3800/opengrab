// OpenGrab content script (isolated world). Collects page metadata for naming/thumbnails,
// relays reports from the main-world extractors, and answers Smart Naming selector queries.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  // Run once per page — but after an extension update the previous copy is disconnected
  // (its runtime.id disappears), so a fresh copy must take over instead of bailing out.
  if (typeof window.__opengrabContent === 'function' && window.__opengrabContent()) return;
  window.__opengrabContent = () => { try { return !!api.runtime?.id; } catch { return false; } };
  const isTop = window === window.top;

  const rpc = (method, ...args) => {
    try {
      const p = api.runtime.sendMessage({ __rpc: 1, target: 'hub', method, args });
      return p && p.catch ? p.catch(() => {}) : p;
    } catch {
      return null; // extension reloaded: context invalidated
    }
  };

  // Fallback for browsers without manifest "world: MAIN" support: inject with a <script> tag.
  const hasMainWorld = (api.runtime.getManifest().content_scripts || []).some((cs) => cs.world === 'MAIN');
  if (!hasMainWorld) {
    try {
      const s = document.createElement('script');
      s.src = api.runtime.getURL('content/main.js');
      s.async = false;
      (document.head || document.documentElement).appendChild(s);
      s.addEventListener('load', () => s.remove());
    } catch { /* CSP or no DOM */ }
  }

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.__og !== 'main' || typeof d.type !== 'string') return;
    if (d.type === 'media' && Array.isArray(d.payload)) rpc('reportMedia', d.payload);
    else if (d.type === 'drm') rpc('drmDetected', { keySystem: String(d.payload?.keySystem || '') });
  });

  api.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'og:selector') {
      let text = '';
      try { text = (document.querySelector(msg.selector)?.textContent || '').trim().replace(/\s+/g, ' ').slice(0, 300); } catch { /* bad selector */ }
      sendResponse({ text });
      return false;
    }
    if (msg?.type === 'og:meta') {
      sendResponse(collectMeta());
      return false;
    }
    if (msg?.type === 'og:yt-eval') {
      // Decoding YouTube's stream links runs YouTube's own player functions — inside YouTube's
      // own page (main world), never in the extension. Only YouTube frames answer.
      if (!/(^|\.)youtube(-nocookie)?\.com$/.test(location.hostname) || typeof msg.code !== 'string') return undefined;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      let timer = null;
      const onReply = (e) => {
        if (e.source !== window || e.data?.__og !== 'main' || e.data.type !== 'eval-res' || e.data.id !== id) return;
        window.removeEventListener('message', onReply);
        clearTimeout(timer);
        sendResponse(e.data.payload || { error: 'empty reply' });
      };
      window.addEventListener('message', onReply);
      timer = setTimeout(() => {
        window.removeEventListener('message', onReply);
        sendResponse({ error: 'the YouTube page did not respond' });
      }, 20_000);
      window.postMessage({ __og: 'iso', type: 'eval-req', id, code: msg.code }, location.origin);
      return true;
    }
    return undefined;
  });

  if (!isTop) return;

  function abs(u) {
    try { return new URL(u, location.href).href; } catch { return null; }
  }

  function collectMeta() {
    const q = (sel) => document.querySelector(sel)?.getAttribute('content') || '';
    const videos = [];
    const push = (src, el) => {
      const u = abs(src);
      if (u && /^https?:/.test(u) && !videos.some((v) => v.src === u)) videos.push({ src: u, width: el?.clientWidth || 0 });
    };
    for (const v of document.querySelectorAll('video, audio')) {
      if (v.src && !v.src.startsWith('blob:')) push(v.getAttribute('src'), v);
      for (const s of v.querySelectorAll('source[src]')) push(s.getAttribute('src'), v);
    }
    for (const m of document.querySelectorAll('meta[property="og:video"], meta[property="og:video:url"], meta[property="og:video:secure_url"]')) {
      const c = m.getAttribute('content');
      if (c && /\.(m3u8|mpd)(\?|$)/i.test(c)) push(c, null);
    }
    // JSON-LD VideoObject
    let ldName = '';
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
      try {
        const j = JSON.parse(s.textContent);
        for (const o of [].concat(j['@graph'] || j)) {
          if (o && /VideoObject/.test(o['@type'])) {
            ldName ||= o.name || '';
            if (o.contentUrl && /\.(m3u8|mpd)(\?|$)/i.test(o.contentUrl)) push(o.contentUrl, null);
          }
        }
      } catch { /* ignore */ }
    }
    const poster = [...document.querySelectorAll('video[poster]')].sort((a, b) => b.clientWidth - a.clientWidth)[0]?.poster || '';
    return {
      title: document.title || '',
      ogTitle: q('meta[property="og:title"]') || q('meta[name="twitter:title"]') || ldName,
      ogImage: abs(q('meta[property="og:image"]') || q('meta[name="twitter:image"]')) || null,
      poster: poster ? abs(poster) : null,
      videos,
    };
  }

  let timer = null;
  let last = '';
  function send() {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const m = collectMeta();
      const sig = JSON.stringify(m);
      if (sig === last) return;
      last = sig;
      rpc('pageMeta', m);
    }, 250);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', send, { once: true });
  else send();
  window.addEventListener('load', send, { once: true });
  // Titles change on single-page apps.
  const startObserver = () => {
    const t = document.querySelector('title');
    if (t) new MutationObserver(send).observe(t, { childList: true, characterData: true, subtree: true });
    new MutationObserver((muts) => {
      for (const m of muts) {
        for (const n of m.addedNodes) {
          if (n.nodeName === 'VIDEO' || n.nodeName === 'AUDIO' || n.nodeName === 'TITLE' || (n.querySelector && n.querySelector('video,audio'))) { send(); return; }
        }
        if (m.type === 'attributes') { send(); return; }
      }
    }).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'poster'] });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startObserver, { once: true });
  else startObserver();
})();
