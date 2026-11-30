// Cross-browser WebExtension API shim.
// Firefox exposes promise-based `browser.*`; Chrome/Edge MV3 expose promise-based `chrome.*`.

export const api = globalThis.browser ?? globalThis.chrome;

export const isFirefox = typeof globalThis.browser !== 'undefined' &&
  typeof api?.runtime?.getBrowserInfo === 'function';

/** chrome.action (MV3) or browserAction (Firefox MV2). */
export const action = api?.action ?? api?.browserAction;

/** contextMenus (Chrome) or menus (Firefox). */
export const menus = api?.menus ?? api?.contextMenus;

export function isMac() {
  return /Mac/i.test(globalThis.navigator?.platform ?? globalThis.navigator?.userAgentData?.platform ?? '');
}
