/**
 * Phase 3B: Native WebGPU Temporal Super-Resolution / Edge-Aware Upscaler
 *
 * Implements a zero-extension WebGPU 1.0 Core spatial + temporal upscaler pipeline:
 *  1. Low-discrepancy Halton(2, 3) subpixel camera jittering across temporal frames
 *  2. Directional Edge-Adaptive Spatial Upscaling (FSR-1 EASU 12-tap elliptical Lanczos-2)
 *     with local 2x2 neighborhood anti-ringing
 *  3. World-space motion reprojection + 5-tap Catmull-Rom display history + 3x3 Reinhard-YCoCg
 *     variance clipping (strictly <= 3 storage buffers + rgba16float history texture)
 *  4. Per-channel anti-ringing RCAS (Robust Contrast-Adaptive Sharpening) + exact Blender 4.x
 *     OCIO AgX (Base/Punchy/High/MedHigh/Low), ACES, Khronos PBR Neutral, and Linear blit
 */

export const UPSCALE_PRESETS = Object.freeze({
  off: 1.0,
  native: 1.0,
  ultra_quality: 0.77,
  quality: 0.67,
  balanced: 0.58,
  performance: 0.5,
  tsr_2x: 0.5,
  '2x': 0.5,
  opt_a1: 0.5,
  opt_a2: 0.5,
  tsr_3x: 1 / 3,
  '3x': 1 / 3,
  opt_a3: 1 / 3,
});

/**
 * Computes 1-based radical inverse in `base` in [0, 1).
 */
export function halton1D(index, base) {
  let i = Math.max(1, Math.floor(Number(index) || 1));
  const b = Math.max(2, Math.floor(Number(base) || 2));
  let f = 1;
  let r = 0;
  while (i > 0) {
    f /= b;
    r += f * (i % b);
    i = Math.floor(i / b);
  }
  return r;
}

/**
 * Returns cyclic Halton(2, 3) subpixel jitter offset [jx, jy] in [-0.5, +0.5) render pixels.
 */
export function halton2D(frameIdx = 0, phaseCount = 16) {
  const count = Math.max(1, Math.floor(Number(phaseCount) || 16));
  const idx = ((Math.floor(Number(frameIdx) || 0) % count + count) % count) + 1;
  return [halton1D(idx, 2) - 0.5, halton1D(idx, 3) - 0.5];
}

/**
 * Resolves internal trace dimensions and display canvas dimensions for WebGPU upscaling.
 */
export function resolveUpscaleConfig({
  width,
  height,
  renderScale = null,
  upscale = 'off',
  upscaleSharpness = 0.35,
  gpuTier = '',
} = {}) {
  const dw = Math.max(1, Math.round(Number(width) || 1));
  const dh = Math.max(1, Math.round(Number(height) || 1));
  const presetKey = String(upscale || 'off').trim().toLowerCase();

  let scale = 1.0;
  if (renderScale !== null && renderScale !== undefined && renderScale !== '' && Number.isFinite(Number(renderScale))) {
    scale = Math.max(0.33, Math.min(1.0, Number(renderScale)));
  } else if (presetKey === 'auto') {
    const pixels = dw * dh;
    if (pixels >= 3_600_000) {
      scale = gpuTier === 'integrated' ? (1 / 3) : 0.5;
    } else if (pixels >= 2_000_000) {
      scale = 0.67;
    } else {
      scale = 1.0;
    }
  } else if (Object.prototype.hasOwnProperty.call(UPSCALE_PRESETS, presetKey)) {
    scale = UPSCALE_PRESETS[presetKey];
  }

  let rw = dw;
  let rh = dh;
  if (scale < 0.999) {
    const minW = Math.min(dw, 8);
    const minH = Math.min(dh, 8);
    rw = Math.max(minW, Math.min(dw, Math.round((dw * scale) / 2) * 2));
    rh = Math.max(minH, Math.min(dh, Math.round((dh * scale) / 2) * 2));
  }

  const active = rw < dw || rh < dh;
  const rawSharp = Number(upscaleSharpness);
  const sharpness = active
    ? Math.max(0.0, Math.min(1.0, Number.isFinite(rawSharp) ? rawSharp : 0.35))
    : 0.0;

  return {
    displayWidth: dw,
    displayHeight: dh,
    renderWidth: rw,
    renderHeight: rh,
    scaleX: rw / dw,
    scaleY: rh / dh,
    active,
    preset: presetKey || 'off',
    sharpness,
  };
}

/**
 * Applies a subpixel frustum shift (in internal render pixels) to a 16-float camera array
 * without mutating the input array.
 */
