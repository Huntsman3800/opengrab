// TEST BUILDS ONLY (dist/*-test). Relays calls from the local test harness page to the extension.
(() => {
  const api = globalThis.browser ?? globalThis.chrome;
  window.addEventListener('message', async (e) => {
    if (e.source !== window || location.hostname !== '127.0.0.1') return;
    const req = e.data && e.data.__ogtest;
    if (!req) return;
    let result;
    try {
      result = await api.runtime.sendMessage(req.api ? { __ogtestApi: req.api } : req.msg);
    } catch (err) {
      result = { __error: String(err && err.message || err) };
    }
    window.postMessage({ __ogtestReply: { id: req.id, result: JSON.parse(JSON.stringify(result ?? null)) } }, location.origin);
  });
})();
