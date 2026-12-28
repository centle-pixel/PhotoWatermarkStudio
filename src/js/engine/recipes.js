// Built-in DUFE-SII recipes + custom recipe localStorage CRUD + .sii-recipe.json I/O
import { createIdentityCurves, cloneCurves } from './curve.js';

export const BUILTIN_RECIPES = [
  { id: 'raw', name: '原片', tone: { ev: 0, contrast: 0, high: 0, shad: 0, blacks: 0, hdr: 0, warm: 0, tint: 0, vib: 0, clarity: 0, sharp: 0, fade: 0, vig: 0, grain: 0, mono: false, autoExposure: false, autoWB: false } },
  { id: 'event', name: '活动纪实', tone: { ev: 15, contrast: 14, high: -8, shad: 12, blacks: 0, hdr: 18, warm: 0, tint: 0, vib: 12, clarity: 8, sharp: 20, fade: 0, vig: 8, grain: 0, mono: false, autoExposure: true, autoWB: true } },
  { id: 'indoor', name: '室内会议', tone: { ev: 20, contrast: 12, high: -12, shad: 16, blacks: 0, hdr: 16, warm: -6, tint: 4, vib: 8, clarity: 6, sharp: 18, fade: 0, vig: 4, grain: 0, mono: false, autoExposure: true, autoWB: true } },
  { id: 'night', name: '晚会舞台', tone: { ev: -4, contrast: 20, high: -24, shad: 26, blacks: -4, hdr: 28, warm: 6, tint: 0, vib: 14, clarity: 14, sharp: 24, fade: 0, vig: 14, grain: 0, mono: false, autoExposure: true, autoWB: false } },
  { id: 'sunny', name: '校园晴天', tone: { ev: 10, contrast: 10, high: -14, shad: 12, blacks: 0, hdr: 14, warm: 4, tint: -2, vib: 18, clarity: 8, sharp: 18, fade: 0, vig: 4, grain: 0, mono: false, autoExposure: true, autoWB: true } },
  { id: 'rainy', name: '日系阴雨', tone: { ev: 22, contrast: -6, high: -18, shad: 22, blacks: 5, hdr: 8, warm: -12, tint: -4, vib: -8, clarity: 0, sharp: 10, fade: 14, vig: 0, grain: 6, mono: false, autoExposure: true, autoWB: false } },
  { id: 'film', name: '毕业胶片', tone: { ev: 8, contrast: 12, high: -14, shad: 12, blacks: 2, hdr: 14, warm: 12, tint: 3, vib: 6, clarity: 4, sharp: 12, fade: 14, vig: 16, grain: 14, mono: false, autoExposure: false, autoWB: false } },
  { id: 'bw', name: '黑白纪实', tone: { ev: 6, contrast: 28, high: -12, shad: 16, blacks: -6, hdr: 26, warm: 0, tint: 0, vib: 0, clarity: 16, sharp: 24, fade: 2, vig: 14, grain: 10, mono: true, autoExposure: false, autoWB: false } },
];

const STORAGE_KEY = 'sii_m5_custom_recipes';

export function loadCustomRecipes() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((r) => r && r.name && r.tone) : [];
  } catch {
    return [];
  }
}

export function saveCustomRecipes(list) {
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(list)); } catch {}
}

export function serializeRecipe(name, tone, curves, cm = {}) {
  return JSON.stringify(
    {
      format: 'sii-recipe',
      version: '5.0',
      name: String(name || '自定义配方').slice(0, 32),
      createdAt: new Date().toISOString(),
      tone: { ...tone },
      curves: cloneCurves(curves || createIdentityCurves()),
      colorMatch: {
        colorStrength: cm.colorStrength ?? 0,
        toneStrength: cm.toneStrength ?? 0,
        skinProtect: cm.skinProtect ?? true,
      },
    },
    null,
    2
  );
}

export function parseRecipeJson(text) {
  const obj = JSON.parse(text);
  if (!obj || typeof obj !== 'object' || !obj.tone || typeof obj.tone !== 'object') {
    throw new Error('无效的 .sii-recipe.json 格式');
  }
  return {
    id: 'custom_' + Date.now(),
    name: String(obj.name || '导入配方').slice(0, 24),
    tone: { ...BUILTIN_RECIPES[0].tone, ...obj.tone },
    curves: cloneCurves(obj.curves || createIdentityCurves()),
    colorMatch: obj.colorMatch || { colorStrength: 0, toneStrength: 0, skinProtect: true },
  };
}
