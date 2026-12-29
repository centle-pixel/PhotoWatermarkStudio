// SII LAB M-5.1 (PhotoWatermarkStudio 5.1.1) Main Application Controller
const DESKTOP_TOKEN = new URLSearchParams(location.search).get('token') || '';
function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
function desktopFetch(url, opt = {}) {
  const headers = new Headers(opt.headers || {});
  if (DESKTOP_TOKEN) headers.set('X-SII-Token', DESKTOP_TOKEN);
  return fetch(url, { ...opt, headers });
}
import { GpuEngine } from './gl/gpu-engine.js';
import { WatermarkEngine } from './engine/watermark.js';
import { ProxyManager, fmtBytes } from './engine/proxy-manager.js';
import { analyzePhotos, computeBurstGroups, sharedWorkerPool } from './engine/cull-manager.js';
import { parseExifFromBuffer } from './engine/exif.js';
import { CURVE_PRESETS, buildCurveLUT, cloneCurves, createIdentityCurves, packCurveTextureRGBA } from './engine/curve.js';
import { buildBuiltinWarmCinemaLut33, composeLut33, exportCubeLUT, parseCubeLUT, sampleLut3D } from './engine/lut-cube.js';
import { bakeColorMatchLut33, extractStatsFromImage } from './engine/colormatch.js';
import { BUILTIN_RECIPES, loadCustomRecipes, parseRecipeJson, saveCustomRecipes, serializeRecipe } from './engine/recipes.js';
import { runBatchExport } from './engine/exporter.js';
import { initMobileController } from './mobile.js';
import {
  computeCropRect,
  createDefaultState,
  getActiveCurves,
  getActiveTone,
  getRenderStateForPhoto,
  isMobileViewport,
  redoHistory,
  snapshotHistory,
  undoHistory,
} from './state.js';

const DEMO_SPEC = [
  { name: 'DSC04819.JPG', src: 'assets/demo/auditorium.jpg', meta: '35mm f/2.0 · 1/160s', status: 'pick' },
  { name: 'DSC04820.JPG', src: 'assets/demo/auditorium.jpg', meta: '50mm f/1.8 · 1/250s', status: 'none' },
  { name: 'DSC04821.JPG', src: 'assets/demo/auditorium.jpg', meta: '50mm f/1.8 · 1/250s', status: 'pick' },
  { name: 'DSC04822.JPG', src: 'assets/demo/auditorium.jpg', meta: '50mm f/1.8 · 1/250s', status: 'none' },
  { name: 'DSC04829.JPG', src: 'assets/demo/campus.jpg',     meta: '85mm f/1.8 · 1/640s', status: 'pick' },
  { name: 'DSC04834.JPG', src: 'assets/demo/concert.jpg',    meta: '35mm f/1.8 · 1/125s', status: 'pick' },
  { name: 'DSC04835.JPG', src: 'assets/demo/concert.jpg',    meta: '35mm f/1.8 · 1/125s', status: 'none' },
  { name: 'DSC04841.JPG', src: 'assets/demo/campus.jpg',     meta: '24mm f/4.0 · 1/500s', status: 'reject' },
];

const POS_NAMES = ['左下角', '右下角', '左上角', '右上角'];

const state = createDefaultState();
const gpu = new GpuEngine();
const wmEngine = new WatermarkEngine();
const proxyMgr = new ProxyManager();

state.lut.data = buildBuiltinWarmCinemaLut33();

let customRecipes = loadCustomRecipes();
let activeCurveCh = 'rgb';
let origMode = false;
let splitMode = false;
let splitPct = 50;
let loupeMode = false;
let cropMode = false;
let exportAbort = null;
let proxyAbort = null;
let activeExportScope = 'ok';
let activeExportFmt = 'jpeg';
let activeExportDest = 'folder';
let activeExportExif = 'whitelist';
let activeSizeVal = '0';
let activeCapVal = '0';
let preferredGpuMode = 'high-performance';
const isDesktopExe = location.hostname === '127.0.0.1' && new URLSearchParams(location.search).get('desktop') === '1';
let desktopOutDir = '';
let cachedBrowserDirHandle = null;

// Viewport zoom/pan state
let viewZoom = 1;
let panX = 0;
let panY = 0;
let isPanning = false;
let panStartX = 0;
let panStartY = 0;
let panOriginX = 0;
let panOriginY = 0;

// Original full-resolution bitmap cache for Z-key 100% loupe
let origLoupeCache = { photoId: null, bitmap: null };

// Performance & concurrency coordinators
let selectSeq = 0;
let rollToken = 0;
let cullAbort = null;
let isDraggingControl = false;
let curvesDirty = true;
let activeLutSize = 33;
let cmSettleTimer = null;
let dragSettleTimer = null;
let lastWmOverlayKey = '';
let lastWmDecision = { useWhite: true, luma: 120, photoId: null };
let wmDirty = true;
let mobileCtrl = null;

const PREFS_KEY = 'sii_m5_prefs';

