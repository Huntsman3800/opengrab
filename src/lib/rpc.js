// Tiny RPC + event bus over runtime messaging.
//
//  expose('hub', { method(args...) {} })   — register handlers for a target in this context
//  call('engine', 'method', ...args)       — call a handler in whichever context exposes it
//  emit('event', data) / on('event', cb)   — fire-and-forget broadcast to every extension page
//
// When caller and handler live in the same context (Firefox background page hosts both the
// hub and the engine), calls are dispatched directly, because runtime.sendMessage never
// delivers a message back to the page that sent it.

import { api } from './api.js';

const handlers = Object.create(null);
const listeners = Object.create(null);

export function expose(target, methods) {
  handlers[target] = { ...(handlers[target] || {}), ...methods };
}

export function isLocal(target) {
  return !!handlers[target];
}

export async function call(target, method, ...args) {
  const local = handlers[target]?.[method];
  if (local) return local(...args);
  let res;
  try {
    res = await api.runtime.sendMessage({ __rpc: 1, target, method, args });
  } catch (e) {
    throw new Error(`RPC ${target}.${method} failed: ${e?.message || e}`);
  }
  if (res === undefined) throw new Error(`RPC ${target}.${method}: no handler`);
  if (res && res.__error) {
    const err = new Error(res.__error);
    if (res.name) err.name = res.name;
    throw err;
  }
  return res?.result;
}

export function emit(event, data) {
  for (const cb of listeners[event] || []) {
    try { cb(data); } catch (e) { console.error(e); }
  }
  try {
    const p = api.runtime.sendMessage({ __evt: 1, event, data });
    p?.catch?.(() => {});
  } catch { /* no receivers */ }
}

export function on(event, cb) {
  (listeners[event] ||= []).push(cb);
  return () => { listeners[event] = listeners[event].filter((x) => x !== cb); };
}

api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') return undefined;
  if (msg.__evt) {
    for (const cb of listeners[msg.event] || []) {
      try { cb(msg.data, sender); } catch (e) { console.error(e); }
    }
    return undefined;
  }
  if (!msg.__rpc) return undefined;
  const fn = handlers[msg.target]?.[msg.method];
  if (!fn) return undefined; // Not ours — let another context answer.
  Promise.resolve()
    .then(() => fn(...(msg.args || []), sender))
    .then(
      (result) => sendResponse({ result }),
      (e) => sendResponse({ __error: String(e?.message || e), name: e?.name }),
    );
  return true;
});
