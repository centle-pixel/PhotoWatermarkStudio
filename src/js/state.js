// Central state, undo/redo history, per-photo overrides & Light Alignment calculations
import { BUILTIN_RECIPES } from './engine/recipes.js';
import { createIdentityCurves, cloneCurves } from './engine/curve.js';

export function isMobileViewport() {
  if (typeof window === 'undefined') return false;
  const uaMobile = /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');
  const narrow = typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 860px)').matches
    : window.innerWidth <= 860;
  return uaMobile || narrow;
}

export function createDefaultState() {
  return {
    photos: [],
    activeIdx: -1,
    filterMode: 'all',
    sortMode: 'time',
    activeRecipeId: 'event',
    activeRecipeName: '活动纪实',
    globalTone: { ...BUILTIN_RECIPES[1].tone, angle: 0, cropRatio: 'free', cropRect: null },
    globalCurves: createIdentityCurves(),
    overrides: new Map(), // photoId -> { tone, curves }
    wmSkippedIds: new Set(),
    wm: { mode: 0, style: 0, pos: 0, scale: 15, margin: 28, opacity: 92, shadow: 90 },
    refAlignIdx: -1,
    cm: { refStats: null, refName: '', colorStrength: 0, toneStrength: 0, skinProtect: true },
    lut: { name: 'Kodak2383_Warm.cube', data: null, strength: 0 },
    history: [],
    historyIdx: -1,
  };
}

export function getActiveTone(state) {
  const p = state.photos[state.activeIdx];
  if (p && state.overrides.has(p.id)) return state.overrides.get(p.id).tone;
  return state.globalTone;
}

export function getActiveCurves(state) {
  const p = state.photos[state.activeIdx];
  if (p && state.overrides.has(p.id)) return state.overrides.get(p.id).curves;
  return state.globalCurves;
}

export function getLightAlignDeltas(state, photo) {
  if (state.refAlignIdx < 0 || !photo?.meanRGB) return { autoEvDelta: 0, autoWarmDelta: 0 };
  const ref = state.photos[state.refAlignIdx];
  if (!ref || !ref.meanRGB || ref.id === photo.id) return { autoEvDelta: 0, autoWarmDelta: 0 };
  const refL = Math.max(8, ref.medianLuma || 128);
  const curL = Math.max(8, photo.medianLuma || 128);
  const evDelta = Math.max(-1.2, Math.min(1.2, Math.log2(refL / curL) * 0.72));

  const refRB = ref.meanRGB[0] / Math.max(10, ref.meanRGB[2]);
  const curRB = photo.meanRGB[0] / Math.max(10, photo.meanRGB[2]);
  const warmDelta = Math.max(-24, Math.min(24, (refRB - curRB) * 28));
  return { autoEvDelta: evDelta, autoWarmDelta: warmDelta };
}

export function computeCropRect(imgW, imgH, ratioStr, customRect = null) {
  if (
    customRect &&
    Number.isFinite(customRect.x) &&
    Number.isFinite(customRect.y) &&
    Number.isFinite(customRect.w) &&
    Number.isFinite(customRect.h) &&
    customRect.w >= 0.08 &&
    customRect.h >= 0.08
  ) {
    const w = Math.min(1, Math.max(0.08, customRect.w));
    const h = Math.min(1, Math.max(0.08, customRect.h));
    const x = Math.min(1 - w, Math.max(0, customRect.x));
    const y = Math.min(1 - h, Math.max(0, customRect.y));
    return { x, y, w, h };
  }
  if (!ratioStr || ratioStr === 'free' || !imgW || !imgH) {
    return { x: 0, y: 0, w: 1, h: 1 };
  }
  const parts = String(ratioStr).split(':').map(Number);
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { x: 0, y: 0, w: 1, h: 1 };
  const targetRatio = parts[0] / parts[1];
  const imgRatio = imgW / imgH;
  if (Math.abs(imgRatio - targetRatio) < 0.005) return { x: 0, y: 0, w: 1, h: 1 };
  if (imgRatio > targetRatio) {
    const w = targetRatio / imgRatio;
    return { x: (1 - w) * 0.5, y: 0, w, h: 1 };
  }
  const h = imgRatio / targetRatio;
  return { x: 0, y: (1 - h) * 0.5, w: 1, h };
}

export function getRenderStateForPhoto(state, photo) {
  const ov = state.overrides.get(photo.id);
  const tone = ov ? ov.tone : state.globalTone;
  const curves = ov ? ov.curves : state.globalCurves;
  let { autoEvDelta, autoWarmDelta } = getLightAlignDeltas(state, photo);

  // Real Auto-Exposure (based on Worker-computed medianLuma)
  if (tone.autoExposure && photo?.medianLuma > 0) {
    const evAuto = Math.max(-0.85, Math.min(0.85, Math.log2(122 / Math.max(12, photo.medianLuma)) * 0.55));
    autoEvDelta += evAuto;
  }
  // Real Auto-WB (gray-world R/B balance based on Worker-computed meanRGB)
  if (tone.autoWB && photo?.meanRGB) {
    const rb = photo.meanRGB[0] / Math.max(10, photo.meanRGB[2]);
    const warmAuto = Math.max(-18, Math.min(18, (1.0 - rb) * 26));
    autoWarmDelta += warmAuto;
  }

  autoEvDelta = Math.max(-1.5, Math.min(1.5, autoEvDelta));
  autoWarmDelta = Math.max(-30, Math.min(30, autoWarmDelta));

  return {
    tone,
    curves,
    autoEvDelta,
    autoWarmDelta,
    cropRatio: tone.cropRatio || 'free',
    cropRect: tone.cropRect ? { ...tone.cropRect } : null,
    isOverridden: !!ov,
    skipWm: state.wmSkippedIds.has(photo.id),
  };
}

export function snapshotHistory(state) {
  const snap = JSON.stringify({
    globalTone: state.globalTone,
    globalCurves: state.globalCurves,
    activeRecipeId: state.activeRecipeId,
  });
  if (state.history[state.historyIdx] === snap) return;
  state.history.splice(state.historyIdx + 1);
  state.history.push(snap);
  if (state.history.length > 40) state.history.shift();
  state.historyIdx = state.history.length - 1;
}

export function undoHistory(state) {
  if (state.historyIdx <= 0) return false;
  state.historyIdx--;
  const data = JSON.parse(state.history[state.historyIdx]);
  state.globalTone = { ...data.globalTone };
  state.globalCurves = cloneCurves(data.globalCurves);
  state.activeRecipeId = data.activeRecipeId;
  return true;
}

export function redoHistory(state) {
  if (state.historyIdx >= state.history.length - 1) return false;
  state.historyIdx++;
  const data = JSON.parse(state.history[state.historyIdx]);
  state.globalTone = { ...data.globalTone };
  state.globalCurves = cloneCurves(data.globalCurves);
  state.activeRecipeId = data.activeRecipeId;
  return true;
}
