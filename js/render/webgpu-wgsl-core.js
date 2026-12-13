/**
 * Web Blender Studio - Shared WGSL Core Library for WebGPU Cycles X
 * Single source of truth shared cleanly between the Wavefront Path Tracer (`webgpu-wavefront.js`)
 * and the fallback Megakernel (`webgpu-pathtracer.js`) to guarantee zero shader divergence or duplication.
 *
 * File: js/render/webgpu-wgsl-core.js
 */

/**
 * Chiang et al. (2016) single-scatter albedo inversion for Random-Walk SSS,
 * adjusted with Van de Hulst similarity relation for Henyey-Greenstein anisotropy g.
 */
export function chiangSssSingleScatterAlbedo(surfaceAlbedo, anisotropy = 0) {
  const g = Math.max(-0.85, Math.min(0.85, Number(anisotropy) || 0));
  const solve = (aIn) => {
    const a = Math.max(0, Math.min(0.9999, Number(aIn) || 0));
    const disc = Math.max(0, 9.59217 + 41.6808 * a + 17.7126 * a * a);
    const s = Math.max(0, 4.09712 + 4.20863 * a - Math.sqrt(disc));
    const alphaIso = Math.max(0, Math.min(0.9999, 1 - s * s));
    if (Math.abs(g) <= 1e-5) return Math.min(0.9995, alphaIso);
    const denom = Math.max(1e-4, 1 - g * (1 - alphaIso));
    return Math.max(0, Math.min(0.9995, alphaIso / denom));
  };
  if (Array.isArray(surfaceAlbedo) || ArrayBuffer.isView(surfaceAlbedo)) {
    return [solve(surfaceAlbedo[0]), solve(surfaceAlbedo[1]), solve(surfaceAlbedo[2])];
  }
  return solve(surfaceAlbedo);
}

/**
 * Estevez, Lecocq & Stein (2019) smooth C^1 shadow terminator attenuation factor.
 * Eliminates dark sawtooth artifacts where smooth shading normal diverges from geometric normal.
 */
export function evalShadowTerminatorFactor(ng, ns, wi) {
  const cosNgNs = Math.min(1, Math.max(0, ng[0] * ns[0] + ng[1] * ns[1] + ng[2] * ns[2]));
  if (cosNgNs >= 0.9999) return 1.0;
  const cosNgWi = ng[0] * wi[0] + ng[1] * wi[1] + ng[2] * wi[2];
  const cosNsWi = ns[0] * wi[0] + ns[1] * wi[1] + ns[2] * wi[2];
  if (cosNgWi <= 0 || cosNsWi <= 0) return 0.0;
  const d = cosNgWi / Math.max(cosNsWi * cosNgNs, 1e-6);
  if (d >= 1.0) return 1.0;
  const t = Math.max(0, Math.min(1, d));
  return -t * t + 2.0 * t;
}

/**
 * Cycles-style convex shadow terminator geometry offset (Phong tangent projection).
 * Returns [0, 0, 0] for flat or concave geometry, and shifts convex chord midpoints toward limit sphere.
 */
export function evalShadowTerminatorOffset(pt, ng, p0, p1, p2, n0, n1, n2, w0, u, v, bias = 0.5) {
  const d0 = (pt[0] - p0[0]) * n0[0] + (pt[1] - p0[1]) * n0[1] + (pt[2] - p0[2]) * n0[2];
  const d1 = (pt[0] - p1[0]) * n1[0] + (pt[1] - p1[1]) * n1[1] + (pt[2] - p1[2]) * n1[2];
  const d2 = (pt[0] - p2[0]) * n2[0] + (pt[1] - p2[1]) * n2[1] + (pt[2] - p2[2]) * n2[2];
  const c0 = d0 < 0 ? w0 * (-d0) * bias : 0;
  const c1 = d1 < 0 ? u * (-d1) * bias : 0;
  const c2 = d2 < 0 ? v * (-d2) * bias : 0;
  const ox = c0 * n0[0] + c1 * n1[0] + c2 * n2[0];
  const oy = c0 * n0[1] + c1 * n1[1] + c2 * n2[1];
  const oz = c0 * n0[2] + c1 * n1[2] + c2 * n2[2];
  const proj = ox * ng[0] + oy * ng[1] + oz * ng[2];
  if (proj <= 0) return [0, 0, 0];
  return [ox, oy, oz];
}

/**
 * Henyey-Greenstein volumetric phase function (clamped |g| <= 0.85 for stability).
 */
export function evalHenyeyGreensteinPhase(cosTheta, g = 0) {
  const gClamped = Math.max(-0.85, Math.min(0.85, Number(g) || 0));
  const c = Math.max(-1, Math.min(1, Number(cosTheta) || 0));
  const denom = Math.max(1e-5, 1 + gClamped * gClamped - 2 * gClamped * c);
  return (1 - gClamped * gClamped) / (4 * Math.PI * Math.pow(denom, 1.5));
}

function _volHash3(ix, iy, iz) {
  let h = (Math.imul(ix | 0, 374761393) + Math.imul(iy | 0, 668265263) + Math.imul(iz | 0, 2147483647)) >>> 0;
  h = Math.imul((h ^ (h >>> 13)) >>> 0, 1274126177) >>> 0;
  h = (h ^ (h >>> 16)) >>> 0;
  return (h & 0x00ffffff) / 16777216.0;
}

function _volNoise3(x, y, z) {
  const ix = Math.floor(x), iy = Math.floor(y), iz = Math.floor(z);
  const fx = x - ix, fy = y - iy, fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);
  const uz = fz * fz * (3 - 2 * fz);
  const lerp = (a, b, t) => a + (b - a) * t;
  const n000 = _volHash3(ix, iy, iz), n100 = _volHash3(ix + 1, iy, iz);
  const n010 = _volHash3(ix, iy + 1, iz), n110 = _volHash3(ix + 1, iy + 1, iz);
  const n001 = _volHash3(ix, iy, iz + 1), n101 = _volHash3(ix + 1, iy, iz + 1);
  const n011 = _volHash3(ix, iy + 1, iz + 1), n111 = _volHash3(ix + 1, iy + 1, iz + 1);
  return lerp(
    lerp(lerp(n000, n100, ux), lerp(n010, n110, ux), uy),
    lerp(lerp(n001, n101, ux), lerp(n011, n111, ux), uy),
    uz
  );
}

/**
 * Evaluates spatial volumetric extinction majorant fraction strictly in [0, vol.density].
 * Mirrors WGSL `volEvalDensity` for Woodcock Delta Tracking parity.
 */
export function evalVolumeDensityAtPoint(p, vol) {
  const majorant = Math.max(0, Number(vol?.density) || 0);
  if (majorant <= 0) return 0;
  if (vol?.hasBounds && vol.boundsMin && vol.boundsMax) {
    if (
      p[0] < vol.boundsMin[0] || p[0] > vol.boundsMax[0] ||
      p[1] < vol.boundsMin[1] || p[1] > vol.boundsMax[1] ||
      p[2] < vol.boundsMin[2] || p[2] > vol.boundsMax[2]
    ) {
      return 0;
    }
  }
  const falloff = Math.max(0, Number(vol?.heightFalloff) || 0);
  const baseH = Number(vol?.baseHeight) || 0;
  const hMod = falloff > 0 ? Math.exp(-falloff * Math.max(0, (p[1] || 0) - baseH)) : 1;
  const noiseAmt = Math.max(0, Math.min(1, Number(vol?.noiseAmount) || 0));
  let noiseMod = 1;
  if (noiseAmt > 1e-4) {
    const sc = Math.max(0.01, Number(vol?.noiseScale) || 0.35);
    const sx = (p[0] || 0) * sc, sy = (p[1] || 0) * sc, sz = (p[2] || 0) * sc;
    const fbm =
      0.55 * _volNoise3(sx, sy, sz) +
      0.30 * _volNoise3(sx * 2.07 + 13.7, sy * 2.07 - 5.3, sz * 2.07 + 7.1) +
      0.15 * _volNoise3(sx * 4.19 - 21.1, sy * 4.19 + 11.4, sz * 4.19 - 9.8);
    const t = Math.max(0, Math.min(1, (fbm - 0.18) / (0.82 - 0.18)));
    const shaped = t * t * (3 - 2 * t);
    noiseMod = 1 + (shaped - 1) * noiseAmt;
  }
  return Math.max(0, Math.min(majorant, majorant * hMod * noiseMod));
}

/**
 * Packs resolved scene volume params into a 112-byte GPU uniform buffer (7 x vec4<f32>).
 */
export function packVolumeUniforms(vol) {
  const buf = new ArrayBuffer(112);
  if (!vol || !(vol.density > 0)) return buf;
  const f = new Float32Array(buf);
  const alb = vol.albedo || vol.color || [0.9, 0.9, 0.9];
  const em = vol.emission || [0, 0, 0];
  const bMin = vol.boundsMin || [0, 0, 0];
  const bMax = vol.boundsMax || [0, 0, 0];
  f.set([vol.density, Math.max(-0.85, Math.min(0.85, vol.anisotropy || 0)), Math.max(0.1, vol.maxDist || 60), Math.max(0, vol.heightFalloff || 0)], 0);
  f.set([alb[0] ?? 0.9, alb[1] ?? 0.9, alb[2] ?? 0.9, Number(vol.baseHeight) || 0], 4);
  f.set([em[0] ?? 0, em[1] ?? 0, em[2] ?? 0, Math.max(0, Math.min(1, vol.noiseAmount || 0))], 8);
  f.set([bMin[0] || 0, bMin[1] || 0, bMin[2] || 0, Math.max(0.01, vol.noiseScale || 0.35)], 12);
  f.set([bMax[0] || 0, bMax[1] || 0, bMax[2] || 0, vol.hasBounds ? 1 : 0], 16);
  return buf;
}

export const WGSL_CORE_STRUCTS = /* wgsl */ `
struct Uniforms {
  camOrigin: vec4<f32>,      // xyz, aperture
  camFwd: vec4<f32>,         // xyz, focus
  camRight: vec4<f32>,       // xyz, isOrtho
  camUp: vec4<f32>,          // xyz, shutter
  prevOrigin: vec4<f32>,     // xyz, hasPrevCam
  prevFwd: vec4<f32>,        // xyz, exposure
  prevRight: vec4<f32>,      // xyz, adaptiveThreshold
  prevUp: vec4<f32>,         // xyz, bgMode (0=env, 1=solid, 2=transparent)
  bgColor: vec4<f32>,        // rgb, envIntensity
  miscF: vec4<f32>,          // envRot, clampVal, hasEnvCdf, frameIdx
  dims: vec4<u32>,           // width, height, totalSpp, maxBounces
  counts: vec4<u32>,         // seed, numLights, envW, envH
  chunk: vec4<u32>,          // sampleStart, sampleEnd, flags (1=first, 2=last, 4=hasLightBvh, 8=wfAccumPre, 16=wfAccumPost), restirFlags
  extra: vec4<u32>,          // emissiveCount, cwbvhNodeCount, hasPrevTris, triCount
  miscF2: vec4<f32>,         // sceneEps, hasTlas, instPerRow, pxFilterScale
  megaAccelOff: vec4<u32>,   // (nodesVec4Off, geomVec4Off, prevVec4Off, instVec4Off)
  megaAttrOff: vec4<u32>,    // (attrVec4Off, matVec4Off, vmVec4Off, instCount)
  megaLightOff: vec4<u32>,   // (lightsVec4Off, lbvhVec4Off, envCdfVec4Off, envRowCdfVec4Off)
};

struct CwbvhNode {
  w0: vec4<u32>, // pxBits, pyBits, pzBits, ex | (ey<<8) | (ez<<16) | (imask<<24)
  w1: vec4<u32>, // childBase, primBase, meta0 (slots 0..3), meta1 (slots 4..7)
  w2: vec4<u32>, // qlox03, qlox47, qloy03, qloy47
  w3: vec4<u32>, // qloz03, qloz47, qhix03, qhix47
  w4: vec4<u32>, // qhiy03, qhiy47, qhiz03, qhiz47
};

struct TriGeom {
  p0: vec3<f32>,
  mat: u32,
  e1: vec3<f32>,
  uv0x: f32,
  e2: vec3<f32>,
  uv0y: f32,
};

struct TriAttr {
  n0: vec3<f32>,
  uv1x: f32,
  n1: vec3<f32>,
  uv1y: f32,
  n2: vec3<f32>,
  uv2x: f32,
  tan: vec3<f32>,
  bSign: f32,
  uv2y: f32,
  area: f32,
  emAreaPdf: f32,
  vc0: f32,
  uv1_01: vec4<f32>,
  uv1_2_vc12: vec4<f32>,
};

struct TexAtlasUniforms {
  rects: array<vec4<f32>, 256>,  // (tierIdx, layerIdx, maxMip * (srgb ? +1 : -1), tierDim)
  uvCol0: array<vec4<f32>, 256>, // (e0, e1, e3, e4)
  uvOff: array<vec4<f32>, 256>,  // (e6, e7, channel, wrapMode = wrapS | (wrapT << 2) | (nearest << 4))
};

const PI: f32 = 3.14159265359;
const INV_PI: f32 = 0.31830988618;
const TWO_PI: f32 = 6.28318530718;
`;

