// Dual Hardware GPU Engine: WebGPU (primary) + WebGL2 (seamless fallback)
// Features: dGPU/iGPU hot-switching, tier auto-tuning, Context-Lost self-healing,
// LRU texture pool, rAF frame coalescing, live FPS, throttled histogram, full-res tiled export.

import {
  FULLSCREEN_VERT_GLSL,
  PASS1_BLUR_FRAG_GLSL,
  PASS2_GRADE_FRAG_GLSL,
  WGSL_PASS1_BLUR,
  WGSL_PASS2_GRADE,
} from './shaders.js';
import { LUT_SIZE, identityLut33, packLut3DTo2D } from '../engine/lut-cube.js';
import { createIdentityCurves, packCurveTextureRGBA } from '../engine/curve.js';

function classifyGpu(name) {
  const s = String(name || '').toLowerCase();
  if (/rtx|gtx|nvidia|quadro|radeon rx|arc a\d|amd radeon pro/.test(s)) return 'dgpu';
  if (/intel|uhd|iris|vega|radeon graphics|radeon\(tm\) graphics|apple|mali|adreno|swiftshader/.test(s)) return 'igpu';
  return 'unknown';
}

function cleanGpuLabel(raw) {
  if (!raw) return 'Hardware GPU';
  let s = String(raw).replace(/^ANGLE \((.*)\)$/, '$1');
  const m = s.match(/(NVIDIA[^,)]+|AMD[^,)]+|Intel[^,)]+|Apple[^,)]+|Radeon[^,)]+)/i);
  if (m) s = m[1];
  return s.replace(/\s*\(0x[0-9a-f]+\)/gi, '').replace(/\s*Direct3D.*$/i, '').replace(/\s*vs_\d.*$/i, '').trim().slice(0, 36);
}

function compileGLShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error(`GLSL compile error: ${info}`);
  }
  return sh;
}

function createGLProgram(gl, vsSrc, fsSrc) {
  const vs = compileGLShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileGLShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog);
    gl.deleteProgram(prog);
    throw new Error(`GLSL link error: ${info}`);
  }
  return prog;
}

function packUniforms(tone, imgW, imgH, bypass = false, lutStrength = 0, autoEvDelta = 0, autoWarmDelta = 0, lutSize = LUT_SIZE, cropRect = null) {
  const arr = new Float32Array(28);
  const evMul = Math.pow(2, (tone.ev || 0) / 100);
  const contrast = 1 + (tone.contrast || 0) / 100;
  // p0: evMul, contrast, highlights, shadows
  arr[0] = evMul;
  arr[1] = contrast;
  arr[2] = (tone.high || 0) / 100;
  arr[3] = (tone.shad || 0) / 100;
  // p1: blacks, hdr, warm, tint
  arr[4] = tone.blacks || 0;
  arr[5] = (tone.hdr || 0) / 100;
  arr[6] = tone.warm || 0;
  arr[7] = tone.tint || 0;
  // p2: vibrance, mono, clarity, sharpen
  arr[8] = (tone.vib || 0) / 100;
  arr[9] = tone.mono ? 1.0 : 0.0;
  arr[10] = (tone.clarity || 0) / 100;
  arr[11] = (tone.sharp || 0) / 100;
  // p3: fade, vig, grain, lutStrength
  arr[12] = (tone.fade || 0) / 35;
  arr[13] = (tone.vig || 0) / 50;
  arr[14] = (tone.grain || 0) / 40;
  arr[15] = lutStrength;
  // p4: angleRad, aspect, bypass, invW
  arr[16] = ((tone.angle || 0) * Math.PI) / 180;
  arr[17] = Math.max(0.1, imgW / Math.max(1, imgH));
  arr[18] = bypass ? 1.0 : 0.0;
  arr[19] = 1.0 / Math.max(1, imgW);
  // p5: invH, autoEvDelta, autoWarmDelta, lutSize
  arr[20] = 1.0 / Math.max(1, imgH);
  arr[21] = autoEvDelta;
  arr[22] = autoWarmDelta;
  arr[23] = lutSize;
  // crop: x, y, w, h
  if (cropRect && cropRect.w > 0.02 && cropRect.h > 0.02) {
    arr[24] = cropRect.x;
    arr[25] = cropRect.y;
    arr[26] = cropRect.w;
    arr[27] = cropRect.h;
  } else {
    arr[24] = 0;
    arr[25] = 0;
    arr[26] = 1;
    arr[27] = 1;
  }
  return arr;
}

