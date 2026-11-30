// Temporary storage for downloads in progress. Uses the Origin Private File System (disk) when
// available so multi-gigabyte downloads don't sit in RAM; falls back to in-memory Blobs.

const DIR = 'opengrab-tmp';
let available = null;

export function tempPath(name) {
  return `${DIR}/${name.replace(/[^\w.-]/g, '_')}`;
}

async function dirHandle(create = true) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIR, { create });
}

/** Checks once whether OPFS writing works; concurrent callers share the same check. */
export function opfsAvailable() {
  available ||= (async () => {
    try {
      if (!navigator.storage?.getDirectory) return false;
      const d = await dirHandle(true);
      const name = `.probe-${Math.random().toString(36).slice(2)}`;
      const fh = await d.getFileHandle(name, { create: true });
      if (typeof fh.createWritable !== 'function') return false;
      const w = await fh.createWritable();
      await w.write(new Uint8Array([1]));
      await w.close();
      await d.removeEntry(name).catch(() => {});
      return true;
    } catch {
      return false;
    }
  })();
  return available;
}

export async function getTempFile(path) {
  const root = await navigator.storage.getDirectory();
  const parts = path.split('/');
  let d = root;
  for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
  const fh = await d.getFileHandle(parts[parts.length - 1]);
  return fh.getFile();
}

export async function removeTemp(path) {
  try {
    const root = await navigator.storage.getDirectory();
    const parts = path.split('/');
    let d = root;
    for (const p of parts.slice(0, -1)) d = await d.getDirectoryHandle(p);
    await d.removeEntry(parts[parts.length - 1]);
  } catch { /* already gone */ }
}

/** Removes leftovers from previous sessions (crash, browser closed mid-download). */
export async function clearAllTemp(keep = new Set()) {
  try {
    const d = await dirHandle(true);
    for await (const [name] of d.entries()) {
      if (keep.has(`${DIR}/${name}`)) continue;
      try { await d.removeEntry(name); } catch { /* in use */ }
    }
  } catch { /* no OPFS */ }
}

/** Sequential writer producing a Blob/File at the end. */
export class TempFile {
  constructor(name) {
    this.name = name;
    this.path = tempPath(name);
    this.size = 0;
    this.parts = null;
    this.writer = null;
    this.closed = false;
  }

  static async create(name) {
    const t = new TempFile(name);
    if (await opfsAvailable()) {
      try {
        const d = await dirHandle(true);
        const fh = await d.getFileHandle(t.path.slice(DIR.length + 1), { create: true });
        t.writer = await fh.createWritable({ keepExistingData: false });
      } catch {
        t.writer = null;
      }
    }
    if (!t.writer) t.parts = [];
    return t;
  }

  async write(chunk) {
    if (this.closed) throw new Error('TempFile closed');
    const size = chunk.size ?? chunk.byteLength;
    if (this.writer) await this.writer.write(chunk);
    else this.parts.push(chunk instanceof Blob ? chunk : new Blob([chunk]));
    this.size += size;
  }

  /** Finishes writing and returns the data as a Blob (disk-backed File when using OPFS). */
  async close() {
    if (this.closed) return this.result;
    this.closed = true;
    if (this.writer) {
      await this.writer.close();
      this.result = await getTempFile(this.path);
    } else {
      this.result = new Blob(this.parts);
      this.parts = null;
    }
    return this.result;
  }

  async discard() {
    try {
      if (this.writer && !this.closed) await this.writer.abort();
    } catch { /* ignore */ }
    this.closed = true;
    this.parts = null;
    this.result = null;
    if (this.writer) await removeTemp(this.path);
  }
}