export const WGSL_QMC_LIB = /* wgsl */ `
// ─── Algorithm 1: Owen-Scrambled Sobol QMC + R2 Blue-Noise Cranley-Patterson Shift ───
fn pcgHash(v_in: u32) -> u32 {
  var state = v_in * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

// Laine-Karras hash for Owen scrambling (Burley 2020, Practical Hash-Based Owen Scrambling)
fn lkHash(x_in: u32, seed: u32) -> u32 {
  var x = x_in + seed;
  x ^= x * 0x6c50b47cu;
  x ^= x * 0xb82f1e52u;
  x ^= x * 0xc7afe638u;
  x ^= x * 0x8d22f6e6u;
  return x;
}

fn owenScramble(v: u32, seed: u32) -> u32 {
  return reverseBits(lkHash(reverseBits(v), seed));
}

fn sobol2nd(idx_in: u32) -> u32 {
  var idx = idx_in;
  var r: u32 = 0u;
  var v: u32 = 0x80000000u;
  while (idx != 0u) {
    if ((idx & 1u) != 0u) { r ^= v; }
    idx >>= 1u;
    v ^= v >> 1u;
  }
  return r;
}

struct QmcSampler {
  sampleIdx: u32,
  dim: u32,
  pixelHash: u32,
  r2Shift: vec2<f32>,
};

fn makeQmc(px: u32, py: u32, sampleIdx: u32, seed: u32) -> QmcSampler {
  // R2 low-discrepancy screen-space blue-noise sequence (Roberts 2018)
  let r2x = fract(f32(px) * 0.7548776662466927 + f32(py) * 0.5698402909980532 + f32(seed & 1023u) * 0.381966011);
  let r2y = fract(f32(px) * 0.5698402909980532 + f32(py) * 0.4301597090019468 + f32(seed & 1023u) * 0.618033989);
  let ph = pcgHash((px * 1973u) ^ (py * 9277u) ^ (seed * 26699u));
  return QmcSampler(sampleIdx, 0u, ph, vec2<f32>(r2x, r2y));
}

fn qmc2D(q: ptr<function, QmcSampler>) -> vec2<f32> {
  let d = (*q).dim;
  (*q).dim = d + 2u;
  let idx = (*q).sampleIdx;
  let s0 = pcgHash((*q).pixelHash ^ (d * 0x9e3779b9u));
  let s1 = pcgHash((*q).pixelHash ^ ((d + 1u) * 0x85ebca6bu));
  // Permute sample index per bounce pair to decorrelate dimensions cleanly (Cycles style)
  let permIdx = owenScramble(idx, s0 ^ 0x27d4eb2du);
  let u0 = f32(owenScramble(reverseBits(permIdx), s0) >> 8u) * (1.0 / 16777216.0);
  let u1 = f32(owenScramble(sobol2nd(permIdx), s1) >> 8u) * (1.0 / 16777216.0);
  if (d == 0u) {
    return fract(vec2<f32>(u0, u1) + (*q).r2Shift);
  }
  return vec2<f32>(u0, u1);
}

fn qmc1D(q: ptr<function, QmcSampler>) -> f32 {
  let d = (*q).dim;
  (*q).dim = d + 1u;
  let s = pcgHash((*q).pixelHash ^ (d * 0x9e3779b9u));
  let u = f32(owenScramble(reverseBits((*q).sampleIdx), s) >> 8u) * (1.0 / 16777216.0);
  return u;
}
`;

export const WGSL_TEX_SAMPLING_LIB = /* wgsl */ `
// ─── Texture Array Sampling (Hardware GPU Cache + Ray-Cone Mip + sRGB decode) ───
fn srgbToLinear(c: vec3<f32>) -> vec3<f32> {
  let lo = c / 12.92;
  let hi = pow(max((c + 0.055) / 1.055, vec3<f32>(0.0)), vec3<f32>(2.4));
  return select(hi, lo, c <= vec3<f32>(0.04045));
}

fn wrapTexCoord(t: f32, mode: u32) -> f32 {
  if (mode == 1u) {
    return clamp(t, 0.0, 1.0);
  }
  if (mode == 2u) {
    let m = fract(t * 0.5) * 2.0;
    return select(2.0 - m, m, m <= 1.0);
  }
  return fract(t);
}

fn unpackVcol(wordF: f32) -> vec3<f32> {
  let w = bitcast<u32>(wordF);
  return vec3<f32>(
    f32(w & 0xFFu) * (1.0 / 255.0),
    f32((w >> 8u) & 0xFFu) * (1.0 / 255.0),
    f32((w >> 16u) & 0xFFu) * (1.0 / 255.0)
  );
}

fn sampleTierTex(tier: i32, layer: i32, wrapped: vec2<f32>, lod: f32, isNearest: bool, ws: u32, wt: u32) -> vec4<f32> {
  if (isNearest) {
    var dimU = vec2<u32>(1u);
    if (tier == 0) { dimU = textureDimensions(texArr0); }
    else if (tier == 1) { dimU = textureDimensions(texArr1); }
    else { dimU = textureDimensions(texArr2); }
    let maxCoord = vec2<i32>(dimU) - vec2<i32>(1, 1);
    let coord = clamp(vec2<i32>(floor(wrapped * vec2<f32>(dimU))), vec2<i32>(0, 0), maxCoord);
    if (tier == 0) { return textureLoad(texArr0, coord, layer, 0); }
    if (tier == 1) { return textureLoad(texArr1, coord, layer, 0); }
    return textureLoad(texArr2, coord, layer, 0);
  }
  let repU = (ws == 0u);
  let repV = (wt == 0u);
  if (repU && repV) {
    if (tier == 0) { return textureSampleLevel(texArr0, atlasSampler, wrapped, layer, lod); }
    if (tier == 1) { return textureSampleLevel(texArr1, atlasSampler, wrapped, layer, lod); }
    return textureSampleLevel(texArr2, atlasSampler, wrapped, layer, lod);
  }
  if (repU) {
    if (tier == 0) { return textureSampleLevel(texArr0, repeatClampSampler, wrapped, layer, lod); }
    if (tier == 1) { return textureSampleLevel(texArr1, repeatClampSampler, wrapped, layer, lod); }
    return textureSampleLevel(texArr2, repeatClampSampler, wrapped, layer, lod);
  }
  if (repV) {
    if (tier == 0) { return textureSampleLevel(texArr0, clampRepeatSampler, wrapped, layer, lod); }
    if (tier == 1) { return textureSampleLevel(texArr1, clampRepeatSampler, wrapped, layer, lod); }
    return textureSampleLevel(texArr2, clampRepeatSampler, wrapped, layer, lod);
  }
  if (tier == 0) { return textureSampleLevel(texArr0, clampSampler, wrapped, layer, lod); }
  if (tier == 1) { return textureSampleLevel(texArr1, clampSampler, wrapped, layer, lod); }
  return textureSampleLevel(texArr2, clampSampler, wrapped, layer, lod);
}

fn sampleAtlas(texIdF: f32, uv0: vec2<f32>, uv1: vec2<f32>, uvFootprint: vec2<f32>) -> vec4<f32> {
  let tid = i32(round(texIdF));
  if (tid < 0 || tid >= 256) { return vec4<f32>(-1.0); }
  let rect = texAtlas.rects[tid];
  let tier = i32(round(rect.x));
  let absZ = abs(rect.z);
  let tierDim = rect.w;
  if (tier < 0 || tier > 2 || absZ < 0.5 || tierDim < 1.0) { return vec4<f32>(-1.0); }
  let layer = i32(round(rect.y));
  let maxMip = max(0.0, absZ - 1.0);
  let uc = texAtlas.uvCol0[tid];
  let uo = texAtlas.uvOff[tid];
  let ch = u32(round(uo.z));
  let uv = select(uv0, uv1, ch == 1u);
  let baseFp = select(uvFootprint.x, uvFootprint.y, ch == 1u);
  let tuv = vec2<f32>(uc.x * uv.x + uc.z * uv.y + uo.x, uc.y * uv.x + uc.w * uv.y + uo.y);
  let wrapBits = u32(round(uo.w));
  let ws = wrapBits & 3u;
  let wt = (wrapBits >> 2u) & 3u;
  let wrapped = vec2<f32>(wrapTexCoord(tuv.x, ws), wrapTexCoord(tuv.y, wt));
  let isNearest = (wrapBits & 16u) != 0u;
  let uvDet = abs(uc.x * uc.w - uc.y * uc.z);
  let uvScale = sqrt(max(uvDet, 1e-6));
  let texelFp = baseFp * uvScale * tierDim;
  let lod = select(0.0, clamp(log2(max(texelFp, 1e-6)) - 0.5, 0.0, maxMip), baseFp > 1e-9);
  let raw = sampleTierTex(tier, layer, wrapped, lod, isNearest, ws, wt);
  if (rect.z > 0.0) {
    return vec4<f32>(srgbToLinear(raw.rgb), raw.a);
  }
  return raw;
}
`;

export const WGSL_ENV_EVAL_LIB = /* wgsl */ `
fn envToLocal(dir: vec3<f32>) -> vec3<f32> {
  let rot = -U.miscF.x;
  let c = cos(rot);
  let s = sin(rot);
  return vec3<f32>(c * dir.x + s * dir.z, dir.y, -s * dir.x + c * dir.z);
}

fn sampleEnvBilinear(u: f32, v: f32) -> vec3<f32> {
  let ew = i32(U.counts.z);
  let eh = i32(U.counts.w);
  let fx = fract(u) * f32(ew) - 0.5;
  let fy = clamp(v, 0.0, 1.0) * f32(eh) - 0.5;
  let x0 = ((i32(floor(fx)) % ew) + ew) % ew;
  let x1 = (x0 + 1) % ew;
  let y0 = clamp(i32(floor(fy)), 0, eh - 1);
  let y1 = min(y0 + 1, eh - 1);
  let tx = fx - floor(fx);
  let ty = clamp(fy - floor(fy), 0.0, 1.0);
  let c00 = textureLoad(envTex, vec2<i32>(x0, y0), 0).rgb;
  let c10 = textureLoad(envTex, vec2<i32>(x1, y0), 0).rgb;
  let c01 = textureLoad(envTex, vec2<i32>(x0, y1), 0).rgb;
  let c11 = textureLoad(envTex, vec2<i32>(x1, y1), 0).rgb;
  return mix(mix(c00, c10, tx), mix(c01, c11, tx), ty);
}

fn evalEnv(dir: vec3<f32>) -> vec3<f32> {
  if (U.bgColor.w <= 0.0) { return vec3<f32>(0.0); }
  let ew = U.counts.z;
  let eh = U.counts.w;
  if (ew > 0u && eh > 0u) {
    let d = envToLocal(dir);
    let u = fract(atan2(d.z, d.x) * (0.5 * INV_PI) + 0.5);
    let v = clamp(acos(clamp(d.y, -1.0, 1.0)) * INV_PI, 0.0, 1.0);
    return sampleEnvBilinear(u, v) * U.bgColor.w;
  }
  let t = clamp(dir.y * 0.5 + 0.5, 0.0, 1.0);
  let sky = mix(vec3<f32>(0.18, 0.19, 0.22), vec3<f32>(0.55, 0.65, 0.80), t);
  return sky * U.bgColor.w;
}
`;

export const WGSL_WF_STEP_STRUCT = /* wgsl */ `
struct WfStep {
  p0: vec4<u32>, // sampleIdx, bounce, tileStart, tileCount
  p1: vec4<u32>, // waveCap, readBank, modeFlags (1=initPixel,2=final,4=hasVol,8=preAccum,16=postAccum,32=decoupledSvgf), shadowBankOrReset
  p2: vec4<u32>, // superStart, superCount, directBank, svgfSlotBase
};
`;

export const WGSL_LIGHT_ACCESS_LIB = /* wgsl */ `
fn loadLightVec4(idx: u32) -> vec4<f32> {
  return bitcast<vec4<f32>>(lightTreeBuf[U.megaLightOff.x + idx]);
}
`;

export const WGSL_ENV_CDF_LIB = /* wgsl */ `
// ─── Algorithm 4: 2D HDRI Importance Sampling (Marginal/Conditional CDF from Rust in LightTreeAndHdrBuf) + MIS ───
fn loadEnvCdf(x: i32, y: i32) -> vec2<f32> {
  let lin = u32(max(0, y)) * max(1u, U.counts.z) + u32(max(0, x));
  let v = lightTreeBuf[U.megaLightOff.z + (lin >> 1u)];
  if ((lin & 1u) == 0u) {
    return vec2<f32>(bitcast<f32>(v.x), bitcast<f32>(v.y));
  }
  return vec2<f32>(bitcast<f32>(v.z), bitcast<f32>(v.w));
}

fn loadEnvRowCdf(y: i32) -> f32 {
  let uy = u32(max(0, y));
  let v = lightTreeBuf[U.megaLightOff.w + (uy >> 2u)];
  let lane = uy & 3u;
  if (lane == 0u) { return bitcast<f32>(v.x); }
  if (lane == 1u) { return bitcast<f32>(v.y); }
  if (lane == 2u) { return bitcast<f32>(v.z); }
  return bitcast<f32>(v.w);
}

fn envFromLocal(dir: vec3<f32>) -> vec3<f32> {
  let rot = U.miscF.x;
  let c = cos(rot);
  let s = sin(rot);
  return vec3<f32>(c * dir.x + s * dir.z, dir.y, -s * dir.x + c * dir.z);
}

fn envPdf(dir: vec3<f32>) -> f32 {
  if (U.miscF.z < 0.5 || U.bgColor.w <= 0.0) { return 0.0; }
  let ew = U.counts.z;
  let eh = U.counts.w;
  if (ew == 0u || eh == 0u) { return 0.0; }
  let d = envToLocal(dir);
  let u = fract(atan2(d.z, d.x) * (0.5 * INV_PI) + 0.5);
  let v = clamp(acos(clamp(d.y, -1.0, 1.0)) * INV_PI, 0.0, 1.0);
  let ix = min(i32(u * f32(ew)), i32(ew) - 1);
  let iy = min(i32(v * f32(eh)), i32(eh) - 1);
  return loadEnvCdf(ix, iy).y;
}

struct EnvSample {
  dir: vec3<f32>,
  pdf: f32,
  rad: vec3<f32>,
  valid: f32,
};

fn sampleEnvCdf(r1: f32, r2: f32) -> EnvSample {
  var out = EnvSample(vec3<f32>(0.0, 1.0, 0.0), 0.0, vec3<f32>(0.0), 0.0);
  if (U.miscF.z < 0.5 || U.bgColor.w <= 0.0) { return out; }
  let ew = i32(U.counts.z);
  let eh = i32(U.counts.w);
  if (ew <= 0 || eh <= 0) { return out; }

  // Binary search 1D marginal row CDF
  var loY: i32 = 0;
  var hiY: i32 = eh - 1;
  while (loY < hiY) {
    let mid = (loY + hiY) >> 1;
    let c = loadEnvRowCdf(mid);
    if (c < r1) { loY = mid + 1; } else { hiY = mid; }
  }
  let y = loY;

  // Binary search 1D conditional column CDF along row y
  var loX: i32 = 0;
  var hiX: i32 = ew - 1;
  while (loX < hiX) {
    let mid = (loX + hiX) >> 1;
    let c = loadEnvCdf(mid, y).x;
    if (c < r2) { loX = mid + 1; } else { hiX = mid; }
  }
  let x = loX;

  let cdfPdf = loadEnvCdf(x, y);
  let pdf = cdfPdf.y;
  if (pdf <= 1e-7) { return out; }

  let prevY = select(0.0, loadEnvRowCdf(y - 1), y > 0);
  let curY = loadEnvRowCdf(y);
  let fy = clamp((r1 - prevY) / max(curY - prevY, 1e-7), 0.0, 1.0);
  let prevX = select(0.0, loadEnvCdf(x - 1, y).x, x > 0);
  let fx = clamp((r2 - prevX) / max(cdfPdf.x - prevX, 1e-7), 0.0, 1.0);

  let u = (f32(x) + fx) / f32(ew);
  let v = (f32(y) + fy) / f32(eh);
  let theta = v * PI;
  let phi = (u - 0.5) * TWO_PI;
  let st = sin(theta);
  let localDir = vec3<f32>(st * cos(phi), cos(theta), st * sin(phi));
  out.dir = envFromLocal(localDir);
  out.rad = sampleEnvBilinear(u, v) * U.bgColor.w;
  out.pdf = pdf;
  out.valid = 1.0;
  return out;
}

fn loadEmissiveEntry(idx: u32) -> vec4<f32> {
  return bitcast<vec4<f32>>(lightTreeBuf[U.megaLightOff.y + idx]);
}
`;

