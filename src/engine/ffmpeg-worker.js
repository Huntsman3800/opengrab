// Module worker hosting the FFmpeg WebAssembly core.
//
// Inputs are mounted read-only with WORKERFS (no copy into wasm memory). The output is written
// through a tiny custom filesystem straight into an OPFS file via a SyncAccessHandle, so the
// result never has to fit inside the 2 GB wasm heap. Without OPFS we fall back to MEMFS.

import createFFmpegCore from '../vendor/ffmpeg/ffmpeg-core.js';

let corePromise = null;

function loadCore() {
  if (corePromise) return corePromise;
  const coreURL = new URL('../vendor/ffmpeg/ffmpeg-core.js', import.meta.url).href;
  const wasmURL = new URL('../vendor/ffmpeg/ffmpeg-core.wasm', import.meta.url).href;
  corePromise = createFFmpegCore({
    mainScriptUrlOrBlob: `${coreURL}#${btoa(JSON.stringify({ wasmURL, workerURL: '' }))}`,
  });
  return corePromise;
}

// ---- OPFS-backed output filesystem ---------------------------------------------------------

function makeOutFs(FS, handles) {
  const S_IFDIR = 16384;
  const ops = {};
  const OUTFS = {
    mount() {
      return OUTFS.createNode(null, '/', S_IFDIR | 0o777, 0);
    },
    createNode(parent, name, mode, dev) {
      const node = FS.createNode(parent, name, mode, dev);
      node.node_ops = ops.node;
      node.stream_ops = ops.stream;
      node.timestamp = Date.now();
      if (!FS.isDir(mode)) {
        node.handle = handles[name];
        if (!node.handle) throw new FS.ErrnoError(63); // EPERM: only pre-registered outputs may be created
      }
      return node;
    },
  };
  ops.node = {
    getattr(node) {
      const size = node.handle ? node.handle.getSize() : 4096;
      const t = new Date(node.timestamp);
      return { dev: 1, ino: node.id, mode: node.mode, nlink: 1, uid: 0, gid: 0, rdev: 0, size, atime: t, mtime: t, ctime: t, blksize: 4096, blocks: Math.ceil(size / 4096) };
    },
    setattr(node, attr) {
      if (attr.timestamp !== undefined) node.timestamp = attr.timestamp;
      if (attr.size !== undefined && node.handle) node.handle.truncate(attr.size);
    },
    lookup() { throw new FS.ErrnoError(44); },
    mknod(parent, name, mode, dev) { return OUTFS.createNode(parent, name, mode, dev); },
    rename() { throw new FS.ErrnoError(63); },
    unlink() { /* the OPFS file is managed by the engine */ },
    rmdir() { throw new FS.ErrnoError(63); },
    readdir() { return ['.', '..']; },
    symlink() { throw new FS.ErrnoError(63); },
  };
  ops.stream = {
    read(stream, buffer, offset, length, position) {
      return stream.node.handle.read(buffer.subarray(offset, offset + length), { at: position });
    },
    write(stream, buffer, offset, length, position) {
      return stream.node.handle.write(buffer.subarray(offset, offset + length), { at: position });
    },
    llseek(stream, offset, whence) {
      let pos = offset;
      if (whence === 1) pos += stream.position;
      else if (whence === 2) pos += stream.node.handle.getSize();
      if (pos < 0) throw new FS.ErrnoError(28);
      return pos;
    },
    fsync(stream) { stream.node.handle.flush(); },
  };
  return OUTFS;
}

async function opfsHandle(path) {
  const root = await navigator.storage.getDirectory();
  const parts = path.split('/');
  let dir = root;
  for (const p of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(p, { create: true });
  const fh = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  return fh.createSyncAccessHandle();
}

let mountCounter = 0;

async function run({ id, args, inputs, output, duration }) {
  const c = await loadCore();
  const { FS } = c;
  const logs = [];
  const n = ++mountCounter;
  const inDir = `/in${n}`;
  const outDir = `/out${n}`;
  let handle = null;
  let usedOpfs = false;

  c.setLogger(({ message }) => {
    logs.push(message);
    if (logs.length > 400) logs.splice(0, logs.length - 400);
    const m = /time=\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
    if (m && duration) {
      const t = +m[1] * 3600 + +m[2] * 60 + +m[3];
      postMessage({ type: 'progress', id, ratio: Math.min(1, t / duration) });
    }
  });
  c.setProgress(() => {});

  try {
    FS.mkdir(inDir);
    FS.mount(FS.filesystems.WORKERFS, { blobs: inputs.map((x) => ({ name: x.name, data: x.blob })) }, inDir);
    FS.mkdir(outDir);
    if (output.opfsPath) {
      try {
        handle = await opfsHandle(output.opfsPath);
        handle.truncate(0);
        FS.mount(makeOutFs(FS, { [output.name]: handle }), {}, outDir);
        usedOpfs = true;
      } catch (e) {
        logs.push(`[opengrab] OPFS output unavailable (${e.message}); using memory`);
        try { handle?.close(); } catch { /* ignore */ }
        handle = null;
      }
    }
    const realArgs = args.map((a) => a.replaceAll('{in}', inDir).replaceAll('{out}', outDir));
    c.reset();
    const ret = c.exec(...realArgs);
    let data = null;
    if (ret === 0 && !usedOpfs) {
      data = FS.readFile(`${outDir}/${output.name}`);
    }
    let size = 0;
    if (handle) { handle.flush(); size = handle.getSize(); handle.close(); handle = null; }
    else if (data) size = data.byteLength;
    try { FS.unmount(inDir); FS.rmdir(inDir); } catch { /* ignore */ }
    try {
      if (usedOpfs) FS.unmount(outDir); else FS.unlink(`${outDir}/${output.name}`);
      FS.rmdir(outDir);
    } catch { /* ignore */ }
    const msg = { type: 'done', id, ret, logs: logs.slice(-60), opfs: usedOpfs, size };
    if (data) {
      msg.data = data;
      postMessage(msg, [data.buffer]);
    } else {
      postMessage(msg);
    }
  } catch (e) {
    try { handle?.close(); } catch { /* ignore */ }
    postMessage({ type: 'done', id, ret: -1, error: String(e?.message || e), logs: logs.slice(-60) });
  }
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type === 'run') run(msg);
  else if (msg.type === 'warmup') loadCore().then(() => postMessage({ type: 'ready' }), (err) => postMessage({ type: 'error', error: String(err) }));
};
