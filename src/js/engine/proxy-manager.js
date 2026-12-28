// Smart Proxy Manager — OPFS primary persistent cache + IndexedDB fallback
// Uses low-priority bounded concurrency so 200-400 photo background pre-rendering NEVER stalls foreground UI.
import { sharedWorkerPool } from './cull-manager.js';

const OPFS_DIR = 'sii_m5_proxies';
const IDB_NAME = 'sii_m5_proxy_db';
const IDB_STORE = 'proxies';

export const PROXY_MAX_DIM = { off: 0, std: 1280, fast: 800 };

function openIdb() {
  return new Promise((res, rej) => {
    const req = indexedDB.open(IDB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => res(req.result);
    req.onerror = () => rej(req.error);
  });
}

function safeKey(key) {
  return String(key).replace(/[^a-zA-Z0-9._-]/g, '_');
}

export class ProxyManager {
  constructor() {
    this.mode = 'std';
    this.backend = 'memory';
    this.opfsDir = null;
    this.idb = null;
    this.memMap = new Map();
  }

  async init() {
    if (navigator.storage?.getDirectory) {
      try {
        const root = await navigator.storage.getDirectory();
        this.opfsDir = await root.getDirectoryHandle(OPFS_DIR, { create: true });
        this.backend = 'OPFS';
        return;
      } catch {}
    }
    if (typeof indexedDB !== 'undefined') {
      try {
        this.idb = await openIdb();
        this.backend = 'IndexedDB';
        return;
      } catch {}
    }
    this.backend = 'Memory';
  }

  keyFor(photo, mode = this.mode) {
    const base = photo.cacheKey || `${photo.name}_${photo.file?.size || 0}_${photo.file?.lastModified || 0}`;
    return safeKey(`${base}_${mode}`);
  }

  async get(photo, mode = this.mode) {
    if (mode === 'off') return null;
    const key = this.keyFor(photo, mode);
    if (this.opfsDir) {
      try {
        const fh = await this.opfsDir.getFileHandle(key);
        return await fh.getFile();
      } catch {
        return null;
      }
    }
    if (this.idb) {
      return new Promise((res) => {
        const tx = this.idb.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(key);
        req.onsuccess = () => res(req.result || null);
        req.onerror = () => res(null);
      });
    }
    return this.memMap.get(key) || null;
  }

  async put(photo, blob, mode = this.mode) {
    const key = this.keyFor(photo, mode);
    if (this.opfsDir) {
      try {
        const fh = await this.opfsDir.getFileHandle(key, { create: true });
        const writable = await fh.createWritable();
        await writable.write(blob);
        await writable.close();
        return;
      } catch {}
    }
    if (this.idb) {
      return new Promise((res) => {
        const tx = this.idb.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(blob, key);
        tx.oncomplete = () => res();
        tx.onerror = () => res();
      });
    }
    this.memMap.set(key, blob);
  }

  async generateOne(photo, mode = this.mode, priority = 'low') {
    const maxDim = PROXY_MAX_DIM[mode] || 1280;
    if (maxDim <= 0) return null;
    const srcBlob = photo.file || (await fetch(photo.src).then((r) => r.blob()));
    let proxyBlob;
    if (sharedWorkerPool.supported) {
      const res = await sharedWorkerPool.run(
        { type: 'proxy', id: photo.id, blob: srcBlob, maxDim, quality: mode === 'fast' ? 0.78 : 0.85 },
        priority
      );
      proxyBlob = res.blob;
    } else {
      const bmp = await createImageBitmap(srcBlob);
      const sc = Math.min(1, maxDim / Math.max(bmp.width, bmp.height));
      const c = document.createElement('canvas');
      c.width = Math.max(16, Math.round(bmp.width * sc));
      c.height = Math.max(16, Math.round(bmp.height * sc));
      c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
      bmp.close();
      proxyBlob = await new Promise((r) => c.toBlob(r, 'image/jpeg', mode === 'fast' ? 0.78 : 0.85));
    }
    await this.put(photo, proxyBlob, mode);
    return proxyBlob;
  }

  /**
   * Low-priority bounded background pre-renderer (leaves CPU headroom for foreground grading/culling).
   */
  async buildAll(photos, mode, onProgress, abortSignal) {
    if (mode === 'off') return { done: 0, total: photos.length };
    let done = 0;
    let nextIdx = 0;
    const total = photos.length;
    const concurrency = Math.max(1, Math.min(2, sharedWorkerPool.size - 1));

    async function workerLoop(selfMgr) {
      while (nextIdx < total) {
        if (abortSignal?.aborted) return;
        await sharedWorkerPool.waitIfBusy();
        if (abortSignal?.aborted) return;
        const p = photos[nextIdx++];
        if (!p) continue;
        const existing = await selfMgr.get(p, mode);
        if (!existing) {
          try { await selfMgr.generateOne(p, mode, 'low'); } catch {}
        }
        done++;
        if (onProgress && !abortSignal?.aborted) onProgress(done, total);
        // Yield politely so foreground scrolling/dragging stays locked at 60fps
        await new Promise((r) => setTimeout(r, 16));
      }
    }

    await Promise.all(Array.from({ length: concurrency }, () => workerLoop(this)));
    return { done, total };
  }

  async getStats() {
    let count = 0;
    let bytes = 0;
    if (this.opfsDir) {
      try {
        for await (const [, handle] of this.opfsDir.entries()) {
          if (handle.kind === 'file') {
            const f = await handle.getFile();
            count++;
            bytes += f.size;
          }
        }
        return { count, bytes, backend: this.backend };
      } catch {}
    }
    if (this.idb) {
      return new Promise((res) => {
        const tx = this.idb.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).openCursor();
        req.onsuccess = (e) => {
          const cur = e.target.result;
          if (cur) {
            count++;
            bytes += cur.value?.size || 0;
            cur.continue();
          } else {
            res({ count, bytes, backend: this.backend });
          }
        };
        req.onerror = () => res({ count: 0, bytes: 0, backend: this.backend });
      });
    }
    for (const v of this.memMap.values()) { count++; bytes += v.size || 0; }
    return { count, bytes, backend: this.backend };
  }

  async clear() {
    this.memMap.clear();
    if (this.opfsDir) {
      try {
        const names = [];
        for await (const [name] of this.opfsDir.entries()) names.push(name);
        await Promise.all(names.map((n) => this.opfsDir.removeEntry(n)));
      } catch {}
    }
    if (this.idb) {
      await new Promise((res) => {
        const tx = this.idb.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).clear();
        tx.oncomplete = () => res();
        tx.onerror = () => res();
      });
    }
  }
}

export function fmtBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 MB';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
