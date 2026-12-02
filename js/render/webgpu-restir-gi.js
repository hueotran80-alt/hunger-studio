/**
 * Web Blender Studio - Unbiased Spatiotemporal ReSTIR GI (Ouyang 2021 + GRIS Pairwise MIS)
 * Implements Reservoir Resampling for multi-bounce indirect Global Illumination on the
 * WebGPU Cycles X Wavefront Path Tracing pipeline.
 *
 * Strict WebGPU 1.0 Core compliance:
 *   - Storage buffers per compute stage: wfGiCapture=8, temporal=7, spatial=6, shade=7, accum=5 (all <= 8)
 *   - Symmetric solid-angle Jacobian rejection D_{i<->q} eliminates corner fireflies with 0% bias
 *   - Reuses `restirSurf` (64 B/px) when paired with ReSTIR DI and supports independent or combined modes
 *
 * File: js/render/webgpu-restir-gi.js
 */

import {
  WGSL_CORE_STRUCTS,
  WGSL_QMC_LIB,
  WGSL_TEX_SAMPLING_LIB,
  WGSL_AABB_HELPER,
  WGSL_RAY_OCT_LIB,
  WGSL_INST_PREV_LIB,
  WGSL_BVH_TRAVERSAL_LIB,
  WGSL_SHADOW_TRANSMITTANCE_LIB,
  WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB,
  WGSL_PRINCIPLED_BSDF_LIB,
} from './webgpu-wgsl-core.js';
import { WGSL_SHADER_VM_META_LIB, WGSL_SHADER_VM_LIB } from './webgpu-shader-vm.js';
import {
  WGSL_RESTIR_APPROX_BSDF_LIB,
  WGSL_RESTIR_EXACT_HIT_LIB,
  makeRestirBgl,
  commonTexBglSpecs,
} from './webgpu-restir-di.js';

export const RESTIR_GI_RES_BYTES_PER_PIXEL = 48;    // 3 x vec4<f32> per bank (2 banks = 96 B/px)
export const RESTIR_GI_PREV_BYTES_PER_PIXEL = 96;   // 6 x vec4<f32> (sf0, sf1, sf2, r0, r1, r2)
export const RESTIR_GI_DIRECT_BYTES_PER_PIXEL = 16; // 1 x vec4<f32> (directRgb, alpha)
export const RESTIR_GI_PARAM_BYTES = 128;           // 8 x vec4

/**
 * Policy gate determining whether ReSTIR GI should run for the current frame.
 */
export function shouldEnableRestirGi({
  integrator = 'wavefront',
  restirGiOpt = 'auto',
  maxBounces = 5,
  aperture = 0,
  shutter = 0,
  pixelCount = 0,
  maxStorageBindingSize = 128 * 1024 * 1024,
  gpuTier = '',
} = {}) {
  if (integrator !== 'wavefront' || restirGiOpt === false) return false;
  const mb = Math.round(Number(maxBounces) || 0);
  if (mb < 2) return false;
  const nPix = Math.max(0, Number(pixelCount) || 0);
  const limit = Math.max(1, Number(maxStorageBindingSize) || (128 * 1024 * 1024));
  if (nPix > 0 && nPix * RESTIR_GI_PREV_BYTES_PER_PIXEL > limit) return false;
  if (restirGiOpt === true) return true;
  if (gpuTier === 'integrated' && nPix > 2_500_000) return false;
  if (Math.abs(Number(aperture) || 0) > 1e-5) return false;
  if (Math.abs(Number(shutter) || 0) > 1e-4) return false;
  return true;
}

/**
 * Evaluates exact solid-angle Jacobian |d_omega_dst / d_omega_src| with symmetric
 * shift-domain acceptance D_{dst<->src} matching `evalGiJacobian` in WGSL.
 */
export function evalGiJacobianCpu(xDst, xSrc, xS, nS, maxJacobian = 10.0, minDist = 1e-3) {
  if (!xDst || !xSrc || !xS || !nS) return { valid: false, jacobian: 0 };
  const dx0 = xDst[0] - xS[0];
  const dy0 = xDst[1] - xS[1];
  const dz0 = xDst[2] - xS[2];
  const dDst2 = dx0 * dx0 + dy0 * dy0 + dz0 * dz0;

  const dx1 = xSrc[0] - xS[0];
  const dy1 = xSrc[1] - xS[1];
  const dz1 = xSrc[2] - xS[2];
  const dSrc2 = dx1 * dx1 + dy1 * dy1 + dz1 * dz1;

  if (!(dDst2 > minDist * minDist && dSrc2 > minDist * minDist)) {
    return { valid: false, jacobian: 0 };
  }
  const dDst = Math.sqrt(dDst2);
  const dSrc = Math.sqrt(dSrc2);
  const cosDst = (dx0 * nS[0] + dy0 * nS[1] + dz0 * nS[2]) / dDst;
  const cosSrc = (dx1 * nS[0] + dy1 * nS[1] + dz1 * nS[2]) / dSrc;
  if (!(cosDst > 0.05 && cosSrc > 0.05)) {
    return { valid: false, jacobian: 0 };
  }

  const J = (cosDst / cosSrc) * (dSrc2 / dDst2);
  const mj = Math.max(1.0, Number(maxJacobian) || 10.0);
  if (!(Number.isFinite(J) && J >= (1.0 / mj) && J <= mj)) {
    return { valid: false, jacobian: 0 };
  }
  return { valid: true, jacobian: J };
}

/**
 * Pure-JS reference implementation of Jacobian-aware GRIS Pairwise MIS for ReSTIR GI,
 * mirroring `RESTIR_GI_TEMPORAL_WGSL` and `RESTIR_GI_SPATIAL_WGSL` for unbiasedness tests.
 */