export function applyCameraSubpixelJitter(cam, renderWidth, renderHeight, jx = 0, jy = 0) {
  const out = new Float32Array(cam);
  if (!Number.isFinite(jx) || !Number.isFinite(jy) || (jx === 0 && jy === 0)) {
    return out;
  }
  const rw = Math.max(1, Number(renderWidth) || 1);
  const rh = Math.max(1, Number(renderHeight) || 1);
  const dx = (2.0 * jx) / rw;
  const dy = (2.0 * jy) / rh;
  const isOrtho = out[14] > 0.5;
  const base = isOrtho ? 0 : 3;
  out[base + 0] += out[6] * dx - out[9] * dy;
  out[base + 1] += out[7] * dx - out[10] * dy;
  out[base + 2] += out[8] * dx - out[11] * dy;
  return out;
}

// ─── Compute Pass: Directional EASU Spatial + Temporal Reprojection & YCoCg Variance Clipping ───
export const UPSCALE_WGSL = /* wgsl */ `
struct UpscaleParams {
  dims: vec4<u32>,       // renderW, renderH, displayW, displayH
  flags: vec4<u32>,      // hasHist, temporal, isOrtho, frameIdx
  jitter: vec4<f32>,     // jx, jy, prevJx, prevJy
  curOrigin: vec4<f32>,  // xyz, 0
  curFwd: vec4<f32>,     // xyz, 0
  curRight: vec4<f32>,   // xyz, 0
  curUp: vec4<f32>,      // xyz, 0
  prevOrigin: vec4<f32>, // xyz, isOrtho
  prevFwd: vec4<f32>,    // xyz, rLen2
  prevRight: vec4<f32>,  // xyz, uLen2
  prevUp: vec4<f32>,     // xyz, fLen2
};

@group(0) @binding(0) var<uniform> U: UpscaleParams;
@group(0) @binding(1) var<storage, read> srcRad: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> gbuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> prevGbuf: array<vec4<f32>>;
@group(0) @binding(4) var prevHistTex: texture_2d<f32>;
@group(0) @binding(5) var histSampler: sampler;
@group(0) @binding(6) var outUpscaleTex: texture_storage_2d<rgba16float, write>;

fn lumaRec709(c: vec3<f32>) -> f32 {
  return max(dot(c, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
}

fn toReinhard(c: vec3<f32>) -> vec3<f32> {
  let clean = max(c, vec3<f32>(0.0));
  return clean / (1.0 + lumaRec709(clean));
}

fn fromReinhard(tc: vec3<f32>) -> vec3<f32> {
  let clean = clamp(tc, vec3<f32>(0.0), vec3<f32>(0.9999));
  return clean / max(1.0 - lumaRec709(clean), 1e-4);
}

fn rgbToYCoCg(c: vec3<f32>) -> vec3<f32> {
  let co = c.r - c.b;
  let t = c.b + co * 0.5;
  let cg = c.g - t;
  let y = t + cg * 0.5;
  return vec3<f32>(y, co, cg);
}

fn yCoCgToRgb(ycc: vec3<f32>) -> vec3<f32> {
  let t = ycc.x - ycc.z * 0.5;
  let g = ycc.z + t;
  let b = t - ycc.y * 0.5;
  let r = b + ycc.y;
  return vec3<f32>(r, g, b);
}

fn loadRadSafe(ix: i32, iy: i32, rw: i32, rh: i32) -> vec4<f32> {
  let cx = clamp(ix, 0, rw - 1);
  let cy = clamp(iy, 0, rh - 1);
  return srcRad[u32(cy) * u32(rw) + u32(cx)];
}

fn easuTap(
  dir: vec2<f32>,
  lenScale: vec2<f32>,
  lobe: f32,
  clp: f32,
  off: vec2<f32>,
  col: vec3<f32>,
  aC: ptr<function, vec3<f32>>,
  aW: ptr<function, f32>
) {
  let rx = off.x * dir.x + off.y * dir.y;
  let ry = -off.x * dir.y + off.y * dir.x;
  let vx = rx * lenScale.x;
  let vy = ry * lenScale.y;
  let d2 = min(vx * vx + vy * vy, clp);
  let wB = 0.4 * d2 - 1.0;
  let wA = lobe * d2 - 1.0;
  let wB2 = wB * wB;
  let w = (1.5625 * wB2 - 0.5625) * (wA * wA);
  *aC += col * w;
  *aW += w;
}

fn easuSetEdge(
  tl: f32, tc: f32, tr: f32, ml: f32, mc: f32, mr: f32, bl: f32, bc: f32, br: f32,
  dir: ptr<function, vec2<f32>>,
  lenVal: ptr<function, f32>,
  w: f32
) {
  let dc = mr - ml;
  let dv = bc - tc;
  let lenX = abs(mr - mc) + abs(mc - ml);
  let lenY = abs(bc - mc) + abs(mc - tc);
  let gx = dc + 0.5 * ((tr - tl) + (br - bl));
  let gy = dv + 0.5 * ((bl - tl) + (br - tr));
  let gMag = max(abs(gx) + abs(gy), 1e-5);
  *dir += vec2<f32>(gx / gMag, gy / gMag) * w;
  let eRatio = clamp(abs(lenX - lenY) / max(lenX + lenY, 1e-4), 0.0, 1.0);
  *lenVal += eRatio * w;
}

// 5-tap Catmull-Rom sharpening lookup over linear rgba16float history texture
fn sampleHistoryCatmullRom(uv: vec2<f32>, texSize: vec2<f32>) -> vec4<f32> {
  let pos = uv * texSize;
  let tc = floor(pos - vec2<f32>(0.5)) + vec2<f32>(0.5);
  let f = pos - tc;
  let f2 = f * f;
  let f3 = f2 * f;

  let w0 = -0.5 * f + f2 - 0.5 * f3;
  let w1 = 1.0 - 2.5 * f2 + 1.5 * f3;
  let w2 = 0.5 * f + 2.0 * f2 - 1.5 * f3;
  let w3 = -0.5 * f2 + 0.5 * f3;

  let w12 = w1 + w2;
  let offset12 = w2 / max(w12, vec2<f32>(1e-5));

  let invSize = 1.0 / texSize;
  let uv0 = clamp((tc - vec2<f32>(1.0)) * invSize, vec2<f32>(0.0), vec2<f32>(1.0));
  let uv3 = clamp((tc + vec2<f32>(2.0)) * invSize, vec2<f32>(0.0), vec2<f32>(1.0));
  let uv12 = clamp((tc + offset12) * invSize, vec2<f32>(0.0), vec2<f32>(1.0));

  let sA = textureSampleLevel(prevHistTex, histSampler, vec2<f32>(uv12.x, uv0.y), 0.0);
  let sB = textureSampleLevel(prevHistTex, histSampler, vec2<f32>(uv0.x, uv12.y), 0.0);
  let sC = textureSampleLevel(prevHistTex, histSampler, uv12, 0.0);
  let sD = textureSampleLevel(prevHistTex, histSampler, vec2<f32>(uv3.x, uv12.y), 0.0);
  let sE = textureSampleLevel(prevHistTex, histSampler, vec2<f32>(uv12.x, uv3.y), 0.0);

  let weightC = w12.x * w12.y;
  let weightA = w12.x * w0.y;
  let weightE = w12.x * w3.y;
  let weightB = w0.x * w12.y;
  let weightD = w3.x * w12.y;
  let totalW = weightA + weightB + weightC + weightD + weightE;

  let res = (sA * weightA + sB * weightB + sC * weightC + sD * weightD + sE * weightE) / max(totalW, 1e-5);
  return max(res, vec4<f32>(0.0));
}

fn projectRelToNdc(
  rel: vec3<f32>,
  fwd: vec3<f32>,
  right: vec3<f32>,
  up: vec3<f32>,
  isOrtho: bool,
  rLen2In: f32,
  uLen2In: f32
) -> vec3<f32> {
  let rLen2 = max(rLen2In, 1e-8);
  let uLen2 = max(uLen2In, 1e-8);
  if (isOrtho) {
    return vec3<f32>(dot(rel, right) / rLen2, dot(rel, up) / uLen2, 1.0);
  }
  let f0 = fwd
    - right * (dot(fwd, right) / rLen2)
    - up * (dot(fwd, up) / uLen2);
  let f0Len2 = max(dot(f0, f0), 1e-8);
  let z = dot(rel, f0) / f0Len2;
  if (z > 1e-4) {
    let dRel = rel / z - fwd;
    return vec3<f32>(dot(dRel, right) / rLen2, dot(dRel, up) / uLen2, 1.0);
  }
  return vec3<f32>(-10.0, -10.0, 0.0);
}

@compute @workgroup_size(8, 8)
fn upscaleMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let dw = U.dims.z;
  let dh = U.dims.w;
  if (gid.x >= dw || gid.y >= dh) { return; }

  let rw = i32(U.dims.x);
  let rh = i32(U.dims.y);
  let uv = vec2<f32>(f32(gid.x) + 0.5, f32(gid.y) + 0.5) / vec2<f32>(f32(dw), f32(dh));

  // Un-jittered display pixel UV corresponds to low-res sample at (lrPos - 0.5)
  let lrPos = uv * vec2<f32>(f32(rw), f32(rh)) - U.jitter.xy;
  let lrCenter = lrPos - vec2<f32>(0.5);
  let base = vec2<i32>(floor(lrCenter));
  let pp = lrCenter - vec2<f32>(base);

  // 12-tap EASU neighborhood around base (0,0) = f, (1,0) = g, (0,1) = j, (1,1) = k
  let b4 = loadRadSafe(base.x + 0, base.y - 1, rw, rh);
  let c4 = loadRadSafe(base.x + 1, base.y - 1, rw, rh);
  let e4 = loadRadSafe(base.x - 1, base.y + 0, rw, rh);
  let f4 = loadRadSafe(base.x + 0, base.y + 0, rw, rh);
  let g4 = loadRadSafe(base.x + 1, base.y + 0, rw, rh);
  let h4 = loadRadSafe(base.x + 2, base.y + 0, rw, rh);
  let i4 = loadRadSafe(base.x - 1, base.y + 1, rw, rh);
  let j4 = loadRadSafe(base.x + 0, base.y + 1, rw, rh);
  let k4 = loadRadSafe(base.x + 1, base.y + 1, rw, rh);
  let l4 = loadRadSafe(base.x + 2, base.y + 1, rw, rh);
  let n4 = loadRadSafe(base.x + 0, base.y + 2, rw, rh);
  let o4 = loadRadSafe(base.x + 1, base.y + 2, rw, rh);

  let lb = sqrt(lumaRec709(b4.rgb));
  let lc = sqrt(lumaRec709(c4.rgb));
  let le = sqrt(lumaRec709(e4.rgb));
  let lf = sqrt(lumaRec709(f4.rgb));
  let lg = sqrt(lumaRec709(g4.rgb));
  let lh = sqrt(lumaRec709(h4.rgb));
  let li = sqrt(lumaRec709(i4.rgb));
  let lj = sqrt(lumaRec709(j4.rgb));
  let lk = sqrt(lumaRec709(k4.rgb));
  let ll = sqrt(lumaRec709(l4.rgb));
  let ln = sqrt(lumaRec709(n4.rgb));
  let lo = sqrt(lumaRec709(o4.rgb));

  var dirVec = vec2<f32>(0.0);
  var edgeLen: f32 = 0.0;
  easuSetEdge(le, lb, lc, le, lf, lg, li, lj, lk, &dirVec, &edgeLen, (1.0 - pp.x) * (1.0 - pp.y));
  easuSetEdge(lb, lc, lh, lf, lg, lh, lj, lk, ll, &dirVec, &edgeLen, pp.x * (1.0 - pp.y));
  easuSetEdge(le, lf, lg, li, lj, lk, ln, lo, ll, &dirVec, &edgeLen, (1.0 - pp.x) * pp.y);
  easuSetEdge(lf, lg, lh, lj, lk, ll, ln, lo, ll, &dirVec, &edgeLen, pp.x * pp.y);

  let dirNorm = dot(dirVec, dirVec);
  var dir = vec2<f32>(1.0, 0.0);
  if (dirNorm > 1e-5) {
    dir = dirVec * inverseSqrt(dirNorm);
  }
  let e2 = clamp(edgeLen, 0.0, 1.0);
  let edgeStrength = e2 * e2;
  let stretch = 1.0 / max(abs(dir.x), abs(dir.y));
  let lenScale = vec2<f32>(
    1.0 + (stretch - 1.0) * edgeStrength,
    1.0 - 0.5 * edgeStrength
  );
  let lobe = 0.5 - 0.29 * edgeStrength;
  let clp = 1.0 / lobe;

  var aC = vec3<f32>(0.0);
  var aW: f32 = 0.0;
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 0.0, -1.0) - pp, b4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 1.0, -1.0) - pp, c4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>(-1.0,  0.0) - pp, e4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 0.0,  0.0) - pp, f4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 1.0,  0.0) - pp, g4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 2.0,  0.0) - pp, h4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>(-1.0,  1.0) - pp, i4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 0.0,  1.0) - pp, j4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 1.0,  1.0) - pp, k4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 2.0,  1.0) - pp, l4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 0.0,  2.0) - pp, n4.rgb, &aC, &aW);
  easuTap(dir, lenScale, lobe, clp, vec2<f32>( 1.0,  2.0) - pp, o4.rgb, &aC, &aW);

  let min2x2 = min(min(f4.rgb, g4.rgb), min(j4.rgb, k4.rgb));
  let max2x2 = max(max(f4.rgb, g4.rgb), max(j4.rgb, k4.rgb));
  let spatialRgb = clamp(aC / max(aW, 1e-5), max(min2x2, vec3<f32>(0.0)), max(max2x2, vec3<f32>(0.0)));
  let spatialA = clamp(
    mix(mix(f4.a, g4.a, pp.x), mix(j4.a, k4.a, pp.x), pp.y),
    0.0,
    1.0
  );

  var finalRgb = spatialRgb;

  // Temporal Super-Resolution accumulation with world-space disocclusion & YCoCg variance clipping
  if (U.flags.y != 0u && U.flags.x != 0u) {
    let nearX = clamp(i32(floor(lrPos.x)), 0, rw - 1);
    let nearY = clamp(i32(floor(lrPos.y)), 0, rh - 1);
    let nearIdx = u32(nearY) * u32(rw) + u32(nearX);
    let nearHasSurf = gbuf[nearIdx * 4u + 1u].w > 0.5;

    var bestSurf = false;
    var bestHitT: f32 = 1e30;
    var bestHitP = vec3<f32>(0.0);
    var bestN = vec3<f32>(0.0, 1.0, 0.0);
    var bestMatId: f32 = -1.0;

    if (nearHasSurf) {
      for (var oy: i32 = 0; oy <= 1; oy += 1) {
        let sy = clamp(base.y + oy, 0, rh - 1);
        for (var ox: i32 = 0; ox <= 1; ox += 1) {
          let sx = clamp(base.x + ox, 0, rw - 1);
          let sGb = (u32(sy) * u32(rw) + u32(sx)) * 4u;
          let sg0 = gbuf[sGb];
          let sg1 = gbuf[sGb + 1u];
          let sg2 = gbuf[sGb + 2u];
          let st = sg0.w;
          if (sg1.w > 0.5 && st > 0.0 && st < bestHitT) {
            bestSurf = true;
            bestHitT = st;
            bestHitP = sg2.xyz;
            bestN = sg1.xyz;
            bestMatId = sg2.w;
          }
        }
      }
    }

    var prevUv = uv;
    var projPrevUv = uv;
    var validProj = false;

    if (bestSurf) {
      let curRLen2 = dot(U.curRight.xyz, U.curRight.xyz);
      let curULen2 = dot(U.curUp.xyz, U.curUp.xyz);
      let curNdc = projectRelToNdc(
        bestHitP - U.curOrigin.xyz,
        U.curFwd.xyz,
        U.curRight.xyz,
        U.curUp.xyz,
        U.flags.z != 0u,
        curRLen2,
        curULen2
      );
      let prevNdc = projectRelToNdc(
        bestHitP - U.prevOrigin.xyz,
        U.prevFwd.xyz,
        U.prevRight.xyz,
        U.prevUp.xyz,
        U.prevOrigin.w > 0.5,
        U.prevFwd.w,
        U.prevRight.w
      );
      if (curNdc.z > 0.5 && prevNdc.z > 0.5 && abs(prevNdc.x) <= 1.0 && abs(prevNdc.y) <= 1.0) {
        let projCurUv = vec2<f32>(curNdc.x * 0.5 + 0.5, 0.5 - curNdc.y * 0.5);
        projPrevUv = vec2<f32>(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
        let mv = projPrevUv - projCurUv;
        prevUv = uv + mv;
        validProj = all(prevUv >= vec2<f32>(0.0)) && all(prevUv <= vec2<f32>(1.0));
      }
    } else {
      let curNdcX = uv.x * 2.0 - 1.0;
      let curNdcY = 1.0 - uv.y * 2.0;
      if (U.prevOrigin.w > 0.5) {
        prevUv = uv;
        projPrevUv = uv;
        validProj = true;
      } else {
        let curRd = normalize(U.curFwd.xyz + U.curRight.xyz * curNdcX + U.curUp.xyz * curNdcY);
        let prevNdc = projectRelToNdc(
          curRd,
          U.prevFwd.xyz,
          U.prevRight.xyz,
          U.prevUp.xyz,
          false,
          U.prevFwd.w,
          U.prevRight.w
        );
        if (prevNdc.z > 0.5 && abs(prevNdc.x) <= 1.0 && abs(prevNdc.y) <= 1.0) {
          prevUv = vec2<f32>(prevNdc.x * 0.5 + 0.5, 0.5 - prevNdc.y * 0.5);
          projPrevUv = prevUv;
          validProj = true;
        }
      }
    }

    if (validProj) {
      var disoccluded = false;

      if (bestSurf) {
        // Validate against previous frame's jittered low-res G-buffer 2x2 footprint
        let prevLrCenter = projPrevUv * vec2<f32>(f32(rw), f32(rh)) - U.jitter.zw - vec2<f32>(0.5);
        let pbx = i32(floor(prevLrCenter.x));
        let pby = i32(floor(prevLrCenter.y));
        var matchFound = false;
        let zCur = max(bestHitT, 0.1);
        for (var pyo: i32 = 0; pyo <= 1; pyo += 1) {
          let py = clamp(pby + pyo, 0, rh - 1);
          for (var pxo: i32 = 0; pxo <= 1; pxo += 1) {
            let px = clamp(pbx + pxo, 0, rw - 1);
            let pGb = (u32(py) * u32(rw) + u32(px)) * 4u;
            let pg1 = prevGbuf[pGb + 1u];
            let pg2 = prevGbuf[pGb + 2u];
            if (pg1.w > 0.5 && dot(bestN, pg1.xyz) > 0.78 && abs(bestMatId - pg2.w) < 0.5) {
              let pDiff = bestHitP - pg2.xyz;
              let planeDist = abs(dot(pDiff, bestN));
              let worldDist = length(pDiff);
              if (planeDist < zCur * 0.05 + 0.025 && worldDist < zCur * 0.18 + 0.08) {
                matchFound = true;
              }
            }
          }
        }
        disoccluded = !matchFound;
      }

      if (!disoccluded) {
        let motionPx = length((prevUv - uv) * vec2<f32>(f32(dw), f32(dh)));
        var histSample: vec4<f32>;
        if (motionPx < 0.05) {
          histSample = textureLoad(prevHistTex, vec2<i32>(i32(gid.x), i32(gid.y)), 0);
        } else {
          histSample = sampleHistoryCatmullRom(prevUv, vec2<f32>(f32(dw), f32(dh)));
        }
        let histReinhardY = rgbToYCoCg(toReinhard(histSample.rgb));

        // 3x3 low-res Reinhard-YCoCg statistics + hard min/max box
        var sumY = vec3<f32>(0.0);
        var sumY2 = vec3<f32>(0.0);
        var minY = vec3<f32>(1e9);
        var maxY = vec3<f32>(-1e9);
        for (var ny: i32 = -1; ny <= 1; ny += 1) {
          for (var nx: i32 = -1; nx <= 1; nx += 1) {
            let sVal = loadRadSafe(nearX + nx, nearY + ny, rw, rh).rgb;
            let sy = rgbToYCoCg(toReinhard(sVal));
            sumY += sy;
            sumY2 += sy * sy;
            minY = min(minY, sy);
            maxY = max(maxY, sy);
          }
        }
        let inv9 = 1.0 / 9.0;
        let muY = sumY * inv9;
        let sigY = sqrt(max(sumY2 * inv9 - muY * muY, vec3<f32>(0.0)));
        let gamma = mix(1.45, 0.90, clamp(motionPx * 0.25, 0.0, 1.0));
        let loB = max(minY, muY - gamma * sigY);
        let hiB = min(maxY, muY + gamma * sigY);
        let clampedY = clamp(histReinhardY, loB, hiB);
        let clampedHist = fromReinhard(yCoCgToRgb(clampedY));

        let dSub = lrPos - (vec2<f32>(f32(nearX), f32(nearY)) + vec2<f32>(0.5));
        let dSub2 = dot(dSub, dSub);
        let nearCol = loadRadSafe(nearX, nearY, rw, rh).rgb;
        let curSample = mix(spatialRgb, nearCol, clamp(1.0 - dSub2 * 6.0, 0.0, 1.0));
        let subConf = exp(-4.5 * dSub2);
        let alpha = select(mix(0.04, 0.34, subConf), 0.24, motionPx > 0.35);
        let targetRgb = select(curSample, spatialRgb, motionPx > 0.35);
        finalRgb = mix(clampedHist, targetRgb, alpha);
      }
    }
  }

  let cleanRgb = select(
    vec3<f32>(0.0),
    clamp(finalRgb, vec3<f32>(0.0), vec3<f32>(65000.0)),
    finalRgb == finalRgb
  );
  textureStore(outUpscaleTex, vec2<i32>(i32(gid.x), i32(gid.y)), vec4<f32>(cleanRgb, spatialA));
}
`;