export class GpuEngine {
  constructor() {
    this.canvas = null;
    this.backend = 'none'; // 'WebGPU' | 'WebGL2' | 'CPU'
    this.powerPref = 'high-performance'; // 'auto' | 'high-performance' | 'low-power'
    this.gpuName = 'Initializing...';
    this.tier = 'dgpu';
    this.windowsLockedIgpu = false;
    this.fps = 60;
    this._frameTimes = [];
    this._rafPending = false;
    this._pendingDraw = null;

    // WebGPU handles
    this.gpuDevice = null;
    this.gpuCtx = null;
    this.gpuFormat = 'bgra8unorm';
    this.gpuSampler = null;
    this.gpuPass1 = null;
    this.gpuPass2 = null;
    this.gpuPass1Buf = null;
    this.gpuPass2Buf = null;
    this.gpuCurveTex = null;
    this.gpuLutTex = null;

    // WebGL2 handles
    this.gl = null;
    this.glProg1 = null;
    this.glProg2 = null;
    this.glVao = null;
    this.glCurveTex = null;
    this.glLutTex = null;

    // Shared LRU texture pool: key -> { w, h, tex, baseTex, fbo }
    this.lru = new Map();
    this.maxLru = 6;
    this.currentKey = null;

    // Cached LUT data
    this.curveRGBA = packCurveTextureRGBA(createIdentityCurves());
    this.lut2D = packLut3DTo2D(identityLut33(), LUT_SIZE);
    this.lutSize = LUT_SIZE;
    this._gpuLutTexSize = LUT_SIZE;
    this.lutDirty = true;
    this.curveDirty = true;
    this.isInteracting = false;

    this.onBackendChange = null;
    this.onHistogram = null;
    this._lastHistAt = 0;
    this._histCanvas = document.createElement('canvas');
    this._histCanvas.width = 96;
    this._histCanvas.height = 60;
    this._histCtx = this._histCanvas.getContext('2d', { willReadFrequently: true });
  }

