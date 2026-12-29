// Mathematically identical WGSL (WebGPU) & GLSL ES 3.00 (WebGL2) Darkroom Shaders
// Pass 1: Downsampled 1/8 edge-preserving bilateral base luminance map (for halo-free Local HDR & Clarity)
// Pass 2: Full darkroom grade (straighten, EV, H/S, HDR, contrast, blacks, WB, Curve LUT, Vib/Mono, 33^3 3D LUT, Clarity, Sharpen, Fade, Vignette, Grain)

export const FULLSCREEN_VERT_GLSL = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  vUv = vec2(pos.x, 1.0 - pos.y);
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

export const PASS1_BLUR_FRAG_GLSL = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
uniform sampler2D uTex;
uniform vec2 uTexelSize;

void main() {
  vec3 c0 = texture(uTex, vUv).rgb;
  float l0 = dot(c0, vec3(0.2126, 0.7152, 0.0722));
  float sum = 0.0;
  float wsum = 0.0;
  // 5x5 wide edge-preserving bilateral luminance filter at 1/8 resolution
  for (int y = -2; y <= 2; y++) {
    for (int x = -2; x <= 2; x++) {
      vec2 off = vec2(float(x), float(y)) * uTexelSize * 3.0;
      vec3 c = texture(uTex, clamp(vUv + off, 0.0, 1.0)).rgb;
      float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
      float ds = float(x * x + y * y);
      float dl = l - l0;
      float w = exp(-ds * 0.22) * exp(-(dl * dl) / 0.045);
      sum += l * w;
      wsum += w;
    }
  }
  float baseL = sum / max(wsum, 1e-4);
  fragColor = vec4(baseL, baseL, baseL, 1.0);
}
`;

export const PASS2_GRADE_FRAG_GLSL = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform sampler2D uImage;
uniform sampler2D uBaseLum;
uniform sampler2D uCurveLut; // 256x1 RGBA8 (r, g, b, master)
uniform sampler2D uLut3D;    // 1089x33 RGBA8 packed 33^3

uniform vec4 uP0; // evMul, contrast, highlights, shadows
uniform vec4 uP1; // blacks, hdr, warm, tint
uniform vec4 uP2; // vibrance, mono, clarity, sharpen
uniform vec4 uP3; // fade, vig, grain, lutStrength
uniform vec4 uP4; // angleRad, aspect, bypass, invW
uniform vec4 uP5; // invH, autoEvDelta, autoWarmDelta, lutSize
uniform vec4 uCrop; // x, y, w, h

vec3 sampleLut33(vec3 c) {
  c = clamp(c, 0.0, 1.0);
  float n = max(2.0, uP5.w);
  float sliceSize = 1.0 / n;
  float bCoord = c.b * (n - 1.0);
  float b0 = floor(bCoord);
  float b1 = min(n - 1.0, b0 + 1.0);
  float fb = bCoord - b0;

  float rx = (c.r * (n - 1.0) + 0.5) / n;
  float gy = (c.g * (n - 1.0) + 0.5) / n;
  vec2 uv0 = vec2(b0 * sliceSize + rx * sliceSize, gy);
  vec2 uv1 = vec2(b1 * sliceSize + rx * sliceSize, gy);
  return mix(texture(uLut3D, uv0).rgb, texture(uLut3D, uv1).rgb, fb);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vec2 uv = uCrop.xy + vUv * uCrop.zw;

  float bypass = uP4.z;
  vec2 sampleUv = uv;
  if (bypass < 0.5 && abs(uP4.x) > 0.0005) {
    float aspect = uP4.y;
    vec2 p = uv - 0.5;
    p.x *= aspect;
    float ca = cos(uP4.x);
    float sa = sin(uP4.x);
    vec2 rp = vec2(p.x * ca - p.y * sa, p.x * sa + p.y * ca);
    float sc = 1.0 / (1.0 + abs(sa) * 0.44);
    rp *= sc;
    rp.x /= aspect;
    sampleUv = clamp(rp + 0.5, 0.0, 1.0);
  }

  vec3 col = texture(uImage, sampleUv).rgb;
  if (bypass > 0.5) {
    fragColor = vec4(col, 1.0);
    return;
  }

  // Exposure + Light Alignment EV delta
  float evMul = uP0.x * pow(2.0, uP5.y);
  col *= evMul;

  // Local base luminance for halo-free HDR & Clarity
  float lum = dot(col, vec3(0.299, 0.587, 0.114));
  float baseL = texture(uBaseLum, sampleUv).r * evMul;

  // Highlights / Shadows / Local HDR
  float hiMask = smoothstep(0.45, 1.0, lum);
  float shMask = pow(max(0.0, 1.0 - lum / 0.58), 1.65);
  col += (uP0.z * 0.28 * hiMask) + (uP0.w * 0.26 * shMask);
  if (uP1.y > 0.001) {
    float targetBase = mix(baseL, pow(max(baseL, 0.001), 0.72), 0.65);
    float hdrGain = clamp((targetBase - baseL) * uP1.y * 1.15, -0.28, 0.36);
    float detail = lum - baseL;
    col += vec3(hdrGain + detail * uP1.y * 0.22);
  }

  // Contrast & Blacks
  col = (col - 0.5) * uP0.y + 0.5 + uP1.x * 0.0038;

  // White balance (Temp + Tint + Alignment Warm delta)
  float warm = (uP1.z + uP5.z) * 0.0044;
  float tint = uP1.w * 0.0036;
  col.r += warm;
  col.g += tint;
  col.b -= warm * 0.85;
  col = clamp(col, 0.0, 1.0);

  // Curve 256x1 RGBA8 LUT (Master -> R, G, B)
  vec3 cM = vec3(
    texture(uCurveLut, vec2(col.r, 0.5)).a,
    texture(uCurveLut, vec2(col.g, 0.5)).a,
    texture(uCurveLut, vec2(col.b, 0.5)).a
  );
  col = vec3(
    texture(uCurveLut, vec2(cM.r, 0.5)).r,
    texture(uCurveLut, vec2(cM.g, 0.5)).g,
    texture(uCurveLut, vec2(cM.b, 0.5)).b
  );

  // Vibrance / Monochrome
  float l2 = dot(col, vec3(0.299, 0.587, 0.114));
  if (uP2.y > 0.5) {
    col = vec3(l2);
  } else if (abs(uP2.x) > 0.001) {
    float mx = max(col.r, max(col.g, col.b));
    float mn = min(col.r, min(col.g, col.b));
    float sat = mx - mn;
    float vibScale = 1.0 + uP2.x * (1.0 - sat * 0.55);
    col = mix(vec3(l2), col, max(0.0, vibScale));
  }

  // 33^3 3D LUT (ColorMatch + .cube combined)
  if (uP3.w > 0.001) {
    col = mix(col, sampleLut33(col), uP3.w);
  }

  // Clarity (mid-frequency local contrast)
  if (abs(uP2.z) > 0.001) {
    float lNow = dot(col, vec3(0.299, 0.587, 0.114));
    float mid = smoothstep(0.0, 0.35, lNow) * (1.0 - smoothstep(0.65, 1.0, lNow));
    float diff = lum - baseL;
    col += vec3(diff * uP2.z * 0.72 * (0.35 + 0.65 * mid));
  }

  // Sharpen (5-tap high-frequency USM)
  if (uP2.w > 0.001) {
    vec2 ts = vec2(uP4.w, uP5.x);
    vec3 blur = (
      texture(uImage, clamp(sampleUv + vec2(ts.x, 0.0), 0.0, 1.0)).rgb +
      texture(uImage, clamp(sampleUv - vec2(ts.x, 0.0), 0.0, 1.0)).rgb +
      texture(uImage, clamp(sampleUv + vec2(0.0, ts.y), 0.0, 1.0)).rgb +
      texture(uImage, clamp(sampleUv - vec2(0.0, ts.y), 0.0, 1.0)).rgb
    ) * 0.25 * evMul;
    vec3 origScaled = texture(uImage, sampleUv).rgb * evMul;
    col += (origScaled - blur) * uP2.w * 1.15;
  }

  // Fade
  if (uP3.x > 0.001) {
    col = col * (1.0 - uP3.x * 0.32) + vec3(uP3.x * 0.11, uP3.x * 0.11, uP3.x * 0.125);
  }

  // Vignette (centered on the cropped output frame)
  if (uP3.y > 0.001) {
    float d = length((vUv - 0.5) * vec2(1.12, 1.0));
    float v = smoothstep(0.32, 0.82, d);
    col *= 1.0 - v * uP3.y * 0.78;
  }

  // Procedural Film Grain
  if (uP3.z > 0.001) {
    float g = (hash12(sampleUv * vec2(1920.0, 1080.0)) - 0.5) * uP3.z * 0.11;
    col += vec3(g);
  }

  fragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;

// ================== WGSL (WebGPU) SHADERS ==================
export const WGSL_VERT = `
struct VSOut {
  @builtin(position) pos: vec4f,
  @location(0) uv: vec2f,
};
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VSOut {
  let p = vec2f(f32((idx << 1u) & 2u), f32(idx & 2u));
  var out: VSOut;
  out.pos = vec4f(p * 2.0 - 1.0, 0.0, 1.0);
  out.uv = vec2f(p.x, 1.0 - p.y);
  return out;
}
`;

export const WGSL_PASS1_BLUR = `
${WGSL_VERT}
@group(0) @binding(0) var uTex: texture_2d<f32>;
@group(0) @binding(1) var uSamp: sampler;
@group(0) @binding(2) var<uniform> uTexelSize: vec4f; // xy = 1/w, 1/h

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4f {
  let c0 = textureSample(uTex, uSamp, in.uv).rgb;
  let l0 = dot(c0, vec3f(0.2126, 0.7152, 0.0722));
  var sum: f32 = 0.0;
  var wsum: f32 = 0.0;
  for (var y: i32 = -2; y <= 2; y++) {
    for (var x: i32 = -2; x <= 2; x++) {
      let off = vec2f(f32(x), f32(y)) * uTexelSize.xy * 3.0;
      let c = textureSample(uTex, uSamp, clamp(in.uv + off, vec2f(0.0), vec2f(1.0))).rgb;
      let l = dot(c, vec3f(0.2126, 0.7152, 0.0722));
      let ds = f32(x * x + y * y);
      let dl = l - l0;
      let w = exp(-ds * 0.22) * exp(-(dl * dl) / 0.045);
      sum += l * w;
      wsum += w;
    }
  }
  let baseL = sum / max(wsum, 0.0001);
  return vec4f(baseL, baseL, baseL, 1.0);
}
`;

export const WGSL_PASS2_GRADE = `
${WGSL_VERT}
struct Params {
  p0: vec4f, // evMul, contrast, highlights, shadows
  p1: vec4f, // blacks, hdr, warm, tint
  p2: vec4f, // vibrance, mono, clarity, sharpen
  p3: vec4f, // fade, vig, grain, lutStrength
  p4: vec4f, // angleRad, aspect, bypass, invW
  p5: vec4f, // invH, autoEvDelta, autoWarmDelta, lutSize
  crop: vec4f, // x, y, w, h
};
@group(0) @binding(0) var uSamp: sampler;
@group(0) @binding(1) var uImage: texture_2d<f32>;
@group(0) @binding(2) var uBaseLum: texture_2d<f32>;
@group(0) @binding(3) var uCurveLut: texture_2d<f32>;
@group(0) @binding(4) var uLut3D: texture_2d<f32>;
@group(0) @binding(5) var<uniform> uP: Params;