function savePrefs() {
  try {
    const data = {
      theme: document.documentElement.classList.contains('light') ? 'light' : 'dark',
      gpuPref: preferredGpuMode,
      proxyMode: proxyMgr.mode,
      wm: { ...state.wm },
      export: {
        scope: activeExportScope,
        fmt: activeExportFmt,
        dest: activeExportDest,
        exif: activeExportExif,
        size: activeSizeVal,
        cap: activeCapVal,
        desktopDir: desktopOutDir,
      },
    };
    localStorage.setItem(PREFS_KEY, JSON.stringify(data));
  } catch {}
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) {
      // Mobile first-launch safeguard: default to 800px fast proxy to protect iOS/Android memory
      if (isMobileViewport()) {
        proxyMgr.mode = 'fast';
        document.querySelectorAll('#proxyModeBar .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.proxy === 'fast'));
      }
      return;
    }
    const p = JSON.parse(raw);
    if (p.theme === 'light') {
      document.documentElement.classList.add('light');
      $('btnThemeText').textContent = '黑漆';
    }
    if (p.gpuPref && ['auto', 'high-performance', 'low-power'].includes(p.gpuPref)) {
      preferredGpuMode = p.gpuPref;
      document.querySelectorAll('#gpuModeBar .seg-btn').forEach((x) => {
        x.classList.remove('active', 'active-amber');
        if (x.dataset.gpu === preferredGpuMode) x.classList.add('active-amber');
      });
    }
    if (p.proxyMode && ['off', 'std', 'fast'].includes(p.proxyMode)) {
      proxyMgr.mode = p.proxyMode;
      document.querySelectorAll('#proxyModeBar .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.proxy === proxyMgr.mode));
    }
    if (p.wm && typeof p.wm === 'object') {
      Object.assign(state.wm, p.wm);
      $('wmFullBtn').classList.toggle('active', state.wm.style === 0);
      $('wmSimpleBtn').classList.toggle('active', state.wm.style === 1);
      document.querySelectorAll('#wmModeBar .seg-btn').forEach((x) => {
        x.classList.remove('active', 'active-amber');
        if (+x.dataset.wmmode === state.wm.mode) x.classList.add(state.wm.mode === 0 ? 'active-amber' : 'active');
      });
      document.querySelectorAll('#posGrid .pos-cell').forEach((c) => c.classList.toggle('active', +c.dataset.pos === state.wm.pos));
      $('posLabel').textContent = `落点：${POS_NAMES[state.wm.pos] || '左下角'}`;
    }
    if (p.export && typeof p.export === 'object') {
      if (p.export.scope) activeExportScope = p.export.scope;
      if (p.export.fmt && ['jpeg', 'png', 'webp', 'avif'].includes(p.export.fmt)) activeExportFmt = p.export.fmt;
      if (p.export.dest) activeExportDest = p.export.dest;
      if (p.export.exif) activeExportExif = p.export.exif;
      if (p.export.size) activeSizeVal = p.export.size;
      if (p.export.cap) activeCapVal = p.export.cap;
      if (p.export.desktopDir) desktopOutDir = p.export.desktopDir;
      document.querySelectorAll('#expScopeGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x.dataset.val === activeExportScope));
      document.querySelectorAll('#fmtBar .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.fmt === activeExportFmt));
      document.querySelectorAll('#destBar .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.dest === activeExportDest));
      document.querySelectorAll('#exifGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x.dataset.val === activeExportExif));
      document.querySelectorAll('#sizeGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x.dataset.val === activeSizeVal));
      document.querySelectorAll('#capGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x.dataset.val === activeCapVal));
      $('rowCustomPx').classList.toggle('hidden-row', activeSizeVal !== 'custom');
      $('rowCustomMB').classList.toggle('hidden-row', activeCapVal !== 'custom');
    }
  } catch {}
}

function applyViewportTransform() {
  const pf = $('previewFrame');
  if (viewZoom <= 1.005) {
    viewZoom = 1; panX = 0; panY = 0;
    pf.style.transform = '';
    pf.classList.remove('zoomed', 'panning');
    $('zoomToast').classList.remove('show');
  } else {
    pf.style.transform = `translate(${panX}px, ${panY}px) scale(${viewZoom})`;
    pf.classList.add('zoomed');
    $('zoomToast').textContent = `${Math.round(viewZoom * 100)}% · 双击复原`;
    $('zoomToast').classList.add('show');
  }
}

function hasActiveCrop(tone) {
  const r = tone?.cropRect;
  return !!(r && (r.x > 0.001 || r.y > 0.001 || r.w < 0.999 || r.h < 0.999));
}

function getFullPhotoDims(p) {
  const entry = gpu.lru.get(gpu.currentKey);
  const pc = $('previewCanvas');
  return {
    w: p?.naturalWidth || entry?.w || pc.width || 1600,
    h: p?.naturalHeight || entry?.h || pc.height || 1000,
  };
}

function getAppliedCrop(tone, fullW, fullH) {
  if (cropMode) return null;
  const ratio = tone?.cropRatio || 'free';
  if (!hasActiveCrop(tone) && ratio === 'free') return null;
  const r = computeCropRect(fullW, fullH, ratio, tone?.cropRect);
  if (r.x <= 0.001 && r.y <= 0.001 && r.w >= 0.999 && r.h >= 0.999) return null;
  return r;
}

function setCropMode(on, silent = false) {
  const next = !!on;
  cropMode = next;
  wmDirty = true;
  if (next) {
    viewZoom = 1; panX = 0; panY = 0;
    applyViewportTransform();
  }
  syncAllDials();
  renderCurrent(true);
  if (!silent && state.photos.length) {
    if (next) {
      const ratio = getActiveTone(state).cropRatio || 'free';
      showToast(ratio === 'free' ? '自由裁剪已开启：拖动四角、四边或直接在图内拉框' : `拖动四角缩放 ${ratio} 裁切框，拖动框内平移构图`);
    } else {
      const p = state.photos[state.activeIdx];
      const full = getFullPhotoDims(p);
      if (getAppliedCrop(getActiveTone(state), full.w, full.h)) {
        showToast('已应用裁剪，视图已缩至成片范围（按 C 可再次微调）');
      }
    }
  }
}

function updateCropOverlay() {
  const ov = $('cropOverlay');
  const tone = getActiveTone(state);
  const p = state.photos[state.activeIdx];
  const full = getFullPhotoDims(p);
  const ratio = tone.cropRatio || 'free';
  const hasCrop = hasActiveCrop(tone) || ratio !== 'free';
  const applied = (() => {
    if (!hasCrop) return false;
    const rr = computeCropRect(full.w, full.h, ratio, tone.cropRect);
    return rr.x > 0.001 || rr.y > 0.001 || rr.w < 0.999 || rr.h < 0.999;
  })();
  const shouldShow = cropMode && state.photos.length > 0;
  ov.classList.toggle('show', shouldShow);
  ov.classList.remove('handles-hidden');
  $('btnCrop').classList.toggle('active', cropMode);
  $('btnCrop').classList.toggle('cropped', !cropMode && applied);
  if (!shouldShow) return;
  const rect = computeCropRect(full.w, full.h, ratio, tone.cropRect);
  ov.classList.toggle('full-frame', rect.w >= 0.995 && rect.h >= 0.995);
  const top = (rect.y * 100).toFixed(2);
  const left = (rect.x * 100).toFixed(2);
  const bottom = ((1 - rect.y - rect.h) * 100).toFixed(2);
  const right = ((1 - rect.x - rect.w) * 100).toFixed(2);
  ov.style.inset = `${top}% ${right}% ${bottom}% ${left}%`;
  const badge = $('cropDimBadge');
  if (badge) {
    const cw = Math.round(full.w * rect.w);
    const ch = Math.round(full.h * rect.h);
    badge.textContent = `${cw} × ${ch} · ${ratio === 'free' ? '自由' : ratio}`;
  }
}

function clearOrigLoupeBitmap() {
  if (origLoupeCache.bitmap?.close) {
    try { origLoupeCache.bitmap.close(); } catch {}
  }
  origLoupeCache = { photoId: null, bitmap: null };
}

async function ensureOrigLoupeBitmap(photo) {
  if (!photo) return null;
  if (origLoupeCache.photoId === photo.id && origLoupeCache.bitmap) return origLoupeCache.bitmap;
  clearOrigLoupeBitmap();
  try {
    const blob = photo.file || (await fetch(photo.src).then((r) => r.blob()));
    const bmp = await createImageBitmap(blob);
    origLoupeCache = { photoId: photo.id, bitmap: bmp };
    return bmp;
  } catch {
    return null;
  }
}

// Small reusable canvas for non-blocking Rec.709 corner luma sampling & ColorMatch target stats
const cornerProbe = document.createElement('canvas');
cornerProbe.width = 64;
cornerProbe.height = 36;
const cornerProbeCtx = cornerProbe.getContext('2d', { willReadFrequently: true });

// Keep last decoded bitmap of current photo for high-res loupe & ColorMatch target analysis
const photoBitmapMeta = new Map(); // photoId -> { fullUrl, thumbUrl, colorStats }

function $(id) { return document.getElementById(id); }

function showToast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => t.classList.remove('show'), 2300);
}

function setStatus(txt) {
  $('statusText').textContent = txt;
}

function updateGpuBadge(info) {
  const lbl = `${info.backend} · ${info.fps}fps`;
  $('gpuPillTxt').textContent = lbl;
  $('popGpuName').textContent = `${info.backend} · ${info.gpuName}`;
  $('popFpsTxt').textContent = `${info.fps}fps`;
  $('popTierTxt').textContent = info.tier === 'dgpu' ? 'DGPU · 高性能' : info.tier === 'igpu' ? 'IGPU · 核显优化' : 'HARDWARE';
  $('gpuLockHint').classList.toggle('show', !!info.windowsLockedIgpu);
}

async function refreshProxyStats() {
  const st = await proxyMgr.getStats();
  $('popCacheTxt').textContent = fmtBytes(st.bytes);
  if (proxyMgr.mode === 'off') {
    $('proxyPillTxt').textContent = '直驱原片';
    $('proxyLed').className = 'led-off';
    $('popProxyStatus').textContent = `当前直驱原图 · 缓存 ${st.count} 张 (${st.backend})`;
  } else {
    const label = proxyMgr.mode === 'fast' ? '极速代理 800px' : '标准代理 1280px';
    $('proxyPillTxt').textContent = label;
    $('proxyLed').className = 'led-amber';
    $('popProxyStatus').textContent = st.count > 0
      ? `本地缓存 ${st.count} 张 · ${st.backend}`
      : `未生成缓存 · ${st.backend} 就绪`;
  }
  mobileCtrl?.sync();
}

function updateDialUI(el, valEl, text) {
  const min = +el.min, max = +el.max, v = +el.value, def = +(el.dataset.def ?? 0);
  const pct = ((v - min) / (max - min)) * 100;
  let fs = 0, fe = pct;
  if (min < 0 && max > 0) {
    const z = ((0 - min) / (max - min)) * 100;
    if (v >= 0) { fs = z; fe = pct; } else { fs = pct; fe = z; }
  }
  el.style.setProperty('--fs', `${fs}%`);
  el.style.setProperty('--fe', `${fe}%`);
  const mod = Math.abs(v - def) > 0.001;
  el.classList.toggle('is-mod', mod);
  if (valEl) { valEl.textContent = text; valEl.classList.toggle('modified', mod); }
}

function syncAllDials() {
  const tone = getActiveTone(state);
  const sgn = (n) => (n > 0 ? '+' : '') + n;
  const pairs = [
    ['slEV', 'vEV', tone.ev || 0, `${(tone.ev || 0) >= 0 ? '+' : ''}${((tone.ev || 0) / 100).toFixed(2)}`],
    ['slContrast', 'vContrast', tone.contrast || 0, sgn(tone.contrast || 0)],
    ['slHigh', 'vHigh', tone.high || 0, sgn(tone.high || 0)],
    ['slShad', 'vShad', tone.shad || 0, sgn(tone.shad || 0)],
    ['slBlacks', 'vBlacks', tone.blacks || 0, sgn(tone.blacks || 0)],
    ['slHdr', 'vHdr', tone.hdr || 0, tone.hdr || 0],
    ['slWarm', 'vWarm', tone.warm || 0, sgn(tone.warm || 0)],
    ['slTint', 'vTint', tone.tint || 0, sgn(tone.tint || 0)],
    ['slVib', 'vVib', tone.vib || 0, sgn(tone.vib || 0)],
    ['slClarity', 'vClarity', tone.clarity || 0, sgn(tone.clarity || 0)],
    ['slSharp', 'vSharp', tone.sharp || 0, tone.sharp || 0],
    ['slFade', 'vFade', tone.fade || 0, tone.fade || 0],
    ['slVig', 'vVig', tone.vig || 0, tone.vig || 0],
    ['slGrain', 'vGrain', tone.grain || 0, tone.grain || 0],
    ['slAngle', 'vAngle', tone.angle || 0, `${(tone.angle || 0).toFixed(1)}°`],
    ['slCmColor', 'vCmColor', state.cm.colorStrength, `${state.cm.colorStrength}%`],
    ['slCmTone', 'vCmTone', state.cm.toneStrength, `${state.cm.toneStrength}%`],
    ['slLut', 'vLut', state.lut.strength, `${state.lut.strength}%`],
    ['slWmScale', 'vWmScale', state.wm.scale, `${state.wm.scale}%`],
    ['slWmMargin', 'vWmMargin', state.wm.margin, `${(state.wm.margin / 10).toFixed(1)}%`],
    ['slWmOp', 'vWmOp', state.wm.opacity, `${state.wm.opacity}%`],
    ['slWmShad', 'vWmShad', state.wm.shadow, `${state.wm.shadow}%`],
  ];
  for (const [id, vid, val, txt] of pairs) {
    const el = $(id);
    if (el) { el.value = val; updateDialUI(el, $(vid), txt); }
  }
  updateDialUI($('slCullTh'), $('vCullTh'), $('slCullTh').value);
  $('btnMono').classList.toggle('on', !!tone.mono);
  $('btnAutoExp').classList.toggle('on', !!tone.autoExposure);
  $('btnAutoWB').classList.toggle('on', !!tone.autoWB);
  const p = state.photos[state.activeIdx];
  $('btnOverride').classList.toggle('on-amber', !!(p && state.overrides.has(p.id)));
  $('btnWmSkipCur').classList.toggle('on', !!(p && state.wmSkippedIds.has(p.id)));
  $('btnAlignRef').classList.toggle('on-amber', state.refAlignIdx >= 0);

  const curRatio = tone.cropRatio || 'free';
  document.querySelectorAll('#cropRatioGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x.dataset.ratio === curRatio));
  updateCropOverlay();

  const evStr = `${(tone.ev || 0) >= 0 ? '+' : ''}${((tone.ev || 0) / 100).toFixed(2)}`;
  $('lcdTele').textContent = `EV ${evStr} · ${5600 + (tone.warm || 0) * 45}K`;
}

// Fast single-slider DOM update during drag (avoids updating all 22 sliders per mousemove)
function updateSingleToneDial(id, key) {
  const tone = getActiveTone(state);
  const el = $(id);
  if (!el) return;
  const val = tone[key] || 0;
  const txt = key === 'ev'
    ? `${val >= 0 ? '+' : ''}${(val / 100).toFixed(2)}`
    : key === 'angle'
      ? `${val.toFixed(1)}°`
      : ['hdr', 'sharp', 'fade', 'vig', 'grain'].includes(key)
        ? String(val)
        : `${val > 0 ? '+' : ''}${val}`;
  updateDialUI(el, $('v' + id.slice(2)), txt);
  if (key === 'ev' || key === 'warm') {
    const evStr = `${(tone.ev || 0) >= 0 ? '+' : ''}${((tone.ev || 0) / 100).toFixed(2)}`;
    $('lcdTele').textContent = `EV ${evStr} · ${5600 + (tone.warm || 0) * 45}K`;
  }
}

function beginInteraction() {
  if (!isDraggingControl) {
    isDraggingControl = true;
    sharedWorkerPool.setForegroundBusy(true);
    gpu.setInteracting(true);
  }
  clearTimeout(dragSettleTimer);
}

function endInteraction(runColorMatchSettle = false) {
  clearTimeout(dragSettleTimer);
  dragSettleTimer = setTimeout(async () => {
    isDraggingControl = false;
    gpu.setInteracting(false);
    sharedWorkerPool.setForegroundBusy(false);
    wmDirty = true;
    if (runColorMatchSettle) await recomputeComposedLut(false);
    renderCurrent(false);
  }, 120);
}

function drawHistogram(hr, hg, hb) {
  const c = $('histCanvas');
  const ctx = c.getContext('2d');
  const w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(255,255,255,0.06)';
  for (let i = 1; i < 4; i++) { ctx.beginPath(); ctx.moveTo(w * i / 4, 0); ctx.lineTo(w * i / 4, h); ctx.stroke(); }
  let max = 1;
  for (let i = 1; i < 63; i++) max = Math.max(max, hr[i], hg[i], hb[i]);
  ctx.globalCompositeOperation = 'screen';
  [
    [hr, 'rgba(222,72,62,0.34)', 'rgba(235,96,86,0.75)'],
    [hg, 'rgba(68,185,120,0.28)', 'rgba(82,204,136,0.72)'],
    [hb, 'rgba(80,142,226,0.34)', 'rgba(98,162,245,0.78)'],
  ].forEach(([arr, fill, st]) => {
    ctx.beginPath(); ctx.moveTo(0, h);
    for (let i = 0; i < 64; i++) ctx.lineTo((i / 63) * w, h - Math.min(1, arr[i] / (max * 1.05)) * (h - 3));
    ctx.lineTo(w, h); ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
    ctx.strokeStyle = st; ctx.lineWidth = 1; ctx.stroke();
  });
  ctx.globalCompositeOperation = 'source-over';
}

function drawCurveCanvas() {
  const curves = getActiveCurves(state);
  const c = $('curveCanvas');
  const ctx = c.getContext('2d');
  const w = c.width, h = c.height;
  ctx.clearRect(0, 0, w, h);
  ctx.strokeStyle = 'rgba(255,255,255,0.08)';
  for (let i = 1; i < 4; i++) {
    ctx.beginPath(); ctx.moveTo(w * i / 4, 0); ctx.lineTo(w * i / 4, h); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0, h * i / 4); ctx.lineTo(w, h * i / 4); ctx.stroke();
  }
  ctx.setLineDash([3, 3]);
  ctx.beginPath(); ctx.moveTo(0, h); ctx.lineTo(w, 0); ctx.stroke();
  ctx.setLineDash([]);
  const col = { rgb: '#e5e0d6', r: '#e56b6b', g: '#5ec285', b: '#659be8' }[activeCurveCh];
  const lut = buildCurveLUT(curves[activeCurveCh]);
  ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath();
  for (let x = 0; x < 256; x += 2) {
    const px = (x / 255) * w, py = h - (lut[x] / 255) * h;
    if (x === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
  }
  ctx.stroke();
  curves[activeCurveCh].forEach(([cx, cy]) => {
    ctx.fillStyle = '#0f110f'; ctx.beginPath(); ctx.arc((cx / 255) * w, h - (cy / 255) * h, 4.5, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = col; ctx.lineWidth = 1.6; ctx.stroke();
  });
}

let activeLutStrength = 0;

/**
 * Dual-precision 3D LUT baker: 17^3 during active dragging (<1.5ms, 60fps), 33^3 on settle/export.
 */
async function recomputeComposedLut(interactive = false) {
  const targetSize = interactive ? 17 : 33;
  const p = state.photos[state.activeIdx];
  const hasCm = state.cm.refStats && (state.cm.colorStrength > 0 || state.cm.toneStrength > 0) && p;
  let cmLut = null;
  if (hasCm) {
    const meta = photoBitmapMeta.get(p.id);
    let tgtStats = meta?.colorStats;
    if (!tgtStats) {
      const img = await loadDisplayImage(p);
      tgtStats = extractStatsFromImage(img, 128);
      img.close?.();
      if (meta) meta.colorStats = tgtStats;
      else photoBitmapMeta.set(p.id, { colorStats: tgtStats });
    }
    const baked = bakeColorMatchLut33(tgtStats, state.cm.refStats, {
      colorStrength: state.cm.colorStrength / 100,
      toneStrength: state.cm.toneStrength / 100,
      skinProtect: state.cm.skinProtect,
      lutSize: targetSize,
    });
    cmLut = baked.data;
  }
  const composed = composeLut33(cmLut, cmLut ? 1 : 0, state.lut.data, state.lut.strength / 100, targetSize);
  activeLutStrength = composed.activeStrength;
  activeLutSize = composed.size;
  gpu.setLut2D(composed.packed2D, composed.size);
}

function updateSwatchesUI(swatches) {
  if (!swatches || swatches.length < 5) return;
  $('cmSwatches').innerHTML = swatches.map((c) => `<div style="background:${c}"></div>`).join('');
}

async function loadDisplayImage(photo) {
  const url = photo.file ? URL.createObjectURL(photo.file) : photo.src;
  try {
    return await createImageBitmap(photo.file || (await fetch(photo.src).then((r) => r.blob())));
  } finally {
    if (photo.file) URL.revokeObjectURL(url);
  }
}

async function ensurePhotoTexture(photo, mode = proxyMgr.mode) {
  const key = `${photo.id}_${mode}`;
  if (gpu.hasKey(key)) return key;

  let blob = null;
  if (mode !== 'off') {
    blob = await proxyMgr.get(photo, mode);
  }
  if (!blob) {
    blob = photo.file || (await fetch(photo.src).then((r) => r.blob()));
  }
  const maxDim = mode === 'fast' ? 800 : mode === 'std' ? 1280 : gpu.maxPreviewDim;
  let bmp;
  // One-step hardware decode & resize (eliminates full-res 30MP intermediate main-thread canvas)
  if (photo.naturalWidth && photo.naturalHeight && Math.max(photo.naturalWidth, photo.naturalHeight) > maxDim) {
    const sc = maxDim / Math.max(photo.naturalWidth, photo.naturalHeight);
    const rw = Math.max(16, Math.round(photo.naturalWidth * sc));
    const rh = Math.max(16, Math.round(photo.naturalHeight * sc));
    try {
      bmp = await createImageBitmap(blob, { resizeWidth: rw, resizeHeight: rh, resizeQuality: 'medium' });
    } catch {
      bmp = await createImageBitmap(blob);
    }
  } else {
    bmp = await createImageBitmap(blob);
    if (!photo.naturalWidth) { photo.naturalWidth = bmp.width; photo.naturalHeight = bmp.height; }
    if (Math.max(bmp.width, bmp.height) > maxDim) {
      const sc = maxDim / Math.max(bmp.width, bmp.height);
      const rw = Math.max(16, Math.round(bmp.width * sc));
      const rh = Math.max(16, Math.round(bmp.height * sc));
      try {
        const resized = await createImageBitmap(bmp, { resizeWidth: rw, resizeHeight: rh, resizeQuality: 'medium' });
        bmp.close();
        bmp = resized;
      } catch {
        const c = document.createElement('canvas');
        c.width = rw; c.height = rh;
        c.getContext('2d').drawImage(bmp, 0, 0, rw, rh);
        bmp.close();
        bmp = await createImageBitmap(c);
      }
    }
  }
  gpu.uploadPhotoTexture(key, bmp);
  bmp.close();
  return key;
}

function prefetchNeighbors(idx) {
  const offsets = gpu.tier === 'dgpu' ? [1, -1, 2] : [1, -1];
  for (const off of offsets) {
    const ni = idx + off;
    if (ni >= 0 && ni < state.photos.length) {
      ensurePhotoTexture(state.photos[ni]).catch(() => {});
    }
  }
}

function drawOverlayWatermark(gpuCanvas, photo, skipWm) {
  const ov = $('overlayCanvas');
  const oc = $('origCanvas');
  const pw = gpuCanvas.width;
  const ph = gpuCanvas.height;
  const sizeChanged = ov.width !== pw || ov.height !== ph;
  if (sizeChanged) { ov.width = pw; ov.height = ph; oc.width = pw; oc.height = ph; }

  const overlayKey = `${photo.id}|${pw}x${ph}|${origMode}|${skipWm}|${state.wm.mode}|${state.wm.style}|${state.wm.pos}|${state.wm.scale}|${state.wm.margin}|${state.wm.opacity}|${state.wm.shadow}`;
  // Skip GPU->CPU corner readback & redundant 2D redraw while dragging sliders
  if (!wmDirty && !sizeChanged && overlayKey === lastWmOverlayKey) return;
  if (isDraggingControl && lastWmDecision.photoId === photo.id && overlayKey === lastWmOverlayKey) return;

  const ctx = ov.getContext('2d');
  ctx.clearRect(0, 0, pw, ph);
  const badge = $('wmAutoBadge');

  if (origMode || state.wm.mode === 3 || skipWm) {
    badge.textContent = origMode ? 'ORIGINAL 原图' : 'WM OFF 水印已关';
    lastWmOverlayKey = overlayKey;
    wmDirty = false;
    return;
  }

  const probe = wmEngine.getImage(true, state.wm.style) || wmEngine.getImage(false, state.wm.style);
  if (!probe) return;
  const wmW = Math.max(24, Math.round(pw * (state.wm.scale / 100)));
  const wmH = Math.max(12, Math.round(wmW * ((probe.naturalHeight || probe.height) / Math.max(1, probe.naturalWidth || probe.width))));
  const pad = Math.round(Math.min(pw, ph) * (state.wm.margin / 1000));
  let x = pad, y = ph - pad - wmH;
  if (state.wm.pos === 1) { x = pw - pad - wmW; y = ph - pad - wmH; }
  else if (state.wm.pos === 2) { x = pad; y = pad; }
  else if (state.wm.pos === 3) { x = pw - pad - wmW; y = pad; }

  // Zero-readback during active drag: reuse previous corner luminance decision
  let luma = lastWmDecision.luma;
  if (!isDraggingControl || lastWmDecision.photoId !== photo.id) {
    try {
      cornerProbeCtx.drawImage(gpuCanvas, x, y, wmW, wmH, 0, 0, 32, 18);
      const sd = cornerProbeCtx.getImageData(0, 0, 32, 18).data;
      let sum = 0, cnt = 0;
      for (let i = 0; i < sd.length; i += 8) {
        sum += 0.2126 * sd[i] + 0.7152 * sd[i + 1] + 0.0722 * sd[i + 2];
        cnt++;
      }
      luma = sum / Math.max(1, cnt);
    } catch {}
    lastWmDecision = { useWhite: luma < 142, luma, photoId: photo.id };
  }

  const useWhite = state.wm.mode === 1 ? true : state.wm.mode === 2 ? false : luma < 142;
  const wmImg = wmEngine.getImage(useWhite, state.wm.style);
  if (wmImg) {
    ctx.save();
    ctx.globalAlpha = state.wm.opacity / 100;
    if (state.wm.shadow > 0) {
      ctx.shadowColor = useWhite
        ? `rgba(0,0,0,${Math.min(0.85, state.wm.shadow / 140)})`
        : `rgba(255,255,255,${Math.min(0.7, state.wm.shadow / 170)})`;
      ctx.shadowBlur = Math.max(2, Math.round(wmW * 0.08 * (state.wm.shadow / 100)));
    }
    ctx.drawImage(wmImg, x, y, wmW, wmH);
    ctx.restore();
  }
  badge.textContent = `${state.wm.mode === 0 ? 'AUTO' : 'LOCK'} · ${useWhite ? '纯白官方水印' : '纯黑官方水印'} · L=${Math.round(luma)}`;
  $('wmInfoText').textContent = `内置萨传官方水印 · ${state.wm.style === 1 ? '精简版' : '完整版'} · 当前${useWhite ? '纯白' : '纯黑'}`;
  lastWmOverlayKey = overlayKey;
  wmDirty = false;
}

async function renderCurrent(immediate = false) {
  const p = state.photos[state.activeIdx];
  if (!p) {
    $('previewFrame').classList.add('hidden');
    $('viewfinder').classList.add('visible');
    $('filmstripWrap').style.display = 'none';
    return;
  }
  $('previewFrame').classList.remove('hidden');
  $('viewfinder').classList.remove('visible');
  $('filmstripWrap').style.display = 'flex';
  $('previewFrame').classList.toggle('skipped-dim', p.status === 'reject');
  $('skipBanner').style.display = p.status === 'reject' ? 'block' : 'none';

  const key = await ensurePhotoTexture(p);
  if (state.photos[state.activeIdx]?.id !== p.id) return;
  const rs = getRenderStateForPhoto(state, p);
  if (curvesDirty) {
    gpu.setCurveRGBA(packCurveTextureRGBA(rs.curves));
    curvesDirty = false;
  }

  const full = getFullPhotoDims(p);
  const appliedCrop = getAppliedCrop(rs.tone, full.w, full.h);

  const payload = {
    key,
    tone: rs.tone,
    bypass: origMode,
    lutStrength: activeLutStrength,
    autoEvDelta: rs.autoEvDelta,
    autoWarmDelta: rs.autoWarmDelta,
    cropRect: appliedCrop,
    onAfterDraw: (gpuCanvas) => {
      drawOverlayWatermark(gpuCanvas, p, rs.skipWm);
      updateCropOverlay();
      updateGpuBadge(gpu.getInfo());
    },
  };
  if (immediate) gpu.renderNow(payload);
  else gpu.requestRender(payload);

  // Split original comparison canvas (aligned with applied crop & straighten angle)
  const oc = $('origCanvas');
  if (splitMode) {
    const srcImg = await loadOrigThumbnail(p);
    if (srcImg && oc.width && oc.height) {
      const octx = oc.getContext('2d');
      octx.save();
      octx.fillStyle = '#0c0b0a';
      octx.fillRect(0, 0, oc.width, oc.height);
      const cr = appliedCrop || { x: 0, y: 0, w: 1, h: 1 };
      const fullW = oc.width / cr.w;
      const fullH = oc.height / cr.h;
      const ang = ((rs.tone.angle || 0) * Math.PI) / 180;
      const sc = 1 + Math.abs(Math.sin(ang)) * 0.44;
      octx.translate(-cr.x * fullW + fullW / 2, -cr.y * fullH + fullH / 2);
      octx.rotate(ang);
      octx.scale(sc, sc);
      octx.drawImage(srcImg, -fullW / 2, -fullH / 2, fullW, fullH);
      octx.restore();
    }
    oc.style.display = 'block';
    oc.style.clipPath = `inset(0 ${100 - splitPct}% 0 0)`;
    $('splitLine').style.display = 'block';
    $('splitLine').style.left = `${splitPct}%`;
    $('splitLeft').style.display = 'block';
    $('splitRight').style.display = 'block';
  } else {
    oc.style.display = 'none';
    $('splitLine').style.display = 'none';
    $('splitLeft').style.display = 'none';
    $('splitRight').style.display = 'none';
  }
}

// Bounded LRU cache for split-compare original images (2 on mobile, 6 on desktop)
const origImgCache = new Map();
function loadOrigThumbnail(photo) {
  if (origImgCache.has(photo.id)) {
    const hit = origImgCache.get(photo.id);
    origImgCache.delete(photo.id);
    origImgCache.set(photo.id, hit);
    return Promise.resolve(hit);
  }
  const maxCache = isMobileViewport() ? 2 : 6;
  return new Promise((res) => {
    const im = new Image();
    im.onload = () => {
      while (origImgCache.size >= maxCache) {
        origImgCache.delete(origImgCache.keys().next().value);
      }
      origImgCache.set(photo.id, im);
      res(im);
    };
    im.onerror = () => res(null);
    im.src = photo.src;
  });
}

function updateCounts() {
  const total = state.photos.length;
  const pick = state.photos.filter((p) => p.status === 'pick').length;
  const rej = state.photos.filter((p) => p.status === 'reject').length;
  const warn = state.photos.filter((p) => (p.sharp || 100) < 62 || (p.highClipPct || 0) > 5 || (p.lowClipPct || 0) > 12).length;
  const burstIds = new Set(state.photos.filter((p) => p.burst > 0).map((p) => p.burst));
  const ok = total - rej;

  $('stTotal').textContent = total;
  $('stPick').textContent = pick;
  $('stBurst').textContent = `${burstIds.size}组`;
  $('stWarn').textContent = warn;
  $('fcAll').textContent = total;
  $('fcPick').textContent = pick;
  $('fcBurst').textContent = burstIds.size;
  $('fcRej').textContent = rej;
  $('expPickCount').textContent = pick;
  $('expOkCount').textContent = ok;
  const expN = activeExportScope === 'pick' ? pick : activeExportScope === 'ok' ? ok : (total > 0 ? 1 : 0);
  $('btnExpNum').textContent = expN;
}

function renderFilmstrip() {
  const strip = $('filmstrip');
  strip.innerHTML = '';
  let list = state.photos.map((p, idx) => ({ ...p, _idx: idx }));
  if (state.filterMode === 'pick') list = list.filter((p) => p.status === 'pick');
  else if (state.filterMode === 'burst') list = list.filter((p) => p.burst > 0);
  else if (state.filterMode === 'reject') list = list.filter((p) => p.status === 'reject');
  if (state.sortMode === 'sharp') list.sort((a, b) => (b.sharp || 0) - (a.sharp || 0));

  const makeEl = (p) => {
    const d = document.createElement('div');
    d.dataset.pid = p.id;
    const isOv = state.overrides.has(p.id);
    const thumbUrl = p.thumbSrc || (state.photos.length <= 24 || !p.file ? p.src : '');
    d.className = `thumb-item ${thumbUrl ? '' : 'thumb-loading'} ${p._idx === state.activeIdx ? 'active' : ''} ${p.status === 'pick' ? 'picked' : ''} ${p.status === 'reject' ? 'rejected' : ''} ${isOv ? 'overridden' : ''}`;
    d.innerHTML = `
      <img ${thumbUrl ? `src="${escHtml(thumbUrl)}"` : ''} alt="${escHtml(p.name)}" loading="lazy" decoding="async">
      ${p.best ? '<span class="thumb-crown">★</span>' : ''}
      ${p.status === 'pick' ? '<span class="thumb-badge tb-pick">P</span>' : ''}
      ${p.status === 'reject' ? '<span class="thumb-badge tb-rej">X</span>' : ''}
      ${p.sharp != null ? `<span class="thumb-score">${escHtml(p.sharp)}</span>` : ''}
      <span class="thumb-code">${String(p._idx + 1).padStart(2, '0')}</span>
    `;
    d.onclick = () => selectPhoto(p._idx);
    return d;
  };

  if (state.sortMode === 'time') {
    let i = 0;
    while (i < list.length) {
      const p = list[i];
      if (p.burst > 0) {
        const bid = p.burst;
        const grp = [];
        while (i < list.length && list[i].burst === bid) { grp.push(list[i]); i++; }
        if (grp.length > 1) {
          const wrap = document.createElement('div');
          wrap.className = 'burst-wrap';
          wrap.innerHTML = `<div class="burst-bracket"></div><span class="burst-label">连拍 #${bid} · ${grp.length}张</span>`;
          grp.forEach((g) => wrap.appendChild(makeEl(g)));
          strip.appendChild(wrap);
          continue;
        }
        strip.appendChild(makeEl(grp[0]));
      } else {
        strip.appendChild(makeEl(p));
        i++;
      }
    }
  } else {
    list.forEach((p) => strip.appendChild(makeEl(p)));
  }
  updateCounts();
}

// Incremental single-thumbnail DOM patcher (zero filmstrip rebuild flicker during 400-photo analysis)
function updateFilmstripThumb(p) {
  const el = $('filmstrip').querySelector(`[data-pid="${p.id}"]`);
  if (!el) return;
  const src = p.thumbSrc || p.src;
  if (src) {
    const img = el.querySelector('img');
    if (img && img.src !== src) img.src = src;
    el.classList.remove('thumb-loading');
  }
  if (p.sharp != null) {
    let sc = el.querySelector('.thumb-score');
    if (!sc) {
      sc = document.createElement('span');
      sc.className = 'thumb-score';
      el.appendChild(sc);
    }
    sc.textContent = p.sharp;
  }
}

function updateInspectPanel(p) {
  if (!p) return;
  $('topIdx').textContent = `${String(state.activeIdx + 1).padStart(2, '0')}/${String(state.photos.length).padStart(2, '0')}`;
  $('topName').textContent = p.name;
  const sharpStr = p.sharp != null ? `清晰度 ${p.sharp}` : '分析中...';
  $('topMeta').textContent = `${p.exif?.summary || p.meta || ''} · ${sharpStr}`.replace(/^ · /, '');
  $('btnSkip').classList.toggle('skip-active', p.status === 'reject');

  if (p.sharp != null) {
    $('inSharpVal').textContent = `${p.sharp} / 100 · ${p.sharp >= 85 ? '极清' : p.sharp >= 65 ? '可用' : '偏糊'}`;
    const col = p.sharp >= 75 ? 'var(--ok)' : p.sharp >= 60 ? 'var(--amber)' : 'var(--leica-red)';
    $('inSharpVal').style.color = col;
    $('inSharpBar').style.width = `${p.sharp}%`;
    $('inSharpBar').style.background = col;
    $('inHigh').textContent = p.high || '--';
    $('inLow').textContent = p.low || '--';
  }
  $('inBurstNote').textContent = p.burst > 0
    ? `连拍 #${p.burst}${p.best ? ' · ★ 组内最清晰（推荐保留）' : ' · 建议对比同组最佳张'}`
    : '单张独立拍摄 · 未分组';
}

async function selectPhoto(idx) {
  if (idx < 0 || idx >= state.photos.length) return;
  const mySeq = ++selectSeq;
  sharedWorkerPool.setForegroundBusy(true);
  try {
    state.activeIdx = idx;
    curvesDirty = true;
    wmDirty = true;
    viewZoom = 1; panX = 0; panY = 0;
    applyViewportTransform();
    const p = state.photos[idx];
    updateInspectPanel(p);
    syncAllDials();
    drawCurveCanvas();
    // Highlight active thumb in place without full filmstrip rebuild when possible
    const strip = $('filmstrip');
    const targetThumb = strip.querySelector(`[data-pid="${p.id}"]`);
    if (targetThumb) {
      strip.querySelectorAll('.thumb-item.active').forEach((n) => n.classList.remove('active'));
      targetThumb.classList.add('active');
      targetThumb.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    } else {
      renderFilmstrip();
      strip.querySelector('.thumb-item.active')?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' });
    }
    await recomputeComposedLut(false);
    if (mySeq !== selectSeq) return; // Stale switch cancelled!
    await renderCurrent(true);
    if (mySeq !== selectSeq) return;
    if (loupeMode) ensureOrigLoupeBitmap(p);
    prefetchNeighbors(idx);
    mobileCtrl?.sync();
  } finally {
    if (mySeq === selectSeq) sharedWorkerPool.setForegroundBusy(false);
  }
}

let histTimer;
function pushUndoLater() {
  clearTimeout(histTimer);
  histTimer = setTimeout(() => snapshotHistory(state), 220);
}

function renderCustomRecipes() {
  const wrap = $('customRecipesWrap');
  wrap.innerHTML = '';
  customRecipes.forEach((r, idx) => {
    const chip = document.createElement('button');
    chip.className = 'cp-chip';
    chip.innerHTML = `<span>${escHtml(r.name)}</span><span class="cp-del" title="删除">×</span>`;
    chip.onclick = (e) => {
      if (e.target.classList.contains('cp-del')) {
        e.stopPropagation();
        customRecipes.splice(idx, 1);
        saveCustomRecipes(customRecipes);
        renderCustomRecipes();
        return;
      }
      applyRecipeObject(r);
    };
    wrap.appendChild(chip);
  });
}

function applyRecipeObject(r) {
  state.activeRecipeId = r.id;
  state.activeRecipeName = r.name;
  const target = getActiveTone(state);
  Object.assign(target, r.tone);
  if (r.curves) {
    const curves = getActiveCurves(state);
    const cloned = cloneCurves(r.curves);
    Object.assign(curves, cloned);
    curvesDirty = true;
  }
  wmDirty = true;
  document.querySelectorAll('#recipePresetGrid .pbtn').forEach((b) => b.classList.toggle('active', b.dataset.preset === r.id));
  syncAllDials();
  drawCurveCanvas();
  pushUndoLater();
  renderCurrent();
  showToast(`已套用「${r.name}」配方`);
}

function startProxyBuildWithUI(mode) {
  proxyMgr.mode = mode;
  document.querySelectorAll('#proxyModeBar .seg-btn').forEach((x) => x.classList.toggle('active', x.dataset.proxy === mode));
  savePrefs();
  if (mode === 'off') { refreshProxyStats(); return; }
  proxyAbort?.abort();
  proxyAbort = new AbortController();
  $('popProxyFill').style.width = '0%';
  $('popProxyPct').textContent = '0%';
  $('proxyPillTxt').textContent = mode === 'fast' ? '极速代理 800px' : '标准代理 1280px';
  $('proxyLed').className = 'led-amber';
  proxyMgr.buildAll(state.photos, mode, (done, total) => {
    const pct = Math.round((done / Math.max(1, total)) * 100);
    $('popProxyFill').style.width = `${pct}%`;
    $('popProxyPct').textContent = `${pct}%`;
    $('popProxyStatus').textContent = `低优后台预渲染 ${done}/${total}…`;
  }, proxyAbort.signal).then(async () => {
    if (!proxyAbort?.signal.aborted) {
      await refreshProxyStats();
      showToast('后台智能代理预渲染完成，可随时关闭复原原片');
    }
  });
}

function openLargeRollProxyPrompt(count) {
  $('proxyPromptDesc').textContent = `检测到导入 ${count} 张照片。开启智能代理可在后台低优先级预渲染轻量预览图，确保选片与调色全程丝滑不卡顿；可随时在顶栏切换回原片，导出始终 100% 原片画质。`;
  $('proxyPromptModal').classList.add('open');
}

async function parseExifBackground(items, token) {
  const chunk = 8;
  for (let i = 0; i < items.length; i += chunk) {
    if (token !== rollToken) return;
    await sharedWorkerPool.waitIfBusy();
    const slice = items.slice(i, i + chunk);
    await Promise.all(slice.map(async (p) => {
      if (!p.file || !(/\.jpe?g$/i.test(p.name) || p.file.type === 'image/jpeg')) return;
      try {
        const headBuf = await p.file.slice(0, 128 * 1024).arrayBuffer();
        p.exif = parseExifFromBuffer(headBuf);
      } catch {}
    }));
    const cur = state.photos[state.activeIdx];
    if (cur && slice.includes(cur)) updateInspectPanel(cur);
    await new Promise((r) => setTimeout(r, 0));
  }
}

async function loadRoll(items, promptProxy = false) {
  rollToken++;
  const myToken = rollToken;
  cullAbort?.abort();
  proxyAbort?.abort();
  cullAbort = new AbortController();

  // Release old blob URLs (original + 160px micro-thumbnails) & loupe bitmap
  clearOrigLoupeBitmap();
  for (const old of state.photos) {
    if (old.src?.startsWith('blob:')) URL.revokeObjectURL(old.src);
    if (old.thumbSrc?.startsWith('blob:')) URL.revokeObjectURL(old.thumbSrc);
  }
  origImgCache.clear();
  photoBitmapMeta.clear();
  state.overrides.clear();
  state.wmSkippedIds.clear();
  state.refAlignIdx = -1;
  state.photos = items;
  curvesDirty = true;
  wmDirty = true;

  $('cullStatusTxt').textContent = '分析中...';
  $('cullCoreTxt').textContent = sharedWorkerPool.supported ? `WORKER ${sharedWorkerPool.size} 核` : 'MAIN THREAD';
  setStatus(`已载入 ${items.length} 张照片 · 首屏已就绪，后台低优分析中...`);
  renderFilmstrip();
  await selectPhoto(items.length > 0 ? Math.min(2, items.length - 1) : -1);

  if (promptProxy) {
    openLargeRollProxyPrompt(items.length);
  }

  // Background chunked EXIF read (zero import blocking)
  parseExifBackground(items, myToken);

  // Set default ColorMatch ref image thumbnail if available
  if (items.length > 0 && !state.cm.refStats) {
    const refSrc = items.find((x) => x.name.includes('4834')) || items[0];
    $('cmRefImg').src = refSrc.src;
    loadOrigThumbnail(refSrc).then((im) => {
      if (im && myToken === rollToken) {
        state.cm.refStats = extractStatsFromImage(im, 140);
        updateSwatchesUI(state.cm.refStats.swatches);
      }
    });
  }

  // Run multi-core Worker culling analysis with bounded concurrency & incremental thumb patches
  const { burstCount, elapsedSec, aborted } = await analyzePhotos(
    state.photos,
    (done, total, p) => {
      updateFilmstripThumb(p);
      if (p.id === state.photos[state.activeIdx]?.id) updateInspectPanel(p);
      $('cullSummaryTxt').textContent = `后台分析 ${done} / ${total} 张…`;
    },
    cullAbort.signal
  );
  if (aborted || myToken !== rollToken) return;

  $('cullStatusTxt').textContent = '分析完成';
  $('cullSummaryTxt').textContent = `已扫描 ${state.photos.length} 张 · ${elapsedSec.toFixed(2)}s · ${burstCount} 组连拍`;
  updateInspectPanel(state.photos[state.activeIdx]);
  renderFilmstrip(); // Single final rebuild to display computed burst brackets cleanly
  wmDirty = true;
  await renderCurrent(true);
  setStatus(`READY · 已载入 ${state.photos.length} 张 · ${gpu.backend} (${gpu.gpuName})`);
  await refreshProxyStats();
}

async function importDemoRoll() {
  const items = DEMO_SPEC.map((d, i) => ({
    id: i + 1,
    name: d.name,
    src: d.src,
    meta: d.meta,
    cacheKey: `demo_${d.name}`,
    file: null,
    exif: { summary: d.meta, timestamp: 1735000000000 + (i <= 3 ? i * 1200 : i * 25000) },
    status: d.status,
    sharp: null,
    burst: 0,
    best: false,
  }));
  await loadRoll(items);
  showToast('已载入 8 张体验样片并完成多核智能分析');
}

async function importFileList(fileList) {
  const files = [...fileList].filter((f) => /\.(jpe?g|png|webp|bmp|heic|heif)$/i.test(f.name) || f.type.startsWith('image/'));
  if (!files.length) { showToast('未检测到支持的图片文件'); return; }
  files.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));

  // Instant first-paint: build lightweight index synchronously (zero EXIF await blocking!)
  const items = files.map((f, i) => ({
    id: Date.now() + i,
    name: f.name,
    src: URL.createObjectURL(f),
    thumbSrc: null,
    cacheKey: `${f.name}_${f.size}_${f.lastModified}`,
    file: f,
    exif: { summary: '' },
    meta: `${(f.size / (1024 * 1024)).toFixed(1)} MB`,
    status: 'none',
    sharp: null,
    burst: 0,
    best: false,
  }));
  const shouldAskProxy = items.length >= 40;
  await loadRoll(items, shouldAskProxy);
}

async function importFolder() {
  if (typeof window.showDirectoryPicker === 'function') {
    try {
      const dir = await window.showDirectoryPicker({ mode: 'read' });
      const files = [];
      for await (const entry of dir.values()) {
        if (entry.kind === 'file') {
          const f = await entry.getFile();
          if (/\.(jpe?g|png|webp|bmp)$/i.test(f.name) || f.type.startsWith('image/')) files.push(f);
        }
      }
      if (files.length) { await importFileList(files); return; }
      showToast('该文件夹中没有图片');
      return;
    } catch (e) {
      if (e?.name === 'AbortError') return;
    }
  }
  $('fileInput').click();
}

function bindEvents() {
  // Tabs
  document.querySelectorAll('#tabWell .ctab').forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll('#tabWell .ctab').forEach((b) => b.classList.toggle('active', b === btn));
      document.querySelectorAll('.tab-body').forEach((p) => p.classList.toggle('active', p.id === 'tab-' + btn.dataset.tab));
    };
  });

  // Theme switch
  $('btnTheme').onclick = () => {
    const isLight = document.documentElement.classList.toggle('light');
    $('btnThemeText').textContent = isLight ? '黑漆' : '银铬';
    savePrefs();
    showToast(isLight ? '已切换至银铬日间机身' : '已切换至黑漆暗房机身');
  };

  // Accordions (auto-show draggable crop box when expanding CROP section)
  document.querySelectorAll('.sec-head.collapsible').forEach((h) => {
    h.onclick = () => {
      const sec = $(h.dataset.sec);
      if (!sec) return;
      const willOpen = sec.classList.contains('collapsed');
      sec.classList.toggle('collapsed');
      if (h.dataset.sec === 'sec-crop' && state.photos.length) {
        if (willOpen) setCropMode(true);
        else if (cropMode) setCropMode(false, true);
      }
    };
  });

  // Import buttons
  $('btnImport').onclick = () => importFolder();
  $('btnVfFolder').onclick = () => importFolder();
  $('btnVfFiles').onclick = () => $('fileInput').click();
  $('btnVfDemo').onclick = () => importDemoRoll();
  $('fileInput').onchange = (e) => { if (e.target.files?.length) importFileList(e.target.files); e.target.value = ''; };

  // Drag & drop
  const vp = $('viewport');
  vp.addEventListener('dragover', (e) => { e.preventDefault(); vp.classList.add('drag-over'); });
  vp.addEventListener('dragleave', () => vp.classList.remove('drag-over'));
  vp.addEventListener('drop', (e) => {
    e.preventDefault();
    vp.classList.remove('drag-over');
    if (e.dataTransfer.files?.length) importFileList(e.dataTransfer.files);
  });

  // Tone sliders
  const toneMap = {
    slEV: 'ev', slContrast: 'contrast', slHigh: 'high', slShad: 'shad', slBlacks: 'blacks',
    slHdr: 'hdr', slWarm: 'warm', slTint: 'tint', slVib: 'vib', slClarity: 'clarity',
    slSharp: 'sharp', slFade: 'fade', slVig: 'vig', slGrain: 'grain', slAngle: 'angle',
  };
  Object.entries(toneMap).forEach(([id, key]) => {
    const el = $(id);
    el.onpointerdown = () => beginInteraction();
    el.onpointerup = () => endInteraction(false);
    el.onpointercancel = () => endInteraction(false);
    el.oninput = () => {
      const t = getActiveTone(state);
      t[key] = +el.value;
      updateSingleToneDial(id, key);
      pushUndoLater();
      renderCurrent();
      endInteraction(false);
    };
    el.ondblclick = () => {
      const t = getActiveTone(state);
      t[key] = +(el.dataset.def ?? 0);
      updateSingleToneDial(id, key);
      wmDirty = true;
      pushUndoLater();
      renderCurrent(true);
    };
  });

  // Toggles & Scope
  $('btnAutoExp').onclick = () => { const t = getActiveTone(state); t.autoExposure = !t.autoExposure; syncAllDials(); renderCurrent(); };
  $('btnAutoWB').onclick = () => { const t = getActiveTone(state); t.autoWB = !t.autoWB; syncAllDials(); renderCurrent(); };
  $('btnMono').onclick = () => { const t = getActiveTone(state); t.mono = !t.mono; syncAllDials(); pushUndoLater(); renderCurrent(); };
  $('btnOverride').onclick = () => {
    const p = state.photos[state.activeIdx];
    if (!p) return;
    if (state.overrides.has(p.id)) {
      state.overrides.delete(p.id);
      showToast(`${p.name} 已恢复使用全局参数`);
    } else {
      state.overrides.set(p.id, { tone: { ...state.globalTone }, curves: cloneCurves(state.globalCurves) });
      showToast(`${p.name} 已开启单张独立微调`);
    }
    syncAllDials(); drawCurveCanvas(); renderFilmstrip(); renderCurrent();
  };
  $('btnSyncAll').onclick = () => {
    const curTone = getActiveTone(state);
    const curCurves = getActiveCurves(state);
    state.globalTone = { ...curTone };
    state.globalCurves = cloneCurves(curCurves);
    state.overrides.clear();
    syncAllDials(); renderFilmstrip(); renderCurrent();
    showToast('已将当前调色参数同步至全部照片');
  };
  $('btnAlignRef').onclick = () => {
    if (!state.photos.length) return;
    if (state.refAlignIdx === state.activeIdx) {
      state.refAlignIdx = -1;
      showToast('已取消光线一致性对齐');
    } else {
      state.refAlignIdx = state.activeIdx;
      showToast(`已设 ${state.photos[state.activeIdx].name} 为光线基准并对齐全组`);
    }
    syncAllDials(); renderCurrent();
  };

  $('btnResetAll').onclick = () => {
    const t = getActiveTone(state);
    Object.assign(t, BUILTIN_RECIPES[0].tone, { angle: 0, cropRatio: 'free', cropRect: null });
    cropMode = false;
    const c = getActiveCurves(state);
    Object.assign(c, createIdentityCurves());
    curvesDirty = true;
    wmDirty = true;
    state.activeRecipeId = 'raw';
    state.activeRecipeName = '原片';
    state.cm.colorStrength = 0; state.cm.toneStrength = 0;
    state.lut.strength = 0;
    document.querySelectorAll('#recipePresetGrid .pbtn').forEach((b) => b.classList.toggle('active', b.dataset.preset === 'raw'));
    syncAllDials(); drawCurveCanvas(); recomputeComposedLut(false).then(() => renderCurrent());
    snapshotHistory(state);
    showToast('已归零全部调色参数');
  };
  $('btnUndo').onclick = () => { if (undoHistory(state)) { curvesDirty = true; wmDirty = true; syncAllDials(); drawCurveCanvas(); renderCurrent(); showToast('已撤销'); } };
  $('btnRedo').onclick = () => { if (redoHistory(state)) { curvesDirty = true; wmDirty = true; syncAllDials(); drawCurveCanvas(); renderCurrent(); showToast('已重做'); } };
  $('btnResetAngle').onclick = () => { getActiveTone(state).angle = 0; syncAllDials(); renderCurrent(); };
  $('btnResetCrop').onclick = () => {
    const t = getActiveTone(state);
    t.cropRect = null;
    t.cropRatio = 'free';
    setCropMode(false, true);
    pushUndoLater();
    showToast('已重置裁剪范围');
  };
  $('btnApplyCrop').onclick = () => setCropMode(false);
  $('btnCropDoneFloat').onclick = (e) => { e.stopPropagation(); setCropMode(false); };

  // Curve editor
  $('btnToggleCurve').onclick = (e) => {
    const panel = $('curvePanel');
    const open = panel.style.display === 'none';
    panel.style.display = open ? 'flex' : 'none';
    e.currentTarget.classList.toggle('on', open);
    if (open) drawCurveCanvas();
  };
  document.querySelectorAll('#curveChPills .curve-ch-btn').forEach((b) => {
    b.onclick = () => {
      activeCurveCh = b.dataset.ch;
      document.querySelectorAll('#curveChPills .curve-ch-btn').forEach((x) => x.classList.toggle('active', x === b));
      drawCurveCanvas();
    };
  });
  $('btnResetCurve').onclick = () => { getActiveCurves(state)[activeCurveCh] = [[0, 0], [255, 255]]; curvesDirty = true; drawCurveCanvas(); renderCurrent(); };
  document.querySelectorAll('.curve-pbtn').forEach((b) => {
    b.onclick = () => {
      const c = getActiveCurves(state);
      c.rgb = CURVE_PRESETS[b.dataset.cp].map((pt) => [...pt]);
      activeCurveCh = 'rgb';
      curvesDirty = true;
      document.querySelectorAll('#curveChPills .curve-ch-btn').forEach((x) => x.classList.toggle('active', x.dataset.ch === 'rgb'));
      drawCurveCanvas(); pushUndoLater(); renderCurrent();
    };
  });
  const cc = $('curveCanvas');
  let dragPt = -1;
  const ccPt = (e) => {
    const r = cc.getBoundingClientRect();
    return [
      Math.max(0, Math.min(255, Math.round(((e.clientX - r.left) / r.width) * 255))),
      Math.max(0, Math.min(255, Math.round((1 - (e.clientY - r.top) / r.height) * 255))),
    ];
  };
  cc.addEventListener('pointerdown', (e) => {
    beginInteraction();
    const [mx, my] = ccPt(e);
    const pts = getActiveCurves(state)[activeCurveCh];
    dragPt = pts.findIndex(([px, py]) => Math.hypot(px - mx, py - my) < 22);
    if (dragPt === -1 && pts.length < 7) { pts.push([mx, my]); pts.sort((a, b) => a[0] - b[0]); dragPt = pts.findIndex(([px, py]) => px === mx && py === my); }
    cc.setPointerCapture(e.pointerId);
    curvesDirty = true;
    drawCurveCanvas(); renderCurrent();
  });
  cc.addEventListener('pointermove', (e) => {
    if (dragPt < 0) return;
    const [mx, my] = ccPt(e);
    const pts = getActiveCurves(state)[activeCurveCh];
    if (dragPt === 0) pts[0] = [0, my];
    else if (dragPt === pts.length - 1) pts[pts.length - 1] = [255, my];
    else pts[dragPt] = [Math.max(pts[dragPt - 1][0] + 8, Math.min(pts[dragPt + 1][0] - 8, mx)), my];
    curvesDirty = true;
    drawCurveCanvas(); renderCurrent();
  });
  cc.addEventListener('pointerup', () => { dragPt = -1; pushUndoLater(); endInteraction(false); });

  // Presets & Custom Recipes
  document.querySelectorAll('#recipePresetGrid .pbtn').forEach((btn) => {
    btn.onclick = () => {
      const r = BUILTIN_RECIPES.find((x) => x.id === btn.dataset.preset);
      if (r) applyRecipeObject(r);
    };
  });
  $('btnSaveRecipe').onclick = () => { $('saveRecipeRow').classList.remove('hidden-row'); $('txtRecipeName').focus(); };
  $('btnCancelSaveRecipe').onclick = () => $('saveRecipeRow').classList.add('hidden-row');
  $('btnConfirmSaveRecipe').onclick = () => {
    const name = $('txtRecipeName').value.trim();
    if (!name) return;
    customRecipes.push({
      id: 'c_' + Date.now(),
      name,
      tone: { ...getActiveTone(state) },
      curves: cloneCurves(getActiveCurves(state)),
    });
    saveCustomRecipes(customRecipes);
    renderCustomRecipes();
    $('txtRecipeName').value = '';
    $('saveRecipeRow').classList.add('hidden-row');
    showToast(`已保存自定义配方「${name}」`);
  };
  $('btnExportJson').onclick = () => {
    const json = serializeRecipe(state.activeRecipeName, getActiveTone(state), getActiveCurves(state), state.cm);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${state.activeRecipeName || 'sii_recipe'}.sii-recipe.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast('已导出 .sii-recipe.json');
  };
  $('btnImportJson').onclick = () => $('recipeImportInput').click();
  $('recipeImportInput').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const rec = parseRecipeJson(await f.text());
      customRecipes.push(rec);
      saveCustomRecipes(customRecipes);
      renderCustomRecipes();
      applyRecipeObject(rec);
    } catch (err) {
      showToast(err.message);
    }
    e.target.value = '';
  };

  // ColorMatch
  $('btnPickRef').onclick = () => $('refImgInput').click();
  $('refImgInput').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const url = URL.createObjectURL(f);
    $('cmRefImg').src = url;
    const bmp = await createImageBitmap(f);
    state.cm.refStats = extractStatsFromImage(bmp, 160);
    bmp.close();
    updateSwatchesUI(state.cm.refStats.swatches);
    await recomputeComposedLut();
    renderCurrent();
    showToast(`已提取参考图「${f.name}」色彩统计`);
    e.target.value = '';
  };
  $('btnUseCurrentRef').onclick = async () => {
    const p = state.photos[state.activeIdx];
    if (!p) return;
    $('cmRefImg').src = p.src;
    const bmp = await loadDisplayImage(p);
    state.cm.refStats = extractStatsFromImage(bmp, 160);
    bmp.close();
    updateSwatchesUI(state.cm.refStats.swatches);
    await recomputeComposedLut();
    renderCurrent();
    showToast(`已将 ${p.name} 设为配色参考基准`);
  };
  $('btnSkinProtect').onclick = async (e) => {
    state.cm.skinProtect = !state.cm.skinProtect;
    e.currentTarget.classList.toggle('on', state.cm.skinProtect);
    $('skinStateTxt').textContent = state.cm.skinProtect ? 'ON' : 'OFF';
    await recomputeComposedLut();
    renderCurrent();
  };
  const onCmSlider = async (key, id, val) => {
    beginInteraction();
    state.cm[key] = val;
    updateDialUI($(id), $('v' + id.slice(2)), `${val}%`);
    await recomputeComposedLut(true); // Fast 17^3 interactive LUT
    renderCurrent();
    clearTimeout(cmSettleTimer);
    cmSettleTimer = setTimeout(() => endInteraction(true), 100); // Settle at full 33^3
  };
  $('slCmColor').oninput = (e) => onCmSlider('colorStrength', 'slCmColor', +e.target.value);
  $('slCmTone').oninput = (e) => onCmSlider('toneStrength', 'slCmTone', +e.target.value);
  $('btnSyncCm').onclick = () => { state.overrides.clear(); renderFilmstrip(); renderCurrent(); showToast('已同步当前配色与 LUT 至全组'); };

  // .cube 3D LUT Lab
  $('slLut').oninput = async (e) => {
    beginInteraction();
    state.lut.strength = +e.target.value;
    updateDialUI(e.target, $('vLut'), `${state.lut.strength}%`);
    await recomputeComposedLut(true);
    renderCurrent();
    clearTimeout(cmSettleTimer);
    cmSettleTimer = setTimeout(() => endInteraction(true), 100);
  };
  $('btnImportCube').onclick = () => $('cubeImportInput').click();
  $('cubeImportInput').onchange = async (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const parsed = parseCubeLUT(await f.text());
      state.lut.data = parsed.data;
      state.lut.name = f.name;
      state.lut.strength = 60;
      $('lutNameTxt').textContent = f.name;
      syncAllDials();
      await recomputeComposedLut();
      renderCurrent();
      showToast(`已载入 3D LUT：${f.name}`);
    } catch (err) {
      showToast(err.message);
    }
    e.target.value = '';
  };
  $('btnExportCube').onclick = () => {
    const tone = getActiveTone(state);
    const curves = getActiveCurves(state);
    const lM = buildCurveLUT(curves.rgb), lR = buildCurveLUT(curves.r), lG = buildCurveLUT(curves.g), lB = buildCurveLUT(curves.b);
    const evMul = Math.pow(2, (tone.ev || 0) / 100);
    const cFac = 1 + (tone.contrast || 0) / 100;
    const wShift = (tone.warm || 0) * 0.0044;
    const tShift = (tone.tint || 0) * 0.0036;
    const cubeStr = exportCubeLUT((r, g, b) => {
      let rr = Math.max(0, Math.min(1, ((r * evMul - 0.5) * cFac + 0.5 + wShift)));
      let gg = Math.max(0, Math.min(1, ((g * evMul - 0.5) * cFac + 0.5 + tShift)));
      let bb = Math.max(0, Math.min(1, ((b * evMul - 0.5) * cFac + 0.5 - wShift * 0.85)));
      rr = lR[lM[Math.round(rr * 255)]] / 255;
      gg = lG[lM[Math.round(gg * 255)]] / 255;
      bb = lB[lM[Math.round(bb * 255)]] / 255;
      if (state.lut.data && state.lut.strength > 0) {
        const [lr, lg, lb] = sampleLut3D(state.lut.data, 33, rr, gg, bb);
        const k = state.lut.strength / 100;
        rr = rr + (lr - rr) * k; gg = gg + (lg - gg) * k; bb = bb + (lb - bb) * k;
      }
      return [rr, gg, bb];
    }, `SII_LAB_M5_${state.activeRecipeName}`);
    const blob = new Blob([cubeStr], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `SII_LAB_${state.activeRecipeName || 'look'}.cube`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    showToast('已导出标准 33³ .cube LUT');
  };

  // Watermark controls
  $('wmFullBtn').onclick = () => { state.wm.style = 0; $('wmFullBtn').classList.add('active'); $('wmSimpleBtn').classList.remove('active'); savePrefs(); renderCurrent(true); };
  $('wmSimpleBtn').onclick = () => { state.wm.style = 1; $('wmSimpleBtn').classList.add('active'); $('wmFullBtn').classList.remove('active'); savePrefs(); renderCurrent(true); };
  document.querySelectorAll('#wmModeBar .seg-btn').forEach((b) => {
    b.onclick = () => {
      state.wm.mode = +b.dataset.wmmode;
      document.querySelectorAll('#wmModeBar .seg-btn').forEach((x) => x.classList.remove('active', 'active-amber'));
      b.classList.add(state.wm.mode === 0 ? 'active-amber' : 'active');
      savePrefs();
      renderCurrent(true);
    };
  });
  document.querySelectorAll('#posGrid .pos-cell').forEach((cell) => {
    cell.onclick = () => {
      state.wm.pos = +cell.dataset.pos;
      document.querySelectorAll('#posGrid .pos-cell').forEach((c) => c.classList.toggle('active', c === cell));
      $('posLabel').textContent = `落点：${POS_NAMES[state.wm.pos]}`;
      savePrefs();
      renderCurrent(true);
    };
  });
  const wmMap = { slWmScale: 'scale', slWmMargin: 'margin', slWmOp: 'opacity', slWmShad: 'shadow' };
  Object.entries(wmMap).forEach(([id, key]) => {
    $(id).oninput = (e) => { state.wm[key] = +e.target.value; syncAllDials(); savePrefs(); renderCurrent(true); };
  });
  $('btnWmSkipCur').onclick = () => {
    const p = state.photos[state.activeIdx];
    if (!p) return;
    if (state.wmSkippedIds.has(p.id)) state.wmSkippedIds.delete(p.id);
    else state.wmSkippedIds.add(p.id);
    syncAllDials(); renderCurrent(true);
  };
  $('btnWmWhiteCust').onclick = () => $('wmLightInput').click();
  $('btnWmBlackCust').onclick = () => $('wmDarkInput').click();
  $('wmLightInput').onchange = async (e) => { if (e.target.files?.[0]) { await wmEngine.setCustom(true, e.target.files[0]); renderCurrent(true); showToast('已替换浅色自定义水印'); } e.target.value = ''; };
  $('wmDarkInput').onchange = async (e) => { if (e.target.files?.[0]) { await wmEngine.setCustom(false, e.target.files[0]); renderCurrent(true); showToast('已替换深色自定义水印'); } e.target.value = ''; };
  $('btnWmResetCust').onclick = () => { wmEngine.resetCustom(); renderCurrent(true); showToast('已恢复官方默认水印'); };

  // Hardware & Proxy Popover
  const pop = $('hwPopover');
  const togglePop = (e) => {
    e.stopPropagation();
    const open = pop.classList.toggle('open');
    $('pillGpu').classList.toggle('open', open);
    $('pillProxy').classList.toggle('open', open);
    if (open) refreshProxyStats();
  };
  $('pillGpu').onclick = togglePop;
  $('pillProxy').onclick = togglePop;
  pop.onclick = (e) => e.stopPropagation();
  document.addEventListener('click', () => { pop.classList.remove('open'); $('pillGpu').classList.remove('open'); $('pillProxy').classList.remove('open'); });

  document.querySelectorAll('#gpuModeBar .seg-btn').forEach((b) => {
    b.onclick = async () => {
      preferredGpuMode = b.dataset.gpu;
      document.querySelectorAll('#gpuModeBar .seg-btn').forEach((x) => x.classList.remove('active', 'active-amber'));
      b.classList.add('active-amber');
      savePrefs();
      const info = await gpu.switchPowerPreference(preferredGpuMode);
      updateGpuBadge(info);
      await recomputeComposedLut();
      if (state.photos[state.activeIdx]) await renderCurrent(true);
      showToast(`已切换硬件引擎：${info.backend} · ${info.gpuName}`);
    };
  });

  document.querySelectorAll('#proxyModeBar .seg-btn').forEach((b) => {
    b.onclick = async () => {
      proxyMgr.mode = b.dataset.proxy;
      document.querySelectorAll('#proxyModeBar .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
      savePrefs();
      await refreshProxyStats();
      if (state.photos[state.activeIdx]) await renderCurrent(true);
      showToast(`代理模式已切换为「${b.textContent}」`);
    };
  });

  $('btnGenProxy').onclick = async () => {
    if (!state.photos.length) { showToast('请先导入照片'); return; }
    const targetMode = proxyMgr.mode === 'off' ? 'std' : proxyMgr.mode;
    startProxyBuildWithUI(targetMode);
    showToast(`已启动低优后台预渲染（${targetMode === 'fast' ? '800px' : '1280px'}），前台操作优先`);
  };

  // Large-roll Smart Proxy prompt modal handlers
  $('btnPromptStd').onclick = () => { $('proxyPromptModal').classList.remove('open'); startProxyBuildWithUI('std'); renderCurrent(true); showToast('已开启标准代理 1280px，后台低优预渲染中'); };
  $('btnPromptFast').onclick = () => { $('proxyPromptModal').classList.remove('open'); startProxyBuildWithUI('fast'); renderCurrent(true); showToast('已开启极速代理 800px，后台低优预渲染中'); };
  $('btnPromptOff').onclick = () => { $('proxyPromptModal').classList.remove('open'); startProxyBuildWithUI('off'); renderCurrent(true); showToast('已保持原片直驱模式（随时可在顶栏开启代理）'); };

  $('btnClearProxy').onclick = async () => {
    proxyAbort?.abort();
    await proxyMgr.clear();
    $('popProxyFill').style.width = '0%';
    $('popProxyPct').textContent = '0%';
    await refreshProxyStats();
    showToast('已清空本地代理缓存');
  };

  // Stage tools
  $('btnPrev').onclick = () => selectPhoto((state.activeIdx - 1 + state.photos.length) % Math.max(1, state.photos.length));
  $('btnNext').onclick = () => selectPhoto((state.activeIdx + 1) % Math.max(1, state.photos.length));
  $('btnSplit').onclick = (e) => { splitMode = !splitMode; e.currentTarget.classList.toggle('active', splitMode); renderCurrent(true); };
  $('btnOrig').onclick = (e) => { origMode = !origMode; e.currentTarget.classList.toggle('active', origMode); renderCurrent(true); };
  $('btnCrop').onclick = () => setCropMode(!cropMode);
  $('btnLoupe').onclick = async (e) => {
    loupeMode = !loupeMode;
    e.currentTarget.classList.toggle('active', loupeMode);
    if (!loupeMode) {
      $('loupeBox').style.display = 'none';
      clearOrigLoupeBitmap();
    } else {
      const p = state.photos[state.activeIdx];
      if (p) ensureOrigLoupeBitmap(p);
      showToast('移动鼠标查看 100% 原片局部细节');
    }
  };
  $('btnSkip').onclick = () => markActive(state.photos[state.activeIdx]?.status === 'reject' ? 'none' : 'reject');

  // Split drag
  let draggingSplit = false;
  $('splitLine').onpointerdown = (e) => { e.stopPropagation(); draggingSplit = true; e.currentTarget.setPointerCapture(e.pointerId); };
  $('splitLine').onpointermove = (e) => {
    if (!draggingSplit) return;
    const r = $('previewFrame').getBoundingClientRect();
    splitPct = Math.max(8, Math.min(92, ((e.clientX - r.left) / r.width) * 100));
    $('splitLine').style.left = `${splitPct}%`;
    $('origCanvas').style.clipPath = `inset(0 ${100 - splitPct}% 0 0)`;
  };
  $('splitLine').onpointerup = () => { draggingSplit = false; };

  // Mouse wheel zoom + drag pan + double-click reset
  vp.addEventListener('wheel', (e) => {
    if (!state.photos[state.activeIdx]) return;
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    viewZoom = Math.max(1, Math.min(4, viewZoom * factor));
    applyViewportTransform();
  }, { passive: false });

  const pf = $('previewFrame');
  pf.addEventListener('dblclick', () => {
    viewZoom = 1; panX = 0; panY = 0;
    applyViewportTransform();
  });
  pf.addEventListener('pointerdown', (e) => {
    if (viewZoom <= 1.01 || e.target.closest('#splitLine') || e.target.closest('#cropOverlay')) return;
    isPanning = true;
    panStartX = e.clientX; panStartY = e.clientY;
    panOriginX = panX; panOriginY = panY;
    pf.classList.add('panning');
    pf.setPointerCapture(e.pointerId);
  });
  pf.addEventListener('pointermove', (e) => {
    if (isPanning) {
      const limX = Math.max(80, pf.offsetWidth * (viewZoom - 1) * 0.55);
      const limY = Math.max(80, pf.offsetHeight * (viewZoom - 1) * 0.55);
      panX = Math.max(-limX, Math.min(limX, panOriginX + (e.clientX - panStartX)));
      panY = Math.max(-limY, Math.min(limY, panOriginY + (e.clientY - panStartY)));
      applyViewportTransform();
      return;
    }
    if (!loupeMode) return;
    const pc = $('previewCanvas');
    const r = pc.getBoundingClientRect();
    const x = e.clientX - r.left, y = e.clientY - r.top;
    if (x < 0 || y < 0 || x > r.width || y > r.height) return;
    const lb = $('loupeBox');
    const nx = x / r.width;
    const ny = y / r.height;
    lb.style.display = 'block';
    lb.style.left = `${Math.max(4, Math.min(pc.clientWidth - 200, nx * pc.clientWidth - 98))}px`;
    lb.style.top = `${Math.max(4, Math.min(pc.clientHeight - 200, ny * pc.clientHeight - 98))}px`;
    const lctx = $('loupeCanvas').getContext('2d');
    lctx.clearRect(0, 0, 196, 196);
    const p = state.photos[state.activeIdx];
    const origBmp = (p && origLoupeCache.photoId === p.id) ? origLoupeCache.bitmap : null;
    if (origBmp) {
      const full = getFullPhotoDims(p);
      const cr = getAppliedCrop(getActiveTone(state), full.w, full.h) || { x: 0, y: 0, w: 1, h: 1 };
      const srcNx = cr.x + nx * cr.w;
      const srcNy = cr.y + ny * cr.h;
      const patchW = Math.min(196, origBmp.width);
      const patchH = Math.min(196, origBmp.height);
      const sx = Math.max(0, Math.min(origBmp.width - patchW, Math.round(srcNx * origBmp.width - patchW / 2)));
      const sy = Math.max(0, Math.min(origBmp.height - patchH, Math.round(srcNy * origBmp.height - patchH / 2)));
      lctx.drawImage(origBmp, sx, sy, patchW, patchH, 0, 0, 196, 196);
      $('loupeTag').textContent = '100% ORIGINAL';
    } else if (p) {
      ensureOrigLoupeBitmap(p);
      $('loupeTag').textContent = 'LOADING...';
    }
  });
  pf.addEventListener('pointerup', () => { isPanning = false; pf.classList.remove('panning'); });
  pf.addEventListener('pointerleave', () => { isPanning = false; pf.classList.remove('panning'); $('loupeBox').style.display = 'none'; });

  // Culling actions
  const markActive = (st) => {
    const p = state.photos[state.activeIdx];
    if (!p) return;
    p.status = st;
    updateInspectPanel(p);
    renderFilmstrip();
    showToast(`${p.name} ${st === 'pick' ? '已标精选' : st === 'reject' ? '已标废片' : '已清除标记'}`);
  };
  $('btnMarkPick').onclick = () => markActive('pick');
  $('btnMarkRej').onclick = () => markActive('reject');
  $('btnMarkClr').onclick = () => markActive('none');
  $('slCullTh').oninput = (e) => updateDialUI(e.target, $('vCullTh'), e.target.value);
  $('btnCullBurst').onclick = () => {
    let n = 0;
    state.photos.forEach((p) => { if (p.burst > 0 && !p.best) { p.status = 'reject'; n++; } else if (p.best) p.status = 'pick'; });
    renderFilmstrip();
    showToast(`连拍组仅留最佳，已标废 ${n} 张`);
  };
  $('btnCullBlur').onclick = () => {
    const th = +$('slCullTh').value;
    let n = 0;
    state.photos.forEach((p) => { if ((p.sharp ?? 100) < th) { p.status = 'reject'; n++; } });
    renderFilmstrip();
    showToast(`清晰度 < ${th}，已标废 ${n} 张`);
  };
  $('btnCullExp').onclick = () => {
    let n = 0;
    state.photos.forEach((p) => { if ((p.highClipPct || 0) > 5 || (p.lowClipPct || 0) > 15) { p.status = 'reject'; n++; } });
    renderFilmstrip();
    showToast(`已标记 ${n} 张过曝/欠曝预警照片`);
  };
  $('btnCullClear').onclick = () => { state.photos.forEach((p) => { p.status = 'none'; }); renderFilmstrip(); showToast('已清除全部选片标记'); };

  document.querySelectorAll('#filterPills [data-filter]').forEach((btn) => {
    btn.onclick = () => {
      state.filterMode = btn.dataset.filter;
      document.querySelectorAll('#filterPills [data-filter]').forEach((b) => b.classList.toggle('active', b === btn));
      renderFilmstrip();
    };
  });
  $('btnSortMode').onclick = (e) => {
    state.sortMode = state.sortMode === 'time' ? 'sharp' : 'time';
    e.currentTarget.textContent = state.sortMode === 'time' ? '按时间' : '按清晰度';
    renderFilmstrip();
  };

  // Export configuration
  document.querySelectorAll('#expScopeGroup .curve-ch-btn').forEach((b) => {
    b.onclick = () => {
      activeExportScope = b.dataset.val;
      document.querySelectorAll('#expScopeGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x === b));
      savePrefs();
      updateCounts();
    };
  });
  document.querySelectorAll('#sizeGroup .curve-ch-btn').forEach((b) => {
    b.onclick = () => {
      activeSizeVal = b.dataset.val;
      document.querySelectorAll('#sizeGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x === b));
      $('rowCustomPx').classList.toggle('hidden-row', activeSizeVal !== 'custom');
      savePrefs();
    };
  });
  document.querySelectorAll('#capGroup .curve-ch-btn').forEach((b) => {
    b.onclick = () => {
      activeCapVal = b.dataset.val;
      document.querySelectorAll('#capGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x === b));
      $('rowCustomMB').classList.toggle('hidden-row', activeCapVal !== 'custom');
      savePrefs();
    };
  });
  document.querySelectorAll('#exifGroup .curve-ch-btn').forEach((b) => {
    b.onclick = () => { activeExportExif = b.dataset.val; document.querySelectorAll('#exifGroup .curve-ch-btn').forEach((x) => x.classList.toggle('active', x === b)); savePrefs(); };
  });
  document.querySelectorAll('#fmtBar .seg-btn').forEach((b) => {
    b.onclick = () => { activeExportFmt = b.dataset.fmt; document.querySelectorAll('#fmtBar .seg-btn').forEach((x) => x.classList.toggle('active', x === b)); savePrefs(); };
  });
  document.querySelectorAll('#destBar .seg-btn').forEach((b) => {
    b.onclick = () => { activeExportDest = b.dataset.dest; document.querySelectorAll('#destBar .seg-btn').forEach((x) => x.classList.toggle('active', x === b)); savePrefs(); };
  });
  document.querySelectorAll('#cropRatioGroup .curve-ch-btn').forEach((b) => {
    b.onclick = () => {
      const ratio = b.dataset.ratio;
      const tone = getActiveTone(state);
      const full = getFullPhotoDims(state.photos[state.activeIdx]);
      tone.cropRatio = ratio;
      cropMode = true;
      wmDirty = true;
      if (ratio === 'free') {
        if (!tone.cropRect) tone.cropRect = { x: 0, y: 0, w: 1, h: 1 };
        showToast('自由裁剪已开启：拖动四角或四边调整范围');
      } else {
        tone.cropRect = computeCropRect(full.w, full.h, ratio, null);
        showToast(`已设定裁剪比例 ${ratio}（可拖动四角缩放或移动构图）`);
      }
      syncAllDials();
      renderCurrent(true);
      pushUndoLater();
    };
  });

  // Interactive 8-handle crop box dragging (free, locked aspect ratio & drag-to-draw on full frame)
  const cropOv = $('cropOverlay');
  let cropDrag = null;
  cropOv.addEventListener('dblclick', (e) => {
    if (!cropMode) return;
    if (e.target.closest('.crop-handle') || e.target.closest('.crop-done-btn')) return;
    e.stopPropagation();
    setCropMode(false);
  });
  cropOv.addEventListener('pointerdown', (e) => {
    if (!cropMode || !state.photos.length) return;
    if (e.target.closest('.crop-done-btn')) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const pc = $('previewCanvas');
    const boxRect = pc.getBoundingClientRect();
    if (!boxRect.width || !boxRect.height) return;
    e.stopPropagation();
    e.preventDefault();
    let handle = e.target.closest('.crop-handle')?.dataset.h || 'move';
    const tone = getActiveTone(state);
    const full = getFullPhotoDims(state.photos[state.activeIdx]);
    const r0 = computeCropRect(full.w, full.h, tone.cropRatio, tone.cropRect);
    const ax = Math.max(0, Math.min(1, (e.clientX - boxRect.left) / boxRect.width));
    const ay = Math.max(0, Math.min(1, (e.clientY - boxRect.top) / boxRect.height));
    // Dragging inside a full uncropped frame draws a new crop box immediately instead of dead-clamping move!
    if (handle === 'move' && r0.w >= 0.995 && r0.h >= 0.995) {
      handle = 'draw';
    }
    cropDrag = {
      handle,
      startX: e.clientX,
      startY: e.clientY,
      boxLeft: boxRect.left,
      boxTop: boxRect.top,
      boxW: boxRect.width,
      boxH: boxRect.height,
      imgW: pc.width,
      imgH: pc.height,
      ratio: tone.cropRatio || 'free',
      ax,
      ay,
      r0,
    };
  });
  window.addEventListener('pointermove', (e) => {
    if (!cropDrag) return;
    const dx = (e.clientX - cropDrag.startX) / cropDrag.boxW;
    const dy = (e.clientY - cropDrag.startY) / cropDrag.boxH;
    const r0 = cropDrag.r0;
    const h = cropDrag.handle;
    const MIN = 0.08;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

    let x = r0.x, y = r0.y, w = r0.w, ht = r0.h;
    if (h === 'draw') {
      const cx = clamp((e.clientX - cropDrag.boxLeft) / cropDrag.boxW, 0, 1);
      const cy = clamp((e.clientY - cropDrag.boxTop) / cropDrag.boxH, 0, 1);
      if (Math.hypot(cx - cropDrag.ax, cy - cropDrag.ay) < 0.015) return;
      if (cropDrag.ratio === 'free') {
        const l = Math.min(cropDrag.ax, cx);
        const r = Math.max(cropDrag.ax, cx);
        const t = Math.min(cropDrag.ay, cy);
        const b = Math.max(cropDrag.ay, cy);
        w = clamp(r - l, MIN, 1);
        ht = clamp(b - t, MIN, 1);
        x = clamp(l, 0, 1 - w);
        y = clamp(t, 0, 1 - ht);
      } else {
        const [rw, rh] = cropDrag.ratio.split(':').map(Number);
        const normA = (rw / rh) / Math.max(0.1, cropDrag.imgW / Math.max(1, cropDrag.imgH));
        const sx = cx >= cropDrag.ax ? 1 : -1;
        const sy = cy >= cropDrag.ay ? 1 : -1;
        const maxW = sx > 0 ? 1 - cropDrag.ax : cropDrag.ax;
        const maxH = sy > 0 ? 1 - cropDrag.ay : cropDrag.ay;
        let nw = Math.abs(cx - cropDrag.ax);
        let nh = Math.abs(cy - cropDrag.ay);
        if (nw / Math.max(0.001, nh) > normA) nh = nw / normA; else nw = nh * normA;
        const effMaxW = Math.min(maxW, maxH * normA);
        nw = clamp(nw, Math.min(MIN, effMaxW), effMaxW);
        nh = nw / normA;
        w = nw; ht = nh;
        x = sx > 0 ? cropDrag.ax : cropDrag.ax - nw;
        y = sy > 0 ? cropDrag.ay : cropDrag.ay - nh;
      }
    } else if (h === 'move') {
      x = clamp(r0.x + dx, 0, 1 - r0.w);
      y = clamp(r0.y + dy, 0, 1 - r0.h);
    } else if (cropDrag.ratio === 'free') {
      let left = r0.x, right = r0.x + r0.w, top = r0.y, bottom = r0.y + r0.h;
      if (h.includes('w')) left = clamp(r0.x + dx, 0, right - MIN);
      if (h.includes('e')) right = clamp(r0.x + r0.w + dx, left + MIN, 1);
      if (h.includes('n')) top = clamp(r0.y + dy, 0, bottom - MIN);
      if (h.includes('s')) bottom = clamp(r0.y + r0.h + dy, top + MIN, 1);
      x = left; y = top; w = right - left; ht = bottom - top;
    } else {
      // Locked aspect ratio resizing: w / h = (rw / rh) / (imgW / imgH) in normalized [0,1] coords
      const [rw, rh] = cropDrag.ratio.split(':').map(Number);
      const normA = (rw / rh) / Math.max(0.1, cropDrag.imgW / Math.max(1, cropDrag.imgH));
      const maxHFromW = (maxW) => maxW / normA;
      const anchorL = h.includes('e') || (!h.includes('w'));
      const anchorT = h.includes('s') || (!h.includes('n'));

      let nw = r0.w, nh = r0.h;
      if (h === 'w' || h === 'e') {
        nw = h === 'e' ? r0.w + dx : r0.w - dx;
        nh = nw / normA;
      } else if (h === 'n' || h === 's') {
        nh = h === 's' ? r0.h + dy : r0.h - dy;
        nw = nh * normA;
      } else {
        const candW = h.includes('e') ? r0.w + dx : r0.w - dx;
        const candH = h.includes('s') ? r0.h + dy : r0.h - dy;
        if (Math.abs(candW - r0.w) >= Math.abs(candH * normA - r0.w)) {
          nw = candW; nh = nw / normA;
        } else {
          nh = candH; nw = nh * normA;
        }
      }

      const maxW = (h === 'n' || h === 's') ? Math.min(1, r0.w + 2 * Math.min(r0.x, 1 - r0.x - r0.w)) : (anchorL ? (1 - r0.x) : (r0.x + r0.w));
      const maxH = (h === 'w' || h === 'e') ? Math.min(1, r0.h + 2 * Math.min(r0.y, 1 - r0.y - r0.h)) : (anchorT ? (1 - r0.y) : (r0.y + r0.h));
      const minW = Math.max(MIN, MIN * normA);
      const effMaxW = Math.min(maxW, maxH * normA);
      nw = clamp(nw, Math.min(minW, effMaxW), effMaxW);
      nh = Math.min(maxH, maxHFromW(nw));
      nw = nh * normA;

      if (h === 'n' || h === 's') {
        x = clamp(r0.x + (r0.w - nw) * 0.5, 0, 1 - nw);
        y = h === 's' ? r0.y : r0.y + r0.h - nh;
      } else if (h === 'w' || h === 'e') {
        x = h === 'e' ? r0.x : r0.x + r0.w - nw;
        y = clamp(r0.y + (r0.h - nh) * 0.5, 0, 1 - nh);
      } else {
        x = anchorL ? r0.x : r0.x + r0.w - nw;
        y = anchorT ? r0.y : r0.y + r0.h - nh;
      }
      w = nw; ht = nh;
    }

    getActiveTone(state).cropRect = { x, y, w, h: ht };
    updateCropOverlay();
  });
  const endCropDrag = () => {
    if (!cropDrag) return;
    cropDrag = null;
    pushUndoLater();
  };
  window.addEventListener('pointerup', endCropDrag);
  window.addEventListener('pointercancel', endCropDrag);

  $('btnPickOutDir').onclick = async () => {
    if (!isDesktopExe) return;
    try {
      const res = await desktopFetch(`/__pick_dir?dir=${encodeURIComponent(desktopOutDir || '')}`, { method: 'POST' });
      const data = await res.json();
      if (data.ok && data.dir) {
        desktopOutDir = data.dir;
        $('txtOutDir').value = desktopOutDir;
        savePrefs();
        showToast(`导出目录已设为：${desktopOutDir}`);
      }
    } catch {}
  };
  $('btnOpenOutDir').onclick = async () => {
    if (!isDesktopExe) return;
    await desktopFetch(`/__open_dir?dir=${encodeURIComponent(desktopOutDir || '')}`, { method: 'POST' }).catch(() => {});
  };

  $('btnCancel').onclick = () => { exportAbort?.abort(); $('btnCancel').disabled = true; };
  async function executeExport(destOverride = null) {
    const targets = activeExportScope === 'pick'
      ? state.photos.filter((p) => p.status === 'pick')
      : activeExportScope === 'ok'
        ? state.photos.filter((p) => p.status !== 'reject')
        : (state.photos[state.activeIdx] ? [state.photos[state.activeIdx]] : []);

    if (!targets.length) { showToast('当前范围没有可导出的照片'); return; }
    exportAbort = new AbortController();
    $('btnCancel').disabled = false;
    $('btnExport').disabled = true;
    $('expProgTrack').style.display = 'block';
    $('expProgFill').style.width = '0%';

    const maxEdge = activeSizeVal === 'custom' ? (+$('txtCustomPx').value || 0) : (+activeSizeVal || 0);
    const maxKB = activeCapVal === 'custom' ? Math.round((+$('txtCustomMB').value || 0) * 1024) : (+activeCapVal || 0);
    const rawDest = destOverride || activeExportDest;
    const destMode = (isDesktopExe && rawDest === 'folder' && desktopOutDir) ? 'desktop-folder' : rawDest;

    try {
      const res = await runBatchExport({
        photos: targets,
        gpuEngine: gpu,
        watermarkEngine: wmEngine,
        wmConfig: state.wm,
        getPhotoRenderState: (p) => getRenderStateForPhoto(state, p),
        curveRGBA: packCurveTextureRGBA(getActiveCurves(state)),
        lut2D: gpu.lut2D,
        lutSize: activeLutSize,
        lutStrength: activeLutStrength,
        recipeName: state.activeRecipeName,
        format: activeExportFmt,
        maxEdge,
        maxKB,
        exifMode: activeExportExif,
        preferFolder: destMode === 'folder',
        destMode,
        desktopDir: desktopOutDir,
        cachedDirHandle: cachedBrowserDirHandle,
        abortSignal: exportAbort.signal,
        onProgress: (done, total, name) => {
          const pct = Math.round((done / Math.max(1, total)) * 100);
          $('expProgFill').style.width = `${pct}%`;
          setStatus(`导出中 (${done}/${total}) · ${name}`);
        },
      });
      if (res.dirHandle) cachedBrowserDirHandle = res.dirHandle;
      if (res.mode === 'share-cancelled') {
        setStatus('READY · 已取消系统分享');
        showToast('已取消分享保存');
      } else {
        const modeLbl = res.mode === 'desktop-folder'
          ? `已直存至 ${res.outDir}`
          : res.mode === 'folder'
            ? '直写文件夹'
            : res.mode === 'file'
              ? '直出单张图片'
              : res.mode === 'share'
                ? '直存相册'
                : res.mode === 'batch-zip'
                  ? '分批 ZIP'
                  : 'ZIP 打包';
        const failCnt = res.failed?.length || 0;
        const failPart = failCnt > 0 ? ` · 失败 ${failCnt} 张（详见导出清单.csv）` : '';
        setStatus(`DONE · 已导出 ${res.exported} 张${failPart} · ${modeLbl}${res.fallbackNotice ? ` · ${res.fallbackNotice}` : ''}`);
        showToast(res.fallbackNotice ? `已导出 ${res.exported} 张${failPart}（${res.fallbackNotice}）` : `已导出 ${res.exported} 张${failPart}（${modeLbl}）`);
        if (res.mode === 'desktop-folder') $('btnOpenOutDir').classList.add('btn-primary');
      }
    } catch (err) {
      setStatus(`ERROR · 导出中断: ${err?.message || err}`);
      showToast(`导出失败：${err?.message || err}`);
    } finally {
      $('btnCancel').disabled = true;
      $('btnExport').disabled = false;
      setTimeout(() => { $('expProgTrack').style.display = 'none'; }, 1600);
    }
  }
  $('btnExport').onclick = () => executeExport(null);
  window.__siiExecuteExport = executeExport;

  // Help Modal & Keyboard
  $('btnHelp').onclick = () => $('helpModal').classList.add('open');
  $('btnCloseHelp').onclick = () => $('helpModal').classList.remove('open');
  $('helpModal').onclick = (e) => { if (e.target.id === 'helpModal') e.currentTarget.classList.remove('open'); };

  document.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') return;
    const k = e.key.toLowerCase();
    if (k === 'arrowright' && state.photos.length) selectPhoto((state.activeIdx + 1) % state.photos.length);
    else if (k === 'arrowleft' && state.photos.length) selectPhoto((state.activeIdx - 1 + state.photos.length) % state.photos.length);
    else if (k === 'p') markActive('pick');
    else if (k === 'x') markActive('reject');
    else if (k === 'u') markActive('none');
    else if (k === 'v') $('btnSplit').click();
    else if (k === 'z' && !e.ctrlKey) $('btnLoupe').click();
    else if (k === 'c') $('btnCrop').click();
    else if (k === 'enter' && cropMode) { e.preventDefault(); setCropMode(false); }
    else if (k === 'o') $('btnOverride').click();
    else if (k === ' ') { e.preventDefault(); $('btnOrig').click(); }
    else if (e.ctrlKey && k === 'z') { e.preventDefault(); $('btnUndo').click(); }
    else if (e.ctrlKey && k === 'y') { e.preventDefault(); $('btnRedo').click(); }
  });
}

async function init() {
  bindEvents();
  loadPrefs();
  renderCustomRecipes();
  syncAllDials();
  drawCurveCanvas();
  snapshotHistory(state);

  gpu.onBackendChange = (info) => updateGpuBadge(info);
  gpu.onHistogram = (hr, hg, hb) => drawHistogram(hr, hg, hb);

  await Promise.all([
    wmEngine.init(),
    proxyMgr.init(),
    gpu.init($('previewCanvas'), preferredGpuMode),
  ]);
  await refreshProxyStats();

  // Initialize Snapseed-inspired mobile controller (active only <= 860px)
  mobileCtrl = initMobileController({
    getState: () => state,
    getCustomRecipes: () => customRecipes,
    getProxyMode: () => proxyMgr.mode,
    getZoom: () => viewZoom,
    getExportPrefs: () => ({ scope: activeExportScope, fmt: activeExportFmt, cap: activeCapVal, exif: activeExportExif }),
    applyRecipeById: (id) => {
      const r = [...BUILTIN_RECIPES, ...customRecipes].find((x) => x.id === id);
      if (r) applyRecipeObject(r);
    },
    markCurvesDirty: () => { curvesDirty = true; },
    syncAllDials,
    renderCurrent,
    selectPhoto,
    savePrefs,
    snapshotHistory: () => snapshotHistory(state),
    showToast,
    setOrigMode: (on) => { origMode = !!on; renderCurrent(true); },
    setCropMode,
    refreshProxyStats,
    beginInteraction,
    endInteraction: () => endInteraction(false),
    triggerExport: (destMode) => window.__siiExecuteExport?.(destMode),
  });

  // Desktop launcher heartbeat & native export folder (active only when launched via SiiPhotoStudio .exe)
  if (isDesktopExe) {
    document.body.classList.add('desktop-app');
    // Suppress browser shortcuts (refresh/print/save/find/page-zoom) so desktop app feels native
    window.addEventListener('keydown', (e) => {
      const k = (e.key || '').toLowerCase();
      if (e.key === 'F5' || (e.ctrlKey && ['r', 'p', 's', 'f', 'g', 'u'].includes(k))) {
        e.preventDefault();
      }
    }, true);
    window.addEventListener('wheel', (e) => {
      if (e.ctrlKey && !e.target.closest('#viewport')) e.preventDefault();
    }, { passive: false });
  }

  // Single reusable darkroom right-click context menu (zero per-thumbnail DOM overhead)
  const ctxMenu = $('ctxMenu');
  const hideCtxMenu = () => { if (ctxMenu) ctxMenu.classList.remove('show'); };
  const openCtxMenu = (clientX, clientY, header, items) => {
    if (!ctxMenu) return;
    ctxMenu.innerHTML = '';
    if (header) {
      const hdr = document.createElement('div');
      hdr.className = 'ctx-hdr';
      hdr.textContent = header;
      ctxMenu.appendChild(hdr);
    }
    for (const it of items) {
      if (it === '-') {
        const sep = document.createElement('div');
        sep.className = 'ctx-sep';
        ctxMenu.appendChild(sep);
        continue;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ctx-item' + (it.active ? ' is-active' : '') + (it.danger ? ' is-danger' : '');
      if (it.disabled) btn.disabled = true;
      const lbl = document.createElement('span');
      lbl.className = 'ctx-lbl';
      lbl.textContent = it.label;
      btn.appendChild(lbl);
      if (it.kbd) {
        const kbd = document.createElement('span');
        kbd.className = 'ctx-kbd';
        kbd.textContent = it.kbd;
        btn.appendChild(kbd);
      }
      btn.onclick = (ev) => {
        ev.stopPropagation();
        hideCtxMenu();
        it.action();
      };
      ctxMenu.appendChild(btn);
    }
    ctxMenu.classList.add('show');
    const mw = ctxMenu.offsetWidth || 200;
    const mh = ctxMenu.offsetHeight || 220;
    const x = Math.max(6, Math.min(window.innerWidth - mw - 6, clientX));
    const y = Math.max(6, Math.min(window.innerHeight - mh - 6, clientY));
    ctxMenu.style.left = `${x}px`;
    ctxMenu.style.top = `${y}px`;
  };

  window.addEventListener('contextmenu', (e) => {
    // Keep native copy/paste menu inside text inputs
    if (e.target.closest('input, textarea')) return;
    e.preventDefault();
    if (isMobileViewport()) return;

    const thumbEl = e.target.closest('.thumb-item');
    const onCanvas = !!(e.target.closest('#previewFrame') || e.target.closest('#viewport'));
    if (!thumbEl && !onCanvas) { hideCtxMenu(); return; }

    let targetIdx = state.activeIdx;
    if (thumbEl?.dataset?.pid) {
      const foundIdx = state.photos.findIndex((x) => x.id === thumbEl.dataset.pid);
      if (foundIdx >= 0) targetIdx = foundIdx;
    }
    const p = state.photos[targetIdx];
    if (!p) { hideCtxMenu(); return; }

    const ensureTarget = () => { if (state.activeIdx !== targetIdx) selectPhoto(targetIdx); };
    const isRef = state.refAlignIdx === targetIdx;
    const isOv = state.overrides.has(p.id);
    const isWmSkip = state.wmSkippedIds.has(p.id);

    const items = [
      { label: p.status === 'pick' ? '取消精选' : '标为精选', kbd: 'P', active: p.status === 'pick', action: () => { ensureTarget(); p.status = p.status === 'pick' ? 'none' : 'pick'; updateInspectPanel(p); renderFilmstrip(); showToast(`${p.name} ${p.status === 'pick' ? '已标精选' : '已取消精选'}`); } },
      { label: p.status === 'reject' ? '恢复照片' : '标为废片', kbd: 'X', active: p.status === 'reject', danger: p.status !== 'reject', action: () => { ensureTarget(); p.status = p.status === 'reject' ? 'none' : 'reject'; updateInspectPanel(p); renderFilmstrip(); showToast(`${p.name} ${p.status === 'reject' ? '已标废片' : '已恢复'}`); } },
      { label: '清除标记', disabled: p.status === 'none', action: () => { ensureTarget(); p.status = 'none'; updateInspectPanel(p); renderFilmstrip(); showToast(`${p.name} 已清除标记`); } },
      '-',
    ];
    if (onCanvas) {
      items.push(
        { label: '原图对比', kbd: 'Space', active: origMode, action: () => $('btnOrig').click() },
        { label: '分屏对比', kbd: 'V', active: splitMode, action: () => $('btnSplit').click() },
        { label: '100% 放大镜', kbd: 'Z', active: loupeMode, action: () => $('btnLoupe').click() },
        { label: '裁剪 / 拉直', kbd: 'C', active: cropMode, action: () => setCropMode(!cropMode) },
        { label: '重置视图缩放', kbd: '双击', disabled: viewZoom <= 1.01, action: () => { viewZoom = 1; panX = 0; panY = 0; applyViewportTransform(); } },
        '-'
      );
    }
    items.push(
      { label: isRef ? '取消光线基准' : '设为光线基准', active: isRef, action: () => { ensureTarget(); $('btnAlignRef').click(); } },
      { label: '单张独立微调', kbd: 'O', active: isOv, action: () => { ensureTarget(); $('btnOverride').click(); } },
      { label: isWmSkip ? '恢复此张水印' : '跳过此张水印', active: isWmSkip, action: () => { ensureTarget(); $('btnWmSkipCur').click(); } },
      '-',
      { label: '导出当前单张', action: () => { ensureTarget(); const prevScope = activeExportScope; activeExportScope = 'cur'; Promise.resolve(window.__siiExecuteExport?.(null)).finally(() => { activeExportScope = prevScope; }); } }
    );
    if (isDesktopExe && desktopOutDir) {
      items.push({ label: '打开导出目录', action: () => $('btnOpenOutDir').click() });
    }
    openCtxMenu(e.clientX, e.clientY, p.name, items);
  });
  window.addEventListener('pointerdown', (e) => { if (!e.target.closest('#ctxMenu')) hideCtxMenu(); });
  window.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideCtxMenu(); });
  window.addEventListener('blur', hideCtxMenu);
  window.addEventListener('resize', hideCtxMenu);
  $('filmstrip')?.addEventListener('scroll', hideCtxMenu);

  if (isDesktopExe) {
    // CRITICAL: disable Service Worker inside desktop .exe so rebuilt EXE assets ALWAYS take effect immediately!
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.getRegistrations().then((regs) => regs.forEach((r) => r.unregister())).catch(() => {});
    }
    if ('caches' in window) {
      caches.keys().then((keys) => keys.forEach((k) => caches.delete(k))).catch(() => {});
    }
    desktopFetch('/__desktop_info', { cache: 'no-store' })
      .then((r) => r.json())
      .then((info) => {
        if (!desktopOutDir && info?.dir) desktopOutDir = info.dir;
        $('txtOutDir').value = desktopOutDir;
        $('rowDesktopDir').classList.remove('hidden-row');
        $('btnOpenOutDir').style.display = 'inline-flex';
      })
      .catch(() => {});
    const ping = () => desktopFetch('/__ping', { cache: 'no-store' }).catch(() => {});
    ping();
    setInterval(ping, 3000);
    window.addEventListener('pagehide', () => {
      try { navigator.sendBeacon(`/__bye?token=${encodeURIComponent(DESKTOP_TOKEN)}`); } catch {}
    });
  } else if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    // Register offline PWA service worker for browser / mobile deployments only
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  if (new URLSearchParams(location.search).get('demo') === '1') {
    await importDemoRoll();
  }
}

init();
