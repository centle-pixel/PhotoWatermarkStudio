// SII LAB M-5.1 · Snapseed-inspired Mobile Controller
// Activated cleanly on mobile / narrow viewports (<= 860px) while leaving desktop untouched.

import { BUILTIN_RECIPES } from './engine/recipes.js';
import { CURVE_PRESETS, cloneCurves } from './engine/curve.js';
import { getActiveCurves, getActiveTone, isMobileViewport } from './state.js';

const GESTURE_PARAMS = [
  { key: 'ev', label: '曝光 EV', min: -150, max: 150, target: 'tone', fmt: (v) => `${v >= 0 ? '+' : ''}${(v / 100).toFixed(2)}` },
  { key: 'contrast', label: '对比度', min: -40, max: 60, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'high', label: '高光', min: -100, max: 100, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'shad', label: '阴影', min: -100, max: 100, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'blacks', label: '黑色色阶', min: -30, max: 30, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'hdr', label: 'HDR 质感', min: 0, max: 100, target: 'tone', fmt: (v) => String(v) },
  { key: 'warm', label: '色温', min: -40, max: 40, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'tint', label: '色调', min: -40, max: 40, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'vib', label: '自然饱和', min: -40, max: 60, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'clarity', label: '清晰度', min: -30, max: 50, target: 'tone', fmt: (v) => (v > 0 ? '+' : '') + v },
  { key: 'sharp', label: '锐化', min: 0, max: 80, target: 'tone', fmt: (v) => String(v) },
  { key: 'fade', label: '褪色', min: 0, max: 35, target: 'tone', fmt: (v) => String(v) },
  { key: 'vig', label: '暗角', min: 0, max: 50, target: 'tone', fmt: (v) => String(v) },
  { key: 'grain', label: '胶片颗粒', min: 0, max: 40, target: 'tone', fmt: (v) => String(v) },
  { key: 'scale', label: '水印大小', min: 8, max: 28, target: 'wm', fmt: (v) => `${v}%` },
];

const POS_LABELS = ['左下', '右下', '左上', '右上'];
const $ = (id) => document.getElementById(id);
function escHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function presetCssFilter(tone) {
  const br = (1 + (tone.ev || 0) / 150).toFixed(2);
  const co = (1 + (tone.contrast || 0) / 100).toFixed(2);
  const sa = tone.mono ? '0' : (1 + (tone.vib || 0) / 100).toFixed(2);
  const warm = tone.warm || 0;
  const sep = warm > 0 ? Math.min(0.4, warm / 95).toFixed(2) : '0';
  const hue = warm < 0 ? `${Math.round(warm * 0.45)}deg` : '0deg';
  return `brightness(${br}) contrast(${co}) saturate(${sa}) sepia(${sep}) hue-rotate(${hue})`;
}

