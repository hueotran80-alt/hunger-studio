/**
 * Web Blender Studio - Unbiased Spatiotemporal ReSTIR DI (Pairwise MIS + Light BVH)
 * Implements Weighted Reservoir Sampling + Visibility-Aware Pairwise MIS (GRIS / Bitterli 2020 + Lin 2022)
 * for direct illumination at primary hits on the WebGPU Cycles X Wavefront pipeline.
 *
 * Strict WebGPU 1.0 Core compliance:
 *   - All 4 stages (restirInit, restirTemporal, restirSpatial, restirShade) use <= 8 storage buffers (8, 8, 7, 8)
 *   - Zero optional GPU features; works cleanly on Intel/Apple/AMD/NVIDIA integrated & discrete GPUs
 *   - Exact Light BVH emissive MIS + colored shadowTransmittance in final shading
 *
 * File: js/render/webgpu-restir-di.js
 */

import {
  WGSL_CORE_STRUCTS,
  WGSL_QMC_LIB,
  WGSL_TEX_SAMPLING_LIB,
  WGSL_AABB_HELPER,
  WGSL_INST_PREV_LIB,
  WGSL_LIGHT_BVH_LIB,
  WGSL_BVH_TRAVERSAL_LIB,
  WGSL_SHADOW_TRANSMITTANCE_LIB,
  WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB,
  WGSL_PRINCIPLED_BSDF_LIB,
  WGSL_SHADOW_TERMINATOR_LIB,
} from './webgpu-wgsl-core.js';
import { WGSL_SHADER_VM_META_LIB, WGSL_SHADER_VM_LIB } from './webgpu-shader-vm.js';
import { loadWfShadeRestirShaders, assembleWfShadeRestirShadersSync } from './wf-shade-restir.js';
import {
  DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION,
  assertDispatchWorkgroups,
} from './device-limits.js';

export const RESTIR_SURF_BYTES_PER_PIXEL = 64; // 4 x vec4<u32>
export const RESTIR_RES_BYTES_PER_PIXEL = 32;  // 2 x vec4<u32> (ping-pong allocates 2 banks = 64 B/px)
export const RESTIR_DI_BUF_BYTES_PER_PIXEL = 128; // 8 x vec4<u32> (surf + resBank0 + resBank1)
export const RESTIR_PREV_BYTES_PER_PIXEL = 80; // 5 x vec4<f32> (sf0, sf1, sf2, res.r0, res.r1)
export const RESTIR_PARAM_BYTES = 128;         // 8 x vec4

/**
 * Normalizes `restirDi` configuration options across API callers and tests.
 * Accepts booleans (`true`/`false`), `'on'`/`'off'`, `'auto'`, `undefined`, or `null` (defaults to `'auto'`).
 * Rejects unrecognized values with a RangeError so misconfiguration never fails silently.
 */
export function normalizeRestirDiOption(restirDiOpt = 'auto') {
  if (restirDiOpt === undefined || restirDiOpt === null || restirDiOpt === 'auto') return 'auto';
  if (restirDiOpt === true || restirDiOpt === 'on') return 'on';
  if (restirDiOpt === false || restirDiOpt === 'off') return 'off';
  throw new RangeError(
    `Invalid restirDi option "${String(restirDiOpt)}"; expected 'auto', 'on', 'off', true, or false.`
  );
}

/**
 * Policy gate determining whether WF-ReSTIR DI should run for the current frame.
 * Removes legacy `<4` lights, DOF aperture, shutter motion-blur, and maxSbb hard blocks
 * (large frames automatically run through Tiled Super-Tile WF-ReSTIR DI).
 */
export function shouldEnableRestirDi({
  integrator = 'wavefront',
  restirDiOpt = 'auto',
  numAnalytic = 0,
  numEmissive = 0,
} = {}) {
  const mode = normalizeRestirDiOption(restirDiOpt);
  if (integrator !== 'wavefront' || mode === 'off') return false;
  const totalLights = (Number(numAnalytic) || 0) + (Number(numEmissive) || 0);
  if (totalLights <= 0) return false;
  return mode === 'on' || mode === 'auto';
}

/**
 * Computes super-tile row bands (or contiguous horizontal spans if width exceeds dispatch limit)
 * so `restirDiBuf` (128 B/px) stays strictly inside `maxStorageBindingSize` AND every 1D compute
 * dispatch (`ceil(superCount / workgroupSize)`) stays strictly inside `maxComputeWorkgroupsPerDimension`.
 */
export function computeRestirSuperTilePlan(
  pixelCount,
  width,
  height,
  maxStorageBindingSize = 128 * 1024 * 1024,
  reserveBytes = 0,
  maxComputeWorkgroupsPerDimension = DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION,
  workgroupSize = 64
) {
  const w = Math.max(1, width | 0);
  const h = Math.max(1, height | 0);
  const nPix = Math.max(0, pixelCount | 0) || (w * h);
  const wgSize = Math.max(1, workgroupSize | 0);
  const maxWg = Math.max(1, Math.floor(Number(maxComputeWorkgroupsPerDimension) || DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION));
  const rawMaxSbb = Math.max(1024 * 1024, Number(maxStorageBindingSize) || (128 * 1024 * 1024));
  const reserve = Math.max(0, Number(reserveBytes) || 0);
  const maxSbb = reserve > 0
    ? Math.max(RESTIR_DI_BUF_BYTES_PER_PIXEL, rawMaxSbb - reserve)
    : rawMaxSbb;

  const maxPxByBinding = Math.max(1, Math.floor(maxSbb / RESTIR_DI_BUF_BYTES_PER_PIXEL));
  const maxPxByDispatch = Math.max(1, maxWg * wgSize);
  const maxPx = Math.min(maxPxByBinding, maxPxByDispatch);

  if (nPix <= maxPx) {
    return {
      tiled: false,
      maxSuperCount: nPix,
      bands: [{ superStart: 0, superCount: nPix, y0: 0, y1: h }],
    };
  }

  const bands = [];
  let maxSuperCount = 0;
  if (maxPx >= w) {
    const maxRows = Math.max(1, Math.floor(maxPx / w));
    for (let y0 = 0; y0 < h; y0 += maxRows) {
      const y1 = Math.min(h, y0 + maxRows);
      const superStart = y0 * w;
      const superCount = (y1 - y0) * w;
      if (superCount > maxSuperCount) maxSuperCount = superCount;
      bands.push({ superStart, superCount, y0, y1 });
    }
  } else {
    for (let y = 0; y < h; y++) {
      for (let x0 = 0; x0 < w; x0 += maxPx) {
        const x1 = Math.min(w, x0 + maxPx);
        const superStart = y * w + x0;
        const superCount = x1 - x0;
        if (superCount > maxSuperCount) maxSuperCount = superCount;
        bands.push({ superStart, superCount, y0: y, y1: y + 1 });
      }
    }
  }
  return { tiled: bands.length > 1, maxSuperCount, bands };
}

/**
 * Pure-JS reference implementation of Visibility-Aware GRIS Pairwise MIS combination
 * mirroring `RESTIR_TEMPORAL_WGSL` and `RESTIR_SPATIAL_WGSL` for Monte Carlo unbiasedness verification.
 */
