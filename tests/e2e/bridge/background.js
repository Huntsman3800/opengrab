// TEST BUILDS ONLY (dist/*-test). Lets the test harness call a few browser APIs.
const api = globalThis.browser ?? globalThis.chrome;
const ALLOWED = {
  tabs: ['query'],
  downloads: ['search'],
  browserAction: ['getPopup'],
  'storage.local': ['get', 'set', 'remove'],
};
api.runtime.onMessage.addListener((m, sender) => {
  const req = m && m.__ogtestApi;
  if (!req || !sender.url?.startsWith('http://127.0.0.1')) return undefined;
  if (!ALLOWED[req.ns]?.includes(req.fn)) return Promise.resolve({ __error: 'not allowed' });
  const target = req.ns.split('.').reduce((o, k) => o?.[k], api);
  return target[req.fn](...(req.args || []));
});
