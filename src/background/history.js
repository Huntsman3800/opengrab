// Opt-in download history, stored only on this computer (storage.local).

import { api } from '../lib/api.js';
import { getSettings } from '../lib/settings.js';

const MAX = 5000;

// Read-modify-write updates run one at a time, so downloads finishing together can't drop
// each other's entries.
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn);
  queue = run.catch(() => {});
  return run;
}

export async function getHistory() {
  const { history } = await api.storage.local.get('history');
  return Array.isArray(history) ? history : [];
}

export function addHistory(entry) {
  return serial(async () => {
    const s = await getSettings();
    if (!s.historyEnabled) return;
    // A retried download replaces its earlier entry instead of duplicating it.
    const list = (await getHistory()).filter((x) => x.id !== entry.id);
    list.unshift({ ...entry, at: Date.now() });
    if (list.length > MAX) list.length = MAX;
    await api.storage.local.set({ history: list });
  });
}

export function deleteHistory(id) {
  return serial(async () => {
    const list = (await getHistory()).filter((x) => x.id !== id);
    await api.storage.local.set({ history: list });
  });
}

export function clearHistory() {
  return serial(() => api.storage.local.set({ history: [] }));
}

export function pruneHistory() {
  return serial(async () => {
    const s = await getSettings();
    if (!s.historyDays) return;
    const cutoff = Date.now() - s.historyDays * 86400e3;
    const list = await getHistory();
    const kept = list.filter((x) => x.at >= cutoff);
    if (kept.length !== list.length) await api.storage.local.set({ history: kept });
  });
}