fn sampleLut33(cin: vec3f) -> vec3f {
  let c = clamp(cin, vec3f(0.0), vec3f(1.0));
  let n = max(2.0, uP.p5.w);
  let sliceSize = 1.0 / n;
  let bCoord = c.b * (n - 1.0);
  let b0 = floor(bCoord);
  let b1 = min(n - 1.0, b0 + 1.0);
  let fb = bCoord - b0;
  let rx = (c.r * (n - 1.0) + 0.5) / n;
  let gy = (c.g * (n - 1.0) + 0.5) / n;
  let uv0 = vec2f(b0 * sliceSize + rx * sliceSize, gy);
  let uv1 = vec2f(b1 * sliceSize + rx * sliceSize, gy);
  return mix(textureSampleLevel(uLut3D, uSamp, uv0, 0.0).rgb, textureSampleLevel(uLut3D, uSamp, uv1, 0.0).rgb, fb);
}

fn hash12(p: vec2f) -> f32 {
  var p3 = fract(vec3f(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

@fragment
fn fs_main(in: VSOut) -> @location(0) vec4f {
  let uv = uP.crop.xy + in.uv * uP.crop.zw;
  let bypass = uP.p4.z;
  var sampleUv = uv;
  if (bypass < 0.5 && abs(uP.p4.x) > 0.0005) {
    let aspect = uP.p4.y;
    var p = uv - 0.5;
    p.x *= aspect;
    let ca = cos(uP.p4.x);
    let sa = sin(uP.p4.x);
    var rp = vec2f(p.x * ca - p.y * sa, p.x * sa + p.y * ca);
    let sc = 1.0 / (1.0 + abs(sa) * 0.44);
    rp *= sc;
    rp.x /= aspect;
    sampleUv = clamp(rp + 0.5, vec2f(0.0), vec2f(1.0));
  }

  var col = textureSample(uImage, uSamp, sampleUv).rgb;
  if (bypass > 0.5) {
    return vec4f(col, 1.0);
  }

  let evMul = uP.p0.x * pow(2.0, uP.p5.y);
  col *= evMul;

  let lum = dot(col, vec3f(0.299, 0.587, 0.114));
  let baseL = textureSample(uBaseLum, uSamp, sampleUv).r * evMul;

  let hiMask = smoothstep(0.45, 1.0, lum);
  let shMask = pow(max(0.0, 1.0 - lum / 0.58), 1.65);
  col += (uP.p0.z * 0.28 * hiMask) + (uP.p0.w * 0.26 * shMask);
  if (uP.p1.y > 0.001) {
    let targetBase = mix(baseL, pow(max(baseL, 0.001), 0.72), 0.65);
    let hdrGain = clamp((targetBase - baseL) * uP.p1.y * 1.15, -0.28, 0.36);
    let detail = lum - baseL;
    col += vec3f(hdrGain + detail * uP.p1.y * 0.22);
  }

  col = (col - 0.5) * uP.p0.y + 0.5 + uP.p1.x * 0.0038;

  let warm = (uP.p1.z + uP.p5.z) * 0.0044;
  let tint = uP.p1.w * 0.0036;
  col.r += warm;
  col.g += tint;
  col.b -= warm * 0.85;
  col = clamp(col, vec3f(0.0), vec3f(1.0));

  let cM = vec3f(
    textureSampleLevel(uCurveLut, uSamp, vec2f(col.r, 0.5), 0.0).a,
    textureSampleLevel(uCurveLut, uSamp, vec2f(col.g, 0.5), 0.0).a,
    textureSampleLevel(uCurveLut, uSamp, vec2f(col.b, 0.5), 0.0).a
  );
  col = vec3f(
    textureSampleLevel(uCurveLut, uSamp, vec2f(cM.r, 0.5), 0.0).r,
    textureSampleLevel(uCurveLut, uSamp, vec2f(cM.g, 0.5), 0.0).g,
    textureSampleLevel(uCurveLut, uSamp, vec2f(cM.b, 0.5), 0.0).b
  );

  let l2 = dot(col, vec3f(0.299, 0.587, 0.114));
  if (uP.p2.y > 0.5) {
    col = vec3f(l2);
  } else if (abs(uP.p2.x) > 0.001) {
    let mx = max(col.r, max(col.g, col.b));
    let mn = min(col.r, min(col.g, col.b));
    let sat = mx - mn;
    let vibScale = 1.0 + uP.p2.x * (1.0 - sat * 0.55);
    col = mix(vec3f(l2), col, max(0.0, vibScale));
  }

  if (uP.p3.w > 0.001) {
    col = mix(col, sampleLut33(col), uP.p3.w);
  }

  if (abs(uP.p2.z) > 0.001) {
    let lNow = dot(col, vec3f(0.299, 0.587, 0.114));
    let mid = smoothstep(0.0, 0.35, lNow) * (1.0 - smoothstep(0.65, 1.0, lNow));
    let diff = lum - baseL;
    col += vec3f(diff * uP.p2.z * 0.72 * (0.35 + 0.65 * mid));
  }

  if (uP.p2.w > 0.001) {
    let ts = vec2f(uP.p4.w, uP.p5.x);
    let blur = (
      textureSampleLevel(uImage, uSamp, clamp(sampleUv + vec2f(ts.x, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).rgb +
      textureSampleLevel(uImage, uSamp, clamp(sampleUv - vec2f(ts.x, 0.0), vec2f(0.0), vec2f(1.0)), 0.0).rgb +
      textureSampleLevel(uImage, uSamp, clamp(sampleUv + vec2f(0.0, ts.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb +
      textureSampleLevel(uImage, uSamp, clamp(sampleUv - vec2f(0.0, ts.y), vec2f(0.0), vec2f(1.0)), 0.0).rgb
    ) * 0.25 * evMul;
    let origScaled = textureSampleLevel(uImage, uSamp, sampleUv, 0.0).rgb * evMul;
    col += (origScaled - blur) * uP.p2.w * 1.15;
  }

  if (uP.p3.x > 0.001) {
    col = col * (1.0 - uP.p3.x * 0.32) + vec3f(uP.p3.x * 0.11, uP.p3.x * 0.11, uP.p3.x * 0.125);
  }
  if (uP.p3.y > 0.001) {
    let d = length((in.uv - 0.5) * vec2f(1.12, 1.0));
    let v = smoothstep(0.32, 0.82, d);
    col *= 1.0 - v * uP.p3.y * 0.78;
  }
  if (uP.p3.z > 0.001) {
    let g = (hash12(sampleUv * vec2f(1920.0, 1080.0)) - 0.5) * uP.p3.z * 0.11;
    col += vec3f(g);
  }

  return vec4f(clamp(col, vec3f(0.0), vec3f(1.0)), 1.0);
}
`;