export function initMobileController(api) {
  let toolMode = false;
  let paramIdx = 0;
  let activeDock = null; // null | 'cull' | 'looks'
  let backupSnapshot = null;
  let currentSheet = null;

  const isNarrow = () => window.matchMedia('(max-width: 860px)').matches;

  function getParamVal(pm) {
    const state = api.getState();
    return pm.target === 'wm' ? (state.wm[pm.key] ?? 15) : (getActiveTone(state)[pm.key] ?? 0);
  }

  function setParamVal(pm, val) {
    const state = api.getState();
    const clamped = Math.max(pm.min, Math.min(pm.max, Math.round(val)));
    if (pm.target === 'wm') {
      state.wm[pm.key] = clamped;
      api.savePrefs();
    } else {
      getActiveTone(state)[pm.key] = clamped;
    }
    return clamped;
  }

  function countActiveModifications() {
    const state = api.getState();
    const t = getActiveTone(state);
    const keys = ['ev', 'contrast', 'high', 'shad', 'blacks', 'hdr', 'warm', 'tint', 'vib', 'clarity', 'sharp', 'fade', 'vig', 'grain', 'angle'];
    let n = 0;
    for (const k of keys) if (Math.abs(t[k] || 0) > 0.01) n++;
    if (t.mono) n++;
    if (t.cropRatio && t.cropRatio !== 'free') n++;
    if (state.cm.colorStrength > 0 || state.cm.toneStrength > 0) n++;
    if (state.lut.strength > 0) n++;
    return n;
  }

  function updateGauge() {
    const pm = GESTURE_PARAMS[paramIdx];
    const val = getParamVal(pm);
    $('mobGaugeName').textContent = pm.label;
    $('mobGaugeVal').textContent = pm.fmt(val);

    const pct = ((val - pm.min) / (pm.max - pm.min)) * 100;
    const fill = $('mobGaugeFill');
    const zeroEl = $('mobGaugeZero');
    if (pm.min < 0 && pm.max > 0) {
      const z = ((0 - pm.min) / (pm.max - pm.min)) * 100;
      zeroEl.style.display = 'block';
      zeroEl.style.left = `${z}%`;
      fill.style.left = `${Math.min(z, pct)}%`;
      fill.style.width = `${Math.abs(pct - z)}%`;
    } else {
      zeroEl.style.display = 'none';
      fill.style.left = '0%';
      fill.style.width = `${pct}%`;
    }
    renderParamMenu();
  }

  function renderParamMenu() {
    const menu = $('mobParamMenu');
    menu.innerHTML = GESTURE_PARAMS.map((pm, idx) => `
      <div class="mob-param-item ${idx === paramIdx ? 'active' : ''}" data-pidx="${idx}">
        <span>${pm.label}</span>
        <span style="font-variant-numeric:tabular-nums;font-size:12px;">${pm.fmt(getParamVal(pm))}</span>
      </div>
    `).join('');
    menu.querySelectorAll('.mob-param-item').forEach((el) => {
      el.onclick = (e) => {
        e.stopPropagation();
        paramIdx = +el.dataset.pidx;
        updateGauge();
        menu.classList.remove('show');
      };
    });
  }

  function enterToolMode(startIdx = 0) {
    const state = api.getState();
    if (!state.photos.length) {
      api.showToast('请先导入照片或载入体验样片');
      return;
    }
    closeSheet();
    activeDock = null;
    syncTrays();
    toolMode = true;
    paramIdx = startIdx;
    backupSnapshot = {
      tone: { ...getActiveTone(state) },
      curves: cloneCurves(getActiveCurves(state)),
      wm: { ...state.wm },
    };
    $('mobDock').classList.add('hidden');
    $('mobToolBar').classList.add('show');
    $('mobGauge').classList.add('show');
    $('mobGestureHint').classList.add('show');
    updateGauge();
  }

  function exitToolMode(apply) {
    const state = api.getState();
    if (!apply && backupSnapshot) {
      Object.assign(getActiveTone(state), backupSnapshot.tone);
      Object.assign(getActiveCurves(state), cloneCurves(backupSnapshot.curves));
      Object.assign(state.wm, backupSnapshot.wm);
      api.markCurvesDirty();
      api.syncAllDials();
      api.renderCurrent(true);
      api.showToast('已取消本次调整');
    } else if (apply) {
      api.snapshotHistory();
      api.syncAllDials();
      api.renderCurrent(true);
      api.showToast('已应用到修改记录');
    }
    backupSnapshot = null;
    toolMode = false;
    $('mobParamMenu').classList.remove('show');
    $('mobDock').classList.remove('hidden');
    $('mobToolBar').classList.remove('show');
    $('mobGauge').classList.remove('show');
    $('mobGestureHint').classList.remove('show');
    sync();
  }

  function renderLooks() {
    const state = api.getState();
    const p = state.photos[state.activeIdx];
    const thumbSrc = p ? (p.thumbSrc || p.src) : 'assets/demo/concert.jpg';
    const all = [...BUILTIN_RECIPES, ...api.getCustomRecipes()];
    $('mobLooksRow').innerHTML = all.map((r) => `
      <button class="mob-look-card ${state.activeRecipeId === r.id ? 'active' : ''}" data-rid="${escHtml(r.id)}">
        <div class="mob-look-thumb">
          <img src="${escHtml(thumbSrc)}" style="filter:${presetCssFilter(r.tone || {})};" alt="${escHtml(r.name)}">
        </div>
        <div class="mob-look-name">${escHtml(r.name)}</div>
      </button>
    `).join('');
    $('mobLooksRow').querySelectorAll('.mob-look-card').forEach((btn) => {
      btn.onclick = () => {
        api.applyRecipeById(btn.dataset.rid);
        renderLooks();
        sync();
      };
    });
  }

  function syncTrays() {
    const state = api.getState();
    const hasPhotos = state.photos.length > 0;
    $('mobLooksTray').classList.toggle('show', activeDock === 'looks' && hasPhotos);
    $('filmstripWrap').classList.toggle('mob-open', activeDock === 'cull' && hasPhotos);
    document.querySelectorAll('#mobDock .mob-dock-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.dock === (currentSheet || activeDock));
    });
    if (activeDock === 'looks' && hasPhotos) renderLooks();
  }

  function closeSheet() {
    currentSheet = null;
    $('mobSheetOverlay').classList.remove('open');
    document.querySelectorAll('#mobDock .mob-dock-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.dock === activeDock);
    });
  }

  function openSheet(type) {
    const state = api.getState();
    const panel = $('mobSheetPanel');
    currentSheet = type;
    document.querySelectorAll('#mobDock .mob-dock-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.dock === type);
    });

    if (type === 'tools') {
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head"><span>工具</span><span class="mob-sheet-sub">点击进入全屏调节</span></div>
        <div class="mob-tools-grid">
          <button class="mob-tool-cell" data-tool="adjust">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><line x1="4" y1="7" x2="20" y2="7"/><circle cx="9" cy="7" r="2.5"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="15" cy="17" r="2.5"/></svg>
            <span>调整图片</span><span class="sub">十字手势</span>
          </button>
          <button class="mob-tool-cell" data-tool="curve">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 20C9 19 10 6 20 4"/></svg>
            <span>曲线</span><span class="sub">预设样条</span>
          </button>
          <button class="mob-tool-cell" data-tool="cm">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="12" r="5"/><circle cx="15" cy="12" r="5"/></svg>
            <span>参考图配色</span><span class="sub">ColorMatch</span>
          </button>
          <button class="mob-tool-cell" data-tool="lut">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="m12 3 8 4.5v9L12 21l-8-4.5v-9L12 3z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/></svg>
            <span>3D LUT</span><span class="sub">.cube 实验室</span>
          </button>
          <button class="mob-tool-cell" data-tool="crop">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 2v14a2 2 0 0 0 2 2h14"/><path d="M18 22V8a2 2 0 0 0-2-2H2"/></svg>
            <span>裁剪拉直</span><span class="sub">比例 / 水平</span>
          </button>
          <button class="mob-tool-cell" data-tool="wm">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3a6 6 0 0 0-3 11.2V16h6v-1.8A6 6 0 0 0 12 3z"/><path d="M5 20h14"/></svg>
            <span>官方水印</span><span class="sub">自动黑白</span>
          </button>
          <button class="mob-tool-cell" data-tool="detail">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><polygon points="12 2 2 20 22 20"/></svg>
            <span>细节质感</span><span class="sub">清晰 / 锐化</span>
          </button>
          <button class="mob-tool-cell" data-tool="bw">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 3a9 9 0 0 0 0 18z" fill="currentColor"/></svg>
            <span>胶片黑白</span><span class="sub">一键切换</span>
          </button>
          <button class="mob-tool-cell" data-tool="sync">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5m-5 4a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/></svg>
            <span>批量同步</span><span class="sub">应用至全组</span>
          </button>
        </div>
      `;
      panel.querySelectorAll('.mob-tool-cell').forEach((cell) => {
        cell.onclick = () => {
          const act = cell.dataset.tool;
          if (act === 'adjust') enterToolMode(0);
          else if (act === 'detail') enterToolMode(9); // clarity
          else if (act === 'bw') {
            const t = getActiveTone(state);
            t.mono = !t.mono;
            api.syncAllDials();
            api.snapshotHistory();
            api.renderCurrent(true);
            closeSheet();
            api.showToast(t.mono ? '已切换至黑白纪实' : '已恢复彩色');
          } else if (act === 'sync') {
            $('btnSyncAll').click();
            closeSheet();
          } else {
            openSheet(act);
          }
        };
      });
    } else if (type === 'curve') {
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head"><span>影调曲线预设</span><button class="mob-chip" id="mobCurveClose">完成</button></div>
        <div class="mob-chips">
          ${[['linear', '线性'], ['scurve', '胶片 S'], ['matte', '哑光抬黑'], ['bright', '通透提亮']].map(([k, l]) =>
            `<button class="mob-chip" data-cp="${k}">${l}</button>`
          ).join('')}
        </div>
        <div style="font-size:11.5px;color:var(--ink-dim);line-height:1.5;">采用 Fritsch-Carlson 单调三次样条曲线，线性状态零畸变，点击即时生效。</div>
      `;
      $('mobCurveClose').onclick = closeSheet;
      panel.querySelectorAll('[data-cp]').forEach((b) => {
        b.onclick = () => {
          getActiveCurves(state).rgb = CURVE_PRESETS[b.dataset.cp].map((pt) => [...pt]);
          api.markCurvesDirty();
          api.snapshotHistory();
          api.renderCurrent(true);
          api.showToast(`已应用曲线：${b.textContent}`);
        };
      });
    } else if (type === 'cm') {
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head">
          <span>参考图配色迁移 · ColorMatch</span>
          <button class="mob-chip ${state.cm.skinProtect ? 'active' : ''}" id="mobSkinBtn">肤色保护 ${state.cm.skinProtect ? 'ON' : 'OFF'}</button>
        </div>
        <div class="mob-row">
          <img src="${$('cmRefImg').src}" style="width:52px;height:36px;border-radius:6px;object-fit:cover;border:1px solid var(--seam-dark);" alt="ref">
          <button class="mob-chip" id="mobCmPick">选参考图</button>
          <button class="mob-chip" id="mobCmUseCur">取当前为基准</button>
        </div>
        <div class="mob-slider-row">
          <span style="font-size:12px;color:var(--ink-sub);">色彩迁移</span>
          <input type="range" id="mobSlCmC" min="0" max="100" value="${state.cm.colorStrength}">
          <span id="mobVCmC" style="text-align:right;color:var(--amber);font-weight:700;font-variant-numeric:tabular-nums;">${state.cm.colorStrength}%</span>
        </div>
        <div class="mob-slider-row">
          <span style="font-size:12px;color:var(--ink-sub);">影调迁移</span>
          <input type="range" id="mobSlCmT" min="0" max="100" value="${state.cm.toneStrength}">
          <span id="mobVCmT" style="text-align:right;color:var(--amber);font-weight:700;font-variant-numeric:tabular-nums;">${state.cm.toneStrength}%</span>
        </div>
        <button class="mob-chip active" style="width:100%;height:34px;" id="mobCmDone">完成</button>
      `;
      $('mobCmPick').onclick = () => $('refImgInput').click();
      $('mobCmUseCur').onclick = () => $('btnUseCurrentRef').click();
      $('mobSkinBtn').onclick = () => { $('btnSkinProtect').click(); setTimeout(() => openSheet('cm'), 60); };
      $('mobSlCmC').oninput = (e) => {
        $('mobVCmC').textContent = `${e.target.value}%`;
        $('slCmColor').value = e.target.value;
        $('slCmColor').dispatchEvent(new Event('input'));
      };
      $('mobSlCmT').oninput = (e) => {
        $('mobVCmT').textContent = `${e.target.value}%`;
        $('slCmTone').value = e.target.value;
        $('slCmTone').dispatchEvent(new Event('input'));
      };
      $('mobCmDone').onclick = closeSheet;
    } else if (type === 'lut') {
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head"><span>3D LUT · .cube 实验室</span><span class="mob-sheet-sub">17³→33³</span></div>
        <div class="mob-stack-item"><span>${state.lut.name}</span><button class="mob-chip" id="mobLutImport">导入 .cube</button></div>
        <div class="mob-slider-row">
          <span style="font-size:12px;color:var(--ink-sub);">LUT 强度</span>
          <input type="range" id="mobSlLut" min="0" max="100" value="${state.lut.strength}">
          <span id="mobVLut" style="text-align:right;color:var(--amber);font-weight:700;font-variant-numeric:tabular-nums;">${state.lut.strength}%</span>
        </div>
        <button class="mob-chip active" style="width:100%;height:34px;" id="mobLutDone">完成</button>
      `;
      $('mobLutImport').onclick = () => $('cubeImportInput').click();
      $('mobSlLut').oninput = (e) => {
        $('mobVLut').textContent = `${e.target.value}%`;
        $('slLut').value = e.target.value;
        $('slLut').dispatchEvent(new Event('input'));
      };
      $('mobLutDone').onclick = closeSheet;
    } else if (type === 'crop') {
      const t = getActiveTone(state);
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head"><span>裁剪与水平拉直</span><div style="display:flex;gap:5px;"><button class="mob-chip" id="mobCropReset">归正</button><button class="mob-chip" id="mobCropClear">重置裁剪</button></div></div>
        <div class="mob-chips">
          ${['free', '16:9', '4:3', '3:2', '1:1'].map((r) =>
            `<button class="mob-chip ${(t.cropRatio || 'free') === r ? 'active' : ''}" data-ratio="${r}">${r === 'free' ? '自由' : r}</button>`
          ).join('')}
        </div>
        <div class="mob-slider-row">
          <span style="font-size:12px;color:var(--ink-sub);">水平拉直</span>
          <input type="range" id="mobSlAngle" min="-15" max="15" step="0.5" value="${t.angle || 0}">
          <span id="mobVAngle" style="text-align:right;color:var(--amber);font-weight:700;font-variant-numeric:tabular-nums;">${(t.angle || 0).toFixed(1)}°</span>
        </div>
        <button class="mob-chip active" style="width:100%;height:34px;" id="mobCropDone">完成</button>
      `;
      panel.querySelectorAll('[data-ratio]').forEach((b) => {
        b.onclick = () => {
          document.querySelector(`#cropRatioGroup [data-ratio="${b.dataset.ratio}"]`)?.click();
          if (b.dataset.ratio === 'free') {
            closeSheet();
          } else {
            openSheet('crop');
          }
        };
      });
      $('mobSlAngle').oninput = (e) => {
        getActiveTone(state).angle = +e.target.value;
        $('mobVAngle').textContent = `${(+e.target.value).toFixed(1)}°`;
        api.syncAllDials();
        api.renderCurrent();
      };
      $('mobCropReset').onclick = () => {
        getActiveTone(state).angle = 0;
        api.syncAllDials();
        api.renderCurrent(true);
        openSheet('crop');
      };
      $('mobCropClear').onclick = () => {
        $('btnResetCrop').click();
        openSheet('crop');
      };
      $('mobCropDone').onclick = () => {
        api.setCropMode?.(false);
        closeSheet();
      };
    } else if (type === 'wm') {
      const p = state.photos[state.activeIdx];
      const skipped = !!(p && state.wmSkippedIds.has(p.id));
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head"><span>官方自适应水印</span><button class="mob-chip ${skipped ? 'active' : ''}" id="mobWmSkip">${skipped ? '已跳过本张' : '跳过本张'}</button></div>
        <div class="mob-chips">
          ${[['0', '自动黑白'], ['1', '纯白'], ['2', '纯黑'], ['3', '关闭']].map(([m, l]) =>
            `<button class="mob-chip ${state.wm.mode === +m ? 'active' : ''}" data-wmm="${m}">${l}</button>`
          ).join('')}
          <button class="mob-chip ${state.wm.style === 0 ? 'active' : ''}" data-wms="0">完整版</button>
          <button class="mob-chip ${state.wm.style === 1 ? 'active' : ''}" data-wms="1">精简版</button>
        </div>
        <div class="mob-chips">
          ${POS_LABELS.map((l, idx) =>
            `<button class="mob-chip ${state.wm.pos === idx ? 'active' : ''}" data-wmp="${idx}">${l}</button>`
          ).join('')}
        </div>
        <div class="mob-slider-row">
          <span style="font-size:12px;color:var(--ink-sub);">水印大小</span>
          <input type="range" id="mobSlWmS" min="8" max="28" value="${state.wm.scale}">
          <span id="mobVWmS" style="text-align:right;color:var(--amber);font-weight:700;font-variant-numeric:tabular-nums;">${state.wm.scale}%</span>
        </div>
        <div class="mob-slider-row">
          <span style="font-size:12px;color:var(--ink-sub);">不透明度</span>
          <input type="range" id="mobSlWmO" min="20" max="100" value="${state.wm.opacity}">
          <span id="mobVWmO" style="text-align:right;color:var(--amber);font-weight:700;font-variant-numeric:tabular-nums;">${state.wm.opacity}%</span>
        </div>
        <button class="mob-chip" style="width:100%;height:34px;" id="mobWmGesture">进入全屏手势微调水印大小</button>
      `;
      $('mobWmSkip').onclick = () => { $('btnWmSkipCur').click(); openSheet('wm'); };
      panel.querySelectorAll('[data-wmm]').forEach((b) => {
        b.onclick = () => { document.querySelector(`#wmModeBar [data-wmmode="${b.dataset.wmm}"]`)?.click(); openSheet('wm'); };
      });
      panel.querySelectorAll('[data-wms]').forEach((b) => {
        b.onclick = () => { (b.dataset.wms === '0' ? $('wmFullBtn') : $('wmSimpleBtn')).click(); openSheet('wm'); };
      });
      panel.querySelectorAll('[data-wmp]').forEach((b) => {
        b.onclick = () => { document.querySelector(`#posGrid [data-pos="${b.dataset.wmp}"]`)?.click(); openSheet('wm'); };
      });
      $('mobSlWmS').oninput = (e) => {
        state.wm.scale = +e.target.value;
        $('mobVWmS').textContent = `${e.target.value}%`;
        api.syncAllDials(); api.savePrefs(); api.renderCurrent(true);
      };
      $('mobSlWmO').oninput = (e) => {
        state.wm.opacity = +e.target.value;
        $('mobVWmO').textContent = `${e.target.value}%`;
        api.syncAllDials(); api.savePrefs(); api.renderCurrent(true);
      };
      $('mobWmGesture').onclick = () => enterToolMode(GESTURE_PARAMS.length - 1);
    } else if (type === 'stack') {
      const modCount = countActiveModifications();
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head"><span>修改记录 · Edit Stack</span><span class="mob-sheet-sub">已改动 ${modCount} 项</span></div>
        <div class="mob-stack-item"><span>当前样式配方</span><b style="color:var(--amber);">${state.activeRecipeName}</b></div>
        <div class="mob-stack-item"><span>自适应官方水印</span><span>${state.wm.mode === 3 ? '关闭' : (state.wm.mode === 0 ? '自动黑白' : state.wm.mode === 1 ? '纯白' : '纯黑')}</span></div>
        <div class="mob-row">
          <button class="mob-chip" style="flex:1;height:36px;" id="mobUndoBtn">撤销</button>
          <button class="mob-chip" style="flex:1;height:36px;" id="mobRedoBtn">重做</button>
          <button class="mob-chip" style="flex:1;height:36px;color:var(--leica-red);" id="mobResetBtn">全部归零</button>
        </div>
      `;
      $('mobUndoBtn').onclick = () => { $('btnUndo').click(); sync(); openSheet('stack'); };
      $('mobRedoBtn').onclick = () => { $('btnRedo').click(); sync(); openSheet('stack'); };
      $('mobResetBtn').onclick = () => { $('btnResetAll').click(); sync(); closeSheet(); };
    } else if (type === 'export') {
      const exp = api.getExportPrefs();
      const pickN = state.photos.filter((x) => x.status === 'pick').length;
      const okN = state.photos.filter((x) => x.status !== 'reject').length;
      const targetN = exp.scope === 'pick' ? pickN : exp.scope === 'ok' ? okN : (state.photos.length ? 1 : 0);
      panel.innerHTML = `
        <div class="mob-grabber"></div>
        <div class="mob-sheet-head"><span>导出成片</span><span class="mob-sheet-sub">导出始终 100% 原片画质</span></div>
        <button class="mob-action-card primary" id="mobExpShare">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3v12m0-12-4 4m4-4 4 4M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
          <div>直存相册（iOS / 安卓系统分享 · ${targetN} 张）<small>≤15 张一步批量存相册，超出自动转 ZIP</small></div>
        </button>
        <button class="mob-action-card" id="mobExpBatch">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9"><path d="M21 8v13H3V8"/><path d="M1 3h22v5H1z"/><path d="M10 12h4"/></svg>
          <div>分批 ZIP 下载（防手机爆内存）<small>每 15 张自动分包，附带 导出清单.csv</small></div>
        </button>
        <div class="mob-row"><span class="mob-row-lbl">范围</span><div class="mob-chips">
          ${[['pick', `精选(${pickN})`], ['ok', `未标废(${okN})`], ['cur', '当前张']].map(([v, l]) =>
            `<button class="mob-chip ${exp.scope === v ? 'active' : ''}" data-es="${v}">${l}</button>`
          ).join('')}
        </div></div>
        <div class="mob-row"><span class="mob-row-lbl">格式</span><div class="mob-chips">
          ${[['jpeg', 'JPEG'], ['png', 'PNG'], ['webp', 'WebP'], ['avif', 'AVIF']].map(([v, l]) =>
            `<button class="mob-chip ${exp.fmt === v ? 'active' : ''}" data-ef="${v}">${l}</button>`
          ).join('')}
        </div></div>
        <div class="mob-row"><span class="mob-row-lbl">上限</span><div class="mob-chips">
          ${[['0', '不限'], ['2048', '≤2M'], ['5120', '≤5M'], ['10240', '≤10M']].map(([v, l]) =>
            `<button class="mob-chip ${exp.cap === v ? 'active' : ''}" data-ec="${v}">${l}</button>`
          ).join('')}
        </div></div>
      `;
      panel.querySelectorAll('[data-es]').forEach((b) => {
        b.onclick = () => { document.querySelector(`#expScopeGroup [data-val="${b.dataset.es}"]`)?.click(); openSheet('export'); };
      });
      panel.querySelectorAll('[data-ef]').forEach((b) => {
        b.onclick = () => { document.querySelector(`#fmtBar [data-fmt="${b.dataset.ef}"]`)?.click(); openSheet('export'); };
      });
      panel.querySelectorAll('[data-ec]').forEach((b) => {
        b.onclick = () => { document.querySelector(`#capGroup [data-val="${b.dataset.ec}"]`)?.click(); openSheet('export'); };
      });
      $('mobExpShare').onclick = () => { closeSheet(); api.triggerExport('share'); };
      $('mobExpBatch').onclick = () => { closeSheet(); api.triggerExport('batch-zip'); };
    }

    $('mobSheetOverlay').classList.add('open');
  }

  function sync() {
    const state = api.getState();
    const total = state.photos.length;
    $('mobCounter').textContent = total ? `${String(state.activeIdx + 1).padStart(2, '0')}/${String(total).padStart(2, '0')}` : '00/00';
    $('mobStackBadge').textContent = String(countActiveModifications());
    const pm = api.getProxyMode();
    $('mobProxyTxt').textContent = pm === 'off' ? '原片' : pm === 'fast' ? '800px' : '1280px';
    $('mobProxyLed').className = pm === 'off' ? 'led-off' : 'led-amber';
    syncTrays();
  }

  // Bind top bar controls
  $('mobCounter').onclick = () => {
    if (toolMode) return;
    closeSheet();
    activeDock = activeDock === 'cull' ? null : 'cull';
    syncTrays();
  };
  $('mobBtnImport').onclick = () => $('fileInput').click();
  $('mobProxyPill').onclick = (e) => {
    e.stopPropagation();
    closeSheet();
    const open = $('hwPopover').classList.toggle('open');
    if (open) api.refreshProxyStats();
  };
  $('mobBtnStack').onclick = () => openSheet('stack');
  $('mobBtnTheme').onclick = () => $('btnTheme').click();

  // Compare button: hold = preview ungraded original, quick tap = toggle split-compare
  let holdTimer = null, didHold = false;
  const cmpBtn = $('mobBtnCompare');
  cmpBtn.addEventListener('pointerdown', () => {
    didHold = false;
    holdTimer = setTimeout(() => {
      didHold = true;
      api.setOrigMode(true);
      $('mobOrigPill').classList.add('show');
      cmpBtn.classList.add('act');
    }, 180);
  });
  const endCmp = () => {
    clearTimeout(holdTimer);
    if (didHold) {
      api.setOrigMode(false);
      $('mobOrigPill').classList.remove('show');
      cmpBtn.classList.remove('act');
    }
  };
  cmpBtn.addEventListener('pointerup', () => {
    if (!didHold) {
      clearTimeout(holdTimer);
      $('btnSplit').click();
      cmpBtn.classList.toggle('act', $('btnSplit').classList.contains('active'));
    } else {
      endCmp();
    }
  });
  cmpBtn.addEventListener('pointerleave', endCmp);
  cmpBtn.addEventListener('pointercancel', endCmp);

  // Bottom dock buttons
  document.querySelectorAll('#mobDock .mob-dock-btn').forEach((btn) => {
    btn.onclick = () => {
      const d = btn.dataset.dock;
      if (d === 'cull' || d === 'looks') {
        closeSheet();
        activeDock = activeDock === d ? null : d;
        syncTrays();
      } else {
        openSheet(d);
      }
    };
  });

  // Active tool confirm bar
  $('mobToolCancel').onclick = () => exitToolMode(false);
  $('mobToolApply').onclick = () => exitToolMode(true);
  $('mobToolParams').onclick = () => $('mobParamMenu').classList.toggle('show');
  $('mobToolAuto').onclick = () => {
    const t = getActiveTone(api.getState());
    t.autoExposure = true;
    t.autoWB = true;
    api.syncAllDials();
    api.renderCurrent(true);
    api.showToast('已开启 Auto-EV / Auto-WB 自动优化');
  };

  $('mobSheetOverlay').addEventListener('click', (e) => {
    if (e.target === $('mobSheetOverlay')) closeSheet();
  });

  // Snapseed 2D Cross-Gesture + Browse Swipe on #viewport (mobile only!)
  const vp = $('viewport');
  let dragActive = false, axis = null, sx = 0, sy = 0, startVal = 0, startParam = 0;

  vp.addEventListener('pointerdown', (e) => {
    if (!isNarrow()) return;
    if (e.target.closest('#mobParamMenu') || e.target.closest('#splitLine') || e.target.closest('#cropOverlay') || e.target.closest('#viewfinder')) return;
    if (!api.getState().photos.length) return;
    if (!toolMode) {
      // Browse mode swipe tracking
      if (e.pointerType !== 'mouse' || isMobileViewport()) {
        dragActive = true; axis = 'swipe'; sx = e.clientX; sy = e.clientY;
      }
      return;
    }
    e.stopPropagation();
    dragActive = true;
    axis = null;
    sx = e.clientX;
    sy = e.clientY;
    startVal = getParamVal(GESTURE_PARAMS[paramIdx]);
    startParam = paramIdx;
    $('mobGestureHint').classList.remove('show');
    api.beginInteraction();
    try { vp.setPointerCapture(e.pointerId); } catch {}
  }, { capture: true });

  vp.addEventListener('pointermove', (e) => {
    if (!dragActive || !isNarrow()) return;
    if (!toolMode) return;
    e.stopPropagation();
    const dx = e.clientX - sx;
    const dy = e.clientY - sy;
    if (!axis && (Math.abs(dx) > 8 || Math.abs(dy) > 8)) {
      axis = Math.abs(dy) > Math.abs(dx) ? 'v' : 'h';
      $('mobParamMenu').classList.toggle('show', axis === 'v');
    }
    if (axis === 'v') {
      const step = Math.round(dy / 32);
      const next = Math.max(0, Math.min(GESTURE_PARAMS.length - 1, startParam + step));
      if (next !== paramIdx) {
        paramIdx = next;
        updateGauge();
      }
    } else if (axis === 'h') {
      const pm = GESTURE_PARAMS[paramIdx];
      const delta = (dx / Math.max(200, vp.clientWidth * 0.65)) * (pm.max - pm.min);
      setParamVal(pm, startVal + delta);
      updateGauge();
      api.syncAllDials();
      api.renderCurrent();
    }
  }, { capture: true });

  const endGesture = (e) => {
    if (!dragActive) return;
    if (!toolMode && axis === 'swipe') {
      const dx = (e.clientX ?? sx) - sx;
      const dy = (e.clientY ?? sy) - sy;
      const state = api.getState();
      if (Math.abs(dx) > 64 && Math.abs(dx) > Math.abs(dy) * 1.6 && api.getZoom() <= 1.05 && state.photos.length > 1) {
        const nextIdx = dx < 0
          ? (state.activeIdx + 1) % state.photos.length
          : (state.activeIdx - 1 + state.photos.length) % state.photos.length;
        api.selectPhoto(nextIdx);
      }
      dragActive = false;
      axis = null;
      return;
    }
    dragActive = false;
    if (axis === 'v') $('mobParamMenu').classList.remove('show');
    axis = null;
    api.endInteraction();
  };
  vp.addEventListener('pointerup', endGesture, { capture: true });
  vp.addEventListener('pointercancel', endGesture, { capture: true });

  // Initial sync
  sync();
  return { sync, closeSheet };
}