export const WGSL_AABB_HELPER = /* wgsl */ `
fn safeInvDir(d: vec3<f32>) -> vec3<f32> {
  let eps = vec3<f32>(1e-12);
  let safeD = select(d, select(-eps, eps, d >= vec3<f32>(0.0)), abs(d) < eps);
  return vec3<f32>(1.0) / safeD;
}

fn hitAabb(bmin: vec3<f32>, bmax: vec3<f32>, o: vec3<f32>, invD: vec3<f32>, tmax: f32) -> f32 {
  let t0 = (bmin - o) * invD;
  let t1 = (bmax - o) * invD;
  let lo = min(t0, t1);
  let hi = max(t0, t1);
  let tmin = max(max(lo.x, lo.y), max(lo.z, 0.0));
  let tExit = min(min(hi.x, hi.y), min(hi.z, tmax));
  return select(1e30, tmin, tmin <= tExit * 1.000001);
}

fn cwbvhScaleVec(ePack: u32) -> vec3<f32> {
  return vec3<f32>(
    bitcast<f32>((ePack & 0xFFu) << 23u),
    bitcast<f32>(((ePack >> 8u) & 0xFFu) << 23u),
    bitcast<f32>(((ePack >> 16u) & 0xFFu) << 23u)
  );
}

fn cwbvhRootBounds(node: CwbvhNode) -> mat2x3<f32> {
  let p = vec3<f32>(bitcast<f32>(node.w0.x), bitcast<f32>(node.w0.y), bitcast<f32>(node.w0.z));
  let s = cwbvhScaleVec(node.w0.w);
  return mat2x3<f32>(p, p + s * 255.0);
}
`;

export const WGSL_RAY_OCT_LIB = /* wgsl */ `
fn rayOriginEps(pt: vec3<f32>, baseEps: f32) -> f32 {
  let maxP = max(abs(pt.x), max(abs(pt.y), abs(pt.z)));
  return max(baseEps, maxP * 2e-6);
}

fn encodeOctNormalF32(nIn: vec3<f32>) -> f32 {
  let l = abs(nIn.x) + abs(nIn.y) + abs(nIn.z);
  let n = select(vec3<f32>(0.0, 1.0, 0.0), nIn / l, l > 1e-12);
  var oct = n.xy;
  if (n.z < 0.0) {
    oct = vec2<f32>(
      (1.0 - abs(oct.y)) * select(-1.0, 1.0, oct.x >= 0.0),
      (1.0 - abs(oct.x)) * select(-1.0, 1.0, oct.y >= 0.0)
    );
  }
  let ux = u32(clamp(round((oct.x * 0.5 + 0.5) * 4095.0), 0.0, 4095.0));
  let uy = u32(clamp(round((oct.y * 0.5 + 0.5) * 4095.0), 0.0, 4095.0));
  return f32(ux | (uy << 12u));
}

fn decodeOctNormalF32(packedF: f32) -> vec3<f32> {
  let ip = u32(max(round(packedF), 0.0));
  let ux = f32(ip & 4095u) * (2.0 / 4095.0) - 1.0;
  let uy = f32((ip >> 12u) & 4095u) * (2.0 / 4095.0) - 1.0;
  var n = vec3<f32>(ux, uy, 1.0 - abs(ux) - abs(uy));
  if (n.z < 0.0) {
    let ox = n.x;
    n.x = (1.0 - abs(n.y)) * select(-1.0, 1.0, ox >= 0.0);
    n.y = (1.0 - abs(ox)) * select(-1.0, 1.0, n.y >= 0.0);
  }
  return normalize(n);
}
`;

export const WGSL_INST_PREV_LIB = /* wgsl */ `
struct Affine3x4 {
  r0: vec4<f32>,
  r1: vec4<f32>,
  r2: vec4<f32>,
};

struct InstXforms {
  fwd: Affine3x4,
  inv: Affine3x4,
};

fn loadInstTexel(instIdx: u32, slot: u32) -> vec4<f32> {
  return bitcast<vec4<f32>>(accelBuf[U.megaAccelOff.w + instIdx * 12u + slot]);
}

fn xformPoint(a: Affine3x4, p: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(
    dot(a.r0.xyz, p) + a.r0.w,
    dot(a.r1.xyz, p) + a.r1.w,
    dot(a.r2.xyz, p) + a.r2.w
  );
}

fn xformDir(a: Affine3x4, v: vec3<f32>) -> vec3<f32> {
  return vec3<f32>(dot(a.r0.xyz, v), dot(a.r1.xyz, v), dot(a.r2.xyz, v));
}

fn xformNormal(inv: Affine3x4, n: vec3<f32>) -> vec3<f32> {
  return inv.r0.xyz * n.x + inv.r1.xyz * n.y + inv.r2.xyz * n.z;
}

fn invertAffine3x4(a: Affine3x4) -> Affine3x4 {
  let c00 = a.r1.y * a.r2.z - a.r1.z * a.r2.y;
  let c10 = a.r1.z * a.r2.x - a.r1.x * a.r2.z;
  let c20 = a.r1.x * a.r2.y - a.r1.y * a.r2.x;
  let det = a.r0.x * c00 + a.r0.y * c10 + a.r0.z * c20;
  let absD = max(abs(det), 1e-18);
  let invDet = select(1.0 / absD, -1.0 / absD, det < 0.0);
  let i00 = c00 * invDet;
  let i01 = (a.r0.z * a.r2.y - a.r0.y * a.r2.z) * invDet;
  let i02 = (a.r0.y * a.r1.z - a.r0.z * a.r1.y) * invDet;
  let i10 = c10 * invDet;
  let i11 = (a.r0.x * a.r2.z - a.r0.z * a.r2.x) * invDet;
  let i12 = (a.r0.z * a.r1.x - a.r0.x * a.r1.z) * invDet;
  let i20 = c20 * invDet;
  let i21 = (a.r0.y * a.r2.x - a.r0.x * a.r2.y) * invDet;
  let i22 = (a.r0.x * a.r1.y - a.r0.y * a.r1.x) * invDet;
  let t = vec3<f32>(a.r0.w, a.r1.w, a.r2.w);
  return Affine3x4(
    vec4<f32>(i00, i01, i02, -(i00 * t.x + i01 * t.y + i02 * t.z)),
    vec4<f32>(i10, i11, i12, -(i10 * t.x + i11 * t.y + i12 * t.z)),
    vec4<f32>(i20, i21, i22, -(i20 * t.x + i21 * t.y + i22 * t.z))
  );
}

fn getInstanceXforms(instIdx: u32, flags: u32, useMotion: bool, tShut: f32) -> InstXforms {
  let f0 = loadInstTexel(instIdx, 3u);
  let f1 = loadInstTexel(instIdx, 4u);
  let f2 = loadInstTexel(instIdx, 5u);
  if (useMotion && (flags & 2u) != 0u) {
    let p0 = loadInstTexel(instIdx, 8u);
    let p1 = loadInstTexel(instIdx, 9u);
    let p2 = loadInstTexel(instIdx, 10u);
    let fwd = Affine3x4(mix(f0, p0, tShut), mix(f1, p1, tShut), mix(f2, p2, tShut));
    return InstXforms(fwd, invertAffine3x4(fwd));
  }
  let i0 = loadInstTexel(instIdx, 0u);
  let i1 = loadInstTexel(instIdx, 1u);
  let i2 = loadInstTexel(instIdx, 2u);
  return InstXforms(Affine3x4(f0, f1, f2), Affine3x4(i0, i1, i2));
}

fn loadPrevTri(ti: u32) -> mat3x3<f32> {
  let base = U.megaAccelOff.z + ti * 3u;
  let c0 = bitcast<vec4<f32>>(accelBuf[base]).xyz;
  let c1 = bitcast<vec4<f32>>(accelBuf[base + 1u]).xyz;
  let c2 = bitcast<vec4<f32>>(accelBuf[base + 2u]).xyz;
  return mat3x3<f32>(c0, c1, c2);
}

fn loadCwbvhNode(idx: u32) -> CwbvhNode {
  let b = U.megaAccelOff.x + idx * 5u;
  return CwbvhNode(
    accelBuf[b],
    accelBuf[b + 1u],
    accelBuf[b + 2u],
    accelBuf[b + 3u],
    accelBuf[b + 4u]
  );
}

fn loadTriGeom(ti: u32) -> TriGeom {
  let b = U.megaAccelOff.y + ti * 3u;
  let v0 = accelBuf[b];
  let v1 = accelBuf[b + 1u];
  let v2 = accelBuf[b + 2u];
  return TriGeom(
    vec3<f32>(bitcast<f32>(v0.x), bitcast<f32>(v0.y), bitcast<f32>(v0.z)),
    v0.w,
    vec3<f32>(bitcast<f32>(v1.x), bitcast<f32>(v1.y), bitcast<f32>(v1.z)),
    bitcast<f32>(v1.w),
    vec3<f32>(bitcast<f32>(v2.x), bitcast<f32>(v2.y), bitcast<f32>(v2.z)),
    bitcast<f32>(v2.w)
  );
}

${WGSL_RAY_OCT_LIB}
`;

export const WGSL_SCENE_ATTR_LIB = /* wgsl */ `
fn unpackOctSnorm16(w: u32) -> vec3<f32> {
  if (w == 0x80008000u) { return vec3<f32>(0.0); }
  let o = unpack2x16snorm(w);
  var nx = o.x;
  var ny = o.y;
  let nz = 1.0 - abs(nx) - abs(ny);
  if (nz < 0.0) {
    let t = -nz;
    nx += select(t, -t, nx >= 0.0);
    ny += select(t, -t, ny >= 0.0);
  }
  let l2 = nx * nx + ny * ny + nz * nz;
  return select(vec3<f32>(0.0, 0.0, 1.0), vec3<f32>(nx, ny, nz) * inverseSqrt(l2), l2 > 1e-12);
}

fn unpackTanOct15(w: u32) -> vec4<f32> {
  if ((w & 0x80000000u) == 0u) { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
  let ox = clamp((f32(w & 0x7FFFu) - 16383.0) / 16383.0, -1.0, 1.0);
  let oy = clamp((f32((w >> 15u) & 0x7FFFu) - 16383.0) / 16383.0, -1.0, 1.0);
  var nx = ox;
  var ny = oy;
  let nz = 1.0 - abs(nx) - abs(ny);
  if (nz < 0.0) {
    let t = -nz;
    nx += select(t, -t, nx >= 0.0);
    ny += select(t, -t, ny >= 0.0);
  }
  let l2 = nx * nx + ny * ny + nz * nz;
  let tVec = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(nx, ny, nz) * inverseSqrt(l2), l2 > 1e-12);
  let bs = select(-1.0, 1.0, (w & 0x40000000u) != 0u);
  return vec4<f32>(tVec, bs);
}

fn loadTriAttr(ti: u32) -> TriAttr {
  let b = U.megaAttrOff.x + ti * 4u;
  let v0 = sceneAttrBuf[b];
  let v1 = sceneAttrBuf[b + 1u];
  let v2 = sceneAttrBuf[b + 2u];
  let v3 = sceneAttrBuf[b + 3u];
  let tanB = unpackTanOct15(v0.w);
  let uv1_0 = unpack2x16float(v3.x);
  let uv1_1 = unpack2x16float(v3.y);
  let uv1_2 = unpack2x16float(v3.z);
  return TriAttr(
    unpackOctSnorm16(v0.x),
    bitcast<f32>(v1.x),
    unpackOctSnorm16(v0.y),
    bitcast<f32>(v1.y),
    unpackOctSnorm16(v0.z),
    bitcast<f32>(v1.z),
    tanB.xyz,
    tanB.w,
    bitcast<f32>(v1.w),
    bitcast<f32>(v3.w),
    bitcast<f32>(v2.w),
    bitcast<f32>(v2.x),
    vec4<f32>(uv1_0, uv1_1),
    vec4<f32>(uv1_2, bitcast<f32>(v2.y), bitcast<f32>(v2.z))
  );
}

fn loadTriArea(ti: u32) -> f32 {
  return bitcast<f32>(sceneAttrBuf[U.megaAttrOff.x + ti * 4u + 3u].w);
}

fn loadMatVec4(idx: u32) -> vec4<f32> {
  return bitcast<vec4<f32>>(sceneAttrBuf[U.megaAttrOff.y + idx]);
}
`;

