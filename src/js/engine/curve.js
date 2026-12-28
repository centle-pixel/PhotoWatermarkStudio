// Fritsch-Carlson monotone cubic Hermite spline tone curve utilities

export const CURVE_PRESETS = {
  linear: [[0, 0], [255, 255]],
  scurve: [[0, 0], [64, 50], [192, 208], [255, 255]],
  matte: [[0, 28], [64, 70], [192, 196], [255, 244]],
  bright: [[0, 0], [82, 108], [182, 212], [255, 255]],
};

export function createIdentityCurves() {
  return {
    rgb: [[0, 0], [255, 255]],
    r: [[0, 0], [255, 255]],
    g: [[0, 0], [255, 255]],
    b: [[0, 0], [255, 255]],
  };
}

export function cloneCurves(curves) {
  return {
    rgb: (curves?.rgb || [[0, 0], [255, 255]]).map((p) => [p[0], p[1]]),
    r: (curves?.r || [[0, 0], [255, 255]]).map((p) => [p[0], p[1]]),
    g: (curves?.g || [[0, 0], [255, 255]]).map((p) => [p[0], p[1]]),
    b: (curves?.b || [[0, 0], [255, 255]]).map((p) => [p[0], p[1]]),
  };
}

/**
 * Builds a 256-entry monotone cubic Hermite LUT.
 * Preserves exact identity y = x for linear control points [[0,0],[255,255]].
 */
export function buildCurveLUT(pts) {
  const lut = new Uint8ClampedArray(256);
  if (!Array.isArray(pts) || pts.length < 2) {
    for (let x = 0; x < 256; x++) lut[x] = x;
    return lut;
  }
  const s = [...pts]
    .map((p) => [Math.max(0, Math.min(255, p[0])), Math.max(0, Math.min(255, p[1]))])
    .sort((a, b) => a[0] - b[0]);

  // Deduplicate identical x values
  const uniq = [s[0]];
  for (let i = 1; i < s.length; i++) {
    if (s[i][0] > uniq[uniq.length - 1][0]) uniq.push(s[i]);
    else uniq[uniq.length - 1][1] = s[i][1];
  }
  const n = uniq.length;
  if (n < 2) {
    for (let x = 0; x < 256; x++) lut[x] = x;
    return lut;
  }

  const dx = [];
  const dy = [];
  const m = [];
  for (let i = 0; i < n - 1; i++) {
    const d = Math.max(1e-5, uniq[i + 1][0] - uniq[i][0]);
    const dv = uniq[i + 1][1] - uniq[i][1];
    dx.push(d);
    dy.push(dv);
    m.push(dv / d);
  }

  const t = new Array(n);
  t[0] = m[0];
  t[n - 1] = m[n - 2];
  for (let i = 1; i < n - 1; i++) {
    t[i] = m[i - 1] * m[i] <= 0 ? 0 : 0.5 * (m[i - 1] + m[i]);
  }
  for (let i = 0; i < n - 1; i++) {
    if (Math.abs(m[i]) < 1e-6) {
      t[i] = 0;
      t[i + 1] = 0;
    } else {
      const a = t[i] / m[i];
      const b = t[i + 1] / m[i];
      const h = a * a + b * b;
      if (h > 9) {
        const k = 3 / Math.sqrt(h);
        t[i] = k * a * m[i];
        t[i + 1] = k * b * m[i];
      }
    }
  }

  for (let x = 0; x < 256; x++) {
    if (x <= uniq[0][0]) { lut[x] = Math.round(uniq[0][1]); continue; }
    if (x >= uniq[n - 1][0]) { lut[x] = Math.round(uniq[n - 1][1]); continue; }
    let i = 0;
    while (i < n - 2 && x > uniq[i + 1][0]) i++;
    const u = (x - uniq[i][0]) / dx[i];
    const u2 = u * u;
    const u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    const y = h00 * uniq[i][1] + h10 * dx[i] * t[i] + h01 * uniq[i + 1][1] + h11 * dx[i] * t[i + 1];
    lut[x] = Math.max(0, Math.min(255, Math.round(y)));
  }
  return lut;
}

/**
 * Packs R, G, B, MasterRGB curves into a 256x1 RGBA8 texture buffer:
 * [r, g, b, master] per texel.
 */
export function packCurveTextureRGBA(curves) {
  const lutM = buildCurveLUT(curves?.rgb);
  const lutR = buildCurveLUT(curves?.r);
  const lutG = buildCurveLUT(curves?.g);
  const lutB = buildCurveLUT(curves?.b);
  const rgba = new Uint8Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    rgba[i * 4 + 0] = lutR[i];
    rgba[i * 4 + 1] = lutG[i];
    rgba[i * 4 + 2] = lutB[i];
    rgba[i * 4 + 3] = lutM[i];
  }
  return rgba;
}
