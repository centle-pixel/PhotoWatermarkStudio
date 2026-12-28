// Multi-core Culling & Proxy Worker pool manager
// Features: priority queue (high / normal / low), foreground yield gate (never starves UI),
// bounded concurrency for 200-400 photo rolls, 160px micro-thumbnail attachment & Hamming burst grouping.

function popcount32(x) {
  x = x >>> 0;
  x = x - ((x >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24;
}

export function hammingDistance64(hA, hB) {
  if (!hA || !hB) return 64;
  return popcount32(hA[0] ^ hB[0]) + popcount32(hA[1] ^ hB[1]);
}

export class WorkerPool {
  constructor(size) {
    const isMob = typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');
    const defaultSize = isMob ? 2 : Math.min(Math.max(2, (navigator.hardwareConcurrency || 4) - 1), 4);
    this.size = size || defaultSize;
    this.size = size;
    this.workers = [];
    this.queue = [];       // high & normal priority
    this.lowQueue = [];    // background proxy generation (yields to foreground)
    this.pending = new Map();
    this.nextJobId = 1;
    this.fgBusy = false;
    this._fgTimer = null;
    this._waiters = [];
    this.supported = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined';

    if (this.supported) {
      try {
        for (let i = 0; i < size; i++) {
          const w = new Worker('src/js/workers/cull-worker.js', { type: 'module' });
          const slot = { worker: w, busy: false };
          w.onmessage = (e) => {
            slot.busy = false;
            const job = this.pending.get(e.data.jobId);
            if (job) {
              this.pending.delete(e.data.jobId);
              if (e.data.ok) job.resolve(e.data);
              else job.reject(new Error(e.data.error || 'Worker job failed'));
            }
            this._drain();
          };
          w.onerror = () => {
            slot.busy = false;
            this._drain();
          };
          this.workers.push(slot);
        }
      } catch {
        this.supported = false;
        this.workers = [];
      }
    }
  }

  /**
   * Signals foreground interaction (slider drag / photo switch).
   * Low-priority background jobs pause cleanly and resume 140ms after interaction settles.
   */
  setForegroundBusy(busy) {
    clearTimeout(this._fgTimer);
    if (busy) {
      this.fgBusy = true;
    } else {
      this._fgTimer = setTimeout(() => {
        this.fgBusy = false;
        const ws = this._waiters.splice(0);
        ws.forEach((fn) => fn());
        this._drain();
      }, 140);
    }
  }

  waitIfBusy() {
    if (!this.fgBusy) return Promise.resolve();
    return new Promise((res) => this._waiters.push(res));
  }

  /**
   * @param {object} payload
   * @param {'high'|'normal'|'low'} priority
   */
  run(payload, priority = 'normal') {
    if (!this.supported) return Promise.reject(new Error('OffscreenCanvas Worker unavailable'));
    return new Promise((resolve, reject) => {
      const jobId = this.nextJobId++;
      this.pending.set(jobId, { resolve, reject });
      const item = { jobId, payload };
      if (priority === 'high') this.queue.unshift(item);
      else if (priority === 'low') this.lowQueue.push(item);
      else this.queue.push(item);
      this._drain();
    });
  }

  _drain() {
    for (const slot of this.workers) {
      if (slot.busy) continue;
      let item = null;
      if (this.queue.length > 0) {
        item = this.queue.shift();
      } else if (!this.fgBusy && this.lowQueue.length > 0) {
        item = this.lowQueue.shift();
      }
      if (!item) break;
      slot.busy = true;
      slot.worker.postMessage({ jobId: item.jobId, ...item.payload });
    }
  }
}

export const sharedWorkerPool = new WorkerPool();

/**
 * Fallback analyzer when OffscreenCanvas Worker is unavailable.
 */
async function analyzeFallback(blob) {
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise((res, rej) => {
      const im = new Image();
      im.onload = () => res(im);
      im.onerror = rej;
      im.src = url;
    });
    const sc = Math.min(1, 320 / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(16, Math.round(img.naturalWidth * sc));
    const h = Math.max(16, Math.round(img.naturalHeight * sc));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);
    const d = ctx.getImageData(0, 0, w, h).data;
    let hi = 0, lo = 0, sr = 0, sg = 0, sb = 0, total = w * h;
    for (let i = 0; i < d.length; i += 4) {
      sr += d[i]; sg += d[i + 1]; sb += d[i + 2];
      const y = 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
      if (y >= 251) hi++;
      if (y <= 5) lo++;
    }
    const thumbBlob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.72));
    return {
      stats: { sharp: 78, highClipPct: +((hi / total) * 100).toFixed(1), lowClipPct: +((lo / total) * 100).toFixed(1), medianLuma: 128, meanRGB: [sr / total, sg / total, sb / total], pHash: null },
      thumbBlob,
      width: img.naturalWidth,
      height: img.naturalHeight,
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Bounded-concurrency photo analyzer (safe for 200-400+ photo rolls without flooding queues or memory).
 */
export async function analyzePhotos(photos, onProgress, abortSignal) {
  let done = 0;
  let nextIdx = 0;
  const total = photos.length;
  const t0 = performance.now();
  const concurrency = Math.max(1, Math.min(sharedWorkerPool.size, total || 1));

  async function workerLoop() {
    while (nextIdx < total) {
      if (abortSignal?.aborted) return;
      await sharedWorkerPool.waitIfBusy();
      if (abortSignal?.aborted) return;
      const idx = nextIdx++;
      const p = photos[idx];
      if (!p) continue;
      try {
        const blob = p.file || (await fetch(p.src).then((r) => r.blob()));
        let res;
        if (sharedWorkerPool.supported) {
          res = await sharedWorkerPool.run({ type: 'analyze', id: p.id, blob, maxDim: 512 }, 'normal');
        } else {
          res = await analyzeFallback(blob);
        }
        p.sharp = res.stats.sharp;
        p.highClipPct = res.stats.highClipPct;
        p.lowClipPct = res.stats.lowClipPct;
        p.high = `${res.stats.highClipPct}%`;
        p.low = `${res.stats.lowClipPct}%`;
        p.medianLuma = res.stats.medianLuma;
        p.meanRGB = res.stats.meanRGB;
        p.pHash = res.stats.pHash;
        if (res.thumbBlob) {
          if (p.thumbSrc?.startsWith('blob:')) URL.revokeObjectURL(p.thumbSrc);
          p.thumbSrc = URL.createObjectURL(res.thumbBlob);
        } else if (!p.thumbSrc && p.src) {
          p.thumbSrc = p.src;
        }
        if (!p.naturalWidth) p.naturalWidth = res.width;
        if (!p.naturalHeight) p.naturalHeight = res.height;
      } catch {
        if (!p.thumbSrc && p.src) p.thumbSrc = p.src;
      }
      done++;
      if (onProgress && !abortSignal?.aborted) onProgress(done, total, p, idx, (performance.now() - t0) / 1000);
      // Brief yield so UI events stay crisp on huge rolls
      if (done % 6 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => workerLoop()));
  if (abortSignal?.aborted) return { burstCount: 0, elapsedSec: (performance.now() - t0) / 1000, aborted: true };

  const burstCount = computeBurstGroups(photos);
  return { burstCount, elapsedSec: (performance.now() - t0) / 1000, aborted: false };
}

export function computeBurstGroups(photos) {
  photos.forEach((p) => { p.burst = 0; p.best = false; });
  let burstId = 0;
  let i = 0;

  while (i < photos.length) {
    const grp = [photos[i]];
    let j = i + 1;
    while (j < photos.length) {
      const a = photos[j - 1];
      const b = photos[j];
      const hasTime = a.exif?.timestamp && b.exif?.timestamp;
      const dtOk = hasTime ? Math.abs(b.exif.timestamp - a.exif.timestamp) <= 8000 : true;
      const dist = hammingDistance64(a.pHash, b.pHash);
      const hashOk = a.pHash && b.pHash ? dist <= 13 : false;
      if (dtOk && hashOk) {
        grp.push(b);
        j++;
      } else {
        break;
      }
    }
    if (grp.length > 1) {
      burstId++;
      let best = grp[0];
      for (const g of grp) {
        g.burst = burstId;
        if ((g.sharp || 0) > (best.sharp || 0)) best = g;
      }
      best.best = true;
    }
    i = j;
  }
  return burstId;
}