export const WGSL_BVH_TRAVERSAL_LIB = /* wgsl */ `
struct HitInfo {
  t: f32,
  u: f32,
  v: f32,
  tri: u32,
  inst: u32,
};

// ─── Quantized 8-Wide CWBVH BLAS & TLAS Traversal (80 bytes/node) ───
fn intersectBlas(
  rootIdx: u32, o: vec3<f32>, d: vec3<f32>, invD: vec3<f32>,
  best: ptr<function, HitInfo>, instIdx: u32, useDeformMotion: bool, tShut: f32
) {
  let rb = cwbvhRootBounds(loadCwbvhNode(rootIdx));
  let rt = hitAabb(rb[0], rb[1], o, invD, (*best).t);
  if (rt >= 1e29) { return; }
  var stackIdx: array<u32, 64>;
  var stackT: array<f32, 64>;
  stackIdx[0] = rootIdx;
  stackT[0] = rt;
  var sp: i32 = 1;

  while (sp > 0) {
    sp -= 1;
    if (stackT[sp] >= (*best).t) { continue; }
    let node = loadCwbvhNode(stackIdx[sp]);
    let pOrigin = vec3<f32>(bitcast<f32>(node.w0.x), bitcast<f32>(node.w0.y), bitcast<f32>(node.w0.z));
    let scale = cwbvhScaleVec(node.w0.w);
    let childBase = node.w1.x;
    let primBase = node.w1.y;

    var intIdx: array<u32, 8>;
    var intT: array<f32, 8>;
    var intN: i32 = 0;

    for (var slot: u32 = 0u; slot < 8u; slot += 1u) {
      let shift = (slot & 3u) * 8u;
      let hi = slot >= 4u;
      let m = (select(node.w1.z, node.w1.w, hi) >> shift) & 0xFFu;
      if (m == 0u) { continue; }

      let qlx = f32((select(node.w2.x, node.w2.y, hi) >> shift) & 0xFFu);
      let qly = f32((select(node.w2.z, node.w2.w, hi) >> shift) & 0xFFu);
      let qlz = f32((select(node.w3.x, node.w3.y, hi) >> shift) & 0xFFu);
      let qhx = f32((select(node.w3.z, node.w3.w, hi) >> shift) & 0xFFu);
      let qhy = f32((select(node.w4.x, node.w4.y, hi) >> shift) & 0xFFu);
      let qhz = f32((select(node.w4.z, node.w4.w, hi) >> shift) & 0xFFu);

      let cmin = pOrigin + vec3<f32>(qlx, qly, qlz) * scale;
      let cmax = pOrigin + vec3<f32>(qhx, qhy, qhz) * scale;
      let th = hitAabb(cmin, cmax, o, invD, (*best).t);
      if (th >= 1e29) { continue; }

      let code = m >> 5u;
      if (code >= 2u) {
        let cnt = code - 1u;
        let start = primBase + (m & 31u);
        for (var i: u32 = 0u; i < cnt; i += 1u) {
          let ti = start + i;
          let tg = loadTriGeom(ti);
          var p0 = tg.p0;
          var e1 = tg.e1;
          var e2 = tg.e2;
          if (useDeformMotion) {
            let pv = loadPrevTri(ti);
            p0 = mix(p0, pv[0], tShut);
            e1 = mix(e1, pv[1], tShut);
            e2 = mix(e2, pv[2], tShut);
          }
          let p = cross(d, e2);
          let det = dot(e1, p);
          if (abs(det) < 1e-12) { continue; }
          let invDet = 1.0 / det;
          let s = o - p0;
          let u = dot(s, p) * invDet;
          if (u < 0.0 || u > 1.0) { continue; }
          let q = cross(s, e1);
          let v = dot(d, q) * invDet;
          if (v < 0.0 || u + v > 1.0) { continue; }
          let dist = dot(e2, q) * invDet;
          if (dist > 1e-5 && dist < (*best).t) {
            (*best).t = dist;
            (*best).u = u;
            (*best).v = v;
            (*best).tri = ti;
            (*best).inst = instIdx;
          }
        }
      } else {
        intIdx[intN] = childBase + (m & 7u);
        intT[intN] = th;
        intN += 1;
      }
    }

    if (intN > 1) {
      for (var i: i32 = 1; i < intN; i += 1) {
        let kIdx = intIdx[i];
        let kT = intT[i];
        var j: i32 = i;
        while (j > 0 && intT[j - 1] < kT) {
          intIdx[j] = intIdx[j - 1];
          intT[j] = intT[j - 1];
          j -= 1;
        }
        intIdx[j] = kIdx;
        intT[j] = kT;
      }
    }
    for (var i: i32 = 0; i < intN; i += 1) {
      if (intT[i] < (*best).t && sp < 64) {
        stackIdx[sp] = intIdx[i];
        stackT[sp] = intT[i];
        sp += 1;
      }
    }
  }
}

fn intersectBvh(o: vec3<f32>, d: vec3<f32>, tmaxIn: f32, tShut: f32) -> HitInfo {
  var best = HitInfo(tmaxIn, 0.0, 0.0, 0xFFFFFFFFu, 0xFFFFFFFFu);
  if (U.miscF2.y < -0.5) { return best; }
  let nNodes = U.extra.y;
  if (nNodes == 0u) { return best; }
  let invD = safeInvDir(d);
  let useMotion = tShut > 1e-4;
  if (U.miscF2.y < 0.5) {
    intersectBlas(0u, o, d, invD, &best, 0xFFFFFFFFu, useMotion && U.extra.z != 0u, tShut);
    return best;
  }

  let rb = cwbvhRootBounds(loadCwbvhNode(0u));
  let rt = hitAabb(rb[0], rb[1], o, invD, best.t);
  if (rt >= 1e29) { return best; }
  var stackIdx: array<u32, 64>;
  var stackT: array<f32, 64>;
  stackIdx[0] = 0u;
  stackT[0] = rt;
  var sp: i32 = 1;

  while (sp > 0) {
    sp -= 1;
    if (stackT[sp] >= best.t) { continue; }
    let node = loadCwbvhNode(stackIdx[sp]);
    let pOrigin = vec3<f32>(bitcast<f32>(node.w0.x), bitcast<f32>(node.w0.y), bitcast<f32>(node.w0.z));
    let scale = cwbvhScaleVec(node.w0.w);
    let childBase = node.w1.x;
    let primBase = node.w1.y;

    var intIdx: array<u32, 8>;
    var intT: array<f32, 8>;
    var intN: i32 = 0;

    for (var slot: u32 = 0u; slot < 8u; slot += 1u) {
      let shift = (slot & 3u) * 8u;
      let hi = slot >= 4u;
      let m = (select(node.w1.z, node.w1.w, hi) >> shift) & 0xFFu;
      if (m == 0u) { continue; }

      let qlx = f32((select(node.w2.x, node.w2.y, hi) >> shift) & 0xFFu);
      let qly = f32((select(node.w2.z, node.w2.w, hi) >> shift) & 0xFFu);
      let qlz = f32((select(node.w3.x, node.w3.y, hi) >> shift) & 0xFFu);
      let qhx = f32((select(node.w3.z, node.w3.w, hi) >> shift) & 0xFFu);
      let qhy = f32((select(node.w4.x, node.w4.y, hi) >> shift) & 0xFFu);
      let qhz = f32((select(node.w4.z, node.w4.w, hi) >> shift) & 0xFFu);

      let cmin = pOrigin + vec3<f32>(qlx, qly, qlz) * scale;
      let cmax = pOrigin + vec3<f32>(qhx, qhy, qhz) * scale;
      let th = hitAabb(cmin, cmax, o, invD, best.t);
      if (th >= 1e29) { continue; }

      let code = m >> 5u;
      if (code >= 2u) {
        let cnt = code - 1u;
        let start = primBase + (m & 31u);
        for (var i: u32 = 0u; i < cnt; i += 1u) {
          let instIdx = start + i;
          let iMeta = loadInstTexel(instIdx, 6u);
          let blasRoot = bitcast<u32>(iMeta.x);
          let flags = bitcast<u32>(iMeta.y);
          if ((flags & 1u) != 0u) {
            intersectBlas(blasRoot, o, d, invD, &best, instIdx, useMotion && U.extra.z != 0u, tShut);
          } else {
            let xf = getInstanceXforms(instIdx, flags, useMotion, tShut);
            let lo = xformPoint(xf.inv, o);
            let ld = xformDir(xf.inv, d);
            let linvD = safeInvDir(ld);
            intersectBlas(blasRoot, lo, ld, linvD, &best, instIdx, false, tShut);
          }
        }
      } else {
        intIdx[intN] = childBase + (m & 7u);
        intT[intN] = th;
        intN += 1;
      }
    }

    if (intN > 1) {
      for (var i: i32 = 1; i < intN; i += 1) {
        let kIdx = intIdx[i];
        let kT = intT[i];
        var j: i32 = i;
        while (j > 0 && intT[j - 1] < kT) {
          intIdx[j] = intIdx[j - 1];
          intT[j] = intT[j - 1];
          j -= 1;
        }
        intIdx[j] = kIdx;
        intT[j] = kT;
      }
    }
    for (var i: i32 = 0; i < intN; i += 1) {
      if (intT[i] < best.t && sp < 64) {
        stackIdx[sp] = intIdx[i];
        stackT[sp] = intT[i];
        sp += 1;
      }
    }
  }
  return best;
}

fn occludedBlas(
  rootIdx: u32, o: vec3<f32>, d: vec3<f32>, invD: vec3<f32>,
  tmax: f32, useDeformMotion: bool, tShut: f32
) -> bool {
  let rb = cwbvhRootBounds(loadCwbvhNode(rootIdx));
  if (hitAabb(rb[0], rb[1], o, invD, tmax) >= 1e29) { return false; }
  var stack: array<u32, 64>;
  stack[0] = rootIdx;
  var sp: i32 = 1;

  while (sp > 0) {
    sp -= 1;
    let node = loadCwbvhNode(stack[sp]);
    let pOrigin = vec3<f32>(bitcast<f32>(node.w0.x), bitcast<f32>(node.w0.y), bitcast<f32>(node.w0.z));
    let scale = cwbvhScaleVec(node.w0.w);
    let childBase = node.w1.x;
    let primBase = node.w1.y;

    for (var slot: u32 = 0u; slot < 8u; slot += 1u) {
      let shift = (slot & 3u) * 8u;
      let hi = slot >= 4u;
      let m = (select(node.w1.z, node.w1.w, hi) >> shift) & 0xFFu;
      if (m == 0u) { continue; }

      let qlx = f32((select(node.w2.x, node.w2.y, hi) >> shift) & 0xFFu);
      let qly = f32((select(node.w2.z, node.w2.w, hi) >> shift) & 0xFFu);
      let qlz = f32((select(node.w3.x, node.w3.y, hi) >> shift) & 0xFFu);
      let qhx = f32((select(node.w3.z, node.w3.w, hi) >> shift) & 0xFFu);
      let qhy = f32((select(node.w4.x, node.w4.y, hi) >> shift) & 0xFFu);
      let qhz = f32((select(node.w4.z, node.w4.w, hi) >> shift) & 0xFFu);

      let cmin = pOrigin + vec3<f32>(qlx, qly, qlz) * scale;
      let cmax = pOrigin + vec3<f32>(qhx, qhy, qhz) * scale;
      if (hitAabb(cmin, cmax, o, invD, tmax) >= 1e29) { continue; }

      let code = m >> 5u;
      if (code >= 2u) {
        let cnt = code - 1u;
        let start = primBase + (m & 31u);
        for (var i: u32 = 0u; i < cnt; i += 1u) {
          let ti = start + i;
          let tg = loadTriGeom(ti);
          var p0 = tg.p0;
          var e1 = tg.e1;
          var e2 = tg.e2;
          if (useDeformMotion) {
            let pv = loadPrevTri(ti);
            p0 = mix(p0, pv[0], tShut);
            e1 = mix(e1, pv[1], tShut);
            e2 = mix(e2, pv[2], tShut);
          }
          let p = cross(d, e2);
          let det = dot(e1, p);
          if (abs(det) < 1e-12) { continue; }
          let invDet = 1.0 / det;
          let s = o - p0;
          let u = dot(s, p) * invDet;
          if (u < 0.0 || u > 1.0) { continue; }
          let q = cross(s, e1);
          let v = dot(d, q) * invDet;
          if (v < 0.0 || u + v > 1.0) { continue; }
          let dist = dot(e2, q) * invDet;
          if (dist > 1e-5 && dist < tmax) {
            return true;
          }
        }
      } else if (sp < 64) {
        stack[sp] = childBase + (m & 7u);
        sp += 1;
      }
    }
  }
  return false;
}

fn occludedBvh(o: vec3<f32>, d: vec3<f32>, tmax: f32, tShut: f32) -> bool {
  if (U.miscF2.y < -0.5) { return false; }
  let nNodes = U.extra.y;
  if (nNodes == 0u) { return false; }
  let invD = safeInvDir(d);
  let useMotion = tShut > 1e-4;
  if (U.miscF2.y < 0.5) {
    return occludedBlas(0u, o, d, invD, tmax, useMotion && U.extra.z != 0u, tShut);
  }
  let rb = cwbvhRootBounds(loadCwbvhNode(0u));
  if (hitAabb(rb[0], rb[1], o, invD, tmax) >= 1e29) {
    return false;
  }
  var stack: array<u32, 64>;
  stack[0] = 0u;
  var sp: i32 = 1;

  while (sp > 0) {
    sp -= 1;
    let node = loadCwbvhNode(stack[sp]);
    let pOrigin = vec3<f32>(bitcast<f32>(node.w0.x), bitcast<f32>(node.w0.y), bitcast<f32>(node.w0.z));
    let scale = cwbvhScaleVec(node.w0.w);
    let childBase = node.w1.x;
    let primBase = node.w1.y;

    for (var slot: u32 = 0u; slot < 8u; slot += 1u) {
      let shift = (slot & 3u) * 8u;
      let hi = slot >= 4u;
      let m = (select(node.w1.z, node.w1.w, hi) >> shift) & 0xFFu;
      if (m == 0u) { continue; }

      let qlx = f32((select(node.w2.x, node.w2.y, hi) >> shift) & 0xFFu);
      let qly = f32((select(node.w2.z, node.w2.w, hi) >> shift) & 0xFFu);
      let qlz = f32((select(node.w3.x, node.w3.y, hi) >> shift) & 0xFFu);
      let qhx = f32((select(node.w3.z, node.w3.w, hi) >> shift) & 0xFFu);
      let qhy = f32((select(node.w4.x, node.w4.y, hi) >> shift) & 0xFFu);
      let qhz = f32((select(node.w4.z, node.w4.w, hi) >> shift) & 0xFFu);

      let cmin = pOrigin + vec3<f32>(qlx, qly, qlz) * scale;
      let cmax = pOrigin + vec3<f32>(qhx, qhy, qhz) * scale;
      if (hitAabb(cmin, cmax, o, invD, tmax) >= 1e29) { continue; }

      let code = m >> 5u;
      if (code >= 2u) {
        let cnt = code - 1u;
        let start = primBase + (m & 31u);
        for (var i: u32 = 0u; i < cnt; i += 1u) {
          let instIdx = start + i;
          let iMeta = loadInstTexel(instIdx, 6u);
          let blasRoot = bitcast<u32>(iMeta.x);
          let flags = bitcast<u32>(iMeta.y);
          if ((flags & 1u) != 0u) {
            if (occludedBlas(blasRoot, o, d, invD, tmax, useMotion && U.extra.z != 0u, tShut)) { return true; }
          } else {
            let xf = getInstanceXforms(instIdx, flags, useMotion, tShut);
            let lo = xformPoint(xf.inv, o);
            let ld = xformDir(xf.inv, d);
            let linvD = safeInvDir(ld);
            if (occludedBlas(blasRoot, lo, ld, linvD, tmax, false, tShut)) { return true; }
          }
        }
      } else if (sp < 64) {
        stack[sp] = childBase + (m & 7u);
        sp += 1;
      }
    }
  }
  return false;
}
`;

