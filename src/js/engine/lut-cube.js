// Standard Adobe .cube 3D LUT parser, resampler (to 33^3), 2D packer & exporter

export const LUT_SIZE = 33;

export function identityLut33() {
  const n = LUT_SIZE;
  const out = new Float32Array(n * n * n * 3);
  const inv = 1 / (n - 1);
  let p = 0;
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        out[p++] = r * inv;
        out[p++] = g * inv;
        out[p++] = b * inv;
      }
    }
  }
  return out;
}

export function sampleLut3D(lut, size, r, g, b) {
  const max = size - 1;
  const rx = Math.max(0, Math.min(1, r)) * max;
  const gy = Math.max(0, Math.min(1, g)) * max;
  const bz = Math.max(0, Math.min(1, b)) * max;

  const r0 = Math.floor(rx), r1 = Math.min(max, r0 + 1), fr = rx - r0;
  const g0 = Math.floor(gy), g1 = Math.min(max, g0 + 1), fg = gy - g0;
  const b0 = Math.floor(bz), b1 = Math.min(max, b0 + 1), fb = bz - b0;

  const idx = (ri, gi, bi) => ((bi * size + gi) * size + ri) * 3;
  const out = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c000 = lut[idx(r0, g0, b0) + c];
    const c100 = lut[idx(r1, g0, b0) + c];
    const c010 = lut[idx(r0, g1, b0) + c];
    const c110 = lut[idx(r1, g1, b0) + c];
    const c001 = lut[idx(r0, g0, b1) + c];
    const c101 = lut[idx(r1, g0, b1) + c];
    const c011 = lut[idx(r0, g1, b1) + c];
    const c111 = lut[idx(r1, g1, b1) + c];
    const c00 = c000 + (c100 - c000) * fr;
    const c10 = c010 + (c110 - c010) * fr;
    const c01 = c001 + (c101 - c001) * fr;
    const c11 = c011 + (c111 - c011) * fr;
    const c0 = c00 + (c10 - c00) * fg;
    const c1 = c01 + (c11 - c01) * fg;
    out[c] = c0 + (c1 - c0) * fb;
  }
  return out;
}

/**
 * Parses an Adobe .cube 3D LUT file and resamples to 33^3 if needed.
 * Returns { title, size: 33, data: Float32Array, packed2D: Uint8Array }.
 */
export function parseCubeLUT(text) {
  const lines = String(text || '').split(/\r?\n/);
  let title = 'Imported LUT';
  let size = 0;
  let dMin = [0, 0, 0];
  let dMax = [1, 1, 1];
  const raw = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const upper = line.toUpperCase();
    if (upper.startsWith('TITLE')) {
      title = line.slice(5).trim().replace(/^["']|["']$/g, '') || title;
      continue;
    }
    if (upper.startsWith('LUT_3D_SIZE')) {
      size = parseInt(line.split(/\s+/)[1], 10) || 0;
      continue;
    }
    if (upper.startsWith('DOMAIN_MIN')) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) dMin = p;
      continue;
    }
    if (upper.startsWith('DOMAIN_MAX')) {
      const p = line.split(/\s+/).slice(1).map(Number);
      if (p.length === 3 && p.every(Number.isFinite)) dMax = p;
      continue;
    }
    if (upper.startsWith('LUT_1D_SIZE') || upper.startsWith('LUT_1D_INPUT_RANGE')) {
      throw new Error('暂仅支持 3D .cube LUT 文件');
    }
    const parts = line.split(/\s+/);
    if (parts.length >= 3) {
      const r = Number(parts[0]), g = Number(parts[1]), b = Number(parts[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        raw.push(
          Math.max(0, Math.min(1, (r - dMin[0]) / Math.max(1e-6, dMax[0] - dMin[0]))),
          Math.max(0, Math.min(1, (g - dMin[1]) / Math.max(1e-6, dMax[1] - dMin[1]))),
          Math.max(0, Math.min(1, (b - dMin[2]) / Math.max(1e-6, dMax[2] - dMin[2])))
        );
      }
    }
  }

  if (size < 2 || size > 65) {
    throw new Error('无效的 LUT_3D_SIZE（支持 2~65）');
  }
  const expected = size * size * size * 3;
  if (raw.length < expected) {
    throw new Error(`LUT 数据行数不足（需要 ${size * size * size} 行）`);
  }

  const src = new Float32Array(raw.slice(0, expected));
  let data;
  if (size === LUT_SIZE) {
    data = src;
  } else {
    data = new Float32Array(LUT_SIZE * LUT_SIZE * LUT_SIZE * 3);
    const inv = 1 / (LUT_SIZE - 1);
    let p = 0;
    for (let b = 0; b < LUT_SIZE; b++) {
      for (let g = 0; g < LUT_SIZE; g++) {
        for (let r = 0; r < LUT_SIZE; r++) {
          const [sr, sg, sb] = sampleLut3D(src, size, r * inv, g * inv, b * inv);
          data[p++] = sr;
          data[p++] = sg;
          data[p++] = sb;
        }
      }
    }
  }
  return { title, size: LUT_SIZE, data, packed2D: packLut3DTo2D(data) };
}

/**
 * Packs a size^3 float RGB LUT into a 2D RGBA8 strip of dimensions (size*size) x size.
 * Texel (b * size + r, g) stores output (R, G, B, 255).
 * Fast & identical trilinear sampling in both WebGPU (WGSL) and WebGL2 (GLSL ES 3.00).
 */