export function combinePairwiseMisCpu({ canonical, neighbors, evalTargetVis, rng }) {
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
    if (nW > 0 && nPHat > 0 && n?.y != null) {
      const pCanonAtNi = Math.max(0, Number(evalTargetVis(-1, n.y)) || 0);
      if (pCanonAtNi > 0) {
        const denom = mi * nPHat + mcPerK * pCanonAtNi;
        const m_i = denom > 0 ? (mi * nPHat / denom) * pairScale : 0;
        const w_i = m_i * pCanonAtNi * nW;
        if (w_i > 0) {
          wSum += w_i;
          if (rng() * wSum < w_i) {
            selY = n.y;
            selPHat = pCanonAtNi;
          }
        }
      }
    }

    const cW = Number(canonical?.W) || 0;
    const cPHat = Number(canonical?.pHat) || 0;
    if (cW > 0 && cPHat > 0 && canonical?.y != null) {
      const pNbrAtC = Math.max(0, Number(evalTargetVis(n.id, canonical.y)) || 0);
      const denomC = mi * pNbrAtC + mcPerK * cPHat;
      mCanon += denomC > 0 ? (mcPerK * cPHat / denomC) * pairScale : pairScale;
    } else {
      mCanon += pairScale;
    }
  }

  const cW = Number(canonical?.W) || 0;
  const cPHat = Number(canonical?.pHat) || 0;
  if (cW > 0 && cPHat > 0 && canonical?.y != null) {
    const w_c = mCanon * cPHat * cW;
    if (w_c > 0) {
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

export const WGSL_RESTIR_APPROX_BSDF_LIB = /* wgsl */ `
struct RestirSurf {
  sf0: vec4<f32>, // pt.xyz, hitDist (<=0 invalid)
  sf1: vec4<f32>, // shN.xyz, bitcast(hasSss | (matId << 8))
  sf2: vec4<f32>, // pack4x8(base,rough), pack4x8(metal,sss,(ior-1)*0.25,clearcoat), oct(ng), oct(v)
  sf3: vec4<f32>, // hitTri, hitInst, hitU, hitV
};

fn rngNextF32(state: ptr<function, u32>) -> f32 {
  *state = pcgHash(*state + 0x9e3779b9u);
  return f32(*state >> 8u) * (1.0 / 16777216.0);
}

fn evalApproxBsdfFromSurf(surf: RestirSurf, wi: vec3<f32>) -> vec3<f32> {
  if (surf.sf0.w <= 0.0) { return vec3<f32>(0.0); }
  let shN = surf.sf1.xyz;
  let sfMeta = bitcast<u32>(surf.sf1.w);
  let hasSss = (sfMeta & 1u) != 0u;
  let cosS = dot(shN, wi);
  let minCos = select(0.0, -0.5, hasSss);
  if (cosS <= minCos) { return vec3<f32>(0.0); }

  let p0 = unpack4x8unorm(bitcast<u32>(surf.sf2.x));
  let p1 = unpack4x8unorm(bitcast<u32>(surf.sf2.y));
  let base = p0.xyz;
  let rough = clamp(p0.w, 0.04, 1.0);
  let metal = clamp(p1.x, 0.0, 1.0);
  let subsurface = clamp(p1.y, 0.0, 1.0);
  let ior = 1.0 + p1.z * 4.0;
  let clearcoat = clamp(p1.w, 0.0, 1.0);
  let viewV = decodeOctNormalF32(surf.sf2.w);
  let nv = max(dot(shN, viewV), 1e-4);

  let f0d = (ior - 1.0) / (ior + 1.0);
  var f0Spec = vec3<f32>(f0d * f0d);
  let matIdx = sfMeta >> 8u;
  let matBase = matIdx * 14u;
  let hasMat = (U.megaAttrOff.y + matBase + 9u) < U.megaAttrOff.z;
  if (hasMat) {
    let m8 = loadMatVec4(matBase + 8u);
    f0Spec = clamp(m8.yzw * (f0d * f0d) * clamp(m8.x, 0.0, 2.0), vec3<f32>(0.0), vec3<f32>(1.0));
  }
  let f0 = mix(f0Spec, base, metal);

  var bsdfVal = vec3<f32>(0.0);
  if (cosS > 1e-4) {
    let h = normalize(viewV + wi);
    let nh = max(dot(shN, h), 0.0);
    let vh = max(dot(viewV, h), 0.0);
    let alpha = rough * rough;
    let a2 = alpha * alpha;
    let denom = nh * nh * (a2 - 1.0) + 1.0;
    let dGgx = a2 / max(PI * denom * denom, 1e-7);
    var fSpec = schlick(f0, vh);
    if (hasMat) {
      let m9 = loadMatVec4(matBase + 9u);
      let irid = clamp(m9.x, 0.0, 1.0);
      if (irid > 0.0) {
        let iridCol = evalIridescence(vh, max(m9.y, 1.0), m9.z);
        fSpec = mix(fSpec, max(fSpec, iridCol), irid);
      }
    }
    let spec = fSpec * (dGgx * smithG1(nv, a2) * smithG1(cosS, a2) / max(4.0 * nv * cosS, 1e-4));
    let kd = vec3<f32>(1.0) - schlick(f0, nv);
    let sssFront = select(1.0 - subsurface, 1.0 - subsurface * (1.0 / 6.0), U.dims.w < 2u);
    var diff = base * kd * ((1.0 - metal) * sssFront * INV_PI);
    if (hasMat) {
      let m4 = loadMatVec4(matBase + 4u);
      let sheen = max(m4.z, 0.0);
      if (sheen > 0.0) {
        let sheenCol = loadMatVec4(matBase + 5u).xyz;
        let sheenMax = max(sheenCol.x, max(sheenCol.y, sheenCol.z));
        let sheenAtten = 1.0 - clamp(sheen * sheenMax * 0.45, 0.0, 0.9);
        let sv = charlieD(nh, clamp(m4.w, 0.04, 1.0)) / max(4.0 * (cosS + nv - cosS * nv), 0.1);
        diff = diff * sheenAtten + sheenCol * (sheen * sv);
      }
      bsdfVal = diff + spec;
      if (clearcoat > 0.0) {
        let ccR = clamp(m4.y, 0.04, 1.0);
        let alphaCc = ccR * ccR;
        let aCc2 = alphaCc * alphaCc;
        let dDenCc = nh * nh * (aCc2 - 1.0) + 1.0;
        let dGgxCc = aCc2 / max(PI * dDenCc * dDenCc, 1e-7);
        let fc = clearcoat * schlickScalar(0.04, vh);
        let coat = dGgxCc * smithG1(nv, aCc2) * smithG1(cosS, aCc2) / max(4.0 * nv * cosS, 1e-4);
        bsdfVal = bsdfVal * (1.0 - clearcoat * schlickScalar(0.04, nv)) + vec3<f32>(fc * coat);
      }
    } else {
      bsdfVal = diff + spec;
    }
  } else if (hasSss && U.dims.w < 2u) {
    let wrap = max((cosS + 0.5) / 1.5, 0.0);
    let kdSss = vec3<f32>(1.0) - schlick(f0, nv);
    bsdfVal = base * kdSss * (subsurface * (1.0 - metal) * wrap * INV_PI);
  }
  return bsdfVal;
}
`;

export const WGSL_RESTIR_PARAM_STRUCT = /* wgsl */ `
struct RestirParams {
  prevOrigin: vec4<f32>, // xyz, isOrtho
  prevFwd: vec4<f32>,    // xyz, rLen2
  prevRight: vec4<f32>,  // xyz, uLen2
  prevUp: vec4<f32>,     // xyz, fLen2
  p0: vec4<u32>,         // sampleIdx, passIdx, flags (1=initPixel,2=hasPrev,4=savePrev,8=srcBank), candidates
  p1: vec4<u32>,         // spatialNeighbors, spatialRadiusPx, maxBounces, frameSeed
  p2: vec4<f32>,         // pAnalytic, pEmissive, maxTemporalM, pad
  p3: vec4<u32>,         // superStart, superCount, tileOff, tileCount
};
`;

export const WGSL_RESTIR_BUF_HELPER_LIB = /* wgsl */ `
fn loadRestirSurf(localIdx: u32) -> RestirSurf {
  let sb = localIdx * 4u;
  return RestirSurf(
    bitcast<vec4<f32>>(restirDiBuf[sb]),
    bitcast<vec4<f32>>(restirDiBuf[sb + 1u]),
    bitcast<vec4<f32>>(restirDiBuf[sb + 2u]),
    bitcast<vec4<f32>>(restirDiBuf[sb + 3u])
  );
}

fn loadRestirRes(bank: u32, superCount: u32, localIdx: u32) -> array<vec4<f32>, 2> {
  let rb = (4u + bank * 2u) * superCount + localIdx * 2u;
  return array<vec4<f32>, 2>(
    bitcast<vec4<f32>>(restirDiBuf[rb]),
    bitcast<vec4<f32>>(restirDiBuf[rb + 1u])
  );
}

fn storeRestirRes(bank: u32, superCount: u32, localIdx: u32, r0: vec4<f32>, r1: vec4<f32>) {
  let rb = (4u + bank * 2u) * superCount + localIdx * 2u;
  restirDiBuf[rb] = bitcast<vec4<u32>>(r0);
  restirDiBuf[rb + 1u] = bitcast<vec4<u32>>(r1);
}
`;

export const buildRestirCommonLib = (useExactVmEmit = false) => /* wgsl */ `
${WGSL_RESTIR_APPROX_BSDF_LIB}

struct RestirRes {
  r0: vec4<f32>, // bitcast(lightIdx), bitcast(lightKind: 0=none,1=analytic,2=emissive), pHat, W
  r1: vec4<f32>, // M, u, v, tShut
};

struct RestirLightEval {
  wi: vec3<f32>,
  dist: f32,
  radVal: vec3<f32>,
  cosL: f32,
  area: f32,
  noShadow: u32,
  valid: u32,
};

fn emptyRestirRes() -> RestirRes {
  return RestirRes(vec4<f32>(0.0), vec4<f32>(0.0));
}

fn makeUnpackRes(r0: vec4<f32>, r1: vec4<f32>) -> RestirRes {
  return RestirRes(r0, r1);
}

fn evalRestirLight(kind: u32, idx: u32, u: f32, v: f32, origin: vec3<f32>, tShut: f32) -> RestirLightEval {
  var out = RestirLightEval(vec3<f32>(0.0), 1e20, vec3<f32>(0.0), 0.0, 1.0, 0u, 0u);
  if (kind == 1u) {
    let nl = U.counts.y;
    if (idx >= nl) { return out; }
    let lb = idx * 4u;
    let l0 = loadLightVec4(lb);
    let l1 = loadLightVec4(lb + 1u);
    let l2 = loadLightVec4(lb + 2u);
    let l3 = loadLightVec4(lb + 3u);
    let lKind = u32(round(l0.x));
    let lpos = vec3<f32>(l0.y, l0.z, l0.w);
    let lcol = vec3<f32>(l1.x, l1.y, l1.z);
    let ldirRaw = vec3<f32>(l1.w, l2.x, l2.y);
    let lrad = l2.z;
    let noShadow = select(0u, 1u, (lKind != 3u) && (l3.w > 0.5));

    if (lKind == 1u) {
      let baseDir = normalize(ldirRaw);
      var wi = baseDir;
      if (lrad > 1e-5) {
        let basisL = buildBasis(baseDir);
        let r = sqrt(clamp(u, 0.0, 1.0)) * sin(lrad);
        let phi = TWO_PI * v;
        wi = normalize(baseDir + basisL[0] * (r * cos(phi)) + basisL[1] * (r * sin(phi)));
      }
      out.wi = wi;
      out.dist = 1e20;
      out.radVal = lcol;
      out.cosL = 1.0;
      out.noShadow = noShadow;
      out.valid = 1u;
      return out;
    }

    if (lKind == 0u || lKind == 2u) {
      var lightPt = lpos;
      if (lrad > 1e-5) {
        let z = 1.0 - 2.0 * clamp(u, 0.0, 1.0);
        let r = sqrt(max(0.0, 1.0 - z * z));
        let phi = TWO_PI * v;
        lightPt = lpos + vec3<f32>(r * cos(phi), r * sin(phi), z) * lrad;
      }
      let to = lightPt - origin;
      let d2 = dot(to, to);
      if (d2 > 1e-8) {
        let dist = sqrt(d2);
        let rangeMax = l3.y;
        if (rangeMax <= 0.0 || dist < rangeMax) {
          let wi = to / dist;
          var rangeWin = 1.0;
          if (rangeMax > 0.0) {
            let rNorm = dist / rangeMax;
            let r4 = rNorm * rNorm * rNorm * rNorm;
            let rf = clamp(1.0 - r4, 0.0, 1.0);
            rangeWin = rf * rf;
          }
          let rawDecay = l3.z;
          var decay = 2.0;
          if (rawDecay < 0.0) { decay = 0.0; }
          else if (rawDecay > 0.0) { decay = rawDecay; }
          var atten = rangeWin / max(pow(dist, decay), 1e-6);
          if (lKind == 2u) {
            let cosA = dot(-wi, normalize(ldirRaw));
            let cosOuter = l2.w;
            let cosInner = l3.x;
            if (cosA <= cosOuter) { atten = 0.0; }
            else if (cosA < cosInner) {
              let t = clamp((cosA - cosOuter) / max(cosInner - cosOuter, 1e-5), 0.0, 1.0);
              atten *= t * t * (3.0 - 2.0 * t);
            }
          }
          if (atten > 0.0) {
            out.wi = wi;
            out.dist = dist;
            out.radVal = lcol * atten;
            out.cosL = 1.0;
            out.noShadow = noShadow;
            out.valid = 1u;
          }
        }
      }
      return out;
    }

    if (lKind == 3u) {
      let lnorm = normalize(ldirRaw);
      let hw = l2.w;
      let hh = l3.x;
      let uAx = normalize(vec3<f32>(l3.y, l3.z, l3.w));
      let vAx = cross(lnorm, uAx);
      let lightPt = lpos + uAx * ((u * 2.0 - 1.0) * hw) + vAx * ((v * 2.0 - 1.0) * hh);
      let to = lightPt - origin;
      let d2 = dot(to, to);
      if (d2 > 1e-8) {
        let dist = sqrt(d2);
        let wi = to / dist;
        let cosL = dot(-wi, lnorm);
        if (cosL > 1e-4) {
          let area = 4.0 * hw * hh;
          out.wi = wi;
          out.dist = dist;
          out.radVal = lcol * (area * cosL / d2);
          out.cosL = cosL;
          out.area = area;
          out.noShadow = 0u;
          out.valid = 1u;
        }
      }
    }
    return out;
  }

  if (kind == 2u) {
    let nTris = U.extra.w;
    if (idx >= nTris) { return out; }
    let taE = loadTriAttr(idx);
    if (taE.emAreaPdf < 0.5 || taE.area <= 1e-12) { return out; }
    let tgE = loadTriGeom(idx);
    let s0 = sqrt(clamp(u, 0.0, 1.0));
    let bu = 1.0 - s0;
    let bv = clamp(v, 0.0, 1.0) * s0;
    var p0 = tgE.p0;
    var e1 = tgE.e1;
    var e2 = tgE.e2;
    if (tShut > 1e-4 && U.extra.z != 0u) {
      let pv = loadPrevTri(idx);
      p0 = mix(p0, pv[0], tShut);
      e1 = mix(e1, pv[1], tShut);
      e2 = mix(e2, pv[2], tShut);
    }
    let lp = p0 + e1 * bu + e2 * bv;
    let crossE = cross(e1, e2);
    let area = max(0.5 * length(crossE), taE.area);
    let ngEL = normalize(crossE);
    let to = lp - origin;
    let d2 = dot(to, to);
    if (d2 > 1e-8) {
      let dist = sqrt(d2);
      let wi = to / dist;
      let cosL = abs(dot(-wi, ngEL));
      if (cosL > 1e-4) {
        let mbE = tgE.mat * 14u;
        let m1E = loadMatVec4(mbE + 1u);
        let m3E = loadMatVec4(mbE + 3u);
        var emCol = vec3<f32>(m1E.y, m1E.z, m1E.w);
        let vmEmFlags = vmMatFlags(tgE.mat);
        ${useExactVmEmit ? [
          'if ((vmEmFlags & 2u) != 0u) {',
          '  let bw0 = 1.0 - bu - bv;',
          '  let uvL = vec2<f32>(tgE.uv0x, tgE.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;',
          '  let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;',
          '  let pObjL = vmResolveObjPos(tgE.mat, lp, lp, true);',
          '  emCol = evalShaderVmEmit(tgE.mat, uvL, uv1L, pObjL, lp, ngEL, clamp(cosL, 0.0, 1.0));',
          '} else',
        ].join('\n        ') : 'if ((vmEmFlags & 2u) != 0u) { emCol = vmEmitHint(tgE.mat); } else'} if (m3E.w >= -0.5) {
          let bw0 = 1.0 - bu - bv;
          let uvL = vec2<f32>(tgE.uv0x, tgE.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;
          let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;
          let tEm = sampleAtlas(m3E.w, uvL, uv1L, vec2<f32>(0.0));
          if (tEm.x >= 0.0) { emCol = emCol * tEm.rgb; }
        }
        out.wi = wi;
        out.dist = dist;
        out.radVal = emCol * (area * cosL / d2);
        out.cosL = cosL;
        out.area = area;
        out.noShadow = 0u;
        out.valid = 1u;
      }
    }
  }
  return out;
}

fn evalRestirTermOrigin(surf: RestirSurf, ng: vec3<f32>, pt: vec3<f32>, tShut: f32) -> vec3<f32> {
  let triIdx = bitcast<u32>(surf.sf3.x);
  if (triIdx >= U.extra.w) { return pt; }
  let tg = loadTriGeom(triIdx);
  let ta = loadTriAttr(triIdx);
  let hu = surf.sf3.z;
  let hv = surf.sf3.w;
  let w0 = 1.0 - hu - hv;
  let hitInst = bitcast<u32>(surf.sf3.y);
  var isId = true;
  var rFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
  var rInv = rFwd;
  if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
    let im = loadInstTexel(hitInst, 6u);
    let ifl = bitcast<u32>(im.y);
    isId = (ifl & 1u) != 0u;
    if (!isId) {
      let xf = getInstanceXforms(hitInst, ifl, tShut > 1e-4, tShut);
      rFwd = xf.fwd;
      rInv = xf.inv;
    }
  }
  let p0W = select(xformPoint(rFwd, tg.p0), tg.p0, isId);
  let p1W = select(xformPoint(rFwd, tg.p0 + tg.e1), tg.p0 + tg.e1, isId);
  let p2W = select(xformPoint(rFwd, tg.p0 + tg.e2), tg.p0 + tg.e2, isId);
  let n0Raw = select(xformNormal(rInv, ta.n0), ta.n0, isId);
  let n1Raw = select(xformNormal(rInv, ta.n1), ta.n1, isId);
  let n2Raw = select(xformNormal(rInv, ta.n2), ta.n2, isId);
  let n0B = select(ng, normalize(n0Raw), dot(n0Raw, n0Raw) > 1e-8);
  let n1B = select(ng, normalize(n1Raw), dot(n1Raw, n1Raw) > 1e-8);
  let n2B = select(ng, normalize(n2Raw), dot(n2Raw, n2Raw) > 1e-8);
  let n0W = select(n0B, -n0B, dot(n0B, ng) < 0.0);
  let n1W = select(n1B, -n1B, dot(n1B, ng) < 0.0);
  let n2W = select(n2B, -n2B, dot(n2B, ng) < 0.0);
  return pt + shadowTerminatorOffset(pt, ng, p0W, p1W, p2W, n0W, n1W, n2W, w0, hu, hv);
}

fn evalRestirTargetPdf(surf: RestirSurf, kind: u32, idx: u32, u: f32, v: f32, tShut: f32) -> f32 {
  if (surf.sf0.w <= 0.0 || kind == 0u) { return 0.0; }
  let pt = surf.sf0.xyz;
  let shN = surf.sf1.xyz;
  let sfMeta = bitcast<u32>(surf.sf1.w);
  let hasSss = (sfMeta & 1u) != 0u;
  let ng = decodeOctNormalF32(surf.sf2.z);

  let hitEps = rayOriginEps(pt, max(U.miscF2.x, 1e-5));
  let ptTerm = evalRestirTermOrigin(surf, ng, pt, tShut);
  let origin = ptTerm + ng * hitEps;
  let ev = evalRestirLight(kind, idx, u, v, origin, tShut);
  if (ev.valid == 0u) { return 0.0; }

  let cosS = dot(shN, ev.wi);
  let minCos = select(0.0, -0.5, hasSss);
  if (cosS <= minCos) { return 0.0; }

  let bsdfVal = evalApproxBsdfFromSurf(surf, ev.wi);
  let effCos = select(1.0, cosS, cosS > 0.0);
  let termW = select(1.0, shadowTerminatorFactor(ng, shN, ev.wi), cosS > 0.0);
  let radLum = max(dot(ev.radVal, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
  let contrib = bsdfVal * ev.radVal * (effCos * termW);
  let p = max(dot(contrib, vec3<f32>(0.2126, 0.7152, 0.0722)), radLum * effCos * termW * 1e-5);
  return select(0.0, p, p > 0.0 && p < 1e20);
}

fn evalRestirVis(surf: RestirSurf, kind: u32, idx: u32, u: f32, v: f32, tShut: f32) -> f32 {
  if (surf.sf0.w <= 0.0 || kind == 0u) { return 0.0; }
  let pt = surf.sf0.xyz;
  let shN = surf.sf1.xyz;
  let sfMeta = bitcast<u32>(surf.sf1.w);
  let hasSss = (sfMeta & 1u) != 0u;
  let ng = decodeOctNormalF32(surf.sf2.z);
  let hitEps = rayOriginEps(pt, max(U.miscF2.x, 1e-5));
  let ptTerm = evalRestirTermOrigin(surf, ng, pt, tShut);
  let origin = ptTerm + ng * hitEps;
  let ev = evalRestirLight(kind, idx, u, v, origin, tShut);
  if (ev.valid == 0u) { return 0.0; }
  let cosS = dot(shN, ev.wi);
  let minCos = select(0.0, -0.5, hasSss);
  if (cosS <= minCos) { return 0.0; }
  if (ev.noShadow != 0u) { return 1.0; }

  let originBack = ptTerm - ng * hitEps;
  let shOrg = select(originBack, origin, cosS > 0.0);
  let tmax = select(select(ev.dist * 0.996, ev.dist * 0.998, kind == 1u), 1e20, ev.dist >= 1e19);
  let trSh = shadowTransmittance(shOrg, ev.wi, tmax, tShut);
  return select(0.0, 1.0, max(trSh.x, max(trSh.y, trSh.z)) > 1e-6);
}
`;

export const WGSL_RESTIR_EXACT_HIT_LIB = /* wgsl */ `
struct RestirSurfHit {
  sh: ShadeState,
  pt: vec3<f32>,
  ng: vec3<f32>,
  v: vec3<f32>,
  hitEps: f32,
  matIdx: u32,
  valid: u32,
};

fn buildExactHitShade(hitTri: u32, hitInst: u32, hitU: f32, hitV: f32, pt: vec3<f32>, rd: vec3<f32>, hitDist: f32, tShut: f32, pxSpread: f32, isOrtho: bool) -> RestirSurfHit {
  var emptySh = buildShade(
    vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(1.0, 0.0, 0.0), vec3<f32>(0.0, 0.0, 1.0),
    vec3<f32>(0.0, 1.0, 0.0), vec3<f32>(0.0, 0.0, 1.0),
    vec3<f32>(0.0), 0.0, 0.5, 1.5, 0.0, 0.1, 0.0, 0.5, vec3<f32>(0.0),
    0.5, vec3<f32>(1.0), 0.0, 1.3, 400.0, 1.0, 0.0, 0.0
  );
  var out = RestirSurfHit(emptySh, vec3<f32>(0.0), vec3<f32>(0.0, 1.0, 0.0), -rd, 1e-5, 0u, 0u);
  if (hitTri >= U.extra.w) { return out; }

  let tg = loadTriGeom(hitTri);
  let ta = loadTriAttr(hitTri);
  let sceneEps = max(U.miscF2.x, 1e-5);
  let hitEps = rayOriginEps(pt, sceneEps);
  let w0 = 1.0 - hitU - hitV;

  var instMatIdx = tg.mat;
  var instTint = vec3<f32>(1.0);
  var instFlags: u32 = 0u;
  var instDetSign: f32 = 1.0;
  var instIsIdentity = true;
  var instFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
  var instInv = instFwd;

  if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
    let iMeta = loadInstTexel(hitInst, 6u);
    instFlags = bitcast<u32>(iMeta.y);
    instIsIdentity = (instFlags & 1u) != 0u;
    let matOv = bitcast<u32>(iMeta.z);
    if (matOv != 0xFFFFFFFFu) { instMatIdx = matOv; }
    instDetSign = iMeta.w;
    instTint = loadInstTexel(hitInst, 7u).rgb;
    if (!instIsIdentity) {
      let xf = getInstanceXforms(hitInst, instFlags, tShut > 1e-4, tShut);
      instFwd = xf.fwd;
      instInv = xf.inv;
    }
  }

  let ngL = cross(tg.e1, tg.e2);
  let nsL = ta.n0 * w0 + ta.n1 * hitU + ta.n2 * hitV;
  var ng = normalize(select(xformNormal(instInv, ngL), ngL, instIsIdentity));
  let nsMapped = select(xformNormal(instInv, nsL), nsL, instIsIdentity);
  var ns = select(ng, normalize(nsMapped), dot(nsMapped, nsMapped) > 1e-8);
  if (dot(ns, ng) < 0.0) { ns = -ns; }
  let front = dot(ng, rd) < 0.0;
  if (!front) { ng = -ng; ns = -ns; }

  let mb = instMatIdx * 14u;
  let m0 = loadMatVec4(mb);
  let m1 = loadMatVec4(mb + 1u);
  let m2 = loadMatVec4(mb + 2u);
  let m3 = loadMatVec4(mb + 3u);
  let m4 = loadMatVec4(mb + 4u);
  let m5 = loadMatVec4(mb + 5u);
  let m6 = loadMatVec4(mb + 6u);
  let m7 = loadMatVec4(mb + 7u);
  let m8 = loadMatVec4(mb + 8u);
  let m9 = loadMatVec4(mb + 9u);
  let m10 = loadMatVec4(mb + 10u);
  let m11 = loadMatVec4(mb + 11u);
  let m12 = loadMatVec4(mb + 12u);
  let m13 = loadMatVec4(mb + 13u);

  let coneWidth = select(pxSpread * hitDist, pxSpread, isOrtho);
  let worldArea2 = select(
    length(cross(xformDir(instFwd, tg.e1), xformDir(instFwd, tg.e2))),
    length(ngL),
    instIsIdentity
  );
  let duv0_1 = vec2<f32>(ta.uv1x - tg.uv0x, ta.uv1y - tg.uv0y);
  let duv0_2 = vec2<f32>(ta.uv2x - tg.uv0x, ta.uv2y - tg.uv0y);
  let uv0Area2 = abs(duv0_1.x * duv0_2.y - duv0_1.y * duv0_2.x);
  let duv1_1 = ta.uv1_01.zw - ta.uv1_01.xy;
  let duv1_2 = ta.uv1_2_vc12.xy - ta.uv1_01.xy;
  let uv1Area2 = abs(duv1_1.x * duv1_2.y - duv1_1.y * duv1_2.x);
  let cosInc = max(abs(dot(rd, ng)), 0.15);
  let surfFp = coneWidth / cosInc;
  let uvFp0 = select(0.0, surfFp * sqrt(uv0Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12);
  let uvFp1 = select(0.0, surfFp * sqrt(uv1Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12);
  let uvFp = vec2<f32>(uvFp0, uvFp1);

  let uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * hitU + vec2<f32>(ta.uv2x, ta.uv2y) * hitV;
  let uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * hitU + ta.uv1_2_vc12.xy * hitV;
  let vcol = unpackVcol(ta.vc0) * w0 + unpackVcol(ta.uv1_2_vc12.z) * hitU + unpackVcol(ta.uv1_2_vc12.w) * hitV;

  var base = m0.rgb * vcol * instTint;
  let texBase = sampleAtlas(m2.w, uv, uv1, uvFp);
  if (texBase.x >= 0.0) { base = base * texBase.rgb; }

  var metal = clamp(m0.w, 0.0, 1.0);
  var rough = clamp(m1.x, 0.04, 1.0);
  let texRough = sampleAtlas(m3.y, uv, uv1, uvFp);
  if (texRough.x >= 0.0) { rough = clamp(rough * texRough.g, 0.04, 1.0); }
  let texMetal = sampleAtlas(m3.z, uv, uv1, uvFp);
  if (texMetal.x >= 0.0) { metal = clamp(metal * texMetal.b, 0.0, 1.0); }

  var aoFactor: f32 = 1.0;
  let texAo = sampleAtlas(m10.x, uv, uv1, uvFp);
  if (texAo.x >= 0.0) {
    let aoVal = 1.0 - clamp(m10.y, 0.0, 1.0) * (1.0 - texAo.r);
    aoFactor *= clamp(aoVal, 0.0, 1.0);
  }
  var clearcoat = clamp(m4.x, 0.0, 1.0);
  let texCc = sampleAtlas(m10.w, uv, uv1, uvFp);
  if (texCc.x >= 0.0) { clearcoat = clamp(clearcoat * texCc.r, 0.0, 1.0); }
  var specInt = m8.x;
  let texSpec = sampleAtlas(m11.y, uv, uv1, uvFp);
  if (texSpec.x >= 0.0) { specInt *= texSpec.a; }
  var specColor = m8.yzw;
  let texSpecCol = sampleAtlas(m13.z, uv, uv1, uvFp);
  if (texSpecCol.x >= 0.0) { specColor = specColor * texSpecCol.rgb; }
  var ccRough = m4.y;
  let texCcRough = sampleAtlas(m11.z, uv, uv1, uvFp);
  if (texCcRough.x >= 0.0) { ccRough = clamp(ccRough * texCcRough.g, 0.04, 1.0); }
  var sheenRough = m4.w;
  let texSheenR = sampleAtlas(m12.w, uv, uv1, uvFp);
  if (texSheenR.x >= 0.0) { sheenRough = clamp(sheenRough * texSheenR.a, 0.04, 1.0); }
  var sheenColor = m5.xyz;
  let texSheenC = sampleAtlas(m12.z, uv, uv1, uvFp);
  if (texSheenC.x >= 0.0) { sheenColor = sheenColor * texSheenC.rgb; }
  var irid = m9.x;
  let texIrid = sampleAtlas(m13.x, uv, uv1, uvFp);
  if (texIrid.x >= 0.0) { irid = clamp(irid * texIrid.r, 0.0, 1.0); }
  var iridThick = m9.z;
  let texIridTh = sampleAtlas(m13.w, uv, uv1, uvFp);
  if (texIridTh.x >= 0.0) { iridThick = max(iridThick * texIridTh.g, 50.0); }

  let basis = buildBasis(ns);
  var t1 = basis[0];
  var t2 = basis[1];
  let geoTanW = select(xformDir(instFwd, ta.tan), ta.tan, instIsIdentity);
  let bSignW = select(ta.bSign * instDetSign, ta.bSign, instIsIdentity);
  let hasGeoTan = dot(geoTanW, geoTanW) > 1e-6;
  if (hasGeoTan) {
    let tOrtho = geoTanW - ns * dot(geoTanW, ns);
    if (dot(tOrtho, tOrtho) > 1e-6) {
      t1 = normalize(tOrtho);
      t2 = cross(ns, t1) * bSignW;
    }
  }
  let nsBase = ns;
  let t1Base = t1;
  let t2Base = t2;
  let nScaleX = m6.w;
  let nScaleY = m7.z;
  var usedVmNormal = false;
  let pLocal = tg.p0 + tg.e1 * hitU + tg.e2 * hitV;
  let pObj = vmResolveObjPos(instMatIdx, pt, pLocal, instIsIdentity);
  let cosNV = clamp(abs(dot(nsBase, -rd)), 0.0, 1.0);
  let vmFlags = vmMatFlags(instMatIdx);
  if ((vmFlags & 32u) != 0u) {
    let t1Obj = select(xformDir(instInv, t1Base), vmResolveObjDir(instMatIdx, t1Base), instIsIdentity);
    let t2Obj = select(xformDir(instInv, t2Base), vmResolveObjDir(instMatIdx, t2Base), instIsIdentity);
    let vmOut = evalShaderVm(instMatIdx, uv, uv1, uvFp, pObj, pt, nsBase, t1Base, t2Base, t1Obj, t2Obj, cosNV, (vmFlags & 4u) != 0u);
    base = vmOut.base * vcol * instTint;
    metal = vmOut.metal;
    rough = vmOut.rough;
    if (vmOut.hasNormal) {
      usedVmNormal = true;
      let nMap = normalize(t1Base * vmOut.normal.x + t2Base * vmOut.normal.y + nsBase * vmOut.normal.z);
      ns = select(normalize(nMap + ng * 0.25), nMap, dot(nMap, ng) > 0.05);
      if (hasGeoTan) {
        let toOrtho = t1Base - ns * dot(ns, t1Base);
        if (dot(toOrtho, toOrtho) > 1e-6) {
          t1 = normalize(toOrtho);
          t2 = cross(ns, t1) * bSignW;
        } else {
          let b2 = buildBasis(ns);
          t1 = b2[0];
          t2 = b2[1];
        }
      } else {
        let b2 = buildBasis(ns);
        t1 = b2[0];
        t2 = b2[1];
      }
    }
  }
  if (!usedVmNormal) {
    let texNorm = sampleAtlas(m3.x, uv, uv1, uvFp);
    if (texNorm.x >= 0.0) {
      let tn = vec3<f32>((texNorm.x * 2.0 - 1.0) * nScaleX, (texNorm.y * 2.0 - 1.0) * nScaleY, max(0.05, texNorm.z * 2.0 - 1.0));
      let nMap = normalize(t1 * tn.x + t2 * tn.y + ns * tn.z);
      ns = select(normalize(nMap + ng * 0.25), nMap, dot(nMap, ng) > 0.05);
      if (hasGeoTan) {
        let toOrtho = t1Base - ns * dot(ns, t1Base);
        if (dot(toOrtho, toOrtho) > 1e-6) {
          t1 = normalize(toOrtho);
          t2 = cross(ns, t1) * bSignW;
        } else {
          let b2 = buildBasis(ns);
          t1 = b2[0];
          t2 = b2[1];
        }
      } else {
        let b2 = buildBasis(ns);
        t1 = b2[0];
        t2 = b2[1];
      }
    }
  }
  var nCc = ns;
  let texCcNorm = sampleAtlas(m11.w, uv, uv1, uvFp);
  if (texCcNorm.x >= 0.0) {
    let ctn = vec3<f32>((texCcNorm.x * 2.0 - 1.0) * nScaleX, (texCcNorm.y * 2.0 - 1.0) * nScaleY, max(0.05, texCcNorm.z * 2.0 - 1.0));
    let cnMap = normalize(t1Base * ctn.x + t2Base * ctn.y + nsBase * ctn.z);
    if (dot(cnMap, ng) > 0.0) { nCc = cnMap; }
  }

  let ior = max(1.01, m2.y);
  let v = -rd;
  let sh = buildShade(
    ns, t1, t2, nCc, v, base, metal, rough, ior,
    clearcoat, ccRough, m4.z, sheenRough, sheenColor,
    specInt, specColor, irid, m9.y, iridThick, aoFactor,
    m7.x, m7.y
  );
  return RestirSurfHit(sh, pt, ng, v, hitEps, instMatIdx, 1u);
}
`;

export function getRestirDiIncludes() {
  return {
    WGSL_RESTIR_PARAM_STRUCT,
    WGSL_RESTIR_BUF_HELPER_LIB,
    WGSL_RESTIR_EVAL_CORE_META_LIB: buildRestirCommonLib(false),
    WGSL_RESTIR_EVAL_CORE_EXACT_LIB: buildRestirCommonLib(true),
    WGSL_RESTIR_EXACT_HIT_LIB,
  };
}

const _syncSections = assembleWfShadeRestirShadersSync(getRestirDiIncludes());
export const RESTIR_DI_WGSL_SHADERS = Object.freeze({
  wfShadeRestir: _syncSections.WF_SHADE_RESTIR || '',
  restirTemporal: _syncSections.RESTIR_TEMPORAL || '',
  restirSpatial: _syncSections.RESTIR_SPATIAL || '',
  restirShade: _syncSections.RESTIR_SHADE || '',
  wfAccum: _syncSections.WF_ACCUM || '',
  wfAccumGbuf: _syncSections.WF_ACCUM_GBUF || '',
});

export function makeRestirBgl(device, specs) {
  return device.createBindGroupLayout({
    entries: specs.map((s) => {
      const entry = { binding: s.binding, visibility: GPUShaderStage.COMPUTE };
      if (s.kind === 'uniform') entry.buffer = { type: 'uniform' };
      else if (s.kind === 'ro-storage') entry.buffer = { type: 'read-only-storage' };
      else if (s.kind === 'rw-storage') entry.buffer = { type: 'storage' };
      else if (s.kind === 'sampler') entry.sampler = { type: 'filtering' };
      else if (s.kind === 'tex-2d-array') entry.texture = { sampleType: 'float', viewDimension: '2d-array' };
      else if (s.kind === 'tex-2d-unfilterable') entry.texture = { sampleType: 'unfilterable-float', viewDimension: '2d' };
      return entry;
    }),
  });
}

export function commonTexBglSpecs(baseBinding) {
  return [
    { binding: baseBinding, kind: 'uniform' },
    { binding: baseBinding + 1, kind: 'tex-2d-array' },
    { binding: baseBinding + 2, kind: 'sampler' },
    { binding: baseBinding + 3, kind: 'tex-2d-array' },
    { binding: baseBinding + 4, kind: 'tex-2d-array' },
    { binding: baseBinding + 5, kind: 'sampler' },
    { binding: baseBinding + 6, kind: 'sampler' },
    { binding: baseBinding + 7, kind: 'sampler' },
  ];
}

/**
 * Compiles the 3 Pass-B WF-ReSTIR DI compute pipelines (temporal, spatial, shade)
 * with strict WebGPU 1.0 Core bind group layouts (<= 8 storage buffers/stage).
 * Initial candidate WIS (`RESTIR_INIT_WGSL` replacement) runs inside `wfShadeMain` (`wf-shade-restir.wgsl`).
 */
export async function createRestirDiPipelines(device, compileAndCheck) {
  const sections = await loadWfShadeRestirShaders(getRestirDiIncludes());
  const restirParamBGL = device.createBindGroupLayout({
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: RESTIR_PARAM_BYTES },
    }],
  });

  // temporalBGL: 5 storage buffers (accelBuf, sceneAttrBuf, lightTreeBuf, restirDiBuf, restirPrev)
  const temporalBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'rw-storage' },
    { binding: 5, kind: 'ro-storage' },
    ...commonTexBglSpecs(6),
  ]);

  // spatialBGL: 4 storage buffers (accelBuf, sceneAttrBuf, lightTreeBuf, restirDiBuf)
  const spatialBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'rw-storage' },
    ...commonTexBglSpecs(5),
  ]);

  // shadeBGL: 7 storage buffers (accelBuf, sceneAttrBuf, lightTreeBuf, restirDiBuf, restirPrev, wfShadowBuf, wfCtrl)
  const shadeBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'rw-storage' },
    { binding: 5, kind: 'rw-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    ...commonTexBglSpecs(8),
  ]);

  const makePipe = async (label, code, entryPoint, bgl) => {
    const mod = await compileAndCheck(label, code);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl, restirParamBGL] });
    return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint } });
  };

  const [temporal, spatial, shade] = await Promise.all([
    makePipe('restir_temporal', sections.RESTIR_TEMPORAL, 'restirTemporalMain', temporalBGL),
    makePipe('restir_spatial', sections.RESTIR_SPATIAL, 'restirSpatialMain', spatialBGL),
    makePipe('restir_shade', sections.RESTIR_SHADE, 'restirShadeMain', shadeBGL),
  ]);

  return {
    layouts: { restirParamBGL, temporalBGL, spatialBGL, shadeBGL },
    pipelines: { temporal, spatial, shade },
    sections,
  };
}