export const WGSL_SHADOW_TRANSMITTANCE_LIB = /* wgsl */ `
fn shadowTransmittance(o: vec3<f32>, d: vec3<f32>, tmax: f32, tShut: f32) -> vec3<f32> {
  var ro = o;
  var remT = tmax;
  var tr = vec3<f32>(1.0);
  for (var hop: u32 = 0u; hop < 6u; hop += 1u) {
    let h = intersectBvh(ro, d, remT, tShut);
    if (h.tri == 0xFFFFFFFFu) { break; }
    let tg = loadTriGeom(h.tri);
    var matIdx = tg.mat;
    var instTint = vec3<f32>(1.0);
    var isWorldSpaceTri = true;
    if (U.miscF2.y >= 0.5 && h.inst != 0xFFFFFFFFu) {
      let iMeta = loadInstTexel(h.inst, 6u);
      let instFlags = bitcast<u32>(iMeta.y);
      isWorldSpaceTri = (instFlags & 1u) != 0u;
      let matOv = bitcast<u32>(iMeta.z);
      if (matOv != 0xFFFFFFFFu) { matIdx = matOv; }
      instTint = loadInstTexel(h.inst, 7u).rgb;
    }
    let mb = matIdx * 14u;
    let m0 = loadMatVec4(mb);
    let m2 = loadMatVec4(mb + 2u);
    let m7 = loadMatVec4(mb + 7u);
    let m11 = loadMatVec4(mb + 11u);
    var base = m0.rgb * instTint;
    var opacity = clamp(m2.z, 0.0, 1.0);
    let alphaCutoff = clamp(m7.w, 0.0, 1.0);
    let vmFlags = vmMatFlags(matIdx);
    let needVmShadow = (vmFlags & 1u) != 0u || ((vmFlags & 32u) != 0u && clamp(m2.x, 0.0, 1.0) > 0.001);
    if (m2.w >= -0.5 || m11.x >= -0.5 || needVmShadow) {
      let ta = loadTriAttr(h.tri);
      let w0 = 1.0 - h.u - h.v;
      let uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * h.u + vec2<f32>(ta.uv2x, ta.uv2y) * h.v;
      let uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * h.u + ta.uv1_2_vc12.xy * h.v;
      let texBase = sampleAtlas(m2.w, uv, uv1, vec2<f32>(0.0));
      if (texBase.x >= 0.0) {
        base = base * texBase.rgb;
        opacity *= texBase.a;
      }
      let texAlp = sampleAtlas(m11.x, uv, uv1, vec2<f32>(0.0));
      if (texAlp.x >= 0.0) {
        opacity *= texAlp.g;
      }
      if (needVmShadow) {
        let pWorld = ro + d * h.t;
        let pLocal = tg.p0 + tg.e1 * h.u + tg.e2 * h.v;
        let pObj = vmResolveObjPos(matIdx, pWorld, pLocal, isWorldSpaceTri);
        let nsL = cross(tg.e1, tg.e2);
        var nsRaw = nsL;
        if (!isWorldSpaceTri) {
          let sInv = Affine3x4(loadInstTexel(h.inst, 0u), loadInstTexel(h.inst, 1u), loadInstTexel(h.inst, 2u));
          nsRaw = xformNormal(sInv, nsL);
        }
        let ns = select(vec3<f32>(0.0, 1.0, 0.0), normalize(nsRaw), dot(nsRaw, nsRaw) > 1e-12);
        let cosNV = abs(dot(ns, -d));
        let vmOut = evalShaderVmCore(matIdx, uv, uv1, vec2<f32>(0.0), pObj, pWorld, ns, cosNV);
        base = vmOut.base * instTint;
        if ((vmFlags & 1u) != 0u) {
          opacity = clamp(vmOut.alpha, 0.0, 1.0);
        }
      }
    }
    if (alphaCutoff > 0.0) {
      opacity = select(1.0, 0.0, opacity < alphaCutoff);
    }
    let passTrans = clamp(m2.x, 0.0, 1.0) * (1.0 - clamp(m0.w, 0.0, 1.0));
    if (opacity >= 0.999 && passTrans <= 0.001) {
      return vec3<f32>(0.0);
    }
    let tint = vec3<f32>(1.0 - opacity) + base * (opacity * passTrans);
    tr = tr * tint;
    if (max(tr.x, max(tr.y, tr.z)) < 1e-3) {
      return vec3<f32>(0.0);
    }
    let stepT = h.t + rayOriginEps(ro + d * h.t, max(U.miscF2.x, 1e-5)) * 2.0;
    if (remT < 1e19) {
      if (stepT >= remT) { break; }
      remT -= stepT;
    }
    ro = ro + d * stepT;
  }
  return tr;
}
`;

export const WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB = /* wgsl */ `
fn shadowTransmittance(o: vec3<f32>, d: vec3<f32>, tmax: f32, tShut: f32) -> vec3<f32> {
  var ro = o;
  var remT = tmax;
  var tr = vec3<f32>(1.0);
  for (var hop: u32 = 0u; hop < 6u; hop += 1u) {
    let h = intersectBvh(ro, d, remT, tShut);
    if (h.tri == 0xFFFFFFFFu) { break; }
    let tg = loadTriGeom(h.tri);
    var matIdx = tg.mat;
    var instTint = vec3<f32>(1.0);
    if (U.miscF2.y >= 0.5 && h.inst != 0xFFFFFFFFu) {
      let iMeta = loadInstTexel(h.inst, 6u);
      let matOv = bitcast<u32>(iMeta.z);
      if (matOv != 0xFFFFFFFFu) { matIdx = matOv; }
      instTint = loadInstTexel(h.inst, 7u).rgb;
    }
    let mb = matIdx * 14u;
    let m0 = loadMatVec4(mb);
    let m2 = loadMatVec4(mb + 2u);
    let m7 = loadMatVec4(mb + 7u);
    let m11 = loadMatVec4(mb + 11u);
    var base = m0.rgb * instTint;
    var opacity = clamp(m2.z, 0.0, 1.0);
    let alphaCutoff = clamp(m7.w, 0.0, 1.0);
    if (m2.w >= -0.5 || m11.x >= -0.5) {
      let ta = loadTriAttr(h.tri);
      let w0 = 1.0 - h.u - h.v;
      let uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * h.u + vec2<f32>(ta.uv2x, ta.uv2y) * h.v;
      let uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * h.u + ta.uv1_2_vc12.xy * h.v;
      let texBase = sampleAtlas(m2.w, uv, uv1, vec2<f32>(0.0));
      if (texBase.x >= 0.0) {
        base = base * texBase.rgb;
        opacity *= texBase.a;
      }
      let texAlp = sampleAtlas(m11.x, uv, uv1, vec2<f32>(0.0));
      if (texAlp.x >= 0.0) {
        opacity *= texAlp.g;
      }
    }
    let isVmAlpha = (vmMatFlags(matIdx) & 1u) != 0u;
    if (alphaCutoff > 0.0 && !isVmAlpha) {
      opacity = select(1.0, 0.0, opacity < alphaCutoff);
    }
    if (isVmAlpha) {
      opacity = min(opacity, 0.5);
    }
    let passTrans = clamp(m2.x, 0.0, 1.0) * (1.0 - clamp(m0.w, 0.0, 1.0));
    if (opacity >= 0.999 && passTrans <= 0.001) {
      return vec3<f32>(0.0);
    }
    let tint = vec3<f32>(1.0 - opacity) + base * (opacity * passTrans);
    tr = tr * tint;
    if (max(tr.x, max(tr.y, tr.z)) < 1e-3) {
      return vec3<f32>(0.0);
    }
    let stepT = h.t + rayOriginEps(ro + d * h.t, max(U.miscF2.x, 1e-5)) * 2.0;
    if (remT < 1e19) {
      if (stepT >= remT) { break; }
      remT -= stepT;
    }
    ro = ro + d * stepT;
  }
  return tr;
}
`;