export function combineGiPairwiseMisCpu({ canonical, neighbors, evalTargetVis, evalJacobian, rng }) {
  const K = neighbors?.length || 0;
  const mc = Math.max(0, Number(canonical?.M) || 0);
  if (K === 0) {
    return {
      y: canonical?.y ?? null,
      W: canonical?.W || 0,
      M: mc,
      pHat: canonical?.pHat || 0,
    };
  }

  let wTot = mc;
  for (let i = 0; i < K; i++) {
    wTot += Math.max(0, Number(neighbors[i]?.M) || 0);
  }
  if (!(wTot > 0)) {
    return { y: null, W: 0, M: 0, pHat: 0 };
  }

  const mcPerK = mc / K;
  let mCanon = 0;
  let wSum = 0;
  let selY = canonical?.y ?? null;
  let selPHat = Number(canonical?.pHat) || 0;
  let mOut = mc;

  for (let i = 0; i < K; i++) {
    const n = neighbors[i];
    const mi = Math.max(0, Number(n?.M) || 0);
    mOut += mi;
    const pairScale = (mi + mcPerK) / wTot;

    const nW = Number(n?.W) || 0;
    const nPHat = Number(n?.pHat) || 0;
    if (nW > 0 && nPHat > 0 && n?.y != null && mi > 0) {
      const jToC = evalJacobian(-1, n.id, n.y);
      const pCanonAtNi = jToC?.valid ? Math.max(0, Number(evalTargetVis(-1, n.y)) || 0) : 0;
      if (pCanonAtNi > 0 && jToC.jacobian > 0) {
        const pNbrAtNi = Math.max(0, Number(evalTargetVis(n.id, n.y)) || 0);
        if (pNbrAtNi > 0) {
          const pMoved = pCanonAtNi * jToC.jacobian;
          const denom = mi * pNbrAtNi + mcPerK * pMoved;
          const m_i = denom > 0 ? (mi * pNbrAtNi / denom) * pairScale : 0;
          const w_i = m_i * pMoved * nW;
          if (w_i > 0 && Number.isFinite(w_i)) {
            wSum += w_i;
            if (rng() * wSum < w_i) {
              selY = n.y;
              selPHat = pCanonAtNi;
            }
          }
        }
      }
    }

    const cW = Number(canonical?.W) || 0;
    const cPHat = Number(canonical?.pHat) || 0;
    if (cW > 0 && cPHat > 0 && canonical?.y != null && mi > 0) {
      const jToI = evalJacobian(n.id, -1, canonical.y);
      const pNbrAtC = jToI?.valid ? Math.max(0, Number(evalTargetVis(n.id, canonical.y)) || 0) : 0;
      const denomC = pNbrAtC > 0 ? (mi * pNbrAtC * jToI.jacobian + mcPerK * cPHat) : (mcPerK * cPHat);
      mCanon += denomC > 0 ? (mcPerK * cPHat / denomC) * pairScale : pairScale;
    } else {
      mCanon += pairScale;
    }
  }

  const cW = Number(canonical?.W) || 0;
  const cPHat = Number(canonical?.pHat) || 0;
  if (cW > 0 && cPHat > 0 && canonical?.y != null) {
    const w_c = mCanon * cPHat * cW;
    if (w_c > 0 && Number.isFinite(w_c)) {
      wSum += w_c;
      if (rng() * wSum < w_c) {
        selY = canonical.y;
        selPHat = cPHat;
      }
    }
  }

  const outW = (selPHat > 1e-12 && wSum > 0) ? (wSum / selPHat) : 0;
  return {
    y: selY,
    W: Number.isFinite(outW) ? outW : 0,
    M: mOut,
    pHat: outW > 0 ? selPHat : 0,
  };
}

const WGSL_RESTIR_GI_PARAM_STRUCT = /* wgsl */ `
struct RestirGiParams {
  prevOrigin: vec4<f32>, // xyz, isOrtho
  prevFwd: vec4<f32>,    // xyz, rLen2
  prevRight: vec4<f32>,  // xyz, uLen2
  prevUp: vec4<f32>,     // xyz, fLen2
  p0: vec4<u32>,         // sampleIdx, passIdx, flags (1=initPixel,2=hasPrev,4=savePrev,8=srcBank,16=isFinal), frameSeed
  p1: vec4<u32>,         // spatialNeighbors, spatialRadiusPx, maxBounces, unused
  p2: vec4<f32>,         // maxTemporalM, maxJacobian, pad2, pad3
  p3: vec4<u32>,         // pad0, pad1, pad2, pad3
};
`;

const WGSL_RESTIR_GI_MATH_LIB = /* wgsl */ `
${WGSL_RESTIR_APPROX_BSDF_LIB}

fn evalGiTargetPdf(surf: RestirSurf, xS: vec3<f32>, nS: vec3<f32>, lo: vec3<f32>) -> f32 {
  if (surf.sf0.w <= 0.0) { return 0.0; }
  let pt = surf.sf0.xyz;
  let ng = decodeOctNormalF32(surf.sf2.z);
  let hitEps = rayOriginEps(pt, max(U.miscF2.x, 1e-5));
  let origin = pt + ng * hitEps;
  let to = xS - origin;
  let d2 = dot(to, to);
  if (!(d2 > 1e-8)) { return 0.0; }
  let dist = sqrt(d2);
  let wi = to / dist;
  let cosPhi = dot(nS, -wi);
  if (cosPhi <= 1e-4) { return 0.0; }

  let shN = surf.sf1.xyz;
  let sfMeta = bitcast<u32>(surf.sf1.w);
  let hasSss = (sfMeta & 1u) != 0u;
  let cosS = dot(shN, wi);
  let minCos = select(0.0, -0.5, hasSss);
  if (cosS <= minCos) { return 0.0; }

  let bsdfVal = evalApproxBsdfFromSurf(surf, wi);
  let effCos = select(1.0, cosS, cosS > 0.0);
  let loSafe = max(lo, vec3<f32>(0.0));
  let loLum = dot(loSafe, vec3<f32>(0.2126, 0.7152, 0.0722));
  let contrib = bsdfVal * loSafe * effCos;
  let p = max(dot(contrib, vec3<f32>(0.2126, 0.7152, 0.0722)), loLum * effCos * 1e-5);
  return select(0.0, p, p > 0.0 && p < 1e20);
}

fn evalGiJacobian(xDst: vec3<f32>, xSrc: vec3<f32>, xS: vec3<f32>, nS: vec3<f32>, maxJac: f32) -> vec2<f32> {
  let dVec0 = xDst - xS;
  let dVec1 = xSrc - xS;
  let dDst2 = dot(dVec0, dVec0);
  let dSrc2 = dot(dVec1, dVec1);
  if (!(dDst2 > 1e-6 && dSrc2 > 1e-6)) { return vec2<f32>(0.0, 0.0); }
  let dDst = sqrt(dDst2);
  let dSrc = sqrt(dSrc2);
  let cosDst = dot(nS, dVec0 / dDst);
  let cosSrc = dot(nS, dVec1 / dSrc);
  if (!(cosDst > 0.05 && cosSrc > 0.05)) { return vec2<f32>(0.0, 0.0); }
  let jac = (cosDst / cosSrc) * (dSrc2 / dDst2);
  let mj = max(1.0, maxJac);
  let valid = (jac >= (1.0 / mj)) && (jac <= mj) && (jac > 0.0) && (jac < 1e20);
  return vec2<f32>(select(0.0, 1.0, valid), select(0.0, jac, valid));
}
`;

const WGSL_RESTIR_GI_VIS_LIB = /* wgsl */ `
fn evalGiVis(surf: RestirSurf, xS: vec3<f32>, nS: vec3<f32>, tShut: f32) -> f32 {
  if (surf.sf0.w <= 0.0) { return 0.0; }
  let pt = surf.sf0.xyz;
  let shN = surf.sf1.xyz;
  let sfMeta = bitcast<u32>(surf.sf1.w);
  let hasSss = (sfMeta & 1u) != 0u;
  let ng = decodeOctNormalF32(surf.sf2.z);
  let sceneEps = max(U.miscF2.x, 1e-5);
  let hitEps = rayOriginEps(pt, sceneEps);
  let origin = pt + ng * hitEps;
  let originBack = pt - ng * hitEps;
  let to = xS - origin;
  let d2 = dot(to, to);
  if (!(d2 > 1e-8)) { return 0.0; }
  let dist = sqrt(d2);
  let wi = to / dist;
  let cosPhi = dot(nS, -wi);
  if (cosPhi <= 1e-4) { return 0.0; }
  let cosS = dot(shN, wi);
  let minCos = select(0.0, -0.5, hasSss);
  if (cosS <= minCos) { return 0.0; }

  let shOrg = select(originBack, origin, cosS > 0.0);
  let toXs = xS - shOrg;
  let shDist = length(toXs);
  if (!(shDist > 1e-5)) { return 0.0; }
  let xsEps = rayOriginEps(xS, sceneEps);
  let tmax = max(min(shDist * 0.998, max(shDist - xsEps * 2.0, shDist * 0.99)), 1e-5);
  let trSh = shadowTransmittance(shOrg, toXs / shDist, tmax, tShut);
  return select(0.0, 1.0, max(trSh.x, max(trSh.y, trSh.z)) > 1e-6);
}
`;