export function packLut3DTo2D(lut, size = LUT_SIZE) {
  const n = size;
  const width = n * n;
  const height = n;
  const rgba = new Uint8Array(width * height * 4);
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        const srcIdx = ((b * n + g) * n + r) * 3;
        const dstX = b * n + r;
        const dstIdx = (g * width + dstX) * 4;
        rgba[dstIdx + 0] = Math.round(Math.max(0, Math.min(1, lut[srcIdx + 0])) * 255);
        rgba[dstIdx + 1] = Math.round(Math.max(0, Math.min(1, lut[srcIdx + 1])) * 255);
        rgba[dstIdx + 2] = Math.round(Math.max(0, Math.min(1, lut[srcIdx + 2])) * 255);
        rgba[dstIdx + 3] = 255;
      }
    }
  }
  return rgba;
}

/**
 * Composes two 3D LUTs at targetSize (17 for ultra-fast interactive dragging, 33 for full-precision settle/export).
 */
export function composeLut33(lutA, weightA, lutB, weightB, targetSize = LUT_SIZE) {
  const hasA = lutA && weightA > 0.001;
  const hasB = lutB && weightB > 0.001;
  if (!hasA && !hasB) {
    const id = identityLut33();
    return { data: id, packed2D: packLut3DTo2D(id, LUT_SIZE), size: LUT_SIZE, activeStrength: 0 };
  }
  const n = targetSize;
  const out = new Float32Array(n * n * n * 3);
  const inv = 1 / (n - 1);
  const sizeA = hasA ? Math.round(Math.cbrt(lutA.length / 3)) : n;
  const sizeB = hasB ? Math.round(Math.cbrt(lutB.length / 3)) : LUT_SIZE;
  let p = 0;
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        const br = r * inv, bg = g * inv, bb = b * inv;
        let rr = br, gg = bg, bl = bb;
        if (hasA) {
          const [ar, ag, ab] = sizeA === n ? [lutA[p], lutA[p + 1], lutA[p + 2]] : sampleLut3D(lutA, sizeA, br, bg, bb);
          rr = br + (ar - br) * weightA;
          gg = bg + (ag - bg) * weightA;
          bl = bb + (ab - bb) * weightA;
        }
        if (hasB) {
          const [cr, cg, cb] = sampleLut3D(lutB, sizeB, rr, gg, bl);
          rr = rr + (cr - rr) * weightB;
          gg = gg + (cg - gg) * weightB;
          bl = bl + (cb - bl) * weightB;
        }
        out[p++] = Math.max(0, Math.min(1, rr));
        out[p++] = Math.max(0, Math.min(1, gg));
        out[p++] = Math.max(0, Math.min(1, bl));
      }
    }
  }
  return { data: out, packed2D: packLut3DTo2D(out, n), size: n, activeStrength: 1 };
}

/**
 * Exports a standard Adobe 33^3 .cube string evaluated via evalColorFn(r, g, b) -> [r, g, b] in [0, 1].
 */
export function exportCubeLUT(evalColorFn, title = 'SII_LAB_M5_Look') {
  const n = LUT_SIZE;
  const inv = 1 / (n - 1);
  const out = [
    `# Generated by SII LAB M-5.0 (PhotoWatermarkStudio 5.0)`,
    `TITLE "${title.replace(/"/g, '')}"`,
    `LUT_3D_SIZE ${n}`,
    `DOMAIN_MIN 0.0 0.0 0.0`,
    `DOMAIN_MAX 1.0 1.0 1.0`,
  ];
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        const [or, og, ob] = evalColorFn(r * inv, g * inv, b * inv);
        out.push(
          `${Math.max(0, Math.min(1, or)).toFixed(6)} ${Math.max(0, Math.min(1, og)).toFixed(6)} ${Math.max(0, Math.min(1, ob)).toFixed(6)}`
        );
      }
    }
  }
  return out.join('\n') + '\n';
}

/**
 * Generates a subtle warm cinematic Kodak-2383-inspired built-in LUT for immediate testing.
 */
export function buildBuiltinWarmCinemaLut33() {
  const n = LUT_SIZE;
  const inv = 1 / (n - 1);
  const out = new Float32Array(n * n * n * 3);
  let p = 0;
  for (let b = 0; b < n; b++) {
    for (let g = 0; g < n; g++) {
      for (let r = 0; r < n; r++) {
        let rr = r * inv, gg = g * inv, bb = b * inv;
        const l = 0.2126 * rr + 0.7152 * gg + 0.0722 * bb;
        // Subtle S-contrast + cool deep shadows + warm golden highlights
        const s = (x) => {
          const d = x - 0.5;
          return Math.max(0, Math.min(1, 0.5 + d * (1.06 + 0.14 * (1 - Math.abs(d) * 2))));
        };
        rr = s(rr) + (l > 0.35 ? (l - 0.35) * 0.08 : -0.015 * (1 - l));
        gg = s(gg) + (l > 0.45 ? (l - 0.45) * 0.03 : 0.0);
        bb = s(bb) + (l < 0.45 ? (0.45 - l) * 0.065 : -(l - 0.45) * 0.09);
        out[p++] = Math.max(0, Math.min(1, rr));
        out[p++] = Math.max(0, Math.min(1, gg));
        out[p++] = Math.max(0, Math.min(1, bb));
      }
    }
  }
  return out;
}