export const WGSL_PRINCIPLED_BSDF_LIB = /* wgsl */ `
fn powerHeuristic(pa: f32, pb: f32) -> f32 {
  let a2 = pa * pa;
  let b2 = pb * pb;
  return a2 / max(a2 + b2, 1e-12);
}

fn buildBasis(n: vec3<f32>) -> mat2x3<f32> {
  let signVal = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (signVal + n.z);
  let b = n.x * n.y * a;
  let t1 = vec3<f32>(1.0 + signVal * n.x * n.x * a, signVal * b, -signVal * n.x);
  let t2 = vec3<f32>(b, signVal + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t1, t2);
}

// ─── Algorithm 3: Principled BSDF v2 (Heitz GGX VNDF + Multi-Scattering GGX + Clearcoat + Sheen) ───
fn schlick(f0: vec3<f32>, c: f32) -> vec3<f32> {
  let m = clamp(1.0 - c, 0.0, 1.0);
  let m2 = m * m;
  return f0 + (vec3<f32>(1.0) - f0) * (m2 * m2 * m);
}

fn schlickScalar(f0: f32, c: f32) -> f32 {
  let m = clamp(1.0 - c, 0.0, 1.0);
  let m2 = m * m;
  return f0 + (1.0 - f0) * (m2 * m2 * m);
}

fn fresnelDielectric(cosI: f32, eta: f32) -> f32 {
  let sin2t = eta * eta * max(0.0, 1.0 - cosI * cosI);
  if (sin2t >= 1.0) { return 1.0; }
  let cosT = sqrt(1.0 - sin2t);
  let rs = (eta * cosI - cosT) / max(eta * cosI + cosT, 1e-6);
  let rp = (cosI - eta * cosT) / max(cosI + eta * cosT, 1e-6);
  return 0.5 * (rs * rs + rp * rp);
}

fn ggxDAniso(hl: vec3<f32>, ax: f32, ay: f32) -> f32 {
  let d = (hl.x * hl.x) / (ax * ax) + (hl.y * hl.y) / (ay * ay) + hl.z * hl.z;
  return 1.0 / max(PI * ax * ay * d * d, 1e-7);
}

fn smithG1Aniso(wl: vec3<f32>, ax: f32, ay: f32) -> f32 {
  if (wl.z <= 0.0) { return 0.0; }
  let axX = ax * wl.x;
  let ayY = ay * wl.y;
  let l = (-1.0 + sqrt(1.0 + (axX * axX + ayY * ayY) / max(wl.z * wl.z, 1e-7))) * 0.5;
  return 1.0 / (1.0 + l);
}

fn smithG1(nz: f32, a2: f32) -> f32 {
  let nz2 = max(nz * nz, 1e-7);
  return 2.0 / (1.0 + sqrt(1.0 + a2 * (1.0 - nz2) / nz2));
}

fn charlieD(nh: f32, rough: f32) -> f32 {
  let r = clamp(rough, 0.05, 1.0);
  let invR = 1.0 / r;
  let sin2h = max(1.0 - nh * nh, 1e-5);
  return (2.0 + invR) * pow(sin2h, invR * 0.5) / TWO_PI;
}

// Heitz (2018) Anisotropic GGX VNDF Sampling (exact Cycles algorithm)
fn sampleVndfAniso(vl: vec3<f32>, ax: f32, ay: f32, u1: f32, u2: f32) -> vec3<f32> {
  let vh = normalize(vec3<f32>(ax * vl.x, ay * vl.y, max(vl.z, 1e-4)));
  let lensq = vh.x * vh.x + vh.y * vh.y;
  let t1 = select(vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(-vh.y, vh.x, 0.0) * inverseSqrt(lensq), lensq > 1e-7);
  let t2 = cross(vh, t1);
  let r = sqrt(clamp(u1, 0.0, 0.999999));
  let phi = TWO_PI * u2;
  let p1 = r * cos(phi);
  let p2Raw = r * sin(phi);
  let s = 0.5 * (1.0 + vh.z);
  let p2 = (1.0 - s) * sqrt(max(0.0, 1.0 - p1 * p1)) + s * p2Raw;
  let nh = t1 * p1 + t2 * p2 + vh * sqrt(max(0.0, 1.0 - p1 * p1 - p2 * p2));
  return normalize(vec3<f32>(ax * nh.x, ay * nh.y, max(0.0, nh.z)));
}

// Isotropic convenience alias (used by glass/clearcoat)
fn sampleGgxVndf(vl: vec3<f32>, alpha: f32, u1: f32, u2: f32) -> vec3<f32> {
  return sampleVndfAniso(vl, alpha, alpha, u1, u2);
}

fn evalIridescence(vh: f32, ior: f32, thicknessNm: f32) -> vec3<f32> {
  let sin2t = (1.0 - vh * vh) / max(ior * ior, 1.0);
  let cost = sqrt(max(0.0, 1.0 - sin2t));
  let opd = 2.0 * ior * max(thicknessNm, 50.0) * cost;
  return vec3<f32>(
    0.5 + 0.5 * cos(TWO_PI * opd / 650.0),
    0.5 + 0.5 * cos(TWO_PI * opd / 510.0),
    0.5 + 0.5 * cos(TWO_PI * opd / 475.0)
  );
}

struct ShadeState {
  n: vec3<f32>,
  t1: vec3<f32>,
  t2: vec3<f32>,
  nCc: vec3<f32>,
  t1Cc: vec3<f32>,
  t2Cc: vec3<f32>,
  base: vec3<f32>,
  f0: vec3<f32>,
  msComp: vec3<f32>,
  metal: f32,
  ax: f32,
  ay: f32,
  alphaEff: f32,
  a2: f32,
  clearcoat: f32,
  alphaCc: f32,
  sheen: f32,
  sheenRough: f32,
  sheenColor: vec3<f32>,
  subsurface: f32,
  irid: f32,
  iridIor: f32,
  iridThick: f32,
  ao: f32,
  ps: f32,
  pCc: f32,
};

fn buildShade(
  n: vec3<f32>, t1: vec3<f32>, t2: vec3<f32>, nCc: vec3<f32>, v: vec3<f32>,
  base: vec3<f32>, metal: f32, rough: f32, ior: f32,
  clearcoat: f32, ccRough: f32, sheen: f32, sheenRough: f32, sheenColor: vec3<f32>,
  specInt: f32, specColor: vec3<f32>, irid: f32, iridIor: f32, iridThick: f32, aoFactor: f32,
  anisoIn: f32, subsurfaceIn: f32
) -> ShadeState {
  let r = clamp(rough, 0.04, 1.0);
  let alpha = r * r;
  let aniso = clamp(anisoIn, -0.95, 0.95);
  let aspect = sqrt(max(0.0, 1.0 - 0.9 * abs(aniso)));
  let ax = select(max(alpha * aspect, 1e-3), max(alpha / aspect, 1e-3), aniso >= 0.0);
  let ay = select(max(alpha / aspect, 1e-3), max(alpha * aspect, 1e-3), aniso >= 0.0);
  let alphaEff = clamp(sqrt(ax * ay), 0.0, 1.0);
  let a2 = alphaEff * alphaEff;
  let f0d = ((ior - 1.0) / (ior + 1.0));
  let f0Spec = clamp(specColor * (f0d * f0d) * clamp(specInt, 0.0, 2.0), vec3<f32>(0.0), vec3<f32>(1.0));
  let f0 = mix(f0Spec, base, metal);
  let nv = max(dot(n, v), 1e-4);
  let nvCc = max(dot(nCc, v), 1e-4);

  // Turquin / Blender Principled BSDF v2 Multi-Scattering GGX energy compensation
  let ess = clamp(1.0 / (1.0 + alphaEff * (1.35 + 0.85 * pow(max(0.0, 1.0 - nv), 1.5))), 0.28, 1.0);
  let msComp = vec3<f32>(1.0) + f0 * ((1.0 / ess) - 1.0);

  let fCoat = clearcoat * schlickScalar(0.04, nvCc);
  let fNv = schlick(f0, nv);
  let fLum = dot(fNv, vec3<f32>(0.2126, 0.7152, 0.0722));
  let bLum = dot(base, vec3<f32>(0.2126, 0.7152, 0.0722));
  let kdW = (1.0 - metal) * bLum * (1.0 - fLum) * (1.0 - fCoat);
  let ksW = fLum * (1.0 - fCoat);
  let sumW = kdW + ksW + fCoat;
  let pCc = select(0.0, clamp(fCoat / sumW, 0.0, 0.7), sumW > 1e-5);
  let rem = 1.0 - pCc;
  let ps = select(clamp(ksW / max(ksW + kdW, 1e-5), 0.05, 0.95) * rem, rem, kdW < 1e-4);
  let alphaCc = clamp(ccRough, 0.04, 1.0) * clamp(ccRough, 0.04, 1.0);
  let ccB = buildBasis(nCc);
  let useSame = dot(nCc, n) > 0.9999;
  let t1Cc = select(ccB[0], t1, useSame);
  let t2Cc = select(ccB[1], t2, useSame);
  return ShadeState(
    n, t1, t2, nCc, t1Cc, t2Cc, base, f0, msComp, metal, ax, ay, alphaEff, a2,
    clearcoat, alphaCc, sheen, sheenRough, sheenColor, clamp(subsurfaceIn, 0.0, 1.0),
    clamp(irid, 0.0, 1.0), max(iridIor, 1.0), iridThick, clamp(aoFactor, 0.0, 1.0),
    ps, pCc
  );
}

struct BsdfSplit {
  diff: vec3<f32>,
  spec: vec3<f32>,
};

struct DecoupledBsdfAlbedos {
  diffAlb: vec3<f32>,
  specAlb: vec3<f32>,
  clearcoat: f32,
};

fn envBrdfApprox2(rough: f32, nv: f32) -> vec2<f32> {
  let c0 = vec4<f32>(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4<f32>(1.0, 0.0425, 1.04, -0.04);
  let r = clamp(rough, 0.04, 1.0) * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * clamp(nv, 0.0, 1.0))) * r.x + r.y;
  return clamp(vec2<f32>(-1.04, 1.04) * a004 + r.zw, vec2<f32>(0.0), vec2<f32>(1.0));
}

fn computeDecoupledBsdfAlbedos(sh: ShadeState, v: vec3<f32>, trans: f32, aoOrig: f32) -> DecoupledBsdfAlbedos {
  let nv = max(dot(sh.n, v), 1e-4);
  let nvCc = max(dot(sh.nCc, v), 1e-4);
  let rEff = clamp(sqrt(max(sh.alphaEff, 1e-4)), 0.04, 1.0);
  let dfg = envBrdfApprox2(rEff, nv);
  let eSs = sh.f0 * dfg.x + vec3<f32>(dfg.y);
  let eSpecBase = clamp(eSs * sh.msComp, vec3<f32>(0.0), vec3<f32>(1.0));

  let fc = clamp(sh.clearcoat * schlickScalar(0.04, nvCc), 0.0, 0.99);
  let coatTrans = 1.0 - fc;
  let ccR = clamp(sqrt(max(sh.alphaCc, 1e-4)), 0.04, 1.0);
  let dfgCc = envBrdfApprox2(ccR, nvCc);
  let eCoat = clamp(sh.clearcoat * (0.04 * dfgCc.x + dfgCc.y), 0.0, 1.0);
  let specAlb = clamp(coatTrans * eSpecBase + vec3<f32>(eCoat), vec3<f32>(0.0), vec3<f32>(1.0));

  let kd = vec3<f32>(1.0) - schlick(sh.f0, nv);
  let diffAlb = clamp(
    sh.base * (1.0 - sh.metal) * (1.0 - clamp(trans, 0.0, 1.0)) * clamp(aoOrig, 0.0, 1.0) * kd * coatTrans,
    vec3<f32>(0.0),
    max(vec3<f32>(0.0), vec3<f32>(1.0) - specAlb)
  );
  return DecoupledBsdfAlbedos(diffAlb, specAlb, clamp(sh.clearcoat, 0.0, 1.0));
}

fn evalBsdfSplit(sh: ShadeState, v: vec3<f32>, l: vec3<f32>) -> BsdfSplit {
  let nv = dot(sh.n, v);
  let nl = dot(sh.n, l);
  if (nv <= 1e-4 || nl <= 1e-4) {
    if (sh.subsurface > 0.0 && nv > 1e-4 && nl > -0.5) {
      let wrap = max((nl + 0.5) / 1.5, 0.0);
      let kdSss = vec3<f32>(1.0) - schlick(sh.f0, nv);
      return BsdfSplit(sh.base * kdSss * (sh.subsurface * (1.0 - sh.metal) * sh.ao * wrap * INV_PI), vec3<f32>(0.0));
    }
    return BsdfSplit(vec3<f32>(0.0), vec3<f32>(0.0));
  }
  let h = normalize(v + l);
  let nh = max(dot(sh.n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let vl = vec3<f32>(dot(v, sh.t1), dot(v, sh.t2), nv);
  let ll = vec3<f32>(dot(l, sh.t1), dot(l, sh.t2), nl);
  let hl = vec3<f32>(dot(h, sh.t1), dot(h, sh.t2), nh);
  var f = schlick(sh.f0, vh);
  if (sh.irid > 0.0) {
    let iridCol = evalIridescence(vh, sh.iridIor, sh.iridThick);
    f = mix(f, max(f, iridCol), sh.irid);
  }
  var spec = f * sh.msComp * (ggxDAniso(hl, sh.ax, sh.ay) * smithG1Aniso(vl, sh.ax, sh.ay) * smithG1Aniso(ll, sh.ax, sh.ay) / max(4.0 * nv * nl, 1e-5));
  let kd = vec3<f32>(1.0) - schlick(sh.f0, nv);
  let sssFront = 1.0 - sh.subsurface * (1.0 / 6.0);
  var diff = sh.base * kd * ((1.0 - sh.metal) * sh.ao * sssFront * INV_PI);
  if (sh.sheen > 0.0) {
    let sheenMax = max(sh.sheenColor.x, max(sh.sheenColor.y, sh.sheenColor.z));
    let sheenAtten = 1.0 - clamp(sh.sheen * sheenMax * 0.45, 0.0, 0.9);
    let sv = charlieD(nh, sh.sheenRough) / max(4.0 * (nl + nv - nl * nv), 0.1);
    diff = diff * sheenAtten + sh.sheenColor * (sh.sheen * sv);
  }
  if (sh.clearcoat > 0.0) {
    let nvCc = dot(sh.nCc, v);
    let nlCc = dot(sh.nCc, l);
    if (nvCc > 1e-4 && nlCc > 1e-4) {
      let nhCc = max(dot(sh.nCc, h), 0.0);
      let fc = sh.clearcoat * schlickScalar(0.04, vh);
      let hlCc = vec3<f32>(dot(h, sh.t1Cc), dot(h, sh.t2Cc), nhCc);
      let vlCc = vec3<f32>(dot(v, sh.t1Cc), dot(v, sh.t2Cc), nvCc);
      let llCc = vec3<f32>(dot(l, sh.t1Cc), dot(l, sh.t2Cc), nlCc);
      let coat = ggxDAniso(hlCc, sh.alphaCc, sh.alphaCc) * smithG1Aniso(vlCc, sh.alphaCc, sh.alphaCc) * smithG1Aniso(llCc, sh.alphaCc, sh.alphaCc) / max(4.0 * nvCc * nlCc, 1e-5);
      let ccRatio = min(nlCc / max(nl, 0.05), 4.0);
      let cAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, nvCc);
      diff = diff * cAtten;
      spec = spec * cAtten + vec3<f32>(fc * coat * ccRatio);
    } else {
      let cAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, nv);
      diff = diff * cAtten;
      spec = spec * cAtten;
    }
  }
  return BsdfSplit(diff, spec);
}

fn evalBsdf(sh: ShadeState, v: vec3<f32>, l: vec3<f32>) -> vec3<f32> {
  let nv = dot(sh.n, v);
  let nl = dot(sh.n, l);
  if (nv <= 1e-4 || nl <= 1e-4) {
    if (sh.subsurface > 0.0 && nv > 1e-4 && nl > -0.5) {
      let wrap = max((nl + 0.5) / 1.5, 0.0);
      let kdSss = vec3<f32>(1.0) - schlick(sh.f0, nv);
      return sh.base * kdSss * (sh.subsurface * (1.0 - sh.metal) * sh.ao * wrap * INV_PI);
    }
    return vec3<f32>(0.0);
  }
  let h = normalize(v + l);
  let nh = max(dot(sh.n, h), 0.0);
  let vh = max(dot(v, h), 0.0);
  let vl = vec3<f32>(dot(v, sh.t1), dot(v, sh.t2), nv);
  let ll = vec3<f32>(dot(l, sh.t1), dot(l, sh.t2), nl);
  let hl = vec3<f32>(dot(h, sh.t1), dot(h, sh.t2), nh);
  var f = schlick(sh.f0, vh);
  if (sh.irid > 0.0) {
    let iridCol = evalIridescence(vh, sh.iridIor, sh.iridThick);
    f = mix(f, max(f, iridCol), sh.irid);
  }
  let spec = f * sh.msComp * (ggxDAniso(hl, sh.ax, sh.ay) * smithG1Aniso(vl, sh.ax, sh.ay) * smithG1Aniso(ll, sh.ax, sh.ay) / max(4.0 * nv * nl, 1e-5));
  let kd = vec3<f32>(1.0) - schlick(sh.f0, nv);
  let sssFront = 1.0 - sh.subsurface * (1.0 / 6.0);
  var diff = sh.base * kd * ((1.0 - sh.metal) * sh.ao * sssFront * INV_PI);
  if (sh.sheen > 0.0) {
    let sheenMax = max(sh.sheenColor.x, max(sh.sheenColor.y, sh.sheenColor.z));
    let sheenAtten = 1.0 - clamp(sh.sheen * sheenMax * 0.45, 0.0, 0.9);
    let sv = charlieD(nh, sh.sheenRough) / max(4.0 * (nl + nv - nl * nv), 0.1);
    diff = diff * sheenAtten + sh.sheenColor * (sh.sheen * sv);
  }
  var res = diff + spec;
  if (sh.clearcoat > 0.0) {
    let nvCc = dot(sh.nCc, v);
    let nlCc = dot(sh.nCc, l);
    if (nvCc > 1e-4 && nlCc > 1e-4) {
      let nhCc = max(dot(sh.nCc, h), 0.0);
      let fc = sh.clearcoat * schlickScalar(0.04, vh);
      let hlCc = vec3<f32>(dot(h, sh.t1Cc), dot(h, sh.t2Cc), nhCc);
      let vlCc = vec3<f32>(dot(v, sh.t1Cc), dot(v, sh.t2Cc), nvCc);
      let llCc = vec3<f32>(dot(l, sh.t1Cc), dot(l, sh.t2Cc), nlCc);
      let coat = ggxDAniso(hlCc, sh.alphaCc, sh.alphaCc) * smithG1Aniso(vlCc, sh.alphaCc, sh.alphaCc) * smithG1Aniso(llCc, sh.alphaCc, sh.alphaCc) / max(4.0 * nvCc * nlCc, 1e-5);
      let ccRatio = min(nlCc / max(nl, 0.05), 4.0);
      res = res * (1.0 - sh.clearcoat * schlickScalar(0.04, nvCc)) + vec3<f32>(fc * coat * ccRatio);
    } else {
      res = res * (1.0 - sh.clearcoat * schlickScalar(0.04, nv));
    }
  }
  return res;
}

fn evalBsdfPdf(sh: ShadeState, v: vec3<f32>, l: vec3<f32>) -> f32 {
  let nv = dot(sh.n, v);
  let nl = dot(sh.n, l);
  if (nv <= 1e-4 || nl <= 1e-4) { return 0.0; }
  let h = normalize(v + l);
  let nh = max(dot(sh.n, h), 0.0);
  let vl = vec3<f32>(dot(v, sh.t1), dot(v, sh.t2), nv);
  let hl = vec3<f32>(dot(h, sh.t1), dot(h, sh.t2), nh);
  let specPdf = ggxDAniso(hl, sh.ax, sh.ay) * smithG1Aniso(vl, sh.ax, sh.ay) / max(4.0 * nv, 1e-5);
  var p = sh.ps * specPdf + max(1.0 - sh.ps - sh.pCc, 0.0) * nl * INV_PI;
  if (sh.pCc > 0.0) {
    let nvCc = dot(sh.nCc, v);
    let nlCc = dot(sh.nCc, l);
    if (nvCc > 1e-4 && nlCc > 1e-4) {
      let nhCc = max(dot(sh.nCc, h), 0.0);
      let hlCc = vec3<f32>(dot(h, sh.t1Cc), dot(h, sh.t2Cc), nhCc);
      let vlCc = vec3<f32>(dot(v, sh.t1Cc), dot(v, sh.t2Cc), nvCc);
      let ccPdf = ggxDAniso(hlCc, sh.alphaCc, sh.alphaCc) * smithG1Aniso(vlCc, sh.alphaCc, sh.alphaCc) / max(4.0 * nvCc, 1e-5);
      p += sh.pCc * ccPdf;
    }
  }
  return p;
}
`;

