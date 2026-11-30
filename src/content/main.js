// OpenGrab page-context script. Runs in the page's own JavaScript world so it can see player
// data that sites keep in JS variables or API responses. Reports go to the content script via
// window.postMessage; nothing here talks to the network.
(() => {
  if (window.__opengrabMain) return;
  window.__opengrabMain = true;

  const post = (type, payload) => {
    try { window.postMessage({ __og: 'main', type, payload }, location.origin === 'null' ? '*' : location.origin); } catch { /* ignore */ }
  };
  const report = (list) => { if (list.length) post('media', list); };
  const host = location.hostname;
  const is = (re) => re.test(host);

  // ---- DRM: note when the page actually plays protected media -------------------------------
  // Many players (YouTube included) only *ask* whether a DRM system is available on every page;
  // that is not DRM content. The real signal is a licence request: MediaKeySession.generateRequest.
  try {
    const KS = Symbol('opengrabKeySystem');
    const access = window.MediaKeySystemAccess?.prototype;
    const keys = window.MediaKeys?.prototype;
    const session = window.MediaKeySession?.prototype;
    if (access?.createMediaKeys && keys?.createSession && session?.generateRequest) {
      const createMediaKeys = access.createMediaKeys;
      access.createMediaKeys = function () {
        const ks = this.keySystem;
        return createMediaKeys.apply(this, arguments).then((mk) => { try { mk[KS] = ks; } catch { /* ignore */ } return mk; });
      };
      const createSession = keys.createSession;
      keys.createSession = function () {
        const s = createSession.apply(this, arguments);
        try { s[KS] = this[KS]; } catch { /* ignore */ }
        return s;
      };
      const generateRequest = session.generateRequest;
      let reported = false;
      session.generateRequest = function () {
        const ks = String(this[KS] || 'unknown');
        if (!reported && !/clearkey/i.test(ks)) { reported = true; post('drm', { keySystem: ks }); }
        return generateRequest.apply(this, arguments);
      };
    }
  } catch { /* ignore */ }

  // ---- helpers ---------------------------------------------------------------------------------
  function walk(root, visit, limit = 60000) {
    const stack = [[root, 0]];
    const seen = new Set();
    while (stack.length && seen.size < limit) {
      const [o, d] = stack.pop();
      if (!o || typeof o !== 'object' || seen.has(o) || d > 80) continue;
      seen.add(o);
      try { visit(o); } catch { /* ignore */ }
      for (const k in o) {
        const v = o[k];
        if (v && typeof v === 'object') stack.push([v, d + 1]);
      }
    }
  }

  function parseJsonish(text) {
    if (typeof text !== 'string' || text.length < 2) return [];
    let t = text.replace(/^\s*for\s*\(;;\);/, '').replace(/^\)\]\}',?\s*/, '');
    try { return [JSON.parse(t)]; } catch { /* maybe NDJSON */ }
    const out = [];
    for (const line of t.split('\n')) {
      const l = line.trim();
      if (!l || (l[0] !== '{' && l[0] !== '[')) continue;
      try { out.push(JSON.parse(l)); } catch { /* skip */ }
    }
    return out;
  }

  function hookResponses(test, onText) {
    const origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function (input, init) {
        const p = origFetch.apply(this, arguments);
        try {
          const url = typeof input === 'string' ? input : input?.url || String(input);
          if (test(url)) {
            p.then((res) => res.clone().text()).then((t) => onText(t, url)).catch(() => {});
          }
        } catch { /* ignore */ }
        return p;
      };
    }
    const XO = XMLHttpRequest.prototype.open;
    const XS = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.open = function (method, url) {
      try { this.__ogUrl = String(url); } catch { /* ignore */ }
      return XO.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function () {
      try {
        if (this.__ogUrl && test(this.__ogUrl)) {
          this.addEventListener('load', () => {
            try {
              if (this.responseType === '' || this.responseType === 'text') onText(this.responseText, this.__ogUrl);
              else if (this.responseType === 'json') onText(JSON.stringify(this.response), this.__ogUrl);
            } catch { /* ignore */ }
          });
        }
      } catch { /* ignore */ }
      return XS.apply(this, arguments);
    };
  }

  function scanInlineJson(selector, onObj) {
    const run = () => {
      for (const s of document.querySelectorAll(selector)) {
        if (s.__ogDone) continue;
        s.__ogDone = true;
        for (const o of parseJsonish(s.textContent)) onObj(o);
      }
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run, { once: true });
    else run();
    window.addEventListener('load', run, { once: true });
    setTimeout(run, 4000);
  }

  // ---- YouTube ---------------------------------------------------------------------------------
  if (is(/(^|\.)youtube(-nocookie)?\.com$/)) {
    // Runs the stream-link decoding script that OpenGrab extracted from this page's own player.
    // youtube.com enforces Trusted Types, so evaluation goes through a dedicated policy.
    let policy = null;
    window.addEventListener('message', (e) => {
      if (e.source !== window || !e.data || e.data.__og !== 'iso' || e.data.type !== 'eval-req' || typeof e.data.code !== 'string') return;
      let payload;
      try {
        let script = e.data.code;
        if (window.trustedTypes?.createPolicy) {
          try { policy ||= window.trustedTypes.createPolicy('opengrab-decode', { createScript: (s) => s }); } catch { /* policy names restricted */ }
          if (policy) script = policy.createScript(script);
        }
        // Indirect eval: global scope, no access to this script's variables.
        payload = { result: JSON.parse(JSON.stringify((0, eval)(script))) };
      } catch (err) {
        payload = { error: String(err && err.message || err) };
      }
      window.postMessage({ __og: 'main', type: 'eval-res', id: e.data.id, payload }, location.origin);
    });

    let lastId = null;
    const idFromLocation = () => {
      const u = new URL(location.href);
      if (u.pathname === '/watch') return u.searchParams.get('v');
      const m = /^\/(?:shorts|embed|live)\/([\w-]{11})/.exec(u.pathname);
      return m ? m[1] : null;
    };
    const check = () => {
      try {
        const id = idFromLocation();
        if (!id || id === lastId) return;
        const player = document.getElementById('movie_player');
        let pr = null;
        try { pr = player?.getPlayerResponse?.(); } catch { /* ignore */ }
        if (!pr || pr.videoDetails?.videoId !== id) pr = window.ytInitialPlayerResponse?.videoDetails?.videoId === id ? window.ytInitialPlayerResponse : null;
        const vd = pr?.videoDetails;
        const cfg = window.ytcfg?.data_ || {};
        lastId = id;
        report([{
          kind: 'youtube',
          site: 'youtube',
          id,
          title: vd?.title || '',
          duration: +vd?.lengthSeconds || null,
          visitorData: cfg.VISITOR_DATA || cfg.INNERTUBE_CONTEXT?.client?.visitorData || null,
          hl: cfg.HL || null,
          gl: cfg.GL || null,
        }]);
      } catch { /* ignore */ }
    };
    document.addEventListener('yt-navigate-finish', () => setTimeout(check, 200));
    document.addEventListener('yt-player-updated', check);
    window.addEventListener('load', check);
    setInterval(check, 2000);
    setTimeout(check, 500);
    return;
  }

  // ---- Vimeo -----------------------------------------------------------------------------------
  if (is(/(^|\.)vimeo\.com$/)) {
    const sendCfg = (cfg) => { if (cfg?.request?.files) report([{ kind: 'vimeoConfig', site: 'vimeo', id: String(cfg.video?.id || location.pathname), config: cfg }]); };
    const tryWindow = () => { try { sendCfg(window.playerConfig); } catch { /* ignore */ } };
    tryWindow();
    document.addEventListener('DOMContentLoaded', tryWindow, { once: true });
    setTimeout(tryWindow, 2500);
    hookResponses((u) => /\/config(\?|$)|\/video\/\d+\/config/.test(u), (t) => { for (const o of parseJsonish(t)) sendCfg(o); });
  }

  // ---- Facebook / Instagram / Threads ----------------------------------------------------------
  if (is(/(^|\.)(facebook|instagram|threads)\.(com|net)$/)) {
    const site = /instagram/.test(host) ? 'instagram' : /threads/.test(host) ? 'threads' : 'facebook';
    const sent = new Set();
    const visit = (o) => {
      const out = [];
      const dash = o.video_dash_manifest || o.dash_manifest || o.manifest_xml || o.playlist;
      const thumb = o.preferred_thumbnail?.image?.uri || o.thumbnailImage?.uri || o.image_versions2?.candidates?.[0]?.url || o.display_url || null;
      const title = (o.title?.text || o.name || o.caption?.text || o.accessibility_caption || '').toString().slice(0, 120);
      const id = String(o.video_id || o.id || o.pk || o.code || '');
      const duration = o.playable_duration_in_ms ? o.playable_duration_in_ms / 1000 : (o.video_duration || o.length_in_second || null);
      if (typeof dash === 'string' && /<MPD[\s>]/.test(dash)) {
        out.push({ kind: 'dash', site, id: id || dash.slice(0, 200), manifestText: dash, title, thumbnail: thumb, duration });
      } else {
        const hd = o.playable_url_quality_hd || o.browser_native_hd_url || o.hd_src;
        const sd = o.playable_url || o.browser_native_sd_url || o.sd_src;
        const versions = Array.isArray(o.video_versions) ? o.video_versions : [];
        const variants = [];
        if (hd) variants.push({ url: hd, height: 720 });
        if (sd && sd !== hd) variants.push({ url: sd, height: 360 });
        for (const v of versions) if (v?.url) variants.push({ url: v.url, width: v.width, height: v.height });
        if (variants.length) out.push({ kind: 'file', site, id: id || variants[0].url.split('?')[0], title, thumbnail: thumb, duration, variants });
      }
      for (const m of out) {
        const k = `${m.kind}:${m.id}`;
        if (sent.has(k)) continue;
        sent.add(k);
        report([m]);
      }
    };
    const onText = (t) => { if (/video_dash_manifest|dash_manifest|playable_url|video_versions|browser_native/.test(t)) for (const o of parseJsonish(t)) walk(o, visit); };
    hookResponses((u) => /graphql|\/api\/v1\/|\/ajax\/|\/api\/graphql/.test(u), onText);
    scanInlineJson('script[type="application/json"]', (o) => walk(o, visit));
  }

  // ---- Twitter / X -----------------------------------------------------------------------------
  if (is(/(^|\.)(twitter|x)\.com$/)) {
    const sent = new Set();
    const visit = (o) => {
      const vi = o.video_info;
      if (!vi || !Array.isArray(vi.variants)) return;
      const id = String(o.id_str || o.media_key || o.media_url_https || '');
      if (sent.has(id)) return;
      sent.add(id);
      const variants = vi.variants.filter((v) => /mp4/.test(v.content_type || '')).map((v) => {
        const m = /\/(\d{2,4})x(\d{2,4})\//.exec(v.url);
        return { url: v.url, bitrate: v.bitrate, width: m ? +m[1] : null, height: m ? +m[2] : null, mime: 'video/mp4' };
      });
      const hls = vi.variants.find((v) => /mpegurl/i.test(v.content_type || ''));
      if (variants.length) report([{ kind: 'file', site: 'twitter', id, title: '', thumbnail: o.media_url_https || null, duration: vi.duration_millis ? vi.duration_millis / 1000 : null, variants }]);
      else if (hls) report([{ kind: 'hls', site: 'twitter', id, url: hls.url, thumbnail: o.media_url_https || null }]);
    };
    hookResponses((u) => /\/graphql\/|\/i\/api\//.test(u), (t) => { if (/video_info/.test(t)) for (const o of parseJsonish(t)) walk(o, visit); });
  }

  // ---- VK / VK Video ---------------------------------------------------------------------------
  if (is(/(^|\.)(vk\.com|vkvideo\.ru|vk\.ru)$/)) {
    const sent = new Set();
    const visit = (o) => {
      const keys = Object.keys(o).filter((k) => /^url(\d{3,4})$/.test(k) && typeof o[k] === 'string');
      const hls = o.hls || o.hls_ondemand || o.hls_live || o.live_playback_hls;
      if (!keys.length && !hls) return;
      const id = String(o.vid || o.video_id || `${o.oid}_${o.vid}`);
      if (sent.has(id)) return;
      sent.add(id);
      const title = (o.md_title || o.title || '').toString().replace(/<[^>]+>/g, '');
      const thumb = o.jpg || o.thumb || null;
      if (keys.length) {
        report([{ kind: 'file', site: 'vk', id, title, thumbnail: thumb, duration: o.duration || null, variants: keys.map((k) => ({ url: o[k], height: +k.slice(3) })) }]);
      } else if (typeof hls === 'string') {
        report([{ kind: 'hls', site: 'vk', id, url: hls, title, thumbnail: thumb }]);
      }
    };
    hookResponses((u) => /al_video\.php|act=show|video\.get|\/method\/video/.test(u), (t) => { if (/url\d{3}|hls/.test(t)) for (const o of parseJsonish(t.replace(/^<!--/, ''))) walk(o, visit); });
    const tryWin = () => { try { if (window.playerParams) walk(window.playerParams, visit); } catch { /* ignore */ } };
    setTimeout(tryWin, 1500);
  }

  // ---- OK.ru -----------------------------------------------------------------------------------
  if (is(/(^|\.)ok\.ru$/)) {
    const sent = new Set();
    const scan = () => {
      for (const el of document.querySelectorAll('[data-options]')) {
        try {
          const opt = JSON.parse(el.getAttribute('data-options'));
          let md = opt?.flashvars?.metadata;
          if (typeof md === 'string') md = JSON.parse(md);
          if (!md?.movie) continue;
          const id = String(md.movie.id || md.movie.contentId || '');
          if (sent.has(id)) continue;
          sent.add(id);
          const heights = { mobile: 144, lowest: 240, low: 360, sd: 480, hd: 720, full: 1080, quad: 1440, ultra: 2160 };
          const variants = (md.videos || []).filter((v) => v.url).map((v) => ({ url: v.url, height: heights[v.name] || null }));
          const base = { site: 'okru', id, title: md.movie.title || '', thumbnail: md.movie.poster || null, duration: +md.movie.duration || null };
          if (variants.length) report([{ ...base, kind: 'file', variants }]);
          else if (md.hlsManifestUrl || md.hlsMasterPlaylistUrl) report([{ ...base, kind: 'hls', url: md.hlsManifestUrl || md.hlsMasterPlaylistUrl }]);
        } catch { /* ignore */ }
      }
    };
    document.addEventListener('DOMContentLoaded', scan, { once: true });
    setTimeout(scan, 2000);
    setInterval(scan, 5000);
  }

  // ---- Bilibili --------------------------------------------------------------------------------
  if (is(/(^|\.)bilibili\.com$/)) {
    const sent = new Set();
    const fromPlayinfo = (pi) => {
      const dash = pi?.data?.dash || pi?.result?.dash || pi?.dash;
      if (!dash?.video?.length) return;
      const title = window.__INITIAL_STATE__?.videoData?.title || document.title.replace(/_哔哩哔哩.*$/, '');
      const id = String(window.__INITIAL_STATE__?.bvid || window.__INITIAL_STATE__?.videoData?.bvid || location.pathname) + `:${window.__INITIAL_STATE__?.p || ''}`;
      if (sent.has(id + dash.video.length)) return;
      sent.add(id + dash.video.length);
      report([{
        kind: 'av',
        site: 'bilibili',
        id,
        title,
        thumbnail: window.__INITIAL_STATE__?.videoData?.pic || null,
        duration: dash.duration || null,
        headers: [['Referer', 'https://www.bilibili.com/']],
        variants: dash.video.map((v) => ({ url: v.baseUrl || v.base_url, width: v.width, height: v.height, bitrate: v.bandwidth, codecs: v.codecs, mime: v.mimeType || v.mime_type, fps: parseFloat(v.frameRate || v.frame_rate) || null })),
        audio: (dash.audio || []).map((a) => ({ url: a.baseUrl || a.base_url, bitrate: a.bandwidth, codecs: a.codecs })),
      }]);
    };
    const tryWin = () => { try { if (window.__playinfo__) fromPlayinfo(window.__playinfo__); } catch { /* ignore */ } };
    document.addEventListener('DOMContentLoaded', tryWin, { once: true });
    setTimeout(tryWin, 2000);
    hookResponses((u) => /\/player\/(wbi\/)?playurl|\/pgc\/player\/web\/playurl/.test(u), (t) => { for (const o of parseJsonish(t)) fromPlayinfo(o); });
  }
})();