  get isMobile() {
    if (typeof window === 'undefined') return false;
    return /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '') || window.innerWidth <= 860;
  }

  get maxPreviewDim() {
    if (this.isMobile) return 1280;
    return this.tier === 'dgpu' ? 2560 : 1920;
  }

  getInfo() {
    return {
      backend: this.backend,
      gpuName: this.gpuName,
      tier: this.tier,
      powerPref: this.powerPref,
      fps: this.fps,
      windowsLockedIgpu: this.windowsLockedIgpu,
    };
  }

  async init(canvas, powerPref = 'high-performance') {
    this.canvas = canvas;
    this.powerPref = powerPref;
    const reqPref = powerPref === 'auto' ? undefined : powerPref;

    // 1. Try WebGPU first
    if (navigator.gpu) {
      try {
        const adapter = await navigator.gpu.requestAdapter(reqPref ? { powerPreference: reqPref } : undefined);
        if (adapter) {
          const info = adapter.info || (adapter.requestAdapterInfo ? await adapter.requestAdapterInfo().catch(() => ({})) : {});
          const device = await adapter.requestDevice();
          const ctx = canvas.getContext('webgpu');
          if (ctx) {
            const fmt = navigator.gpu.getPreferredCanvasFormat();
            ctx.configure({ device, format: fmt, alphaMode: 'opaque' });
            this._setupWebGPU(device, ctx, fmt);
            this.backend = 'WebGPU';
            const rawName = info.description || info.device || info.architecture || info.vendor || 'WebGPU Adapter';
            this.gpuName = cleanGpuLabel(rawName);
            this.tier = classifyGpu(rawName);
            this.maxLru = this.isMobile ? 3 : (this.tier === 'dgpu' ? 7 : 5);
            this.windowsLockedIgpu = !this.isMobile && powerPref === 'high-performance' && this.tier === 'igpu';
            this._notifyChange();
            return this.getInfo();
          }
          device.destroy();
        }
      } catch (err) {
        console.warn('WebGPU unavailable, falling back to WebGL2:', err?.message || err);
      }
    }

    // 2. Fallback to WebGL2
    try {
      const gl = canvas.getContext('webgl2', {
        powerPreference: reqPref || 'default',
        desynchronized: true,
        preserveDrawingBuffer: true,
        antialias: false,
      });
      if (gl) {
        this._setupWebGL2(gl);
        const dbg = gl.getExtension('WEBGL_debug_renderer_info');
        const rawName = dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
        this.backend = 'WebGL2';
        this.gpuName = cleanGpuLabel(rawName);
        this.tier = classifyGpu(rawName);
        this.maxLru = this.isMobile ? 3 : (this.tier === 'dgpu' ? 7 : 5);
        this.windowsLockedIgpu = !this.isMobile && powerPref === 'high-performance' && this.tier === 'igpu';
        canvas.addEventListener('webglcontextlost', (e) => {
          e.preventDefault();
          this.switchPowerPreference(this.powerPref);
        }, { once: true });
        this._notifyChange();
        return this.getInfo();
      }
    } catch (err) {
      console.warn('WebGL2 unavailable:', err?.message || err);
    }

    this.backend = 'CPU';
    this.gpuName = 'Software 2D';
    this.tier = 'igpu';
    this._notifyChange();
    return this.getInfo();
  }

  _setupWebGPU(device, ctx, format) {
    this.gpuDevice = device;
    this.gpuCtx = ctx;
    this.gpuFormat = format;
    this.gpuSampler = device.createSampler({ magFilter: 'linear', minFilter: 'linear', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' });

    const mod1 = device.createShaderModule({ code: WGSL_PASS1_BLUR });
    this.gpuPass1 = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: mod1, entryPoint: 'vs_main' },
      fragment: { module: mod1, entryPoint: 'fs_main', targets: [{ format: 'rgba8unorm' }] },
      primitive: { topology: 'triangle-list' },
    });

    const mod2 = device.createShaderModule({ code: WGSL_PASS2_GRADE });
    this.gpuPass2 = device.createRenderPipeline({
      layout: 'auto',
      vertex: { module: mod2, entryPoint: 'vs_main' },
      fragment: { module: mod2, entryPoint: 'fs_main', targets: [{ format }] },
      primitive: { topology: 'triangle-list' },
    });

    this.gpuPass1Buf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.gpuPass2Buf = device.createBuffer({ size: 112, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });

    this.gpuCurveTex = device.createTexture({
      size: [256, 1], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.gpuLutTex = device.createTexture({
      size: [LUT_SIZE * LUT_SIZE, LUT_SIZE], format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this._gpuLutTexSize = LUT_SIZE;
    this.curveDirty = true;
    this.lutDirty = true;

    device.lost.then(() => {
      if (this.gpuDevice === device) this.switchPowerPreference(this.powerPref);
    });
  }

  _setupWebGL2(gl) {
    this.gl = gl;
    this.glProg1 = createGLProgram(gl, FULLSCREEN_VERT_GLSL, PASS1_BLUR_FRAG_GLSL);
    this.glProg2 = createGLProgram(gl, FULLSCREEN_VERT_GLSL, PASS2_GRADE_FRAG_GLSL);
    this.glVao = gl.createVertexArray();
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

    this.glCurveTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.glCurveTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.glLutTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.glLutTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    this.curveDirty = true;
    this.lutDirty = true;
  }

  /**
   * Hot-switches GPU preference (auto / high-performance / low-power) by replacing
   * the canvas element in-place (browsers lock first context type per canvas) without page reload.
   */
  async switchPowerPreference(powerPref) {
    const oldCanvas = this.canvas;
    this.dispose();
    if (!oldCanvas || !oldCanvas.parentElement) return this.getInfo();
    const fresh = document.createElement('canvas');
    fresh.id = oldCanvas.id;
    fresh.className = oldCanvas.className;
    fresh.width = oldCanvas.width;
    fresh.height = oldCanvas.height;
    oldCanvas.replaceWith(fresh);
    return this.init(fresh, powerPref);
  }

  dispose() {
    for (const entry of this.lru.values()) this._destroyLruEntry(entry);
    this.lru.clear();
    this.currentKey = null;

    if (this.gpuDevice) {
      try { this.gpuCurveTex?.destroy(); this.gpuLutTex?.destroy(); this.gpuPass1Buf?.destroy(); this.gpuPass2Buf?.destroy(); this.gpuDevice.destroy(); } catch {}
      this.gpuDevice = null; this.gpuCtx = null;
    }
    if (this.gl) {
      try { this.gl.deleteTexture(this.glCurveTex); this.gl.deleteTexture(this.glLutTex); this.gl.deleteProgram(this.glProg1); this.gl.deleteProgram(this.glProg2); this.gl.deleteVertexArray(this.glVao); } catch {}
      this.gl = null;
    }
  }

  _destroyLruEntry(entry) {
    try {
      if (entry.tex?.destroy) entry.tex.destroy();
      else if (this.gl && entry.tex) this.gl.deleteTexture(entry.tex);
      if (entry.baseTex?.destroy) entry.baseTex.destroy();
      else if (this.gl && entry.baseTex) this.gl.deleteTexture(entry.baseTex);
      if (this.gl && entry.fbo) this.gl.deleteFramebuffer(entry.fbo);
    } catch {}
  }

  _notifyChange() {
    if (this.onBackendChange) this.onBackendChange(this.getInfo());
  }

  setCurveRGBA(rgba) {
    this.curveRGBA = rgba;
    this.curveDirty = true;
  }

  setLut2D(rgba, size = LUT_SIZE) {
    this.lut2D = rgba;
    this.lutSize = size;
    this.lutDirty = true;
  }

  setInteracting(flag) {
    this.isInteracting = !!flag;
  }

  /**
   * Uploads an ImageBitmap into the LRU GPU texture pool and precomputes Pass 1 bilateral base map.
   */
  uploadPhotoTexture(key, bitmap) {
    if (this.lru.has(key)) {
      const existing = this.lru.get(key);
      this.lru.delete(key);
      this.lru.set(key, existing);
      this.currentKey = key;
      return existing;
    }
    while (this.lru.size >= this.maxLru) {
      const oldestKey = this.lru.keys().next().value;
      if (oldestKey === this.currentKey && this.lru.size > 1) break;
      this._destroyLruEntry(this.lru.get(oldestKey));
      this.lru.delete(oldestKey);
    }

    const w = bitmap.width;
    const h = bitmap.height;
    const bw = Math.max(16, Math.round(w / 8));
    const bh = Math.max(16, Math.round(h / 8));
    let entry = null;

    if (this.backend === 'WebGPU' && this.gpuDevice) {
      const dev = this.gpuDevice;
      const tex = dev.createTexture({
        size: [w, h], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      dev.queue.copyExternalImageToTexture({ source: bitmap }, { texture: tex }, [w, h]);
      const baseTex = dev.createTexture({
        size: [bw, bh], format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      dev.queue.writeBuffer(this.gpuPass1Buf, 0, new Float32Array([1 / w, 1 / h, 0, 0]));
      const bg1 = dev.createBindGroup({
        layout: this.gpuPass1.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: tex.createView() },
          { binding: 1, resource: this.gpuSampler },
          { binding: 2, resource: { buffer: this.gpuPass1Buf } },
        ],
      });
      const enc = dev.createCommandEncoder();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view: baseTex.createView(), loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 1 } }],
      });
      pass.setPipeline(this.gpuPass1);
      pass.setBindGroup(0, bg1);
      pass.draw(3);
      pass.end();
      dev.queue.submit([enc.finish()]);
      entry = { w, h, tex, baseTex };
    } else if (this.backend === 'WebGL2' && this.gl) {
      const gl = this.gl;
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);

      const baseTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, baseTex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, baseTex, 0);
      gl.viewport(0, 0, bw, bh);
      gl.useProgram(this.glProg1);
      gl.bindVertexArray(this.glVao);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.uniform1i(gl.getUniformLocation(this.glProg1, 'uTex'), 0);
      gl.uniform2f(gl.getUniformLocation(this.glProg1, 'uTexelSize'), 1 / w, 1 / h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      entry = { w, h, tex, baseTex, fbo };
    }

    if (entry) {
      this.lru.set(key, entry);
      this.currentKey = key;
    }
    return entry;
  }

  hasKey(key) { return this.lru.has(key); }

  _flushLuts() {
    if (this.backend === 'WebGPU' && this.gpuDevice) {
      if (this.curveDirty) {
        this.gpuDevice.queue.writeTexture({ texture: this.gpuCurveTex }, this.curveRGBA, { bytesPerRow: 256 * 4 }, [256, 1]);
        this.curveDirty = false;
      }
      if (this.lutDirty) {
        const n = this.lutSize;
        if (this._gpuLutTexSize !== n) {
          try { this.gpuLutTex?.destroy(); } catch {}
          this.gpuLutTex = this.gpuDevice.createTexture({
            size: [n * n, n], format: 'rgba8unorm',
            usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
          });
          this._gpuLutTexSize = n;
        }
        this.gpuDevice.queue.writeTexture({ texture: this.gpuLutTex }, this.lut2D, { bytesPerRow: n * n * 4 }, [n * n, n]);
        this.lutDirty = false;
      }
    } else if (this.backend === 'WebGL2' && this.gl) {
      const gl = this.gl;
      if (this.curveDirty) {
        gl.bindTexture(gl.TEXTURE_2D, this.glCurveTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.curveRGBA);
        this.curveDirty = false;
      }
      if (this.lutDirty) {
        const n = this.lutSize;
        gl.bindTexture(gl.TEXTURE_2D, this.glLutTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, n * n, n, 0, gl.RGBA, gl.UNSIGNED_BYTE, this.lut2D);
        this.lutDirty = false;
      }
    }
  }

  /**
   * Coalesces rapid slider updates into a single GPU draw per animation frame.
   */
  requestRender(args) {
    this._pendingDraw = args;
    if (this._rafPending) return;
    this._rafPending = true;
    requestAnimationFrame(() => {
      this._rafPending = false;
      const draw = this._pendingDraw;
      this._pendingDraw = null;
      if (draw) this.renderNow(draw);
    });
  }

  renderNow({ key, tone, bypass = false, lutStrength = 0, autoEvDelta = 0, autoWarmDelta = 0, cropRect = null, onAfterDraw }) {
    const entry = this.lru.get(key);
    if (!entry || !this.canvas) return false;
    this.currentKey = key;

    // Fit canvas backing dimensions to cropped photo aspect within max stage display size
    const cr = (cropRect && cropRect.w > 0.02 && cropRect.h > 0.02)
      ? cropRect
      : { x: 0, y: 0, w: 1, h: 1 };
    const effW = Math.max(64, Math.round(entry.w * cr.w));
    const effH = Math.max(64, Math.round(entry.h * cr.h));
    const maxW = 1280, maxH = 760;
    const ratio = effW / Math.max(1, effH);
    let cw = Math.min(effW, maxW);
    let ch = Math.round(cw / ratio);
    if (ch > maxH) { ch = maxH; cw = Math.round(ch * ratio); }
    cw = Math.max(64, cw);
    ch = Math.max(64, ch);
    if (this.canvas.width !== cw || this.canvas.height !== ch) {
      this.canvas.width = cw;
      this.canvas.height = ch;
    }

    this._flushLuts();
    const uni = packUniforms(tone, entry.w, entry.h, bypass, lutStrength, autoEvDelta, autoWarmDelta, this.lutSize, cr);

    if (this.backend === 'WebGPU' && this.gpuDevice) {
      const dev = this.gpuDevice;
      dev.queue.writeBuffer(this.gpuPass2Buf, 0, uni);
      const bg = dev.createBindGroup({
        layout: this.gpuPass2.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this.gpuSampler },
          { binding: 1, resource: entry.tex.createView() },
          { binding: 2, resource: entry.baseTex.createView() },
          { binding: 3, resource: this.gpuCurveTex.createView() },
          { binding: 4, resource: this.gpuLutTex.createView() },
          { binding: 5, resource: { buffer: this.gpuPass2Buf } },
        ],
      });
      const enc = dev.createCommandEncoder();
      const view = this.gpuCtx.getCurrentTexture().createView();
      const pass = enc.beginRenderPass({
        colorAttachments: [{ view, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0.05, g: 0.05, b: 0.05, a: 1 } }],
      });
      pass.setPipeline(this.gpuPass2);
      pass.setBindGroup(0, bg);
      pass.draw(3);
      pass.end();
      dev.queue.submit([enc.finish()]);
    } else if (this.backend === 'WebGL2' && this.gl) {
      const gl = this.gl;
      gl.viewport(0, 0, cw, ch);
      gl.useProgram(this.glProg2);
      gl.bindVertexArray(this.glVao);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, entry.tex);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, entry.baseTex);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, this.glCurveTex);
      gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, this.glLutTex);
      gl.uniform1i(gl.getUniformLocation(this.glProg2, 'uImage'), 0);
      gl.uniform1i(gl.getUniformLocation(this.glProg2, 'uBaseLum'), 1);
      gl.uniform1i(gl.getUniformLocation(this.glProg2, 'uCurveLut'), 2);
      gl.uniform1i(gl.getUniformLocation(this.glProg2, 'uLut3D'), 3);
      gl.uniform4fv(gl.getUniformLocation(this.glProg2, 'uP0'), uni.subarray(0, 4));
      gl.uniform4fv(gl.getUniformLocation(this.glProg2, 'uP1'), uni.subarray(4, 8));
      gl.uniform4fv(gl.getUniformLocation(this.glProg2, 'uP2'), uni.subarray(8, 12));
      gl.uniform4fv(gl.getUniformLocation(this.glProg2, 'uP3'), uni.subarray(12, 16));
      gl.uniform4fv(gl.getUniformLocation(this.glProg2, 'uP4'), uni.subarray(16, 20));
      gl.uniform4fv(gl.getUniformLocation(this.glProg2, 'uP5'), uni.subarray(20, 24));
      gl.uniform4fv(gl.getUniformLocation(this.glProg2, 'uCrop'), uni.subarray(24, 28));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    // Smooth rolling FPS estimate (ignore idle gaps > 400ms between manual clicks)
    const now = performance.now();
    const prev = this._frameTimes[this._frameTimes.length - 1];
    if (prev && now - prev > 400) {
      this._frameTimes = [now];
      this.fps = 60;
    } else {
      this._frameTimes.push(now);
      while (this._frameTimes.length > 24 && now - this._frameTimes[0] > 1200) this._frameTimes.shift();
      if (this._frameTimes.length >= 2) {
        const span = (this._frameTimes[this._frameTimes.length - 1] - this._frameTimes[0]) / 1000;
        if (span > 0.03) this.fps = Math.min(120, Math.max(24, Math.round((this._frameTimes.length - 1) / span)));
      }
    }

    if (onAfterDraw) onAfterDraw(this.canvas);

    // Throttled non-blocking histogram sampling (relaxed to 240ms while dragging sliders)
    const histInterval = this.isInteracting ? 240 : 85;
    if (this.onHistogram && now - this._lastHistAt > histInterval) {
      this._lastHistAt = now;
      try {
        this._histCtx.drawImage(this.canvas, 0, 0, 96, 60);
        const data = this._histCtx.getImageData(0, 0, 96, 60).data;
        const hr = new Uint32Array(64), hg = new Uint32Array(64), hb = new Uint32Array(64);
        for (let i = 0; i < data.length; i += 4) {
          hr[data[i] >> 2]++;
          hg[data[i + 1] >> 2]++;
          hb[data[i + 2] >> 2]++;
        }
        this.onHistogram(hr, hg, hb);
      } catch {}
    }
    return true;
  }

  /**
   * Creates ONE reusable offscreen WebGL2 export session for an entire 200-400 photo batch.
   * Prevents driver churn from repeatedly creating/destroying WebGL contexts per image.
   */
  createExportSession() {
    const glCanvas = document.createElement('canvas');
    glCanvas.width = 64;
    glCanvas.height = 64;
    const gl = glCanvas.getContext('webgl2', { preserveDrawingBuffer: true, powerPreference: 'high-performance' });
    if (!gl) {
      return {
        render(bitmap, _tone, _c, _l, _ls, _str, _ev, _w, targetMaxEdge = 0) {
          let tw = bitmap.width, th = bitmap.height;
          if (targetMaxEdge > 0 && Math.max(tw, th) > targetMaxEdge) {
            const sc = targetMaxEdge / Math.max(tw, th);
            tw = Math.max(64, Math.round(tw * sc));
            th = Math.max(64, Math.round(th * sc));
          }
          const out = document.createElement('canvas');
          out.width = tw; out.height = th;
          out.getContext('2d').drawImage(bitmap, 0, 0, tw, th);
          return out;
        },
        dispose() {},
      };
    }

    const maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE) || 4096;
    const prog1 = createGLProgram(gl, FULLSCREEN_VERT_GLSL, PASS1_BLUR_FRAG_GLSL);
    const prog2 = createGLProgram(gl, FULLSCREEN_VERT_GLSL, PASS2_GRADE_FRAG_GLSL);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    const makeTex = () => {
      const tx = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tx);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      return tx;
    };

    const fbo = gl.createFramebuffer();
    const cTex = makeTex();
    const lTex = makeTex();
    const p1uTex = gl.getUniformLocation(prog1, 'uTex');
    const p1uTs = gl.getUniformLocation(prog1, 'uTexelSize');
    const p2uImg = gl.getUniformLocation(prog2, 'uImage');
    const p2uBase = gl.getUniformLocation(prog2, 'uBaseLum');
    const p2uCurve = gl.getUniformLocation(prog2, 'uCurveLut');
    const p2uLut = gl.getUniformLocation(prog2, 'uLut3D');
    const p2uP0 = gl.getUniformLocation(prog2, 'uP0');
    const p2uP1 = gl.getUniformLocation(prog2, 'uP1');
    const p2uP2 = gl.getUniformLocation(prog2, 'uP2');
    const p2uP3 = gl.getUniformLocation(prog2, 'uP3');
    const p2uP4 = gl.getUniformLocation(prog2, 'uP4');
    const p2uP5 = gl.getUniformLocation(prog2, 'uP5');
    const p2uCrop = gl.getUniformLocation(prog2, 'uCrop');

    return {
      render(bitmap, tone, curveRGBA, lut2D, lutSize = LUT_SIZE, lutStrength = 0, autoEvDelta = 0, autoWarmDelta = 0, targetMaxEdge = 0) {
        let tw = bitmap.width;
        let th = bitmap.height;
        if (targetMaxEdge > 0 && Math.max(tw, th) > targetMaxEdge) {
          const sc = targetMaxEdge / Math.max(tw, th);
          tw = Math.max(64, Math.round(tw * sc));
          th = Math.max(64, Math.round(th * sc));
        }
        if (Math.max(tw, th) > maxTex) {
          const sc = maxTex / Math.max(tw, th);
          tw = Math.round(tw * sc);
          th = Math.round(th * sc);
        }
        if (glCanvas.width !== tw || glCanvas.height !== th) {
          glCanvas.width = tw;
          glCanvas.height = th;
        }

        const imgTex = makeTex();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);

        const bw = Math.max(16, Math.round(tw / 8));
        const bh = Math.max(16, Math.round(th / 8));
        const baseTex = makeTex();
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, bw, bh, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, baseTex, 0);
        gl.viewport(0, 0, bw, bh);
        gl.useProgram(prog1);
        gl.bindVertexArray(vao);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, imgTex);
        gl.uniform1i(p1uTex, 0);
        gl.uniform2f(p1uTs, 1 / tw, 1 / th);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);

        gl.bindTexture(gl.TEXTURE_2D, cTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, curveRGBA);
        gl.bindTexture(gl.TEXTURE_2D, lTex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, lutSize * lutSize, lutSize, 0, gl.RGBA, gl.UNSIGNED_BYTE, lut2D);

        const uni = packUniforms(tone, tw, th, false, lutStrength, autoEvDelta, autoWarmDelta, lutSize);
        gl.viewport(0, 0, tw, th);
        gl.useProgram(prog2);
        gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, imgTex);
        gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, baseTex);
        gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, cTex);
        gl.activeTexture(gl.TEXTURE3); gl.bindTexture(gl.TEXTURE_2D, lTex);
        gl.uniform1i(p2uImg, 0);
        gl.uniform1i(p2uBase, 1);
        gl.uniform1i(p2uCurve, 2);
        gl.uniform1i(p2uLut, 3);
        gl.uniform4fv(p2uP0, uni.subarray(0, 4));
        gl.uniform4fv(p2uP1, uni.subarray(4, 8));
        gl.uniform4fv(p2uP2, uni.subarray(8, 12));
        gl.uniform4fv(p2uP3, uni.subarray(12, 16));
        gl.uniform4fv(p2uP4, uni.subarray(16, 20));
        gl.uniform4fv(p2uP5, uni.subarray(20, 24));
        gl.uniform4fv(p2uCrop, uni.subarray(24, 28));
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        const out = document.createElement('canvas');
        out.width = tw;
        out.height = th;
        out.getContext('2d').drawImage(glCanvas, 0, 0, tw, th);

        gl.deleteTexture(imgTex);
        gl.deleteTexture(baseTex);
        return out;
      },
      dispose() {
        gl.deleteTexture(cTex);
        gl.deleteTexture(lTex);
        gl.deleteFramebuffer(fbo);
        gl.deleteProgram(prog1);
        gl.deleteProgram(prog2);
        gl.deleteVertexArray(vao);
        const lose = gl.getExtension('WEBGL_lose_context');
        if (lose) lose.loseContext();
        glCanvas.width = 0;
        glCanvas.height = 0;
      },
    };
  }

  /**
   * Convenience single-shot wrapper around createExportSession().
   */
  renderFullResCanvas(bitmap, tone, curveRGBA, lut2D, lutStrength = 0, autoEvDelta = 0, autoWarmDelta = 0, targetMaxEdge = 0, lutSize = LUT_SIZE) {
    const session = this.createExportSession();
    try {
      return session.render(bitmap, tone, curveRGBA, lut2D, lutSize, lutStrength, autoEvDelta, autoWarmDelta, targetMaxEdge);
    } finally {
      session.dispose();
    }
  }
}