export const WGSL_LIGHT_BVH_LIB = /* wgsl */ `
struct LightBvhSample {
  idx: u32,
  pmf: f32,
  valid: u32,
};

fn loadLightTexel(idx: u32) -> vec4<f32> {
  return bitcast<vec4<f32>>(lightTreeBuf[U.megaLightOff.y + idx]);
}

fn cosSubClamped(cosA: f32, sinA: f32, cosB: f32, sinB: f32) -> f32 {
  return select(cosA * cosB + sinA * sinB, 1.0, cosA >= cosB);
}

fn angleSubClamped(cosA: f32, sinA: f32, cosB: f32, sinB: f32) -> vec2<f32> {
  if (cosA >= cosB) {
    return vec2<f32>(1.0, 0.0);
  }
  return vec2<f32>(
    cosA * cosB + sinA * sinB,
    max(sinA * cosB - cosA * sinB, 0.0)
  );
}

fn lightNodeImportance(nodeTexel: u32, pt: vec3<f32>, n: vec3<f32>, hasSss: bool) -> f32 {
  let t0 = loadLightTexel(nodeTexel);
  let energy = t0.w;
  if (!(energy > 0.0)) { return 0.0; }

  let t1 = loadLightTexel(nodeTexel + 1u);
  let t2 = loadLightTexel(nodeTexel + 2u);
  let t3 = loadLightTexel(nodeTexel + 3u);

  let bmin = t0.xyz;
  let bmax = t1.xyz;
  let center = (bmin + bmax) * 0.5;
  let halfExt = (bmax - bmin) * 0.5;
  let bRad = length(halfExt) + 1e-4;
  let toC = center - pt;
  let dist = length(toC);
  let dEff = max(dist - bRad, max(0.5 * bRad, 0.1));

  var fSurf: f32 = 1.0;
  var fEmit: f32 = 1.0;
  if (dist > bRad * 1.001) {
    let invD = 1.0 / dist;
    let dir = toC * invD;
    let sinRaw = clamp(bRad * invD, 0.0, 1.0);
    let cosRaw = sqrt(max(0.0, 1.0 - sinRaw * sinRaw));
    let sinThetaU = min(1.0, sinRaw + 0.005 * cosRaw);
    let cosThetaU = sqrt(max(0.0, 1.0 - sinThetaU * sinThetaU));

    if (!hasSss) {
      let cosThetaI = clamp(dot(dir, n), -1.0, 1.0);
      let sinThetaI = sqrt(max(0.0, 1.0 - cosThetaI * cosThetaI));
      fSurf = max(cosSubClamped(cosThetaI, sinThetaI, cosThetaU, sinThetaU), 0.0);
    }

    let cosThetaE = t2.w;
    if (cosThetaE >= -0.999) {
      let cosThetaO = t1.w;
      let sinThetaO = t3.z;
      let cosTheta = clamp(dot(t2.xyz, -dir), -1.0, 1.0);
      let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
      let step1 = angleSubClamped(cosTheta, sinTheta, cosThetaO, sinThetaO);
      let cosPrime = cosSubClamped(step1.x, step1.y, cosThetaU, sinThetaU);
      fEmit = select(0.0, max(cosPrime, 0.05), cosPrime > cosThetaE);
    }
  }
  return (energy * fSurf * fEmit) / (dEff * dEff);
}

fn lightBranchProbLeft(impL: f32, impR: f32, eL: f32, eR: f32) -> f32 {
  let impSum = impL + impR;
  if (impSum > 1e-20) {
    return impL / impSum;
  }
  let eSum = eL + eR;
  return select(0.5, eL / eSum, eSum > 1e-20);
}

fn sampleLightBvhTree(rootTexel: u32, pt: vec3<f32>, n: vec3<f32>, hasSss: bool, uIn: f32) -> LightBvhSample {
  if (rootTexel < 2u) { return LightBvhSample(0u, 1.0, 0u); }
  var nodeIdx: u32 = 0u;
  var pmf: f32 = 1.0;
  var u = clamp(uIn, 0.0, 0.9999999);

  for (var step: u32 = 0u; step < 32u; step += 1u) {
    let nt = rootTexel + nodeIdx * 4u;
    let t3 = loadLightTexel(nt + 3u);
    let dataIdx = u32(round(t3.x));
    let leafCount = u32(round(t3.y));
    if (leafCount > 0u) {
      if (leafCount == 1u) {
        return LightBvhSample(dataIdx, pmf, select(0u, 1u, pmf > 0.0));
      }
      for (var k: u32 = 0u; k < leafCount; k += 1u) {
        let le = loadLightTexel(dataIdx + k);
        if (u <= le.y || k + 1u == leafCount) {
          let finalPmf = pmf * le.z;
          return LightBvhSample(u32(round(le.x)), finalPmf, select(0u, 1u, finalPmf > 0.0));
        }
      }
      return LightBvhSample(0u, 1.0, 0u);
    }

    let leftIdx = nodeIdx + 1u;
    let rightIdx = dataIdx;
    let leftTexel = rootTexel + leftIdx * 4u;
    let rightTexel = rootTexel + rightIdx * 4u;
    let impL = lightNodeImportance(leftTexel, pt, n, hasSss);
    let impR = lightNodeImportance(rightTexel, pt, n, hasSss);
    let eL = loadLightTexel(leftTexel).w;
    let eR = loadLightTexel(rightTexel).w;
    let pLeft = lightBranchProbLeft(impL, impR, eL, eR);

    if (pLeft > 0.0 && (u < pLeft || pLeft >= 1.0)) {
      pmf *= pLeft;
      u = clamp(u / pLeft, 0.0, 0.9999999);
      nodeIdx = leftIdx;
    } else {
      let pRight = max(1.0 - pLeft, 1e-20);
      pmf *= pRight;
      u = clamp((u - pLeft) / pRight, 0.0, 0.9999999);
      nodeIdx = rightIdx;
    }
  }
  return LightBvhSample(0u, 1.0, 0u);
}

fn sampleAnalyticLightBvh(pt: vec3<f32>, n: vec3<f32>, hasSss: bool, uIn: f32) -> LightBvhSample {
  let h0 = loadLightTexel(0u);
  let h1 = loadLightTexel(1u);
  let analyticRoot = u32(round(h0.x));
  let analyticCount = u32(round(h0.y));
  let distantOff = u32(round(h0.z));
  let distantCount = u32(round(h0.w));
  let distantTotalIrrad = h1.z;
  let hasLocal = analyticRoot >= 2u && analyticCount > 0u;
  let hasDistant = distantOff >= 2u && distantCount > 0u && distantTotalIrrad > 0.0;
  if (!hasLocal && !hasDistant) {
    return LightBvhSample(0u, 1.0, 0u);
  }

  var u = clamp(uIn, 0.0, 0.9999999);
  var domainProb: f32 = 1.0;
  var pickDistant = !hasLocal;

  if (hasLocal && hasDistant) {
    let impLocal = lightNodeImportance(analyticRoot, pt, n, hasSss);
    let impDistant = 4.0 * PI * distantTotalIrrad;
    let pDistant = select(1.0, clamp(impDistant / (impDistant + impLocal), 0.02, 0.98), impLocal > 0.0);
    if (u < pDistant) {
      pickDistant = true;
      domainProb = pDistant;
      u = clamp(u / pDistant, 0.0, 0.9999999);
    } else {
      pickDistant = false;
      domainProb = max(1.0 - pDistant, 1e-20);
      u = clamp((u - pDistant) / domainProb, 0.0, 0.9999999);
    }
  }

  if (pickDistant) {
    for (var i: u32 = 0u; i < distantCount; i += 1u) {
      let de = loadLightTexel(distantOff + i);
      if (u <= de.y || i + 1u == distantCount) {
        let finalPmf = domainProb * de.z;
        return LightBvhSample(u32(round(de.x)), finalPmf, select(0u, 1u, finalPmf > 0.0));
      }
    }
    return LightBvhSample(0u, 1.0, 0u);
  }

  let res = sampleLightBvhTree(analyticRoot, pt, n, hasSss, u);
  if (res.valid == 0u) { return res; }
  return LightBvhSample(res.idx, res.pmf * domainProb, 1u);
}

fn sampleEmissiveLightBvh(pt: vec3<f32>, n: vec3<f32>, hasSss: bool, uIn: f32) -> LightBvhSample {
  let h1 = loadLightTexel(1u);
  let emissiveRoot = u32(round(h1.x));
  return sampleLightBvhTree(emissiveRoot, pt, n, hasSss, uIn);
}

fn evalEmissiveLightBvhPdf(emEntryIdx: u32, pt: vec3<f32>, n: vec3<f32>, hasSss: bool, area: f32) -> f32 {
  let h1 = loadLightTexel(1u);
  let emissiveRoot = u32(round(h1.x));
  let entryOff = u32(round(h1.y));
  if (emissiveRoot < 2u || entryOff < 2u) { return 0.0; }

  let entry = loadLightTexel(entryOff + emEntryIdx);
  let trail = (u32(round(entry.x)) & 0xFFFFu) | ((u32(round(entry.y)) & 0xFFFFu) << 16u);
  let leafRelPmf = entry.z;
  var nodeIdx: u32 = 0u;
  var pmf: f32 = 1.0;

  for (var depth: u32 = 0u; depth < 30u; depth += 1u) {
    let nt = emissiveRoot + nodeIdx * 4u;
    let t3 = loadLightTexel(nt + 3u);
    let dataIdx = u32(round(t3.x));
    let leafCount = u32(round(t3.y));
    if (leafCount > 0u) {
      return (pmf * leafRelPmf) / max(area, 1e-9);
    }
    let leftIdx = nodeIdx + 1u;
    let rightIdx = dataIdx;
    let leftTexel = emissiveRoot + leftIdx * 4u;
    let rightTexel = emissiveRoot + rightIdx * 4u;
    let impL = lightNodeImportance(leftTexel, pt, n, hasSss);
    let impR = lightNodeImportance(rightTexel, pt, n, hasSss);
    let eL = loadLightTexel(leftTexel).w;
    let eR = loadLightTexel(rightTexel).w;
    let pLeft = lightBranchProbLeft(impL, impR, eL, eR);
    let goRight = ((trail >> depth) & 1u) != 0u;
    if (goRight) {
      pmf *= max(1.0 - pLeft, 0.0);
      nodeIdx = rightIdx;
    } else {
      pmf *= max(pLeft, 0.0);
      nodeIdx = leftIdx;
    }
  }
  let leafNt = emissiveRoot + nodeIdx * 4u;
  if (u32(round(loadLightTexel(leafNt + 3u).y)) > 0u) {
    return (pmf * leafRelPmf) / max(area, 1e-9);
  }
  return 0.0;
}
`;

export const WGSL_SHADOW_TERMINATOR_LIB = /* wgsl */ `
fn shadowTerminatorFactor(ng: vec3<f32>, ns: vec3<f32>, wi: vec3<f32>) -> f32 {
  let cosNgNs = clamp(dot(ng, ns), 1e-4, 1.0);
  let cosNgWi = max(dot(ng, wi), 0.0);
  let cosNsWi = dot(ns, wi);
  let d = clamp(cosNgWi / max(max(cosNsWi, 1e-6) * cosNgNs, 1e-6), 0.0, 1.0);
  let g = select(0.0, -d * d + 2.0 * d, cosNsWi > 0.0);
  return select(g, 1.0, cosNgNs >= 0.9999 && cosNsWi > 0.0 && cosNgWi > 0.0);
}

fn shadowTerminatorOffset(
  pt: vec3<f32>, ng: vec3<f32>,
  p0W: vec3<f32>, p1W: vec3<f32>, p2W: vec3<f32>,
  n0W: vec3<f32>, n1W: vec3<f32>, n2W: vec3<f32>,
  w0: f32, u: f32, v: f32
) -> vec3<f32> {
  let c0 = max(-dot(pt - p0W, n0W), 0.0) * (w0 * 0.5);
  let c1 = max(-dot(pt - p1W, n1W), 0.0) * (u * 0.5);
  let c2 = max(-dot(pt - p2W, n2W), 0.0) * (v * 0.5);
  let off = n0W * c0 + n1W * c1 + n2W * c2;
  return select(vec3<f32>(0.0), off, dot(off, ng) > 0.0);
}
`;

