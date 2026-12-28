// Multi-core Web Worker for off-thread Smart Culling analysis, 160px micro-thumbnail generation & Smart Proxy encoding

// Precompute 32x32 -> 8x8 DCT basis for perceptual hashing (pHash)
const DCT_N = 32;
const DCT_K = 8;
const COS_TABLE = Array.from({ length: DCT_K }, (_, u) =>
  Float32Array.from({ length: DCT_N }, (_, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * DCT_N)))
);

function computePHash(gray32) {
  const dct = new Float32Array(DCT_K * DCT_K);
  for (let u = 0; u < DCT_K; u++) {
    const cu = COS_TABLE[u];
    for (let v = 0; v < DCT_K; v++) {
      const cv = COS_TABLE[v];
      let sum = 0;
      for (let y = 0; y < DCT_N; y++) {
        const wy = cv[y];
        const row = y * DCT_N;
        for (let x = 0; x < DCT_N; x++) sum += gray32[row + x] * cu[x] * wy;
      }
      dct[v * DCT_K + u] = sum;
    }
  }
  const vals = [];
  for (let i = 1; i < 64; i++) vals.push(dct[i]);
  vals.sort((a, b) => a - b);
  const med = vals[31];
  let hi = 0;
  let lo = 0;
  for (let i = 0; i < 32; i++) if (dct[i] > med) hi |= (1 << i);
  for (let i = 32; i < 64; i++) if (dct[i] > med) lo |= (1 << (i - 32));
  return [hi >>> 0, lo >>> 0];
}

function analyzePixels(imageData) {
  const w = imageData.width;
  const h = imageData.height;
  const d = imageData.data;
  const luma = new Float32Array(w * h);
  let highClip = 0, lowClip = 0;
  let sumR = 0, sumG = 0, sumB = 0;
  const hist = new Uint32Array(256);

  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    luma[p] = y;
    sumR += r; sumG += g; sumB += b;
    const yi = Math.max(0, Math.min(255, Math.round(y)));
    hist[yi]++;
    if (yi >= 251) highClip++;
    if (yi <= 5) lowClip++;
  }

  const total = Math.max(1, w * h);
  let acc = 0, medianLuma = 128;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    if (acc >= total * 0.5) { medianLuma = i; break; }
  }

  // Tile-based Laplacian variance (top 28% tiles, center-weighted to avoid shallow-DOF bokeh penalty)
  const tile = 8;
  const tilesX = Math.max(1, Math.floor((w - 2) / tile));
  const tilesY = Math.max(1, Math.floor((h - 2) / tile));
  const tileScores = [];
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      let s1 = 0, s2 = 0, cnt = 0;
      const sx = 1 + tx * tile;
      const sy = 1 + ty * tile;
      for (let y = sy; y < sy + tile; y++) {
        const row = y * w;
        for (let x = sx; x < sx + tile; x++) {
          const lap = luma[row + x - w] + luma[row + x + w] + luma[row + x - 1] + luma[row + x + 1] - 4 * luma[row + x];
          s1 += lap;
          s2 += lap * lap;
          cnt++;
        }
      }
      const mean = s1 / cnt;
      const variance = Math.max(0, s2 / cnt - mean * mean);
      const dx = (tx + 0.5) / tilesX - 0.5;
      const dy = (ty + 0.5) / tilesY - 0.5;
      const centerProx = Math.max(0, 1 - Math.hypot(dx, dy) * 1.45);
      tileScores.push(variance * (1 + 0.35 * centerProx));
    }
  }
  tileScores.sort((a, b) => b - a);
  const topN = Math.max(1, Math.floor(tileScores.length * 0.28));
  let sharpAcc = 0;
  for (let i = 0; i < topN; i++) sharpAcc += tileScores[i];
  const rawSharp = sharpAcc / topN;
  const sharp = Math.max(15, Math.min(99, Math.round(18 + 81 * (1 - Math.exp(-rawSharp / 420)))));

  // Downsample to 32x32 grayscale for DCT pHash
  const gray32 = new Float32Array(DCT_N * DCT_N);
  for (let gy = 0; gy < DCT_N; gy++) {
    const sy = Math.min(h - 1, Math.floor((gy / DCT_N) * h));
    for (let gx = 0; gx < DCT_N; gx++) {
      const sx = Math.min(w - 1, Math.floor((gx / DCT_N) * w));
      gray32[gy * DCT_N + gx] = luma[sy * w + sx];
    }
  }
  const pHash = computePHash(gray32);

  return {
    sharp,
    highClipPct: Number(((highClip / total) * 100).toFixed(1)),
    lowClipPct: Number(((lowClip / total) * 100).toFixed(1)),
    medianLuma,
    meanRGB: [sumR / total, sumG / total, sumB / total],
    pHash,
  };
}

// Reusable tiny OffscreenCanvas for 160px micro-thumbnails
let thumbCanvas = null;
let thumbCtx = null;

async function encodeThumbFromCanvas(srcCanvas, srcW, srcH) {
  const maxT = 160;
  const sc = Math.min(1, maxT / Math.max(srcW, srcH));
  const tw = Math.max(16, Math.round(srcW * sc));
  const th = Math.max(16, Math.round(srcH * sc));
  if (!thumbCanvas) {
    thumbCanvas = new OffscreenCanvas(tw, th);
    thumbCtx = thumbCanvas.getContext('2d');
  } else if (thumbCanvas.width !== tw || thumbCanvas.height !== th) {
    thumbCanvas.width = tw;
    thumbCanvas.height = th;
  }
  thumbCtx.clearRect(0, 0, tw, th);
  thumbCtx.drawImage(srcCanvas, 0, 0, tw, th);
  try {
    return await thumbCanvas.convertToBlob({ type: 'image/webp', quality: 0.72 });
  } catch {
    return await thumbCanvas.convertToBlob({ type: 'image/jpeg', quality: 0.72 });
  }
}

self.onmessage = async (e) => {
  const { jobId, type, id, blob, maxDim = 512, quality = 0.84 } = e.data;
  try {
    const bitmap = await createImageBitmap(blob);
    const bw = bitmap.width;
    const bh = bitmap.height;
    const scale = Math.min(1, maxDim / Math.max(bw, bh));
    const tw = Math.max(16, Math.round(bw * scale));
    const th = Math.max(16, Math.round(bh * scale));

    const canvas = new OffscreenCanvas(tw, th);
    const ctx = canvas.getContext('2d', { willReadFrequently: type === 'analyze' });
    ctx.drawImage(bitmap, 0, 0, tw, th);
    bitmap.close();

    if (type === 'analyze') {
      const data = ctx.getImageData(0, 0, tw, th);
      const stats = analyzePixels(data);
      const thumbBlob = await encodeThumbFromCanvas(canvas, tw, th).catch(() => null);
      self.postMessage({ jobId, type, id, ok: true, stats, thumbBlob, width: bw, height: bh });
    } else if (type === 'proxy') {
      let outBlob;
      try {
        outBlob = await canvas.convertToBlob({ type: 'image/webp', quality });
      } catch {
        outBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
      }
      self.postMessage({ jobId, type, id, ok: true, blob: outBlob, width: tw, height: th });
    }
  } catch (err) {
    self.postMessage({ jobId, type, id, ok: false, error: err?.message || String(err) });
  }
};