// ─── Render Pass: RCAS Edge-Aware Sharpening + Exact Blender 4.x OCIO AgX / ACES / Neutral / Linear ───
export const UPSCALE_BLIT_WGSL = /* wgsl */ `
struct UpscaleBlitParams {
  width: u32,
  height: u32,
  tonemapMode: u32,
  flags: u32,
  exposure: f32,
  rcasSharpness: f32,
  pad2: f32,
  pad3: f32,
};

@group(0) @binding(0) var<uniform> B: UpscaleBlitParams;
@group(0) @binding(1) var upscaleTex: texture_2d<f32>;

struct VsOut {
  @builtin(position) pos: vec4<f32>,
};

@vertex
fn vsMain(@builtin(vertex_index) vid: u32) -> VsOut {
  var p = array<vec2<f32>, 3>(
    vec2<f32>(-1.0, -1.0),
    vec2<f32>(3.0, -1.0),
    vec2<f32>(-1.0, 3.0)
  );
  var out: VsOut;
  out.pos = vec4<f32>(p[vid], 0.0, 1.0);
  return out;
}

fn toRcasChannel(v: vec3<f32>) -> vec3<f32> {
  let c = max(v, vec3<f32>(0.0));
  return c / (vec3<f32>(1.0) + c);
}

fn fromRcasChannel(p: vec3<f32>) -> vec3<f32> {
  let c = clamp(p, vec3<f32>(0.0), vec3<f32>(0.99999));
  return min(c / max(vec3<f32>(1.0) - c, vec3<f32>(1e-5)), vec3<f32>(65000.0));
}

fn unpremul(s: vec4<f32>) -> vec3<f32> {
  let a = clamp(s.a, 0.0, 1.0);
  return select(vec3<f32>(0.0), max(s.rgb / a, vec3<f32>(0.0)), a > 1e-4);
}

fn agxContrast(x: vec3<f32>) -> vec3<f32> {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}

fn agxApplyLook(v: vec3<f32>, look: u32) -> vec3<f32> {
  if (look == 0u) { return v; }
  var slope: f32 = 1.0;
  var power: f32 = 1.0;
  var sat: f32 = 1.0;
  if (look == 1u) { slope = 1.0; power = 1.35; sat = 1.40; }
  else if (look == 2u) { slope = 1.04; power = 1.40; sat = 1.15; }
  else if (look == 3u) { slope = 1.0; power = 1.18; sat = 1.10; }
  else if (look == 4u) { slope = 1.0; power = 0.85; sat = 0.92; }
  let s = max(v * slope, vec3<f32>(0.0));
  let p = pow(s, vec3<f32>(power));
  let luma = dot(p, vec3<f32>(0.2126, 0.7152, 0.0722));
  return max(vec3<f32>(luma) + (p - vec3<f32>(luma)) * sat, vec3<f32>(0.0));
}

fn tonemapAgx(c: vec3<f32>, expVal: f32, look: u32) -> vec3<f32> {
  let to2020 = transpose(mat3x3<f32>(
    vec3<f32>(0.6274039, 0.3292830, 0.0433131),
    vec3<f32>(0.0690973, 0.9195404, 0.0113623),
    vec3<f32>(0.0163914, 0.0880133, 0.8955953)
  ));
  let to709 = transpose(mat3x3<f32>(
    vec3<f32>( 1.6604910, -0.5876411, -0.0728499),
    vec3<f32>(-0.1245505,  1.1328999, -0.0083494),
    vec3<f32>(-0.0181508, -0.1005789,  1.1187297)
  ));
  let inset = transpose(mat3x3<f32>(
    vec3<f32>(0.856627153315983, 0.0951212405381588, 0.0482516061458583),
    vec3<f32>(0.137318972929847, 0.761241990602591,  0.101439036467562),
    vec3<f32>(0.11189821299995,  0.0767994186031903, 0.811302368396859)
  ));
  let outset = transpose(mat3x3<f32>(
    vec3<f32>( 1.1271005818144368, -0.11060664309660323, -0.016493938717834573),
    vec3<f32>(-0.1413297634984383,  1.157823702216272,   -0.016493938717834257),
    vec3<f32>(-0.14132976349843826,-0.11060664309660294,  1.2519364065950405)
  ));
  var v = inset * (to2020 * max(c * expVal, vec3<f32>(0.0)));
  v = log2(max(v, vec3<f32>(1e-10)));
  v = clamp((v - vec3<f32>(-12.47393)) / (4.026069 - (-12.47393)), vec3<f32>(0.0), vec3<f32>(1.0));
  v = outset * agxContrast(v);
  v = agxApplyLook(v, look);
  v = pow(max(v, vec3<f32>(0.0)), vec3<f32>(2.2));
  return to709 * v;
}

fn tonemapAces(c: vec3<f32>, expVal: f32) -> vec3<f32> {
  let m1 = mat3x3<f32>(
    vec3<f32>(0.59719, 0.07600, 0.02840),
    vec3<f32>(0.35458, 0.90834, 0.13383),
    vec3<f32>(0.04823, 0.01566, 0.83777)
  );
  let m2 = mat3x3<f32>(
    vec3<f32>(1.60475, -0.10208, -0.00327),
    vec3<f32>(-0.53108, 1.10813, -0.07276),
    vec3<f32>(-0.07367, -0.00605, 1.07602)
  );
  let v = m1 * max(c * (expVal / 0.6), vec3<f32>(0.0));
  let a = v * (v + 0.0245786) - 0.000090537;
  let b = v * (0.983729 * v + 0.4329510) + 0.238081;
  return m2 * (a / b);
}

fn tonemapNeutral(c: vec3<f32>, expVal: f32) -> vec3<f32> {
  let startComp = 0.76;
  let desat = 0.15;
  var color = max(c * expVal, vec3<f32>(0.0));
  let x = min(color.x, min(color.y, color.z));
  let offset = select(0.04, x - 6.25 * x * x, x < 0.08);
  color = color - vec3<f32>(offset);
  let peak = max(color.x, max(color.y, color.z));
  if (peak < startComp) { return color; }
  let d = 1.0 - startComp;
  let newPeak = 1.0 - d * d / (peak + d - startComp);
  color = color * (newPeak / peak);
  let g = 1.0 - 1.0 / (desat * (peak - newPeak) + 1.0);
  return mix(color, vec3<f32>(newPeak), g);
}

fn oetf(x: vec3<f32>) -> vec3<f32> {
  let c = clamp(x, vec3<f32>(0.0), vec3<f32>(1.0));
  let lo = 12.92 * c;
  let hi = 1.055 * pow(c, vec3<f32>(1.0 / 2.4)) - 0.055;
  return select(hi, lo, c <= vec3<f32>(0.0031308));
}

@fragment
fn fsMain(@builtin(position) fragPos: vec4<f32>) -> @location(0) vec4<f32> {
  let w = i32(B.width);
  let h = i32(B.height);
  let ix = clamp(i32(fragPos.x), 0, w - 1);
  let iy = clamp(i32(fragPos.y), 0, h - 1);

  let sE = textureLoad(upscaleTex, vec2<i32>(ix, iy), 0);
  let a = clamp(sE.a, 0.0, 1.0);
  var c = unpremul(sE);

  if (B.rcasSharpness > 1e-4 && a > 1e-4) {
    let e = toRcasChannel(c);
    let b = toRcasChannel(unpremul(textureLoad(upscaleTex, vec2<i32>(ix, max(iy - 1, 0)), 0)));
    let hN = toRcasChannel(unpremul(textureLoad(upscaleTex, vec2<i32>(ix, min(iy + 1, h - 1)), 0)));
    let d = toRcasChannel(unpremul(textureLoad(upscaleTex, vec2<i32>(max(ix - 1, 0), iy), 0)));
    let f = toRcasChannel(unpremul(textureLoad(upscaleTex, vec2<i32>(min(ix + 1, w - 1), iy), 0)));

    let mn4 = min(min(b, d), min(f, hN));
    let mx4 = max(max(b, d), max(f, hN));
    let mn5 = min(mn4, e);
    let mx5 = max(mx4, e);

    // Anti-ringing RCAS limits: keep sharpened output strictly inside [0, 1) without halos
    let peakA = mn5 / max(4.0 * mx4, vec3<f32>(1e-5));
    let peakB = (vec3<f32>(1.0) - mx5) / max(4.0 - 4.0 * mn4, vec3<f32>(1e-5));
    let limit = min(min(min(peakA.r, peakA.g), peakA.b), min(min(peakB.r, peakB.g), peakB.b));
    let lobe = -clamp(limit, 0.0, 0.1875 * B.rcasSharpness);

    if (abs(lobe) > 1e-6) {
      let sharpP = clamp((e + lobe * (b + d + f + hN)) / (1.0 + 4.0 * lobe), vec3<f32>(0.0), vec3<f32>(0.99999));
      c = fromRcasChannel(sharpP);
    }
  }

  let baseMode = B.tonemapMode & 0xFFu;
  let agxLook = (B.tonemapMode >> 8u) & 0xFFu;
  var t = c * B.exposure;
  if (baseMode == 1u) { t = tonemapAces(c, B.exposure); }
  else if (baseMode == 2u) { t = tonemapAgx(c, B.exposure, agxLook); }
  else if (baseMode == 3u) { t = tonemapNeutral(c, B.exposure); }
  return vec4<f32>(oetf(t) * a, a);
}
`;

/**
 * Compiles the compute upscaler and RCAS + OCIO render blit pipelines.
 */
export async function createUpscalerPipelines(device, compileAndCheck, canvasFormat) {
  const [upscaleMod, blitMod] = await Promise.all([
    compileAndCheck('upscale_taau', UPSCALE_WGSL),
    compileAndCheck('upscale_rcas_blit', UPSCALE_BLIT_WGSL),
  ]);
  const [upscalePipeline, upscaleBlitPipeline] = await Promise.all([
    device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: upscaleMod, entryPoint: 'upscaleMain' },
    }),
    device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module: blitMod, entryPoint: 'vsMain' },
      fragment: {
        module: blitMod,
        entryPoint: 'fsMain',
        targets: [{ format: canvasFormat }],
      },
      primitive: { topology: 'triangle-list' },
    }),
  ]);
  return { upscalePipeline, upscaleBlitPipeline };
}