export const WGSL_SSS_MATH_LIB = /* wgsl */ `
fn sssBuildBasis(n: vec3<f32>) -> mat2x3<f32> {
  let signVal = select(-1.0, 1.0, n.z >= 0.0);
  let a = -1.0 / (signVal + n.z);
  let b = n.x * n.y * a;
  let t1 = vec3<f32>(1.0 + signVal * n.x * n.x * a, signVal * b, -signVal * n.x);
  let t2 = vec3<f32>(b, signVal + n.y * n.y * a, -n.y);
  return mat2x3<f32>(t1, t2);
}

fn sssChiangSingleScatter(aIn: f32, g: f32) -> f32 {
  let a = clamp(aIn, 0.0, 0.9999);
  let disc = max(0.0, 9.59217 + 41.6808 * a + 17.7126 * a * a);
  let s = max(0.0, 4.09712 + 4.20863 * a - sqrt(disc));
  let alphaIso = clamp(1.0 - s * s, 0.0, 0.9999);
  if (abs(g) <= 1e-5) { return min(0.9995, alphaIso); }
  let denom = max(1e-4, 1.0 - g * (1.0 - alphaIso));
  return clamp(alphaIso / denom, 0.0, 0.9995);
}

fn sssChiangAlbedoVec(base: vec3<f32>, gIn: f32) -> vec3<f32> {
  let g = clamp(gIn, -0.85, 0.85);
  return vec3<f32>(
    sssChiangSingleScatter(base.x, g),
    sssChiangSingleScatter(base.y, g),
    sssChiangSingleScatter(base.z, g)
  );
}

fn sssSampleHenyeyGreenstein(dirIn: vec3<f32>, gIn: f32, u: vec2<f32>) -> vec3<f32> {
  let g = clamp(gIn, -0.85, 0.85);
  var cosTheta: f32 = 0.0;
  if (abs(g) < 1e-4) {
    cosTheta = 1.0 - 2.0 * u.x;
  } else {
    let sqrTerm = (1.0 - g * g) / max(1.0 - g + 2.0 * g * u.x, 1e-6);
    cosTheta = (1.0 + g * g - sqrTerm * sqrTerm) / (2.0 * g);
  }
  let sinTheta = sqrt(max(0.0, 1.0 - cosTheta * cosTheta));
  let phi = TWO_PI * u.y;
  let b = sssBuildBasis(dirIn);
  return normalize(b[0] * (sinTheta * cos(phi)) + b[1] * (sinTheta * sin(phi)) + dirIn * cosTheta);
}

fn sssResolveHitMat(h: HitInfo) -> u32 {
  var mIdx = loadTriGeom(h.tri).mat;
  if (U.miscF2.y >= 0.5 && h.inst != 0xFFFFFFFFu) {
    let iMeta = loadInstTexel(h.inst, 6u);
    let matOv = bitcast<u32>(iMeta.z);
    if (matOv != 0xFFFFFFFFu) { mIdx = matOv; }
  }
  return mIdx;
}
`;

export const WGSL_RANDOM_WALK_SSS_LIB = /* wgsl */ `
${WGSL_SSS_MATH_LIB}

struct SssWalkResult {
  throughput: vec3<f32>,
  hit: HitInfo,
  prevPt: vec3<f32>,
  stepDir: vec3<f32>,
  exitKind: u32, // 0u = absorbed/missed, 1u = closed boundary exit, 2u = thin open sheet exit
};

fn runRandomWalkSss(
  entryPt: vec3<f32>, entryNg: vec3<f32>, entryMat: u32,
  baseAlbedo: vec3<f32>, sssRadius: vec3<f32>, sssScale: f32, sssAniso: f32,
  tShut: f32, q: ptr<function, QmcSampler>
) -> SssWalkResult {
  var out = SssWalkResult(
    vec3<f32>(0.0),
    HitInfo(1e20, 0.0, 0.0, 0xFFFFFFFFu, 0xFFFFFFFFu),
    entryPt, -entryNg, 0u
  );
  let maxAbsP = max(abs(entryPt.x), max(abs(entryPt.y), abs(entryPt.z)));
  let eps = max(max(U.miscF2.x, 1e-5), maxAbsP * 2e-6);
  let g = clamp(sssAniso, -0.85, 0.85);
  let scale = max(sssScale, 1e-4);
  let rad = max(sssRadius * scale, vec3<f32>(1e-4));
  let alpha = sssChiangAlbedoVec(baseAlbedo, g);
  let sigmaT = vec3<f32>(1.0) / max(rad * (vec3<f32>(1.0) - g * alpha), vec3<f32>(1e-4));
  let sigmaS = alpha * sigmaT;

  let inN = -entryNg;
  let bIn = sssBuildBasis(inN);
  let uInit = qmc2D(q);
  let rCos = sqrt(uInit.x);
  let phi0 = TWO_PI * uInit.y;
  var dir = normalize(bIn[0] * (rCos * cos(phi0)) + bIn[1] * (rCos * sin(phi0)) + inN * sqrt(max(0.0, 1.0 - uInit.x)));
  var p = entryPt - entryNg * (eps * 3.0);
  var thrWalk = vec3<f32>(1.0);
  let maxWalkSteps = select(24u, 16u, U.dims.w < 3u);
  var step: u32 = 0u;

  while (step < maxWalkSteps) {
    let h = intersectBvh(p, dir, 1e20, tShut);
    if (step == 0u && (h.tri == 0xFFFFFFFFu || sssResolveHitMat(h) != entryMat)) {
      // O(1) thin open-sheet detection (flower petals, leaves, paper): front backscatter + back thin transmission
      let pTransmit = clamp(0.5 + 0.35 * g, 0.15, 0.85);
      if (qmc1D(q) < pTransmit) {
        let sigmaA = max((vec3<f32>(1.0) - alpha) * sigmaT, vec3<f32>(0.0));
        out.throughput = clamp(baseAlbedo, vec3<f32>(0.0), vec3<f32>(1.0)) * exp(-sigmaA * 0.005);
        out.stepDir = inN;
      } else {
        out.throughput = clamp(baseAlbedo, vec3<f32>(0.0), vec3<f32>(1.0));
        out.stepDir = entryNg;
      }
      out.prevPt = entryPt;
      out.exitKind = 2u;
      return out;
    }
    if (h.tri == 0xFFFFFFFFu) {
      return out;
    }

    var pChan = max(thrWalk, vec3<f32>(1e-4));
    pChan = pChan / (pChan.x + pChan.y + pChan.z);
    let uChan = qmc1D(q);
    var sigTc = sigmaT.z;
    if (uChan < pChan.x) { sigTc = sigmaT.x; }
    else if (uChan < pChan.x + pChan.y) { sigTc = sigmaT.y; }

    let uDist = clamp(qmc1D(q), 0.0, 0.999999);
    let tVol = -log(max(1.0 - uDist, 1e-7)) / max(sigTc, 1e-4);

    if (h.t <= tVol) {
      if (sssResolveHitMat(h) != entryMat) {
        return out;
      }
      let tr = exp(-sigmaT * h.t);
      let pdfExit = max(dot(pChan, tr), 1e-12);
      thrWalk = min(thrWalk * (tr / pdfExit), vec3<f32>(16.0));
      if (step == 0u) {
        thrWalk = thrWalk * clamp(baseAlbedo, vec3<f32>(0.0), vec3<f32>(1.0));
      }
      out.throughput = thrWalk;
      out.hit = h;
      out.prevPt = p;
      out.stepDir = dir;
      out.exitKind = 1u;
      return out;
    }

    let tr = exp(-sigmaT * tVol);
    let pdfScatter = max(dot(pChan, sigmaT * tr), 1e-12);
    thrWalk = min(thrWalk * ((sigmaS * tr) / pdfScatter), vec3<f32>(16.0));
    p = p + dir * tVol;

    if (step >= 4u) {
      let rrProb = clamp(max(thrWalk.x, max(thrWalk.y, thrWalk.z)), 0.05, 0.95);
      if (qmc1D(q) > rrProb) {
        return out;
      }
      thrWalk = min(thrWalk / rrProb, vec3<f32>(16.0));
    }

    let uHg = qmc2D(q);
    dir = sssSampleHenyeyGreenstein(dir, g, uHg);
    step += 1u;
  }

  return out;
}
`;

export const WGSL_VOLUME_LIB = /* wgsl */ `
struct VolumeUniforms {
  p0: vec4<f32>, // density, anisotropy, maxDist, heightFalloff
  p1: vec4<f32>, // albedo.rgb, baseHeight
  p2: vec4<f32>, // emission.rgb, noiseAmount
  p3: vec4<f32>, // boundsMin.xyz, noiseScale
  p4: vec4<f32>, // boundsMax.xyz, hasBounds
  p5: vec4<f32>,
  p6: vec4<f32>,
};

fn volPhaseHG(cosTheta: f32, gIn: f32) -> f32 {
  let g = clamp(gIn, -0.85, 0.85);
  let c = clamp(cosTheta, -1.0, 1.0);
  let denom = max(1e-5, 1.0 + g * g - 2.0 * g * c);
  return (1.0 - g * g) / (4.0 * PI * denom * sqrt(denom));
}

fn volHash3(ip: vec3<i32>) -> f32 {
  var h = u32(ip.x) * 374761393u + u32(ip.y) * 668265263u + u32(ip.z) * 2147483647u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return f32(h & 0x00FFFFFFu) / 16777216.0;
}

fn volNoise3(p: vec3<f32>) -> f32 {
  let pf = floor(p);
  let ip = vec3<i32>(i32(pf.x), i32(pf.y), i32(pf.z));
  let f = p - pf;
  let u = f * f * (vec3<f32>(3.0) - 2.0 * f);
  let n000 = volHash3(ip);
  let n100 = volHash3(ip + vec3<i32>(1, 0, 0));
  let n010 = volHash3(ip + vec3<i32>(0, 1, 0));
  let n110 = volHash3(ip + vec3<i32>(1, 1, 0));
  let n001 = volHash3(ip + vec3<i32>(0, 0, 1));
  let n101 = volHash3(ip + vec3<i32>(1, 0, 1));
  let n011 = volHash3(ip + vec3<i32>(0, 1, 1));
  let n111 = volHash3(ip + vec3<i32>(1, 1, 1));
  let nx00 = mix(n000, n100, u.x);
  let nx10 = mix(n010, n110, u.x);
  let nx01 = mix(n001, n101, u.x);
  let nx11 = mix(n011, n111, u.x);
  return mix(mix(nx00, nx10, u.y), mix(nx01, nx11, u.y), u.z);
}

fn volFbm3(p: vec3<f32>) -> f32 {
  let n1 = volNoise3(p);
  let n2 = volNoise3(p * 2.07 + vec3<f32>(13.7, -5.3, 7.1));
  let n3 = volNoise3(p * 4.19 + vec3<f32>(-21.1, 11.4, -9.8));
  return 0.55 * n1 + 0.30 * n2 + 0.15 * n3;
}

fn volEvalDensity(p: vec3<f32>) -> f32 {
  let maj = max(volU.p0.x, 0.0);
  if (maj <= 1e-6) { return 0.0; }
  let falloff = max(volU.p0.w, 0.0);
  let baseH = volU.p1.w;
  let hMod = select(1.0, exp(-falloff * max(0.0, p.y - baseH)), falloff > 0.0);
  let noiseAmt = clamp(volU.p2.w, 0.0, 1.0);
  var noiseMod: f32 = 1.0;
  if (noiseAmt > 1e-4) {
    let sc = max(volU.p3.w, 0.01);
    let fbm = volFbm3(p * sc);
    let shaped = smoothstep(0.18, 0.82, fbm);
    noiseMod = mix(1.0, shaped, noiseAmt);
  }
  return clamp(maj * hMod * noiseMod, 0.0, maj);
}

fn volIntersectDomain(ro: vec3<f32>, rd: vec3<f32>, tMax: f32) -> vec2<f32> {
  let capT = min(tMax, max(volU.p0.z, 0.1));
  if (volU.p4.w < 0.5) {
    return vec2<f32>(0.0, max(0.0, capT));
  }
  let safeRd = vec3<f32>(
    select(rd.x, select(1e-8, -1e-8, rd.x < 0.0), abs(rd.x) < 1e-8),
    select(rd.y, select(1e-8, -1e-8, rd.y < 0.0), abs(rd.y) < 1e-8),
    select(rd.z, select(1e-8, -1e-8, rd.z < 0.0), abs(rd.z) < 1e-8)
  );
  let invD = 1.0 / safeRd;
  let t0 = (volU.p3.xyz - ro) * invD;
  let t1 = (volU.p4.xyz - ro) * invD;
  let tSm = min(t0, t1);
  let tBg = max(t0, t1);
  let tNear = max(0.0, max(tSm.x, max(tSm.y, tSm.z)));
  let tFar = min(capT, min(tBg.x, min(tBg.y, tBg.z)));
  return vec2<f32>(tNear, tFar);
}

fn volShadowTransmittance(o: vec3<f32>, d: vec3<f32>, tLight: f32, tShut: f32, q: ptr<function, QmcSampler>) -> f32 {
  let tRay = select(tLight * 0.998, 1e19, tLight >= 1e19);
  let h = intersectBvh(o, d, tRay, tShut);
  if (h.tri != 0xFFFFFFFFu) {
    return 0.0;
  }
  let seg = volIntersectDomain(o, d, min(tLight, max(volU.p0.z, 0.1)));
  if (seg.y <= seg.x + 1e-5) { return 1.0; }
  let maj = max(volU.p0.x, 0.0);
  if (maj <= 1e-6) { return 1.0; }
  if (volU.p0.w <= 1e-5 && volU.p2.w <= 1e-4) {
    return exp(-maj * (seg.y - seg.x));
  }
  var t = seg.x;
  var tr: f32 = 1.0;
  var st: u32 = 0u;
  while (st < 32u) {
    let dt = -log(max(1.0 - qmc1D(q), 1e-7)) / maj;
    t += dt;
    if (t >= seg.y) { break; }
    let dLoc = volEvalDensity(o + d * t);
    tr *= clamp(1.0 - dLoc / maj, 0.0, 1.0);
    if (tr < 1e-4) { return 0.0; }
    st += 1u;
  }
  if (t < seg.y) {
    tr *= exp(-maj * (seg.y - t) * 0.5);
  }
  return tr;
}
`;