// ─── Stage 1 (per-tile after Wavefront bounces): Canonical GI Capture -> Screen Buffers (8 storage buffers) ───
export const WF_GI_CAPTURE_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}

struct WfStep {
  p0: vec4<u32>, // sampleIdx, bounce, tileStart, tileCount
  p1: vec4<u32>, // waveCap, readBank, modeFlags, shadowBankOrReset
};

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read_write> gbuf: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read> stateBuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read> wfPool: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> restirRes: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> restirSurf: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> giRes: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> giDirect: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read> materials: array<vec4<f32>>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_RAY_OCT_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${WGSL_RESTIR_GI_MATH_LIB}

fn writeInvalidGiCapture(pixelIdx: u32) {
  let sb = pixelIdx * 4u;
  restirSurf[sb] = vec4<f32>(0.0);
  restirSurf[sb + 1u] = vec4<f32>(0.0);
  restirSurf[sb + 2u] = vec4<f32>(0.0);
  restirSurf[sb + 3u] = vec4<f32>(0.0);
  let rb = pixelIdx * 3u;
  giRes[rb] = vec4<f32>(0.0);
  giRes[rb + 1u] = vec4<f32>(0.0);
  giRes[rb + 2u] = vec4<f32>(0.0);
}

@compute @workgroup_size(64)
fn wfGiCaptureMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let w = U.dims.x;
  let h = U.dims.y;
  let pixelIdx = wfStep.p0.z + slotIdx;
  if (pixelIdx >= w * h) { return; }

  let prevSt = stateBuf[pixelIdx];
  if (prevSt.w >= 0.5) {
    writeInvalidGiCapture(pixelIdx);
    return;
  }

  let C = wfStep.p1.x;
  let ps1 = wfPool[4u * C + slotIdx * 4u + 1u];
  var diRad = vec3<f32>(0.0);
  if ((U.chunk.w & 1u) != 0u) {
    let dirBank = (U.chunk.w >> 1u) & 1u;
    diRad = restirRes[dirBank * (w * h * 2u) + pixelIdx * 2u].rgb;
  }

  // Accumulate unnormalized geometric/albedo/normal/roughness AOVs across samples
  let aBase = 8u * C + slotIdx * 4u;
  let a1 = wfPool[aBase + 1u];
  if (a1.w > 0.5) {
    let gb = pixelIdx * 4u;
    let a0 = wfPool[aBase];
    let a2 = wfPool[aBase + 2u];
    let a3 = wfPool[aBase + 3u];
    let pg0 = gbuf[gb];
    let pg1 = gbuf[gb + 1u];
    let pg2 = gbuf[gb + 2u];
    let pg3 = gbuf[gb + 3u];
    gbuf[gb] = vec4<f32>(pg0.rgb + a0.rgb, pg0.w + a0.w);
    gbuf[gb + 1u] = vec4<f32>(pg1.rgb + a1.rgb, pg1.w + 1.0);
    gbuf[gb + 2u] = vec4<f32>(pg2.xyz + a2.xyz, select(pg2.w, a2.w, a2.w >= -1.5));
    gbuf[gb + 3u] = vec4<f32>(pg3.x, pg3.y, pg3.z, pg3.w + a3.x);
  }

  let giBase = 12u * C + slotIdx * 8u;
  let sf0 = wfPool[giBase];
  let sf1 = wfPool[giBase + 1u];
  let sf2 = wfPool[giBase + 2u];
  let sf3 = wfPool[giBase + 3u];
  let xsNs = wfPool[giBase + 4u];
  let g5 = wfPool[giBase + 5u];
  let g6 = wfPool[giBase + 6u];
  let giState = bitcast<u32>(g6.z);

  if (giState == 0u || sf0.w <= 0.0) {
    writeInvalidGiCapture(pixelIdx);
    giDirect[pixelIdx] = vec4<f32>(ps1.rgb + diRad, ps1.a);
    return;
  }

  let sb = pixelIdx * 4u;
  restirSurf[sb] = sf0;
  restirSurf[sb + 1u] = sf1;
  restirSurf[sb + 2u] = sf2;
  restirSurf[sb + 3u] = sf3;

  let rb = pixelIdx * 3u;
  let tShut = g6.y;
  if (giState != 2u) {
    // Sky miss, pure-emissive hit, or specular/glass secondary surface: kept in giDirect, empty canonical GI reservoir (M=1)
    giRes[rb] = vec4<f32>(0.0);
    giRes[rb + 1u] = vec4<f32>(0.0);
    giRes[rb + 2u] = vec4<f32>(0.0, 1.0, tShut, 0.0);
    giDirect[pixelIdx] = vec4<f32>(ps1.rgb + diRad, ps1.a);
    return;
  }

  var lo = vec3<f32>(
    select(0.0, ps1.x, ps1.x >= 0.0 && ps1.x < 1e20),
    select(0.0, ps1.y, ps1.y >= 0.0 && ps1.y < 1e20),
    select(0.0, ps1.z, ps1.z >= 0.0 && ps1.z < 1e20)
  );
  let savedDirect = g5.xyz;
  let alphaPassProb = max(g5.w, 1e-4);
  let pEff = g6.x * alphaPassProb;
  let surf = RestirSurf(sf0, sf1, sf2, sf3);
  let nS = decodeOctNormalF32(xsNs.w);
  let pHat = evalGiTargetPdf(surf, xsNs.xyz, nS, lo);
  var wInit = select(0.0, 1.0 / pEff, pEff > 1e-10 && pHat > 0.0);
  if (!(wInit > 0.0 && wInit < 1e20)) {
    wInit = 0.0;
    lo = vec3<f32>(0.0);
  }

  giRes[rb] = xsNs;
  giRes[rb + 1u] = vec4<f32>(lo, select(0.0, pHat, wInit > 0.0));
  giRes[rb + 2u] = vec4<f32>(wInit, 1.0, tShut, bitcast<f32>(select(0u, 1u, wInit > 0.0)));
  giDirect[pixelIdx] = vec4<f32>(savedDirect + diRad, ps1.a);
}
`;

// ─── Stage 2: Current-Epoch Jacobian-Aware Temporal Pairwise MIS Reuse (7 storage buffers) ───
export const RESTIR_GI_TEMPORAL_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_RESTIR_GI_PARAM_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> restirSurf: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> giRes: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> giPrev: array<vec4<f32>>;
@group(0) @binding(8) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(9) var texArr0: texture_2d_array<f32>;
@group(0) @binding(10) var atlasSampler: sampler;
@group(0) @binding(11) var prevTriTex: texture_2d<f32>;
@group(0) @binding(12) var texArr1: texture_2d_array<f32>;
@group(0) @binding(13) var texArr2: texture_2d_array<f32>;
@group(0) @binding(14) var clampSampler: sampler;
@group(0) @binding(15) var repeatClampSampler: sampler;
@group(0) @binding(16) var clampRepeatSampler: sampler;
@group(0) @binding(17) var instTex: texture_2d<f32>;
@group(0) @binding(18) var shaderVmTex: texture_2d<f32>;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_META_LIB}
${WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${WGSL_RESTIR_GI_MATH_LIB}
${WGSL_RESTIR_GI_VIS_LIB}

@group(1) @binding(0) var<uniform> G: RestirGiParams;

@compute @workgroup_size(8, 8)
fn restirGiTemporalMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let nPix = w * h;
  let srcBank = (G.p0.z >> 3u) & 1u;
  let dstBank = srcBank ^ 1u;
  let srcOff = srcBank * 3u * nPix + idx * 3u;
  let dstOff = dstBank * 3u * nPix + idx * 3u;

  let c0 = giRes[srcOff];
  let c1 = giRes[srcOff + 1u];
  let c2 = giRes[srcOff + 2u];

  let sb = idx * 4u;
  let sf0 = restirSurf[sb];
  let sf1 = restirSurf[sb + 1u];
  let sf2 = restirSurf[sb + 2u];
  let sf3 = restirSurf[sb + 3u];
  let hasPrev = (G.p0.z & 2u) != 0u;

  if (sf0.w <= 0.0 || !hasPrev) {
    giRes[dstOff] = c0;
    giRes[dstOff + 1u] = c1;
    giRes[dstOff + 2u] = c2;
    return;
  }

  let curSurf = RestirSurf(sf0, sf1, sf2, sf3);
  let curTShut = c2.z;

  // Motion-vector reprojection using per-vertex / per-instance previous transforms
  let hitTri = bitcast<u32>(sf3.x);
  let hitInst = bitcast<u32>(sf3.y);
  let hitU = sf3.z;
  let hitV = sf3.w;
  var prevWorldPt = sf0.xyz;
  if (hitTri < arrayLength(&triGeom)) {
    let tg = triGeom[hitTri];
    var instIsId = true;
    var instFlags: u32 = 0u;
    if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
      let iMeta = loadInstTexel(hitInst, 6u);
      instFlags = bitcast<u32>(iMeta.y);
      instIsId = (instFlags & 1u) != 0u;
    }
    if (instIsId) {
      if (U.extra.z != 0u) {
        let pv = loadPrevTri(hitTri);
        prevWorldPt = pv[0] + pv[1] * hitU + pv[2] * hitV;
      }
    } else if ((instFlags & 2u) != 0u) {
      let p0R = loadInstTexel(hitInst, 8u);
      let p1R = loadInstTexel(hitInst, 9u);
      let p2R = loadInstTexel(hitInst, 10u);
      let prevXf = Affine3x4(p0R, p1R, p2R);
      prevWorldPt = xformPoint(prevXf, tg.p0 + tg.e1 * hitU + tg.e2 * hitV);
    }
  }

  let rel = prevWorldPt - G.prevOrigin.xyz;
  var ndcX: f32 = -10.0;
  var ndcY: f32 = -10.0;
  var validProj = false;
  if (G.prevOrigin.w > 0.5) {
    ndcX = dot(rel, G.prevRight.xyz) / max(G.prevFwd.w, 1e-8);
    ndcY = dot(rel, G.prevUp.xyz) / max(G.prevRight.w, 1e-8);
    validProj = true;
  } else {
    let rLen2 = max(G.prevFwd.w, 1e-8);
    let uLen2 = max(G.prevRight.w, 1e-8);
    let f0 = G.prevFwd.xyz
      - G.prevRight.xyz * (dot(G.prevFwd.xyz, G.prevRight.xyz) / rLen2)
      - G.prevUp.xyz * (dot(G.prevFwd.xyz, G.prevUp.xyz) / uLen2);
    let f0Len2 = max(dot(f0, f0), 1e-8);
    let z = dot(rel, f0) / f0Len2;
    if (z > 1e-4) {
      let dRel = rel / z - G.prevFwd.xyz;
      ndcX = dot(dRel, G.prevRight.xyz) / rLen2;
      ndcY = dot(dRel, G.prevUp.xyz) / uLen2;
      validProj = true;
    }
  }

  let pxF = (ndcX * 0.5 + 0.5) * f32(w);
  let pyF = (0.5 - ndcY * 0.5) * f32(h);
  let pxi = i32(floor(pxF));
  let pyi = i32(floor(pyF));
  if (!validProj || pxi < 0 || pyi < 0 || pxi >= i32(w) || pyi >= i32(h)) {
    giRes[dstOff] = c0;
    giRes[dstOff + 1u] = c1;
    giRes[dstOff + 2u] = c2;
    return;
  }

  let pIdx = u32(pyi) * w + u32(pxi);
  let pb = pIdx * 6u;
  let ps0 = giPrev[pb];
  let ps1 = giPrev[pb + 1u];
  let ps2 = giPrev[pb + 2u];
  let pr0 = giPrev[pb + 3u];
  let pr1 = giPrev[pb + 4u];
  let pr2 = giPrev[pb + 5u];

  let curMeta = bitcast<u32>(sf1.w);
  let prevMeta = bitcast<u32>(ps1.w);
  let curMatId = curMeta >> 8u;
  let prevMatId = prevMeta >> 8u;
  let curHasSss = (curMeta & 1u) != 0u;
  let prevHasSss = (prevMeta & 1u) != 0u;
  let posOk = length(prevWorldPt - ps0.xyz) < max(0.05 * sf0.w, 0.05);
  let planeOk = abs(dot(prevWorldPt - ps0.xyz, sf1.xyz)) < max(0.03 * sf0.w, 0.02);
  let geomOk = ps0.w > 0.0 && prevMatId == curMatId && curHasSss == prevHasSss && dot(sf1.xyz, ps1.xyz) > 0.9 && posOk && planeOk;
  if (!geomOk) {
    giRes[dstOff] = c0;
    giRes[dstOff + 1u] = c1;
    giRes[dstOff + 2u] = c2;
    return;
  }

  let prevSurf = RestirSurf(ps0, ps1, ps2, vec4<f32>(0.0));
  let mc = max(c2.y, 0.0);
  let maxM = max(1.0, G.p2.x) * max(mc, 1.0);
  let mi = clamp(pr2.y, 0.0, maxM);
  let maxJac = max(1.0, G.p2.y);
  if (!(mc + mi > 0.0)) {
    giRes[dstOff] = c0;
    giRes[dstOff + 1u] = c1;
    giRes[dstOff + 2u] = c2;
    return;
  }

  var rng = pcgHash(idx ^ (G.p0.x * 2654435761u) ^ (G.p0.w * 1597334677u) ^ 0x6b2f1d9au);
  let cPHat = c1.w;
  let cW = c2.x;
  let cValid = (bitcast<u32>(c2.w) & 1u) != 0u && cW > 0.0 && cPHat > 0.0;

  let nW = pr2.x;
  let nPHat = pr1.w;
  let nValid = (bitcast<u32>(pr2.w) & 1u) != 0u && nW > 0.0 && nPHat > 0.0 && mi > 0.0;
  let prevTShut = pr2.z;

  var wSum: f32 = 0.0;
  var selR0 = c0;
  var selLo = c1.xyz;
  var selPHat = cPHat;
  var selValid: u32 = select(0u, 1u, cValid);

  if (nValid) {
    let pNs = decodeOctNormalF32(pr0.w);
    let jacC = evalGiJacobian(curSurf.sf0.xyz, prevSurf.sf0.xyz, pr0.xyz, pNs, maxJac);
    if (jacC.x > 0.5) {
      let pCanonAtN = evalGiTargetPdf(curSurf, pr0.xyz, pNs, pr1.xyz)
        * evalGiVis(curSurf, pr0.xyz, pNs, curTShut);
      if (pCanonAtN > 0.0) {
        let pPrevAtN = evalGiTargetPdf(prevSurf, pr0.xyz, pNs, pr1.xyz)
          * evalGiVis(prevSurf, pr0.xyz, pNs, prevTShut);
        if (pPrevAtN > 0.0) {
          let pMoved = pCanonAtN * jacC.y;
          let denom = mi * pPrevAtN + mc * pMoved;
          let m_i = select(0.0, mi * pPrevAtN / denom, denom > 0.0);
          let w_i = m_i * pMoved * nW;
          let rPick = rngNextF32(&rng);
          if (w_i > 0.0 && w_i < 1e20) {
            wSum += w_i;
            if (rPick * wSum < w_i) {
              selR0 = pr0;
              selLo = pr1.xyz;
              selPHat = pCanonAtN;
              selValid = 1u;
            }
          }
        }
      }
    }
  }

  var mCanon: f32 = 1.0;
  if (cValid && mi > 0.0) {
    let cNs = decodeOctNormalF32(c0.w);
    let jacP = evalGiJacobian(prevSurf.sf0.xyz, curSurf.sf0.xyz, c0.xyz, cNs, maxJac);
    if (jacP.x > 0.5) {
      let pPrevAtC = evalGiTargetPdf(prevSurf, c0.xyz, cNs, c1.xyz)
        * evalGiVis(prevSurf, c0.xyz, cNs, prevTShut);
      if (pPrevAtC > 0.0) {
        let denomC = mi * pPrevAtC * jacP.y + mc * cPHat;
        mCanon = select(1.0, mc * cPHat / denomC, denomC > 0.0);
      }
    }
  }
  if (cValid) {
    let w_c = mCanon * cPHat * cW;
    let rPickC = rngNextF32(&rng);
    if (w_c > 0.0 && w_c < 1e20) {
      wSum += w_c;
      if (rPickC * wSum < w_c) {
        selR0 = c0;
        selLo = c1.xyz;
        selPHat = cPHat;
        selValid = 1u;
      }
    }
  }

  var outW = select(0.0, wSum / selPHat, selPHat > 1e-12 && wSum > 0.0 && selValid != 0u);
  if (!(outW > 0.0 && outW < 1e20)) {
    outW = 0.0;
    selPHat = 0.0;
    selValid = 0u;
  }
  giRes[dstOff] = selR0;
  giRes[dstOff + 1u] = vec4<f32>(selLo, selPHat);
  giRes[dstOff + 2u] = vec4<f32>(outW, mc + mi, curTShut, bitcast<f32>(selValid));
}
`;

