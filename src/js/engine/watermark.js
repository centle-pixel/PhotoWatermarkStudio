// Official SII watermark loader, custom PNG/SVG replacer & Rec.709 adaptive corner compositor

function loadImg(url) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = rej;
    im.src = url;
  });
}

export class WatermarkEngine {
  constructor() {
    this.defaults = { white: null, whiteSimple: null, black: null, blackSimple: null };
    this.custom = { white: null, black: null };
  }

  async init() {
    const map = [
      ['white', 'assets/watermarks/clean_wm_white.png'],
      ['whiteSimple', 'assets/watermarks/clean_wm_white_simple.png'],
      ['black', 'assets/watermarks/clean_wm_black.png'],
      ['blackSimple', 'assets/watermarks/clean_wm_black_simple.png'],
    ];
    await Promise.all(
      map.map(async ([k, url]) => {
        try { this.defaults[k] = await loadImg(url); } catch {}
      })
    );
  }

  async setCustom(isLight, file) {
    const url = URL.createObjectURL(file);
    const img = await loadImg(url);
    const key = isLight ? 'white' : 'black';
    if (this.custom[key]?.src?.startsWith('blob:')) URL.revokeObjectURL(this.custom[key].src);
    this.custom[key] = img;
  }

  resetCustom() {
    for (const k of ['white', 'black']) {
      if (this.custom[k]?.src?.startsWith('blob:')) URL.revokeObjectURL(this.custom[k].src);
      this.custom[k] = null;
    }
  }

  getImage(useWhite, style) {
    if (useWhite && this.custom.white) return this.custom.white;
    if (!useWhite && this.custom.black) return this.custom.black;
    const isSimple = style === 1;
    return useWhite
      ? (isSimple ? this.defaults.whiteSimple : this.defaults.white)
      : (isSimple ? this.defaults.blackSimple : this.defaults.black);
  }

  /**
   * Composites adaptive watermark onto a 2D canvas context.
   * config: { mode: 0=auto|1=white|2=black|3=off, style: 0=full|1=simple, pos: 0=bl|1=br|2=tl|3=tr, scale: 8..28, margin: 8..60, opacity: 20..100, shadow: 0..150 }
   */
  composite(ctx, width, height, config, skipPhoto = false) {
    if (!config || config.mode === 3 || skipPhoto) {
      return { visible: false, usedWhite: true, luma: 0 };
    }
    const probe = this.getImage(true, config.style) || this.getImage(false, config.style);
    if (!probe) return { visible: false, usedWhite: true, luma: 0 };

    const wmW = Math.max(24, Math.round(width * (config.scale / 100)));
    const wmH = Math.max(12, Math.round(wmW * ((probe.naturalHeight || probe.height) / Math.max(1, probe.naturalWidth || probe.width))));
    const pad = Math.round(Math.min(width, height) * (config.margin / 1000));

    let x = pad;
    let y = height - pad - wmH;
    if (config.pos === 1) { x = width - pad - wmW; y = height - pad - wmH; }
    else if (config.pos === 2) { x = pad; y = pad; }
    else if (config.pos === 3) { x = width - pad - wmW; y = pad; }

    // Rec.709 luminance sampling in the exact target corner
    const sx = Math.max(0, Math.min(width - 8, x));
    const sy = Math.max(0, Math.min(height - 8, y));
    const sw = Math.max(8, Math.min(wmW, width - sx));
    const sh = Math.max(8, Math.min(wmH, height - sy));
    const data = ctx.getImageData(sx, sy, sw, sh).data;
    const step = Math.max(1, Math.floor(data.length / 4 / 1800)) * 4;
    let sum = 0;
    let cnt = 0;
    for (let i = 0; i < data.length; i += step) {
      sum += 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      cnt++;
    }
    const luma = sum / Math.max(1, cnt);
    const usedWhite = config.mode === 1 ? true : config.mode === 2 ? false : luma < 142;
    const wmImg = this.getImage(usedWhite, config.style);
    if (!wmImg) return { visible: false, usedWhite, luma };

    ctx.save();
    ctx.globalAlpha = config.opacity / 100;
    if (config.shadow > 0) {
      ctx.shadowColor = usedWhite
        ? `rgba(0,0,0,${Math.min(0.85, config.shadow / 140)})`
        : `rgba(255,255,255,${Math.min(0.7, config.shadow / 170)})`;
      ctx.shadowBlur = Math.max(2, Math.round(wmW * 0.08 * (config.shadow / 100)));
    }
    ctx.drawImage(wmImg, x, y, wmW, wmH);
    ctx.restore();

    return { visible: true, usedWhite, luma: Math.round(luma) };
  }
}