/**
 * Encodes Pass B of Tiled WF-ReSTIR DI ([temporal] -> spatial*P -> shade -> unified 1D wfShadow)
 * for one super-tile `[superStart, superStart + superCount)`.
 */
export function encodeRestirDiSample({
  device,
  enc,
  pipelines,
  bindGroups,
  paramUniformBuf,
  paramAlign,
  width,
  height,
  superStart = 0,
  superCount = 0,
  waveCap = 131072,
  sampleIdx,
  isFirstSample,
  enableTemporal,
  savePrev,
  prevCam,
  hasAnalytic,
  hasEmissive,
  candidates = 6,
  spatialPasses = 2,
  spatialNeighbors = 5,
  spatialRadius = 20,
  maxBounces = 5,
  frameSeed = 1,
  maxTemporalM = 20.0,
  wfPipelines = null,
  wfBindGroups = null,
  wfIndirectBuf = null,
  wfStepUniformBuf = null,
  wfStepAlign = 256,
  decoupledSvgf = false,
  svgfSlotBase = 0,
}) {
  const nPix = Math.max(1, (superCount | 0) || ((width | 0) * (height | 0)));
  const sStart = Math.max(0, superStart | 0);
  const clampedSpatial = Math.max(0, Math.min(2, Math.round(Number(spatialPasses) || 0)));
  const maxWg = Math.max(
    1,
    Math.floor(
      Number(device?.limits?.maxComputeWorkgroupsPerDimension) ||
        DEFAULT_GPU_MAX_COMPUTE_WORKGROUPS_PER_DIMENSION
    )
  );
  const chunkCap = Math.max(64, Math.min(3 * Math.max(1, waveCap | 0), maxWg * 64));
  const numShadeChunks = Math.max(1, Math.ceil(nPix / chunkCap));
  const totalSlots = (enableTemporal ? 1 : 0) + clampedSpatial + numShadeChunks;
  const strideF32 = paramAlign >> 2;
  const buf = new ArrayBuffer(totalSlots * paramAlign);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);

  const p = prevCam || new Float32Array(16);
  const rLen2 = p[6] * p[6] + p[7] * p[7] + p[8] * p[8];
  const uLen2 = p[9] * p[9] + p[10] * p[10] + p[11] * p[11];
  const fLen2 = p[3] * p[3] + p[4] * p[4] + p[5] * p[5];
  const pAnalytic = (hasAnalytic && hasEmissive) ? 0.5 : (hasAnalytic ? 1.0 : 0.0);
  const pEmissive = (hasAnalytic && hasEmissive) ? 0.5 : (hasEmissive ? 1.0 : 0.0);
  const clampedCand = Math.max(4, Math.min(8, Math.round(Number(candidates) || 6)));

  const writeSlot = (slotIdx, passIdx, flags, tileOff, tileCount) => {
    const off = slotIdx * strideF32;
    f32.set([p[0] || 0, p[1] || 0, p[2] || 0, p[14] || 0], off);
    f32.set([p[3] || 0, p[4] || 0, p[5] || -1, rLen2], off + 4);
    f32.set([p[6] || 1, p[7] || 0, p[8] || 0, uLen2], off + 8);
    f32.set([p[9] || 0, p[10] || 1, p[11] || 0, fLen2], off + 12);
    u32.set([sampleIdx >>> 0, passIdx >>> 0, flags >>> 0, clampedCand >>> 0], off + 16);
    u32.set([
      Math.max(1, Math.min(8, spatialNeighbors | 0)) >>> 0,
      Math.max(1, spatialRadius | 0) >>> 0,
      Math.max(1, maxBounces | 0) >>> 0,
      frameSeed >>> 0,
    ], off + 20);
    f32.set([pAnalytic, pEmissive, maxTemporalM, 0], off + 24);
    u32.set([sStart >>> 0, nPix >>> 0, tileOff >>> 0, tileCount >>> 0], off + 28);
  };

  let bank = 0; // wfShadeMain always populates bank 0
  let slot = 0;
  const initFlag = isFirstSample ? 1 : 0;

  let tempSlot = -1;
  if (enableTemporal) {
    tempSlot = slot++;
    writeSlot(tempSlot, 0, initFlag | 2, 0, nPix);
    bank = 1;
  }

  const spatialSlots = [];
  for (let sp = 0; sp < clampedSpatial; sp++) {
    const sSlot = slot++;
    writeSlot(sSlot, sp, initFlag | (bank << 3), 0, nPix);
    spatialSlots.push(sSlot);
    bank ^= 1;
  }

  const directBank = bank ^ 1;
  const shadeChunks = [];
  for (let tOff = 0; tOff < nPix; tOff += chunkCap) {
    const tCnt = Math.min(chunkCap, nPix - tOff);
    const shSlot = slot++;
    writeSlot(shSlot, 0, initFlag | (savePrev ? 4 : 0) | (bank << 3), tOff, tCnt);
    shadeChunks.push({ slot: shSlot, count: tCnt });
  }

  device.queue.writeBuffer(paramUniformBuf, 0, buf);

  const run1D = (pipe, bg, sl, count, label = 'restir1D') => {
    const wgX = Math.ceil(count / 64);
    assertDispatchWorkgroups(device, label, wgX, 1, 1);
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.setBindGroup(1, bindGroups.restirParamBG, [sl * paramAlign]);
    pass.dispatchWorkgroups(wgX, 1, 1);
    pass.end();
  };

  if (tempSlot >= 0) {
    run1D(pipelines.temporal, bindGroups.temporalBG, tempSlot, nPix, 'restirTemporal');
  }
  for (let i = 0; i < spatialSlots.length; i++) {
    run1D(pipelines.spatial, bindGroups.spatialBG, spatialSlots[i], nPix, `restirSpatial#${i}`);
  }

  // Write WfStep static shadow slots when unified wfShadow executes ReSTIR direct shadow rays
  if (wfStepUniformBuf && wfPipelines && wfBindGroups && wfIndirectBuf) {
    const wStride = wfStepAlign >> 2;
    const stepReset = new Uint32Array(7 * wStride);
    const putStep = (sIdx, mFlags) => {
      const o = sIdx * wStride;
      stepReset[o] = sampleIdx >>> 0;
      stepReset[o + 1] = 0;
      stepReset[o + 2] = sStart >>> 0;
      stepReset[o + 3] = nPix >>> 0;
      stepReset[o + 4] = waveCap >>> 0;
      stepReset[o + 5] = 0;
      stepReset[o + 6] = mFlags >>> 0;
      stepReset[o + 7] = 0;
      stepReset[o + 8] = sStart >>> 0;
      stepReset[o + 9] = nPix >>> 0;
      stepReset[o + 10] = directBank >>> 0;
      stepReset[o + 11] = svgfSlotBase >>> 0;
    };
    putStep(1, 3); // reset shadow counter (wfCtrl[2] = 0)
    putStep(3, 1); // prep indirectShadow
    putStep(5, decoupledSvgf ? 32 : 0); // wfShadowMain params
    device.queue.writeBuffer(wfStepUniformBuf, 0, stepReset);

    const runWf = (pipe, bg, sIdx, wgX) => {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.setBindGroup(1, wfBindGroups.wfStepBG, [sIdx * wfStepAlign]);
      pass.dispatchWorkgroups(wgX, 1, 1);
      pass.end();
    };
    const runWfInd = (pipe, bg, sIdx, byteOff) => {
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.setBindGroup(1, wfBindGroups.wfStepBG, [sIdx * wfStepAlign]);
      pass.dispatchWorkgroupsIndirect(wfIndirectBuf, byteOff);
      pass.end();
    };

    for (let ci = 0; ci < shadeChunks.length; ci++) {
      const ch = shadeChunks[ci];
      runWf(wfPipelines.prepIndirect, wfBindGroups.prepBG, 1, 1);
      run1D(pipelines.shade, bindGroups.shadeBG, ch.slot, ch.count, 'restirShade');
      runWf(wfPipelines.prepIndirect, wfBindGroups.prepBG, 3, 1);
      runWfInd(wfPipelines.shadow, wfBindGroups.shadowBG, 5, 12);
    }
  } else {
    for (let ci = 0; ci < shadeChunks.length; ci++) {
      run1D(pipelines.shade, bindGroups.shadeBG, shadeChunks[ci].slot, shadeChunks[ci].count, 'restirShade');
    }
  }

  return { finalBank: bank, directBank };
}