// ─── Stage 3: Visibility- & Jacobian-Aware Spatial Pairwise MIS Reuse (6 storage buffers) ───
export const RESTIR_GI_SPATIAL_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_RESTIR_GI_PARAM_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> restirSurf: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> giRes: array<vec4<f32>>;
@group(0) @binding(7) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(8) var texArr0: texture_2d_array<f32>;
@group(0) @binding(9) var atlasSampler: sampler;
@group(0) @binding(10) var prevTriTex: texture_2d<f32>;
@group(0) @binding(11) var texArr1: texture_2d_array<f32>;
@group(0) @binding(12) var texArr2: texture_2d_array<f32>;
@group(0) @binding(13) var clampSampler: sampler;
@group(0) @binding(14) var repeatClampSampler: sampler;
@group(0) @binding(15) var clampRepeatSampler: sampler;
@group(0) @binding(16) var instTex: texture_2d<f32>;
@group(0) @binding(17) var shaderVmTex: texture_2d<f32>;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_META_LIB}
${WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${WGSL_RESTIR_GI_MATH_LIB}
${WGSL_RESTIR_GI_VIS_LIB}

@group(1) @binding(0) var<uniform> G: RestirGiParams;

@compute @workgroup_size(8, 8)
fn restirGiSpatialMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let nPix = w * h;
  let srcBank = (G.p0.z >> 3u) & 1u;
  let dstBank = srcBank ^ 1u;
  let srcOff = srcBank * 3u * nPix + idx * 3u;
  let dstOff = dstBank * 3u * nPix + idx * 3u;

  let c0 = giRes[srcOff];
  let c1 = giRes[srcOff + 1u];
  let c2 = giRes[srcOff + 2u];

  let sb = idx * 4u;
  let sf0 = restirSurf[sb];
  let sf1 = restirSurf[sb + 1u];
  let sf2 = restirSurf[sb + 2u];
  let sf3 = restirSurf[sb + 3u];
  if (sf0.w <= 0.0) {
    giRes[dstOff] = c0;
    giRes[dstOff + 1u] = c1;
    giRes[dstOff + 2u] = c2;
    return;
  }

  let curSurf = RestirSurf(sf0, sf1, sf2, sf3);
  let curMeta = bitcast<u32>(sf1.w);
  let curMatId = curMeta >> 8u;
  let curHasSss = (curMeta & 1u) != 0u;
  let curTShut = c2.z;
  let mc = max(c2.y, 0.0);
  let maxJac = max(1.0, G.p2.y);

  let numNbrs = clamp(G.p1.x, 1u, 8u);
  let radPx = clamp(f32(G.p1.y), 2.0, max(6.0, 0.2 * f32(min(w, h))));
  var rng = pcgHash(idx ^ (G.p0.x * 747796405u) ^ (G.p0.y * 2891336453u) ^ (G.p0.w * 1181783497u) ^ 0x9e3779b9u);

  var nIdxArr: array<u32, 8>;
  var nMArr: array<f32, 8>;
  var validCount: u32 = 0u;
  var wTot = mc;

  for (var k: u32 = 0u; k < numNbrs; k += 1u) {
    let uR = rngNextF32(&rng);
    let uA = rngNextF32(&rng);
    let r = sqrt(uR) * radPx;
    let ang = TWO_PI * uA;
    let nx = i32(round(f32(gid.x) + r * cos(ang)));
    let ny = i32(round(f32(gid.y) + r * sin(ang)));
    if (nx < 0 || ny < 0 || nx >= i32(w) || ny >= i32(h)) { continue; }
    let nIdx = u32(ny) * w + u32(nx);
    if (nIdx == idx) { continue; }

    let nSb = nIdx * 4u;
    let nf0 = restirSurf[nSb];
    let nf1 = restirSurf[nSb + 1u];
    if (nf0.w <= 0.0) { continue; }
    let nMeta = bitcast<u32>(nf1.w);
    let nMatId = nMeta >> 8u;
    let nHasSss = (nMeta & 1u) != 0u;
    if (nMatId != curMatId || nHasSss != curHasSss) { continue; }
    if (dot(sf1.xyz, nf1.xyz) <= 0.9) { continue; }
    if (abs(dot(nf0.xyz - sf0.xyz, sf1.xyz)) >= max(0.06 * sf0.w, 0.04)) { continue; }
    if (abs(sf0.w - nf0.w) / max(sf0.w, 0.1) >= 0.5) { continue; }

    let nOff = srcBank * 3u * nPix + nIdx * 3u;
    let nr2 = giRes[nOff + 2u];
    let nM = max(nr2.y, 0.0);
    if (!(nM > 0.0)) { continue; }

    nIdxArr[validCount] = nIdx;
    nMArr[validCount] = nM;
    wTot += nM;
    validCount += 1u;
  }

  if (validCount == 0u || !(wTot > 0.0)) {
    giRes[dstOff] = c0;
    giRes[dstOff + 1u] = c1;
    giRes[dstOff + 2u] = c2;
    return;
  }

  let cPHat = c1.w;
  let cW = c2.x;
  let cValid = (bitcast<u32>(c2.w) & 1u) != 0u && cW > 0.0 && cPHat > 0.0;
  let mcPerK = mc / f32(validCount);
  var mCanon: f32 = 0.0;
  var wSum: f32 = 0.0;
  var mOut = mc;

  var selR0 = c0;
  var selLo = c1.xyz;
  var selPHat = cPHat;
  var selValid: u32 = select(0u, 1u, cValid);

  for (var k: u32 = 0u; k < validCount; k += 1u) {
    let nIdx = nIdxArr[k];
    let mi = nMArr[k];
    mOut += mi;
    let pairScale = (mi + mcPerK) / wTot;

    let nSb = nIdx * 4u;
    let nf0 = restirSurf[nSb];
    let nf1 = restirSurf[nSb + 1u];
    let nf2 = restirSurf[nSb + 2u];
    let nf3 = restirSurf[nSb + 3u];
    let nbrSurf = RestirSurf(nf0, nf1, nf2, nf3);

    let nOff = srcBank * 3u * nPix + nIdx * 3u;
    let nr0 = giRes[nOff];
    let nr1 = giRes[nOff + 1u];
    let nr2 = giRes[nOff + 2u];
    let nPHat = nr1.w;
    let nW = nr2.x;
    let nValid = (bitcast<u32>(nr2.w) & 1u) != 0u && nW > 0.0 && nPHat > 0.0;

    if (nValid) {
      let nNs = decodeOctNormalF32(nr0.w);
      let jacC = evalGiJacobian(curSurf.sf0.xyz, nbrSurf.sf0.xyz, nr0.xyz, nNs, maxJac);
      if (jacC.x > 0.5) {
        let pCanonAtNi = evalGiTargetPdf(curSurf, nr0.xyz, nNs, nr1.xyz)
          * evalGiVis(curSurf, nr0.xyz, nNs, curTShut);
        if (pCanonAtNi > 0.0) {
          let pMoved = pCanonAtNi * jacC.y;
          let denom = mi * nPHat + mcPerK * pMoved;
          let m_i = select(0.0, ((mi * nPHat) / denom) * pairScale, denom > 0.0);
          let w_i = m_i * pMoved * nW;
          let rPick = rngNextF32(&rng);
          if (w_i > 0.0 && w_i < 1e20) {
            wSum += w_i;
            if (rPick * wSum < w_i) {
              selR0 = nr0;
              selLo = nr1.xyz;
              selPHat = pCanonAtNi;
              selValid = 1u;
            }
          }
        }
      }
    }

    if (cValid) {
      let cNs = decodeOctNormalF32(c0.w);
      let jacN = evalGiJacobian(nbrSurf.sf0.xyz, curSurf.sf0.xyz, c0.xyz, cNs, maxJac);
      if (jacN.x > 0.5) {
        let pNbrAtC = evalGiTargetPdf(nbrSurf, c0.xyz, cNs, c1.xyz)
          * evalGiVis(nbrSurf, c0.xyz, cNs, nr2.z);
        if (pNbrAtC > 0.0) {
          let denomC = mi * pNbrAtC * jacN.y + mcPerK * cPHat;
          mCanon += select(pairScale, ((mcPerK * cPHat) / denomC) * pairScale, denomC > 0.0);
        } else {
          mCanon += pairScale;
        }
      } else {
        mCanon += pairScale;
      }
    } else {
      mCanon += pairScale;
    }
  }

  if (cValid) {
    let w_c = mCanon * cPHat * cW;
    let rPickC = rngNextF32(&rng);
    if (w_c > 0.0 && w_c < 1e20) {
      wSum += w_c;
      if (rPickC * wSum < w_c) {
        selR0 = c0;
        selLo = c1.xyz;
        selPHat = cPHat;
        selValid = 1u;
      }
    }
  }

  var outW = select(0.0, wSum / selPHat, selPHat > 1e-12 && wSum > 0.0 && selValid != 0u);
  if (!(outW > 0.0 && outW < 1e20)) {
    outW = 0.0;
    selPHat = 0.0;
    selValid = 0u;
  }
  giRes[dstOff] = selR0;
  giRes[dstOff + 1u] = vec4<f32>(selLo, selPHat);
  giRes[dstOff + 2u] = vec4<f32>(outW, mOut, curTShut, bitcast<f32>(selValid));
}
`;

// ─── Stage 4: Final Full Principled BSDF v2 + Colored Shadow Transmittance & History Save (7 storage buffers) ───
export const RESTIR_GI_SHADE_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_RESTIR_GI_PARAM_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> restirSurf: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> giRes: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> giPrev: array<vec4<f32>>;
@group(0) @binding(8) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(9) var texArr0: texture_2d_array<f32>;
@group(0) @binding(10) var atlasSampler: sampler;
@group(0) @binding(11) var prevTriTex: texture_2d<f32>;
@group(0) @binding(12) var texArr1: texture_2d_array<f32>;
@group(0) @binding(13) var texArr2: texture_2d_array<f32>;
@group(0) @binding(14) var clampSampler: sampler;
@group(0) @binding(15) var repeatClampSampler: sampler;
@group(0) @binding(16) var clampRepeatSampler: sampler;
@group(0) @binding(17) var instTex: texture_2d<f32>;
@group(0) @binding(18) var shaderVmTex: texture_2d<f32>;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_LIB}
${WGSL_SHADOW_TRANSMITTANCE_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${WGSL_RESTIR_APPROX_BSDF_LIB}
${WGSL_RESTIR_EXACT_HIT_LIB}

@group(1) @binding(0) var<uniform> G: RestirGiParams;

@compute @workgroup_size(8, 8)
fn restirGiShadeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let nPix = w * h;
  let srcBank = (G.p0.z >> 3u) & 1u;
  let outBank = srcBank ^ 1u;
  let savePrev = (G.p0.z & 4u) != 0u;

  let sb = idx * 4u;
  let sf0 = restirSurf[sb];
  let sf1 = restirSurf[sb + 1u];
  let sf2 = restirSurf[sb + 2u];
  let sf3 = restirSurf[sb + 3u];
  let rOff = srcBank * 3u * nPix + idx * 3u;
  let r0 = giRes[rOff];
  let r1 = giRes[rOff + 1u];
  let r2 = giRes[rOff + 2u];

  if (savePrev) {
    let pb = idx * 6u;
    giPrev[pb] = sf0;
    giPrev[pb + 1u] = sf1;
    giPrev[pb + 2u] = sf2;
    giPrev[pb + 3u] = r0;
    giPrev[pb + 4u] = r1;
    giPrev[pb + 5u] = r2;
  }

  let outOff = outBank * 3u * nPix + idx * 3u;
  let resW = r2.x;
  let isValid = (bitcast<u32>(r2.w) & 1u) != 0u && resW > 0.0;
  if (sf0.w <= 0.0 || !isValid) {
    giRes[outOff] = vec4<f32>(0.0);
    return;
  }

  let hitTri = bitcast<u32>(sf3.x);
  let hitInst = bitcast<u32>(sf3.y);
  let hitU = sf3.z;
  let hitV = sf3.w;
  let viewV = decodeOctNormalF32(sf2.w);
  let rd = -viewV;
  let tShut = r2.z;
  let isOrtho = U.camRight.w > 0.5;
  let pxSpread = min(length(U.camRight.xyz) / max(f32(w), 1.0), length(U.camUp.xyz) / max(f32(h), 1.0)) * 2.0;

  let shRes = buildExactHitShade(hitTri, hitInst, hitU, hitV, sf0.xyz, rd, sf0.w, tShut, pxSpread, isOrtho);
  if (shRes.valid == 0u) {
    giRes[outOff] = vec4<f32>(0.0);
    return;
  }

  let sh = shRes.sh;
  let origin = shRes.pt + shRes.ng * shRes.hitEps;
  let originBack = shRes.pt - shRes.ng * shRes.hitEps;
  let xS = r0.xyz;
  let nS = decodeOctNormalF32(r0.w);
  let to = xS - origin;
  let d2 = dot(to, to);
  if (!(d2 > 1e-8)) {
    giRes[outOff] = vec4<f32>(0.0);
    return;
  }
  let dist = sqrt(d2);
  let wi = to / dist;
  if (dot(nS, -wi) <= 1e-4) {
    giRes[outOff] = vec4<f32>(0.0);
    return;
  }

  let hasSss = sh.subsurface > 0.0;
  let minCos = select(0.0, -0.5, hasSss);
  let cosS = dot(sh.n, wi);
  if (cosS <= minCos) {
    giRes[outOff] = vec4<f32>(0.0);
    return;
  }

  let shOrg = select(originBack, origin, cosS > 0.0);
  let toXs = xS - shOrg;
  let shDist = length(toXs);
  if (!(shDist > 1e-5)) {
    giRes[outOff] = vec4<f32>(0.0);
    return;
  }
  let sceneEps = max(U.miscF2.x, 1e-5);
  let xsEps = rayOriginEps(xS, sceneEps);
  let tmax = max(min(shDist * 0.998, max(shDist - xsEps * 2.0, shDist * 0.99)), 1e-5);
  let trSh = shadowTransmittance(shOrg, toXs / shDist, tmax, tShut);
  if (trSh.x + trSh.y + trSh.z <= 0.0) {
    giRes[outOff] = vec4<f32>(0.0);
    return;
  }

  let effCos = select(1.0, cosS, cosS > 0.0);
  var contrib = evalBsdf(sh, shRes.v, wi) * max(r1.xyz, vec3<f32>(0.0)) * trSh * (effCos * resW);
  contrib = vec3<f32>(
    select(0.0, contrib.x, contrib.x >= 0.0 && contrib.x < 1e20),
    select(0.0, contrib.y, contrib.y >= 0.0 && contrib.y < 1e20),
    select(0.0, contrib.z, contrib.z >= 0.0 && contrib.z < 1e20)
  );
  giRes[outOff] = vec4<f32>(contrib, 1.0);
}
`;

