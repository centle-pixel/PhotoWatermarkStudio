// CIE Lab ColorMatch (Reinhard color transfer + smooth CDF tone matching + skin-tone guard)
import { LUT_SIZE, packLut3DTo2D } from './lut-cube.js';

function srgbToLinear(c) {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}
function linearToSrgb(c) {
  if (c <= 0) return 0;
  return c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

export function srgbToLab(r, g, b) {
  const rl = srgbToLinear(r);
  const gl = srgbToLinear(g);
  const bl = srgbToLinear(b);
  // D65 XYZ
  let x = (0.4124564 * rl + 0.3575761 * gl + 0.1804375 * bl) / 0.95047;
  let y = 0.2126729 * rl + 0.7151522 * gl + 0.0721750 * bl;
  let z = (0.0193339 * rl + 0.1191920 * gl + 0.9503041 * bl) / 1.08883;

  const f = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
  x = f(x); y = f(y); z = f(z);
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

export function labToSrgb(L, a, b) {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const inv = (t) => {
    const t3 = t * t * t;
    return t3 > 0.008856 ? t3 : (t - 16 / 116) / 7.787;
  };
  const x = inv(fx) * 0.95047;
  const y = inv(fy);
  const z = inv(fz) * 1.08883;
  const rl = 3.2404542 * x - 1.5371385 * y - 0.4985314 * z;
  const gl = -0.9692660 * x + 1.8760108 * y + 0.0415560 * z;
  const bl = 0.0556434 * x - 0.2040259 * y + 1.0572252 * z;
  return [
    Math.max(0, Math.min(1, linearToSrgb(rl))),
    Math.max(0, Math.min(1, linearToSrgb(gl))),
    Math.max(0, Math.min(1, linearToSrgb(bl))),
  ];
}

function toHex(r, g, b) {
  const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${h(r)}${h(g)}${h(b)}`;
}

/**
 * Analyzes an ImageData (typically ~160px wide thumbnail) into CIE Lab mean/std,
 * 256-bin luminance CDF, and a 5-color swatch palette sorted dark -> bright.
 */
export function analyzeImageColorStats(imageData) {
  const d = imageData.data;
  const stride = Math.max(1, Math.floor(d.length / 4 / 8000)) * 4;
  let count = 0;
  let sL = 0, sa = 0, sb = 0;
  let qL = 0, qa = 0, qb = 0;
  const hist = new Uint32Array(256);

  // 5 luminance buckets for representative palette strip
  const buckets = Array.from({ length: 5 }, () => ({ r: 0, g: 0, b: 0, n: 0 }));

  for (let i = 0; i < d.length; i += stride) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const [L, a, bb] = srgbToLab(r / 255, g / 255, b / 255);
    sL += L; sa += a; sb += bb;
    qL += L * L; qa += a * a; qb += bb * bb;
    const bin = Math.max(0, Math.min(255, Math.round((L / 100) * 255)));
    hist[bin]++;
    const bi = Math.max(0, Math.min(4, Math.floor((L / 100) * 5)));
    buckets[bi].r += r; buckets[bi].g += g; buckets[bi].b += b; buckets[bi].n++;
    count++;
  }
  const n = Math.max(1, count);
  const mL = sL / n, ma = sa / n, mb = sb / n;
  const stdL = Math.sqrt(Math.max(4, qL / n - mL * mL));
  const stda = Math.sqrt(Math.max(2, qa / n - ma * ma));
  const stdb = Math.sqrt(Math.max(2, qb / n - mb * mb));

  const cdf = new Float32Array(256);
  let acc = 0;
  for (let i = 0; i < 256; i++) {
    acc += hist[i];
    cdf[i] = acc / n;
  }

  const swatches = buckets.map((bk, idx) => {
    if (bk.n > 0) return toHex(bk.r / bk.n, bk.g / bk.n, bk.b / bk.n);
    const fallback = Math.round((idx + 0.5) * 48);
    return toHex(fallback, fallback, fallback);
  });

  return { mL, stdL, ma, stda, mb, stdb, cdf, swatches };
}

function invertCdf(cdf, p) {
  let lo = 0, hi = 255;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (cdf[mid] < p) lo = mid + 1;
    else hi = mid;
  }
  return (lo / 255) * 100;
}

/**
 * Bakes a CIE Lab ColorMatch 3D LUT mapping targetStats -> refStats.
 * Supports lutSize = 17 for ultra-fast interactive dragging (<1.5ms) and 33 for settle/export.
 */
export function bakeColorMatchLut33(targetStats, refStats, opts = {}) {
  const { colorStrength = 0.65, toneStrength = 0.48, skinProtect = true, lutSize = LUT_SIZE } = opts;
  const n = lutSize;
  const inv = 1 / (n - 1);
  const out = new Float32Array(n * n * n * 3);

  const ratioL = Math.max(0.55, Math.min(1.65, refStats.stdL / Math.max(4, targetStats.stdL)));
  const ratioa = Math.max(0.5, Math.min(1.75, refStats.stda / Math.max(2, targetStats.stda)));
  const ratiob = Math.max(0.5, Math.min(1.75, refStats.stdb / Math.max(2, targetStats.stdb)));

  let p = 0;
  for (let bi = 0; bi < n; bi++) {
    for (let gi = 0; gi < n; gi++) {
      for (let ri = 0; ri < n; ri++) {
        const [L, a, b] = srgbToLab(ri * inv, gi * inv, bi * inv);

        // CDF quantile luminance match blended with Reinhard mean/std transfer
        const bin = Math.max(0, Math.min(255, Math.round((L / 100) * 255)));
        const cdfL = invertCdf(refStats.cdf, targetStats.cdf[bin]);
        const reinL = (L - targetStats.mL) * ratioL + refStats.mL;
        const targetL = 0.55 * cdfL + 0.45 * reinL;
        const outL = L + (targetL - L) * toneStrength;

        // Smooth Gaussian skin-tone guard
        let skinW = 0;
        if (skinProtect) {
          const dL = (L - 62) / 28;
          const da = (a - 18) / 15;
          const db = (b - 22) / 16;
          const dist2 = dL * dL + da * da + db * db;
          skinW = Math.exp(-dist2 * 1.15);
        }
        const cGain = colorStrength * (1 - skinW * 0.72);
        const ta = (a - targetStats.ma) * ratioa + refStats.ma;
        const tb = (b - targetStats.mb) * ratiob + refStats.mb;
        const outa = a + (ta - a) * cGain;
        const outb = b + (tb - b) * cGain;

        const [sr, sg, sb] = labToSrgb(Math.max(0, Math.min(100, outL)), outa, outb);
        out[p++] = sr;
        out[p++] = sg;
        out[p++] = sb;
      }
    }
  }
  return { data: out, packed2D: packLut3DTo2D(out, n), size: n };
}

/**
 * Helper to extract stats from an Image / ImageBitmap on a tiny offscreen canvas.
 */
export function extractStatsFromImage(img, maxDim = 160) {
  const w = img.naturalWidth || img.width || 160;
  const h = img.naturalHeight || img.height || 120;
  const sc = Math.min(1, maxDim / Math.max(w, h));
  const cw = Math.max(16, Math.round(w * sc));
  const ch = Math.max(16, Math.round(h * sc));
  const c = document.createElement('canvas');
  c.width = cw; c.height = ch;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(img, 0, 0, cw, ch);
  return analyzeImageColorStats(ctx.getImageData(0, 0, cw, ch));
}