// ─── Stage 5: Combine giDirect + ReSTIR GI Indirect & Accumulate Full Image (5 storage buffers) ───
export const RESTIR_GI_ACCUM_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_RESTIR_GI_PARAM_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read_write> accumBuf: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> gbuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> stateBuf: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> giDirect: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> giRes: array<vec4<f32>>;

@group(1) @binding(0) var<uniform> G: RestirGiParams;

@compute @workgroup_size(64)
fn restirGiAccumMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let pixelIdx = gid.x;
  let w = U.dims.x;
  let h = U.dims.y;
  let nPix = w * h;
  if (pixelIdx >= nPix) { return; }

  let prevSt = stateBuf[pixelIdx];
  if (prevSt.w >= 1.5) {
    return;
  }

  let gb = pixelIdx * 4u;
  let sampleIdx = G.p0.x;
  let isFinal = (G.p0.z & 16u) != 0u;
  let outBank = (G.p0.z >> 3u) & 1u;
  let totalSpp = max(1u, U.dims.z);
  let clampVal = select(1e20, max(1.0, U.miscF.y), U.miscF.y > 0.0);
  let adaptThresh = U.prevRight.w;
  let useAdaptive = adaptThresh > 0.0 && totalSpp >= 8u;
  let minSpp = min(max(12u, totalSpp / 4u), totalSpp);

  let prevAcc = accumBuf[pixelIdx];
  var accRad = prevAcc.rgb;
  var accAlpha = prevAcc.a;
  let pg0 = gbuf[gb];
  let pg1 = gbuf[gb + 1u];
  let pg2 = gbuf[gb + 2u];
  let pg3 = gbuf[gb + 3u];
  let accAlb = pg0.rgb;
  let accHitDist = pg0.w;
  let accNrm = pg1.rgb;
  let hitCount = pg1.w;
  let accHitPos = pg2.xyz;
  let primaryMatId = pg2.w;
  var lumSum = pg3.x;
  var lumSqSum = pg3.y;
  let accRough = pg3.w;
  var evenLum = prevSt.x;
  var oddLum = prevSt.y;
  var actualSpp = u32(round(prevSt.z));
  var convergedFlag = prevSt.w;

  if (convergedFlag < 0.5) {
    actualSpp = sampleIdx + 1u;
    let dir = giDirect[pixelIdx];
    let ind = giRes[outBank * 3u * nPix + pixelIdx * 3u].rgb;
    var rad = dir.rgb + ind;
    let maxC = max(rad.x, max(rad.y, rad.z));
    if (maxC > clampVal) { rad = rad * (clampVal / maxC); }
    accRad = accRad + rad;
    accAlpha += dir.a;

    let lum = dot(rad, vec3<f32>(0.2126, 0.7152, 0.0722));
    lumSum += lum;
    lumSqSum += lum * lum;
    if ((sampleIdx & 1u) == 0u) { evenLum += lum; } else { oddLum += lum; }

    if (useAdaptive && actualSpp >= minSpp && (actualSpp & 3u) == 0u) {
      let halfN = f32(actualSpp >> 1u);
      let eMean = evenLum / halfN;
      let oMean = oddLum / halfN;
      let err = abs(eMean - oMean) / max(eMean + oMean, 0.08);
      if (err < adaptThresh) {
        convergedFlag = 1.0;
      }
    }
  }

  if (!isFinal) {
    accumBuf[pixelIdx] = vec4<f32>(accRad, accAlpha);
    gbuf[gb + 3u] = vec4<f32>(lumSum, lumSqSum, f32(actualSpp), accRough);
    stateBuf[pixelIdx] = vec4<f32>(evenLum, oddLum, f32(actualSpp), convergedFlag);
    return;
  }

  let invS = 1.0 / f32(max(1u, actualSpp));
  accumBuf[pixelIdx] = vec4<f32>(accRad * invS, accAlpha * invS);
  if (hitCount > 0.5) {
    let invH = 1.0 / hitCount;
    let nAvg = accNrm * invH;
    let nLen = length(nAvg);
    gbuf[gb] = vec4<f32>(accAlb * invH, accHitDist * invH);
    gbuf[gb + 1u] = vec4<f32>(select(vec3<f32>(0.0, 1.0, 0.0), nAvg / nLen, nLen > 1e-5), 1.0);
    gbuf[gb + 2u] = vec4<f32>(accHitPos * invH, primaryMatId);
    gbuf[gb + 3u] = vec4<f32>(lumSum * invS, lumSqSum * invS, f32(actualSpp), accRough * invH);
  } else {
    gbuf[gb] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    gbuf[gb + 1u] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
    gbuf[gb + 2u] = vec4<f32>(0.0, 0.0, 0.0, -1.0);
    gbuf[gb + 3u] = vec4<f32>(lumSum * invS, lumSqSum * invS, f32(actualSpp), 1.0);
  }
  stateBuf[pixelIdx] = vec4<f32>(evenLum, oddLum, f32(actualSpp), 2.0);
}
`;

export const RESTIR_GI_WGSL_SHADERS = Object.freeze({
  wfGiCapture: WF_GI_CAPTURE_WGSL,
  restirGiTemporal: RESTIR_GI_TEMPORAL_WGSL,
  restirGiSpatial: RESTIR_GI_SPATIAL_WGSL,
  restirGiShade: RESTIR_GI_SHADE_WGSL,
  restirGiAccum: RESTIR_GI_ACCUM_WGSL,
});

/**
 * Compiles all 5 ReSTIR GI compute pipelines with strict WebGPU 1.0 Core bind group layouts.
 */
export async function createRestirGiPipelines(device, compileAndCheck, wfStepBGL) {
  const giParamBGL = device.createBindGroupLayout({
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: RESTIR_GI_PARAM_BYTES },
    }],
  });

  const captureBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'rw-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'rw-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'ro-storage' },
  ]);

  const temporalBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'ro-storage' },
    ...commonTexBglSpecs(8, false),
  ]);

  const spatialBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'rw-storage' },
    ...commonTexBglSpecs(7, false),
  ]);

  const shadeBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    ...commonTexBglSpecs(8, false),
  ]);

  const accumBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'rw-storage' },
    { binding: 2, kind: 'rw-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
  ]);

  const makePipe = async (label, code, entryPoint, bgl, secondBgl = giParamBGL) => {
    const mod = await compileAndCheck(label, code);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl, secondBgl] });
    return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint } });
  };

  const [wfGiCapture, temporal, spatial, shade, accum] = await Promise.all([
    makePipe('wf_gi_capture', WF_GI_CAPTURE_WGSL, 'wfGiCaptureMain', captureBGL, wfStepBGL),
    makePipe('restir_gi_temporal', RESTIR_GI_TEMPORAL_WGSL, 'restirGiTemporalMain', temporalBGL),
    makePipe('restir_gi_spatial', RESTIR_GI_SPATIAL_WGSL, 'restirGiSpatialMain', spatialBGL),
    makePipe('restir_gi_shade', RESTIR_GI_SHADE_WGSL, 'restirGiShadeMain', shadeBGL),
    makePipe('restir_gi_accum', RESTIR_GI_ACCUM_WGSL, 'restirGiAccumMain', accumBGL),
  ]);

  return {
    layouts: { giParamBGL, captureBGL, temporalBGL, spatialBGL, shadeBGL, accumBGL },
    pipelines: { wfGiCapture, temporal, spatial, shade, accum },
  };
}

/**
 * Encodes post-wavefront ReSTIR GI passes (temporal -> spatial*P -> shade -> accum) for one sample.
 * Canonical GI reservoirs and `restirSurf` + `giDirect` were populated into bank 0 by `wfGiCapture`.
 */
export function encodeRestirGiSample({
  device,
  enc,
  pipelines,
  bindGroups,
  paramUniformBuf,
  paramAlign,
  width,
  height,
  sampleIdx,
  isFirstSample,
  isFinalSample,
  enableTemporal,
  savePrev,
  prevCam,
  spatialPasses = 2,
  spatialNeighbors = 5,
  spatialRadius = 24,
  maxBounces = 5,
  frameSeed = 1,
  maxTemporalM = 20.0,
  maxJacobian = 10.0,
}) {
  const clampedSpatial = Math.max(0, Math.min(2, Math.round(Number(spatialPasses) || 0)));
  const totalSlots = (enableTemporal ? 1 : 0) + clampedSpatial + 2;
  const strideF32 = paramAlign >> 2;
  const buf = new ArrayBuffer(totalSlots * paramAlign);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);

  const p = prevCam || new Float32Array(16);
  const rLen2 = p[6] * p[6] + p[7] * p[7] + p[8] * p[8];
  const uLen2 = p[9] * p[9] + p[10] * p[10] + p[11] * p[11];
  const fLen2 = p[3] * p[3] + p[4] * p[4] + p[5] * p[5];

  const writeSlot = (slotIdx, passIdx, flags) => {
    const off = slotIdx * strideF32;
    f32.set([p[0] || 0, p[1] || 0, p[2] || 0, p[14] || 0], off);
    f32.set([p[3] || 0, p[4] || 0, p[5] || -1, rLen2], off + 4);
    f32.set([p[6] || 1, p[7] || 0, p[8] || 0, uLen2], off + 8);
    f32.set([p[9] || 0, p[10] || 1, p[11] || 0, fLen2], off + 12);
    u32.set([sampleIdx >>> 0, passIdx >>> 0, flags >>> 0, frameSeed >>> 0], off + 16);
    u32.set([
      Math.max(1, Math.min(8, spatialNeighbors | 0)) >>> 0,
      Math.max(2, spatialRadius | 0) >>> 0,
      Math.max(1, maxBounces | 0) >>> 0,
      0,
    ], off + 20);
    f32.set([Math.max(1.0, Number(maxTemporalM) || 20.0), Math.max(1.0, Number(maxJacobian) || 10.0), 0.0, 0.0], off + 24);
  };

  let curBank = 0; // wfGiCapture always writes bank 0
  let slotCursor = 0;
  const dispatches = [];
  const baseFlags = (isFirstSample ? 1 : 0) | (enableTemporal ? 2 : 0);

  if (enableTemporal) {
    const slot = slotCursor++;
    writeSlot(slot, 0, baseFlags | (curBank << 3));
    dispatches.push({ pipe: pipelines.temporal, bg: bindGroups.temporalBG, slot, mode: '2d' });
    curBank ^= 1;
  }

  for (let sp = 0; sp < clampedSpatial; sp++) {
    const slot = slotCursor++;
    writeSlot(slot, sp, baseFlags | (curBank << 3));
    dispatches.push({ pipe: pipelines.spatial, bg: bindGroups.spatialBG, slot, mode: '2d' });
    curBank ^= 1;
  }

  const shadeSlot = slotCursor++;
  writeSlot(shadeSlot, 0, baseFlags | (savePrev ? 4 : 0) | (curBank << 3));
  dispatches.push({ pipe: pipelines.shade, bg: bindGroups.shadeBG, slot: shadeSlot, mode: '2d' });
  const indirectOutBank = curBank ^ 1;

  const accumSlot = slotCursor++;
  writeSlot(accumSlot, 0, baseFlags | (isFinalSample ? 16 : 0) | (indirectOutBank << 3));
  dispatches.push({ pipe: pipelines.accum, bg: bindGroups.accumBG, slot: accumSlot, mode: '1d' });

  device.queue.writeBuffer(paramUniformBuf, 0, buf);

  const wx = Math.ceil(width / 8);
  const wy = Math.ceil(height / 8);
  const wg1d = Math.ceil((width * height) / 64);
  const { giParamBG } = bindGroups;

  for (let i = 0; i < dispatches.length; i++) {
    const d = dispatches[i];
    const pass = enc.beginComputePass();
    pass.setPipeline(d.pipe);
    pass.setBindGroup(0, d.bg);
    pass.setBindGroup(1, giParamBG, [d.slot * paramAlign]);
    if (d.mode === '1d') {
      pass.dispatchWorkgroups(wg1d, 1, 1);
    } else {
      pass.dispatchWorkgroups(wx, wy, 1);
    }
    pass.end();
  }

  return { outBank: indirectOutBank };
}
