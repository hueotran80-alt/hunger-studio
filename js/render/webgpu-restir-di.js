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
import { WGSL_SHADER_VM_META_LIB, WGSL_SHADER_VM_CORE_LIB, WGSL_SHADER_VM_LIB } from './webgpu-shader-vm.js';

export const RESTIR_SURF_BYTES_PER_PIXEL = 64; // 4 x vec4<f32>
export const RESTIR_RES_BYTES_PER_PIXEL = 32;  // 2 x vec4<f32> (ping-pong buffer allocates 2 banks = 64 B/px)
export const RESTIR_PREV_BYTES_PER_PIXEL = 80; // 5 x vec4<f32> (sf0, sf1, sf2, res.r0, res.r1)
export const RESTIR_PARAM_BYTES = 128;         // 8 x vec4

/**
 * Policy gate determining whether ReSTIR DI should run for the current frame.
 */
export function shouldEnableRestirDi({
  integrator = 'wavefront',
  restirDiOpt = 'auto',
  numAnalytic = 0,
  numEmissive = 0,
  aperture = 0,
  shutter = 0,
  pixelCount = 0,
  maxStorageBindingSize = 128 * 1024 * 1024,
  gpuTier = '',
} = {}) {
  if (integrator !== 'wavefront' || restirDiOpt === false) return false;
  const totalLights = (Number(numAnalytic) || 0) + (Number(numEmissive) || 0);
  if (totalLights <= 0) return false;
  const nPix = Math.max(0, pixelCount | 0);
  const maxSbb = Number(maxStorageBindingSize) || (128 * 1024 * 1024);
  if (nPix > 0 && nPix * RESTIR_PREV_BYTES_PER_PIXEL > maxSbb) return false;
  if (restirDiOpt === true) return true;
  if (restirDiOpt === 'auto') {
    if (gpuTier === 'integrated' && nPix > 2_500_000) return false;
    return totalLights >= 4 && Math.abs(Number(aperture) || 0) <= 1e-5 && Math.abs(Number(shutter) || 0) <= 1e-4;
  }
  return false;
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
  let hasMat = (matBase + 9u) < arrayLength(&materials);
  if (hasMat) {
    let m8 = materials[matBase + 8u];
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
      let m9 = materials[matBase + 9u];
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
      let m4 = materials[matBase + 4u];
      let sheen = max(m4.z, 0.0);
      if (sheen > 0.0) {
        let sheenCol = materials[matBase + 5u].xyz;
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

const buildRestirCommonLib = (useExactVmEmit) => /* wgsl */ `
${WGSL_RESTIR_APPROX_BSDF_LIB}

struct RestirParams {
  prevOrigin: vec4<f32>, // xyz, isOrtho
  prevFwd: vec4<f32>,    // xyz, rLen2
  prevRight: vec4<f32>,  // xyz, uLen2
  prevUp: vec4<f32>,     // xyz, fLen2
  p0: vec4<u32>,         // sampleIdx, passIdx, flags (1=initPixel,2=hasPrev,4=savePrev,8=srcBank), candidates
  p1: vec4<u32>,         // spatialNeighbors, spatialRadiusPx, maxBounces, frameSeed
  p2: vec4<f32>,         // pAnalytic, pEmissive, maxTemporalM, pad
  p3: vec4<u32>,         // pad0, pad1, pad2, pad3
};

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
    let l0 = lights[lb];
    let l1 = lights[lb + 1u];
    let l2 = lights[lb + 2u];
    let l3 = lights[lb + 3u];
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
    let nTris = arrayLength(&triGeom);
    if (idx >= nTris) { return out; }
    let taE = triAttr[idx];
    if (taE.emAreaPdf < 0.5 || taE.area <= 1e-12) { return out; }
    let tgE = triGeom[idx];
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
        let m1E = materials[mbE + 1u];
        let m3E = materials[mbE + 3u];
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

fn evalRestirTargetPdf(surf: RestirSurf, kind: u32, idx: u32, u: f32, v: f32, tShut: f32) -> f32 {
  if (surf.sf0.w <= 0.0 || kind == 0u) { return 0.0; }
  let pt = surf.sf0.xyz;
  let shN = surf.sf1.xyz;
  let sfMeta = bitcast<u32>(surf.sf1.w);
  let hasSss = (sfMeta & 1u) != 0u;
  let ng = decodeOctNormalF32(surf.sf2.z);

  let hitEps = rayOriginEps(pt, max(U.miscF2.x, 1e-5));
  let origin = pt + ng * hitEps;
  let ev = evalRestirLight(kind, idx, u, v, origin, tShut);
  if (ev.valid == 0u) { return 0.0; }

  let cosS = dot(shN, ev.wi);
  let minCos = select(0.0, -0.5, hasSss);
  if (cosS <= minCos) { return 0.0; }

  let bsdfVal = evalApproxBsdfFromSurf(surf, ev.wi);
  let effCos = select(1.0, cosS, cosS > 0.0);
  let radLum = max(dot(ev.radVal, vec3<f32>(0.2126, 0.7152, 0.0722)), 0.0);
  let contrib = bsdfVal * ev.radVal * effCos;
  let p = max(dot(contrib, vec3<f32>(0.2126, 0.7152, 0.0722)), radLum * effCos * 1e-5);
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
  let origin = pt + ng * hitEps;
  let ev = evalRestirLight(kind, idx, u, v, origin, tShut);
  if (ev.valid == 0u) { return 0.0; }
  let cosS = dot(shN, ev.wi);
  let minCos = select(0.0, -0.5, hasSss);
  if (cosS <= minCos) { return 0.0; }
  if (ev.noShadow != 0u) { return 1.0; }

  let originBack = pt - ng * hitEps;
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
  if (hitTri >= arrayLength(&triGeom)) { return out; }

  let tg = triGeom[hitTri];
  let ta = triAttr[hitTri];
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
  let m0 = materials[mb];
  let m1 = materials[mb + 1u];
  let m2 = materials[mb + 2u];
  let m3 = materials[mb + 3u];
  let m4 = materials[mb + 4u];
  let m5 = materials[mb + 5u];
  let m6 = materials[mb + 6u];
  let m7 = materials[mb + 7u];
  let m8 = materials[mb + 8u];
  let m9 = materials[mb + 9u];
  let m10 = materials[mb + 10u];
  let m11 = materials[mb + 11u];
  let m12 = materials[mb + 12u];
  let m13 = materials[mb + 13u];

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
  let nScale = m6.w;
  var usedVmNormal = false;
  let pLocal = tg.p0 + tg.e1 * hitU + tg.e2 * hitV;
  let pObj = vmResolveObjPos(instMatIdx, pt, pLocal, instIsIdentity);
  let cosNV = clamp(abs(dot(nsBase, -rd)), 0.0, 1.0);
  let vmFlags = vmMatFlags(instMatIdx);
  if ((vmFlags & 32u) != 0u) {
    let vmOut = evalShaderVm(instMatIdx, uv, uv1, uvFp, pObj, pt, nsBase, t1Base, t2Base, cosNV, (vmFlags & 4u) != 0u);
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
      let tn = vec3<f32>((texNorm.x * 2.0 - 1.0) * nScale, (texNorm.y * 2.0 - 1.0) * nScale, max(0.05, texNorm.z * 2.0 - 1.0));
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
    let ctn = vec3<f32>((texCcNorm.x * 2.0 - 1.0) * nScale, (texCcNorm.y * 2.0 - 1.0) * nScale, max(0.05, texCcNorm.z * 2.0 - 1.0));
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

// ─── Stage 1: Primary Hit Trace + Initial Candidate RIS + Visibility Check (8 storage buffers) ───
export const RESTIR_INIT_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> lights: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> restirSurf: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> restirRes: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read> stateBuf: array<vec4<f32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var emissiveTex: texture_2d<f32>;
@group(0) @binding(13) var prevTriTex: texture_2d<f32>;
@group(0) @binding(14) var texArr1: texture_2d_array<f32>;
@group(0) @binding(15) var texArr2: texture_2d_array<f32>;
@group(0) @binding(16) var clampSampler: sampler;
@group(0) @binding(17) var repeatClampSampler: sampler;
@group(0) @binding(18) var clampRepeatSampler: sampler;
@group(0) @binding(19) var instTex: texture_2d<f32>;
@group(0) @binding(20) var shaderVmTex: texture_2d<f32>;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_LIB}
${WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${WGSL_LIGHT_BVH_LIB}
${buildRestirCommonLib(false)}
${WGSL_RESTIR_EXACT_HIT_LIB}

@group(1) @binding(0) var<uniform> R: RestirParams;

fn writeInvalidInit(idx: u32) {
  let sb = idx * 4u;
  restirSurf[sb] = vec4<f32>(0.0);
  restirSurf[sb + 1u] = vec4<f32>(0.0);
  restirSurf[sb + 2u] = vec4<f32>(0.0);
  restirSurf[sb + 3u] = vec4<f32>(0.0);
  let rb = idx * 2u;
  restirRes[rb] = vec4<f32>(0.0);
  restirRes[rb + 1u] = vec4<f32>(0.0);
}

@compute @workgroup_size(8, 8)
fn restirInitMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let sampleIdx = R.p0.x;
  let initPixel = (R.p0.z & 1u) != 0u;
  if (!initPixel && stateBuf[idx].w >= 0.5) {
    writeInvalidInit(idx);
    return;
  }

  let isOrtho = U.camRight.w > 0.5;
  let aperture = U.camOrigin.w;
  let focusDist = max(0.01, U.camFwd.w);
  let shutter = clamp(U.camUp.w, 0.0, 1.0);
  let hasPrevCam = U.prevOrigin.w > 0.5;
  let pxSpread = min(length(U.camRight.xyz) / max(f32(w), 1.0), length(U.camUp.xyz) / max(f32(h), 1.0)) * 2.0;

  var q = makeQmc(gid.x, gid.y, sampleIdx, U.counts.x);
  let j = qmc2D(&q);
  let pxFlt = clamp(U.miscF2.w, 0.25, 1.0);
  let jPx = vec2<f32>(0.5) + (j - vec2<f32>(0.5)) * pxFlt;
  let ndcX = ((f32(gid.x) + jPx.x) / f32(w)) * 2.0 - 1.0;
  let ndcY = 1.0 - ((f32(gid.y) + jPx.y) / f32(h)) * 2.0;

  var cOrigin = U.camOrigin.xyz;
  var cFwd = U.camFwd.xyz;
  var cRight = U.camRight.xyz;
  var cUp = U.camUp.xyz;
  var tShut: f32 = 0.0;
  if (shutter > 1e-4 && (hasPrevCam || U.extra.z != 0u || U.miscF2.y >= 0.5)) {
    tShut = qmc1D(&q) * shutter;
    if (hasPrevCam) {
      cOrigin = mix(cOrigin, U.prevOrigin.xyz, tShut);
      cFwd = mix(cFwd, U.prevFwd.xyz, tShut);
      cRight = mix(cRight, U.prevRight.xyz, tShut);
      cUp = mix(cUp, U.prevUp.xyz, tShut);
    }
  }

  var ro = cOrigin;
  var rd = normalize(cFwd + cRight * ndcX + cUp * ndcY);
  if (isOrtho) {
    ro = cOrigin + cRight * ndcX + cUp * ndcY;
    rd = normalize(cFwd);
  } else if (aperture > 1e-5) {
    let dLens = qmc2D(&q);
    let lr = sqrt(dLens.x) * aperture;
    let lphi = TWO_PI * dLens.y;
    let focusPt = ro + rd * (focusDist / max(dot(rd, normalize(cFwd)), 1e-4));
    ro = ro + normalize(cRight) * (lr * cos(lphi)) + normalize(cUp) * (lr * sin(lphi));
    rd = normalize(focusPt - ro);
  }

  let maxBounces = max(1u, R.p1.z);
  let sceneEps = max(U.miscF2.x, 1e-5);
  var accumDist: f32 = 0.0;
  var foundHit = false;
  var fHitTri: u32 = 0xFFFFFFFFu;
  var fHitInst: u32 = 0xFFFFFFFFu;
  var fHitU: f32 = 0.0;
  var fHitV: f32 = 0.0;
  var fHitPt: vec3<f32> = vec3<f32>(0.0);

  // Match primary hit + alphaSkip loop of wfShadeMain cleanly
  for (var hop: u32 = 0u; hop < maxBounces; hop += 1u) {
    let hit = intersectBvh(ro, rd, 1e20, tShut);
    if (hit.tri == 0xFFFFFFFFu) { break; }

    let tg = triGeom[hit.tri];
    let ta = triAttr[hit.tri];
    let pt = ro + rd * hit.t;
    let hitEps = rayOriginEps(pt, sceneEps);
    let w0 = 1.0 - hit.u - hit.v;

    var instMatIdx = tg.mat;
    var instIsIdentity = true;
    var instFlags: u32 = 0u;
    var instFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
    if (U.miscF2.y >= 0.5 && hit.inst != 0xFFFFFFFFu) {
      let iMeta = loadInstTexel(hit.inst, 6u);
      instFlags = bitcast<u32>(iMeta.y);
      instIsIdentity = (instFlags & 1u) != 0u;
      let matOv = bitcast<u32>(iMeta.z);
      if (matOv != 0xFFFFFFFFu) { instMatIdx = matOv; }
      if (!instIsIdentity) {
        instFwd = getInstanceXforms(hit.inst, instFlags, tShut > 1e-4, tShut).fwd;
      }
    }

    let mb = instMatIdx * 14u;
    let m0 = materials[mb];
    let m2 = materials[mb + 2u];
    let m7 = materials[mb + 7u];
    let m10 = materials[mb + 10u];
    let m11 = materials[mb + 11u];

    var uv = vec2<f32>(0.0);
    var uv1 = vec2<f32>(0.0);
    var uvFp = vec2<f32>(0.0);
    let vmFlags = vmMatFlags(instMatIdx);
    var opacity = m2.z;
    var metal = clamp(m0.w, 0.0, 1.0);
    var trans = clamp(m2.x, 0.0, 1.0);
    if (m2.w >= -0.5 || m11.x >= -0.5 || m10.z >= -0.5 || (vmFlags & 1u) != 0u || ((vmFlags & 32u) != 0u && trans > 0.0)) {
      let ngL = cross(tg.e1, tg.e2);
      let ngRaw = select(cross(xformDir(instFwd, tg.e1), xformDir(instFwd, tg.e2)), ngL, instIsIdentity);
      let worldArea2 = length(ngRaw);
      let ngSurf = select(vec3<f32>(0.0, 1.0, 0.0), ngRaw / worldArea2, worldArea2 > 1e-8);
      let cosInc = max(abs(dot(rd, ngSurf)), 0.15);
      let coneW = select(pxSpread * (accumDist + hit.t), pxSpread, isOrtho);
      let duv0_1 = vec2<f32>(ta.uv1x - tg.uv0x, ta.uv1y - tg.uv0y);
      let duv0_2 = vec2<f32>(ta.uv2x - tg.uv0x, ta.uv2y - tg.uv0y);
      let uv0Area2 = abs(duv0_1.x * duv0_2.y - duv0_1.y * duv0_2.x);
      let duv1_1 = ta.uv1_01.zw - ta.uv1_01.xy;
      let duv1_2 = ta.uv1_2_vc12.xy - ta.uv1_01.xy;
      let uv1Area2 = abs(duv1_1.x * duv1_2.y - duv1_1.y * duv1_2.x);
      uvFp = vec2<f32>(
        select(0.0, (coneW / cosInc) * sqrt(uv0Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12),
        select(0.0, (coneW / cosInc) * sqrt(uv1Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12)
      );
      uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * hit.u + vec2<f32>(ta.uv2x, ta.uv2y) * hit.v;
      uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * hit.u + ta.uv1_2_vc12.xy * hit.v;
      if ((vmFlags & 1u) != 0u || ((vmFlags & 32u) != 0u && trans > 0.0)) {
        let pLocal = tg.p0 + tg.e1 * hit.u + tg.e2 * hit.v;
        let pObj = vmResolveObjPos(instMatIdx, pt, pLocal, instIsIdentity);
        let vmOut = evalShaderVmCore(instMatIdx, uv, uv1, uvFp, pObj, pt, ngSurf, abs(dot(ngSurf, -rd)));
        if ((vmFlags & 1u) != 0u) { opacity = vmOut.alpha; }
        metal = vmOut.metal;
      }
    }

    if (m2.w >= -0.5 || m11.x >= -0.5) {
      let texBase = sampleAtlas(m2.w, uv, uv1, uvFp);
      if (texBase.x >= 0.0) { opacity *= texBase.a; }
      let texAlp = sampleAtlas(m11.x, uv, uv1, uvFp);
      if (texAlp.x >= 0.0) { opacity *= texAlp.g; }
    }

    let alphaCutoff = clamp(m7.w, 0.0, 1.0);
    var alphaSkip = false;
    if (alphaCutoff > 0.0) {
      if (opacity < alphaCutoff) { alphaSkip = true; }
    } else if (opacity < 0.999 && qmc1D(&q) > opacity) {
      alphaSkip = true;
    }

    if (alphaSkip) {
      accumDist += hit.t + hitEps;
      ro = pt + rd * hitEps;
      continue;
    }

    if (m10.z >= -0.5) {
      let texTrans = sampleAtlas(m10.z, uv, uv1, uvFp);
      if (texTrans.x >= 0.0) { trans = clamp(trans * texTrans.r, 0.0, 1.0); }
    }
    if (trans > 0.0 && qmc1D(&q) < trans * (1.0 - metal)) {
      break;
    }

    accumDist += hit.t;
    fHitTri = hit.tri;
    fHitInst = hit.inst;
    fHitU = hit.u;
    fHitV = hit.v;
    fHitPt = pt;
    foundHit = true;
    break;
  }

  if (!foundHit) {
    writeInvalidInit(idx);
    return;
  }

  let shRes = buildExactHitShade(fHitTri, fHitInst, fHitU, fHitV, fHitPt, rd, accumDist, tShut, pxSpread, isOrtho);
  if (shRes.valid == 0u || dot(shRes.sh.n, shRes.v) <= 1e-4) {
    writeInvalidInit(idx);
    return;
  }

  var sh = shRes.sh;
  if (U.dims.w >= 2u && sh.subsurface > 0.0) {
    sh.ao = sh.ao * (1.0 - clamp(sh.subsurface, 0.0, 1.0));
    sh.subsurface = 0.0;
  }
  let hasSss = sh.subsurface > 0.0;
  let metaPack = select(0u, 1u, hasSss) | ((shRes.matIdx & 0xFFFFFFu) << 8u);
  let roughEst = clamp(sqrt(max(sh.alphaEff, 1e-4)), 0.04, 1.0);
  let iorNorm = clamp((clamp(materials[shRes.matIdx * 14u + 2u].y, 1.01, 5.0) - 1.0) * 0.25, 0.0, 1.0);
  let baseAo = clamp(sh.base * sh.ao, vec3<f32>(0.0), vec3<f32>(1.0));
  let p0Pack = pack4x8unorm(vec4<f32>(baseAo, roughEst));
  let p1Pack = pack4x8unorm(vec4<f32>(clamp(sh.metal, 0.0, 1.0), clamp(sh.subsurface, 0.0, 1.0), iorNorm, clamp(sh.clearcoat, 0.0, 1.0)));

  let surf = RestirSurf(
    vec4<f32>(shRes.pt, accumDist),
    vec4<f32>(sh.n, bitcast<f32>(metaPack)),
    vec4<f32>(bitcast<f32>(p0Pack), bitcast<f32>(p1Pack), encodeOctNormalF32(shRes.ng), encodeOctNormalF32(shRes.v)),
    vec4<f32>(bitcast<f32>(fHitTri), bitcast<f32>(fHitInst), fHitU, fHitV)
  );
  let sb = idx * 4u;
  restirSurf[sb] = surf.sf0;
  restirSurf[sb + 1u] = surf.sf1;
  restirSurf[sb + 2u] = surf.sf2;
  restirSurf[sb + 3u] = surf.sf3;

  // Candidate RIS sampling using Light BVH importance
  let origin = shRes.pt + shRes.ng * shRes.hitEps;
  let nTree = decodeOctNormalF32(encodeOctNormalF32(sh.n));
  let mCand = max(1u, R.p0.w);
  let pAnalytic = R.p2.x;
  let pEmissive = R.p2.y;
  let hasA = U.counts.y > 0u && pAnalytic > 0.0;
  let hasE = U.extra.x > 0u && pEmissive > 0.0;

  var rng = pcgHash(idx ^ (sampleIdx * 747796405u) ^ (R.p1.w * 2891336453u) ^ 0x517cc1b7u);
  var selKind: u32 = 0u;
  var selIdx: u32 = 0u;
  var selU: f32 = 0.0;
  var selV: f32 = 0.0;
  var selPHat: f32 = 0.0;
  var wSum: f32 = 0.0;

  for (var c: u32 = 0u; c < mCand; c += 1u) {
    var cKind: u32 = 0u;
    var pDom: f32 = 1.0;
    if (hasA && hasE) {
      if (rngNextF32(&rng) < pAnalytic) {
        cKind = 1u;
        pDom = pAnalytic;
      } else {
        cKind = 2u;
        pDom = pEmissive;
      }
    } else if (hasA) {
      cKind = 1u;
      pDom = 1.0;
    } else if (hasE) {
      cKind = 2u;
      pDom = 1.0;
    }
    if (cKind == 0u) { break; }

    let rSel = rngNextF32(&rng);
    var ls = LightBvhSample(0u, 1.0, 0u);
    if (cKind == 1u) {
      ls = sampleAnalyticLightBvh(origin, nTree, hasSss, rSel);
    } else {
      ls = sampleEmissiveLightBvh(origin, nTree, hasSss, rSel);
    }
    let cu = rngNextF32(&rng);
    let cv = rngNextF32(&rng);
    let wrsR = rngNextF32(&rng);
    if (ls.valid == 0u || ls.pmf <= 0.0) { continue; }

    let pSrc = max(pDom * ls.pmf, 1e-20);
    let pHat = evalRestirTargetPdf(surf, cKind, ls.idx, cu, cv, tShut);
    let w = pHat / pSrc;
    if (w > 0.0 && w < 1e20) {
      wSum += w;
      if (wrsR * wSum < w) {
        selKind = cKind;
        selIdx = ls.idx;
        selU = cu;
        selV = cv;
        selPHat = pHat;
      }
    }
  }

  var outW: f32 = select(0.0, wSum / (f32(mCand) * selPHat), selPHat > 1e-12 && wSum > 0.0 && selKind != 0u);
  if (outW > 0.0) {
    let vis = evalRestirVis(surf, selKind, selIdx, selU, selV, tShut);
    if (vis <= 0.0) { outW = 0.0; }
  }
  if (!(outW > 0.0 && outW < 1e20)) {
    outW = 0.0;
    if (selKind != 0u) { selPHat = 0.0; }
  }

  let rb = idx * 2u;
  restirRes[rb] = vec4<f32>(bitcast<f32>(selIdx), bitcast<f32>(selKind), selPHat, outW);
  restirRes[rb + 1u] = vec4<f32>(1.0, selU, selV, tShut);
}
`;

// ─── Stage 2: Unbiased Visibility-Aware Temporal Pairwise MIS Reuse (8 storage buffers) ───
export const RESTIR_TEMPORAL_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> lights: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read> restirSurf: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> restirRes: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read> restirPrev: array<vec4<f32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var prevTriTex: texture_2d<f32>;
@group(0) @binding(13) var texArr1: texture_2d_array<f32>;
@group(0) @binding(14) var texArr2: texture_2d_array<f32>;
@group(0) @binding(15) var clampSampler: sampler;
@group(0) @binding(16) var repeatClampSampler: sampler;
@group(0) @binding(17) var clampRepeatSampler: sampler;
@group(0) @binding(18) var instTex: texture_2d<f32>;
@group(0) @binding(19) var shaderVmTex: texture_2d<f32>;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_META_LIB}
${WGSL_SHADOW_TRANSMITTANCE_RESAMPLE_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${buildRestirCommonLib(false)}

@group(1) @binding(0) var<uniform> R: RestirParams;

@compute @workgroup_size(8, 8)
fn restirTemporalMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let nPix = w * h;
  let srcOff = idx * 2u;
  let dstOff = 2u * nPix + idx * 2u;

  let c0 = restirRes[srcOff];
  let c1 = restirRes[srcOff + 1u];

  let sb = idx * 4u;
  let sf0 = restirSurf[sb];
  let sf1 = restirSurf[sb + 1u];
  let sf2 = restirSurf[sb + 2u];
  let sf3 = restirSurf[sb + 3u];
  let hasPrev = (R.p0.z & 2u) != 0u;

  if (sf0.w <= 0.0 || !hasPrev) {
    restirRes[dstOff] = c0;
    restirRes[dstOff + 1u] = c1;
    return;
  }

  let curSurf = RestirSurf(sf0, sf1, sf2, sf3);
  let curTShut = c1.w;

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

  let rel = prevWorldPt - R.prevOrigin.xyz;
  var ndcX: f32 = -10.0;
  var ndcY: f32 = -10.0;
  var validProj = false;
  if (R.prevOrigin.w > 0.5) {
    ndcX = dot(rel, R.prevRight.xyz) / max(R.prevFwd.w, 1e-8);
    ndcY = dot(rel, R.prevUp.xyz) / max(R.prevRight.w, 1e-8);
    validProj = true;
  } else {
    let rLen2 = max(R.prevFwd.w, 1e-8);
    let uLen2 = max(R.prevRight.w, 1e-8);
    let f0 = R.prevFwd.xyz
      - R.prevRight.xyz * (dot(R.prevFwd.xyz, R.prevRight.xyz) / rLen2)
      - R.prevUp.xyz * (dot(R.prevFwd.xyz, R.prevUp.xyz) / uLen2);
    let f0Len2 = max(dot(f0, f0), 1e-8);
    let z = dot(rel, f0) / f0Len2;
    if (z > 1e-4) {
      let dRel = rel / z - R.prevFwd.xyz;
      ndcX = dot(dRel, R.prevRight.xyz) / rLen2;
      ndcY = dot(dRel, R.prevUp.xyz) / uLen2;
      validProj = true;
    }
  }

  if (!validProj || abs(ndcX) > 1.0 || abs(ndcY) > 1.0) {
    restirRes[dstOff] = c0;
    restirRes[dstOff + 1u] = c1;
    return;
  }

  let px = clamp(i32(floor((ndcX * 0.5 + 0.5) * f32(w))), 0, i32(w) - 1);
  let py = clamp(i32(floor((0.5 - ndcY * 0.5) * f32(h))), 0, i32(h) - 1);
  let pIdx = u32(py) * w + u32(px);
  let pb = pIdx * 5u;
  let ps0 = restirPrev[pb];
  let ps1 = restirPrev[pb + 1u];
  let ps2 = restirPrev[pb + 2u];
  let pr0 = restirPrev[pb + 3u];
  let pr1 = restirPrev[pb + 4u];

  let curMeta = bitcast<u32>(sf1.w);
  let prevMeta = bitcast<u32>(ps1.w);
  let curHasSss = (curMeta & 1u) != 0u;
  let prevHasSss = (prevMeta & 1u) != 0u;
  let curMatId = curMeta >> 8u;
  let prevMatId = prevMeta >> 8u;
  let distOk = abs(sf0.w - ps0.w) / max(sf0.w, 0.1) < 0.1;
  let posOk = length(prevWorldPt - ps0.xyz) < max(0.05 * sf0.w, 0.05);
  let geomOk = ps0.w > 0.0 && prevMatId == curMatId && curHasSss == prevHasSss && dot(sf1.xyz, ps1.xyz) > 0.9 && distOk && posOk;
  if (!geomOk) {
    restirRes[dstOff] = c0;
    restirRes[dstOff + 1u] = c1;
    return;
  }

  let prevSurf = RestirSurf(ps0, ps1, ps2, vec4<f32>(0.0));
  let mc = max(c1.x, 0.0);
  let maxM = max(1.0, R.p2.z) * max(mc, 1.0);
  let mi = clamp(pr1.x, 0.0, maxM);
  let wTot = mc + mi;
  if (!(wTot > 0.0)) {
    restirRes[dstOff] = c0;
    restirRes[dstOff + 1u] = c1;
    return;
  }

  var rng = pcgHash(idx ^ (R.p0.x * 2654435761u) ^ (R.p1.w * 1597334677u) ^ 0x3c6ef372u);
  let cIdx = bitcast<u32>(c0.x);
  let cKind = bitcast<u32>(c0.y);
  let cPHat = c0.z;
  let cW = c0.w;
  let nIdx = bitcast<u32>(pr0.x);
  let nKind = bitcast<u32>(pr0.y);
  let nPHat = pr0.z;
  let nW = pr0.w;

  var wSum: f32 = 0.0;
  var selIdx = cIdx;
  var selKind = cKind;
  var selPHat = cPHat;
  var selU = c1.y;
  var selV = c1.z;
  let prevTShut = pr1.w;

  if (nW > 0.0 && nPHat > 0.0 && nKind != 0u && mi > 0.0) {
    let pCanonAtN = evalRestirTargetPdf(curSurf, nKind, nIdx, pr1.y, pr1.z, curTShut)
      * evalRestirVis(curSurf, nKind, nIdx, pr1.y, pr1.z, curTShut);
    if (pCanonAtN > 0.0) {
      let pPrevAtN = evalRestirTargetPdf(prevSurf, nKind, nIdx, pr1.y, pr1.z, prevTShut)
        * evalRestirVis(prevSurf, nKind, nIdx, pr1.y, pr1.z, prevTShut);
      let denom = mi * pPrevAtN + mc * pCanonAtN;
      let m_i = select(0.0, mi * pPrevAtN / denom, denom > 0.0);
      let w_i = m_i * pCanonAtN * nW;
      let rPick = rngNextF32(&rng);
      if (w_i > 0.0 && w_i < 1e20) {
        wSum += w_i;
        if (rPick * wSum < w_i) {
          selIdx = nIdx;
          selKind = nKind;
          selPHat = pCanonAtN;
          selU = pr1.y;
          selV = pr1.z;
        }
      }
    }
  }

  var mCanon: f32 = 1.0;
  if (cW > 0.0 && cPHat > 0.0 && cKind != 0u && mi > 0.0) {
    let pPrevAtC = evalRestirTargetPdf(prevSurf, cKind, cIdx, c1.y, c1.z, prevTShut)
      * evalRestirVis(prevSurf, cKind, cIdx, c1.y, c1.z, prevTShut);
    let denomC = mi * pPrevAtC + mc * cPHat;
    mCanon = select(1.0, mc * cPHat / denomC, denomC > 0.0);
  }
  if (cW > 0.0 && cPHat > 0.0 && cKind != 0u) {
    let w_c = mCanon * cPHat * cW;
    let rPickC = rngNextF32(&rng);
    if (w_c > 0.0 && w_c < 1e20) {
      wSum += w_c;
      if (rPickC * wSum < w_c) {
        selIdx = cIdx;
        selKind = cKind;
        selPHat = cPHat;
        selU = c1.y;
        selV = c1.z;
      }
    }
  }

  var outW = select(0.0, wSum / selPHat, selPHat > 1e-12 && wSum > 0.0 && selKind != 0u);
  if (!(outW > 0.0 && outW < 1e20)) {
    outW = 0.0;
    selPHat = 0.0;
  }
  restirRes[dstOff] = vec4<f32>(bitcast<f32>(selIdx), bitcast<f32>(selKind), selPHat, outW);
  restirRes[dstOff + 1u] = vec4<f32>(mc + mi, selU, selV, curTShut);
}
`;

// ─── Stage 3: Unbiased Visibility-Aware Spatial Pairwise MIS Reuse (7 storage buffers) ───
export const RESTIR_SPATIAL_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> lights: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read> restirSurf: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> restirRes: array<vec4<f32>>;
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
${buildRestirCommonLib(false)}

@group(1) @binding(0) var<uniform> R: RestirParams;

@compute @workgroup_size(8, 8)
fn restirSpatialMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let nPix = w * h;
  let srcBank = (R.p0.z >> 3u) & 1u;
  let dstBank = srcBank ^ 1u;
  let srcOff = srcBank * 2u * nPix + idx * 2u;
  let dstOff = dstBank * 2u * nPix + idx * 2u;

  let c0 = restirRes[srcOff];
  let c1 = restirRes[srcOff + 1u];

  let sb = idx * 4u;
  let sf0 = restirSurf[sb];
  let sf1 = restirSurf[sb + 1u];
  let sf2 = restirSurf[sb + 2u];
  let sf3 = restirSurf[sb + 3u];
  if (sf0.w <= 0.0) {
    restirRes[dstOff] = vec4<f32>(0.0);
    restirRes[dstOff + 1u] = vec4<f32>(0.0);
    return;
  }

  let curSurf = RestirSurf(sf0, sf1, sf2, sf3);
  let curMeta = bitcast<u32>(sf1.w);
  let curHasSss = (curMeta & 1u) != 0u;
  let curP0 = unpack4x8unorm(bitcast<u32>(sf2.x));
  let curRough = curP0.w;

  let kReq = min(R.p1.x, 8u);
  let radPx = max(f32(R.p1.y), 1.0);
  var rng = pcgHash(idx ^ (R.p0.x * 747796405u) ^ (R.p0.y * 2654435761u) ^ (R.p1.w * 1597334677u) ^ 0x9b05688cu);

  var nbrIdx: array<u32, 8>;
  var kValid: u32 = 0u;
  for (var i: u32 = 0u; i < kReq; i += 1u) {
    let ru = rngNextF32(&rng);
    let rv = rngNextF32(&rng);
    let r = sqrt(ru) * radPx;
    let ang = TWO_PI * rv;
    let nx = i32(gid.x) + i32(round(r * cos(ang)));
    let ny = i32(gid.y) + i32(round(r * sin(ang)));
    if (nx < 0 || nx >= i32(w) || ny < 0 || ny >= i32(h)) { continue; }
    let nIdx = u32(ny) * w + u32(nx);
    if (nIdx == idx) { continue; }

    let nb = nIdx * 4u;
    let nsf0 = restirSurf[nb];
    if (nsf0.w <= 0.0) { continue; }
    let nsf1 = restirSurf[nb + 1u];
    let nsf2 = restirSurf[nb + 2u];
    let nMeta = bitcast<u32>(nsf1.w);
    let nHasSss = (nMeta & 1u) != 0u;
    if (nHasSss != curHasSss) { continue; }
    if (dot(sf1.xyz, nsf1.xyz) <= 0.9) { continue; }
    if (abs(sf0.w - nsf0.w) / max(sf0.w, 0.1) >= 0.1) { continue; }
    let nP0 = unpack4x8unorm(bitcast<u32>(nsf2.x));
    if (abs(curRough - nP0.w) > 0.25) { continue; }

    nbrIdx[kValid] = nIdx;
    kValid += 1u;
  }

  if (kValid == 0u) {
    restirRes[dstOff] = c0;
    restirRes[dstOff + 1u] = c1;
    return;
  }

  let mc = max(c1.x, 0.0);
  var wTot = mc;
  for (var i: u32 = 0u; i < kValid; i += 1u) {
    let ni = nbrIdx[i];
    let nr1 = restirRes[srcBank * 2u * nPix + ni * 2u + 1u];
    wTot += max(nr1.x, 0.0);
  }
  if (!(wTot > 0.0)) {
    restirRes[dstOff] = c0;
    restirRes[dstOff + 1u] = c1;
    return;
  }

  let mcPerK = mc / f32(kValid);
  let curTShut = c1.w;
  let cIdx = bitcast<u32>(c0.x);
  let cKind = bitcast<u32>(c0.y);
  let cPHat = c0.z;
  let cW = c0.w;

  var mCanon: f32 = 0.0;
  var wSum: f32 = 0.0;
  var selIdx = cIdx;
  var selKind = cKind;
  var selPHat = cPHat;
  var selU = c1.y;
  var selV = c1.z;
  var mOut = mc;

  for (var i: u32 = 0u; i < kValid; i += 1u) {
    let ni = nbrIdx[i];
    let nResOff = srcBank * 2u * nPix + ni * 2u;
    let nr0 = restirRes[nResOff];
    let nr1 = restirRes[nResOff + 1u];
    let mi = max(nr1.x, 0.0);
    mOut += mi;
    let pairScale = (mi + mcPerK) / wTot;

    let nb = ni * 4u;
    let nbrSurf = RestirSurf(restirSurf[nb], restirSurf[nb + 1u], restirSurf[nb + 2u], vec4<f32>(0.0));
    let nLIdx = bitcast<u32>(nr0.x);
    let nKind = bitcast<u32>(nr0.y);
    let nPHat = nr0.z;
    let nW = nr0.w;

    if (nW > 0.0 && nPHat > 0.0 && nKind != 0u && mi > 0.0) {
      let pCanonAtNi = evalRestirTargetPdf(curSurf, nKind, nLIdx, nr1.y, nr1.z, curTShut)
        * evalRestirVis(curSurf, nKind, nLIdx, nr1.y, nr1.z, curTShut);
      if (pCanonAtNi > 0.0) {
        let denom = mi * nPHat + mcPerK * pCanonAtNi;
        let m_i = select(0.0, (mi * nPHat / denom) * pairScale, denom > 0.0);
        let w_i = m_i * pCanonAtNi * nW;
        let rPick = rngNextF32(&rng);
        if (w_i > 0.0 && w_i < 1e20) {
          wSum += w_i;
          if (rPick * wSum < w_i) {
            selIdx = nLIdx;
            selKind = nKind;
            selPHat = pCanonAtNi;
            selU = nr1.y;
            selV = nr1.z;
          }
        }
      }
    }

    if (cW > 0.0 && cPHat > 0.0 && cKind != 0u) {
      let pNbrAtC = evalRestirTargetPdf(nbrSurf, cKind, cIdx, c1.y, c1.z, nr1.w)
        * evalRestirVis(nbrSurf, cKind, cIdx, c1.y, c1.z, nr1.w);
      let denomC = mi * pNbrAtC + mcPerK * cPHat;
      mCanon += select(pairScale, ((mcPerK * cPHat) / denomC) * pairScale, denomC > 0.0);
    } else {
      mCanon += pairScale;
    }
  }

  if (cW > 0.0 && cPHat > 0.0 && cKind != 0u) {
    let w_c = mCanon * cPHat * cW;
    let rPickC = rngNextF32(&rng);
    if (w_c > 0.0 && w_c < 1e20) {
      wSum += w_c;
      if (rPickC * wSum < w_c) {
        selIdx = cIdx;
        selKind = cKind;
        selPHat = cPHat;
        selU = c1.y;
        selV = c1.z;
      }
    }
  }

  var outW = select(0.0, wSum / selPHat, selPHat > 1e-12 && wSum > 0.0 && selKind != 0u);
  if (!(outW > 0.0 && outW < 1e20)) {
    outW = 0.0;
    selPHat = 0.0;
  }
  restirRes[dstOff] = vec4<f32>(bitcast<f32>(selIdx), bitcast<f32>(selKind), selPHat, outW);
  restirRes[dstOff + 1u] = vec4<f32>(mOut, selU, selV, curTShut);
}
`;

// ─── Stage 4: Final Full Principled BSDF v2 + Light BVH Emissive MIS Evaluation (8 storage buffers) ───
export const RESTIR_SHADE_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> lights: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read> restirSurf: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read_write> restirRes: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> restirPrev: array<vec4<f32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var emissiveTex: texture_2d<f32>;
@group(0) @binding(13) var prevTriTex: texture_2d<f32>;
@group(0) @binding(14) var texArr1: texture_2d_array<f32>;
@group(0) @binding(15) var texArr2: texture_2d_array<f32>;
@group(0) @binding(16) var clampSampler: sampler;
@group(0) @binding(17) var repeatClampSampler: sampler;
@group(0) @binding(18) var clampRepeatSampler: sampler;
@group(0) @binding(19) var instTex: texture_2d<f32>;
@group(0) @binding(20) var shaderVmTex: texture_2d<f32>;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_LIB}
${WGSL_SHADOW_TRANSMITTANCE_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${WGSL_SHADOW_TERMINATOR_LIB}
${WGSL_LIGHT_BVH_LIB}
${buildRestirCommonLib(true)}
${WGSL_RESTIR_EXACT_HIT_LIB}

@group(1) @binding(0) var<uniform> R: RestirParams;

@compute @workgroup_size(8, 8)
fn restirShadeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  if (gid.x >= w || gid.y >= h) { return; }

  let idx = gid.y * w + gid.x;
  let nPix = w * h;
  let srcBank = (R.p0.z >> 3u) & 1u;
  let directBank = srcBank ^ 1u;
  let savePrev = (R.p0.z & 4u) != 0u;

  let sb = idx * 4u;
  let sf0 = restirSurf[sb];
  let sf1 = restirSurf[sb + 1u];
  let sf2 = restirSurf[sb + 2u];
  let sf3 = restirSurf[sb + 3u];
  let rOff = srcBank * 2u * nPix + idx * 2u;
  let r0 = restirRes[rOff];
  let r1 = restirRes[rOff + 1u];

  if (savePrev) {
    let pb = idx * 5u;
    restirPrev[pb] = sf0;
    restirPrev[pb + 1u] = sf1;
    restirPrev[pb + 2u] = sf2;
    restirPrev[pb + 3u] = r0;
    restirPrev[pb + 4u] = r1;
  }

  let outOff = directBank * 2u * nPix + idx * 2u;
  let lIdx = bitcast<u32>(r0.x);
  let lKind = bitcast<u32>(r0.y);
  let resW = r0.w;

  if (sf0.w <= 0.0 || resW <= 0.0 || lKind == 0u) {
    restirRes[outOff] = vec4<f32>(0.0);
    return;
  }

  let hitTri = bitcast<u32>(sf3.x);
  let hitInst = bitcast<u32>(sf3.y);
  let hitU = sf3.z;
  let hitV = sf3.w;
  let viewV = decodeOctNormalF32(sf2.w);
  let rd = -viewV;
  let tShut = r1.w;
  let isOrtho = U.camRight.w > 0.5;
  let pxSpread = min(length(U.camRight.xyz) / max(f32(w), 1.0), length(U.camUp.xyz) / max(f32(h), 1.0)) * 2.0;

  let shRes = buildExactHitShade(hitTri, hitInst, hitU, hitV, sf0.xyz, rd, sf0.w, tShut, pxSpread, isOrtho);
  if (shRes.valid == 0u) {
    restirRes[outOff] = vec4<f32>(0.0);
    return;
  }

  var sh = shRes.sh;
  if (U.dims.w >= 2u && sh.subsurface > 0.0) {
    sh.ao = sh.ao * (1.0 - clamp(sh.subsurface, 0.0, 1.0));
    sh.subsurface = 0.0;
  }
  var rTermOff = vec3<f32>(0.0);
  if (hitTri < arrayLength(&triGeom)) {
    let tgR = triGeom[hitTri];
    let taR = triAttr[hitTri];
    let rw0 = 1.0 - hitU - hitV;
    var rIsId = true;
    var rFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
    var rInv = rFwd;
    if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
      let imR = loadInstTexel(hitInst, 6u);
      let ifR = bitcast<u32>(imR.y);
      rIsId = (ifR & 1u) != 0u;
      if (!rIsId) {
        let xfR = getInstanceXforms(hitInst, ifR, tShut > 1e-4, tShut);
        rFwd = xfR.fwd;
        rInv = xfR.inv;
      }
    }
    let rp0W = select(xformPoint(rFwd, tgR.p0), tgR.p0, rIsId);
    let rp1W = select(xformPoint(rFwd, tgR.p0 + tgR.e1), tgR.p0 + tgR.e1, rIsId);
    let rp2W = select(xformPoint(rFwd, tgR.p0 + tgR.e2), tgR.p0 + tgR.e2, rIsId);
    let rn0Raw = select(xformNormal(rInv, taR.n0), taR.n0, rIsId);
    let rn1Raw = select(xformNormal(rInv, taR.n1), taR.n1, rIsId);
    let rn2Raw = select(xformNormal(rInv, taR.n2), taR.n2, rIsId);
    let rn0W = select(shRes.ng, normalize(rn0Raw), dot(rn0Raw, rn0Raw) > 1e-8);
    let rn1W = select(shRes.ng, normalize(rn1Raw), dot(rn1Raw, rn1Raw) > 1e-8);
    let rn2W = select(shRes.ng, normalize(rn2Raw), dot(rn2Raw, rn2Raw) > 1e-8);
    rTermOff = shadowTerminatorOffset(shRes.pt, shRes.ng, rp0W, rp1W, rp2W, rn0W, rn1W, rn2W, rw0, hitU, hitV);
  }
  let origin = shRes.pt + rTermOff + shRes.ng * shRes.hitEps;
  let originBack = shRes.pt - shRes.ng * shRes.hitEps;
  let ev = evalRestirLight(lKind, lIdx, r1.y, r1.z, origin, tShut);
  if (ev.valid == 0u) {
    restirRes[outOff] = vec4<f32>(0.0);
    return;
  }

  let hasSss = sh.subsurface > 0.0;
  let minCos = select(0.0, -0.5, hasSss);
  let cosS = dot(sh.n, ev.wi);
  if (cosS <= minCos) {
    restirRes[outOff] = vec4<f32>(0.0);
    return;
  }

  var trSh = vec3<f32>(1.0);
  if (ev.noShadow == 0u) {
    let shOrg = select(originBack, origin, cosS > 0.0);
    let tmax = select(select(ev.dist * 0.996, ev.dist * 0.998, lKind == 1u), 1e20, ev.dist >= 1e19);
    trSh = shadowTransmittance(shOrg, ev.wi, tmax, tShut);
  }
  if (trSh.x + trSh.y + trSh.z <= 0.0) {
    restirRes[outOff] = vec4<f32>(0.0);
    return;
  }

  var misW: f32 = 1.0;
  if (lKind == 2u && U.extra.x > 0u) {
    let emPdfTag = triAttr[lIdx].emAreaPdf;
    if (emPdfTag > 0.5) {
      let emEntryIdx = u32(round(emPdfTag)) - 1u;
      let nTree = decodeOctNormalF32(encodeOctNormalF32(sh.n));
      let areaPdf = evalEmissiveLightBvhPdf(emEntryIdx, origin, nTree, hasSss, ev.area);
      if (areaPdf > 1e-10) {
        let solidPdf = areaPdf * (ev.dist * ev.dist) / max(ev.cosL, 1e-4);
        misW = powerHeuristic(solidPdf, evalBsdfPdf(sh, shRes.v, ev.wi));
      }
    }
  }

  let effCos = select(1.0, cosS, cosS > 0.0);
  let termW = select(1.0, shadowTerminatorFactor(shRes.ng, sh.n, ev.wi), cosS > 0.0);
  var contrib = evalBsdf(sh, shRes.v, ev.wi) * ev.radVal * trSh * (effCos * termW * misW * resW);
  contrib = vec3<f32>(
    select(0.0, contrib.x, contrib.x >= 0.0 && contrib.x < 1e20),
    select(0.0, contrib.y, contrib.y >= 0.0 && contrib.y < 1e20),
    select(0.0, contrib.z, contrib.z >= 0.0 && contrib.z < 1e20)
  );
  restirRes[outOff] = vec4<f32>(contrib, 1.0);
}
`;

export const RESTIR_DI_WGSL_SHADERS = Object.freeze({
  restirInit: RESTIR_INIT_WGSL,
  restirTemporal: RESTIR_TEMPORAL_WGSL,
  restirSpatial: RESTIR_SPATIAL_WGSL,
  restirShade: RESTIR_SHADE_WGSL,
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

export function commonTexBglSpecs(baseBinding, withEmissiveTex) {
  const specs = [
    { binding: baseBinding, kind: 'uniform' },
    { binding: baseBinding + 1, kind: 'tex-2d-array' },
    { binding: baseBinding + 2, kind: 'sampler' },
  ];
  let b = baseBinding + 3;
  if (withEmissiveTex) specs.push({ binding: b++, kind: 'tex-2d-unfilterable' });
  specs.push(
    { binding: b++, kind: 'tex-2d-unfilterable' },
    { binding: b++, kind: 'tex-2d-array' },
    { binding: b++, kind: 'tex-2d-array' },
    { binding: b++, kind: 'sampler' },
    { binding: b++, kind: 'sampler' },
    { binding: b++, kind: 'sampler' },
    { binding: b++, kind: 'tex-2d-unfilterable' },
    { binding: b++, kind: 'tex-2d-unfilterable' },
  );
  return specs;
}

/**
 * Compiles all 4 ReSTIR DI compute pipelines with strict WebGPU 1.0 Core bind group layouts.
 */
export async function createRestirDiPipelines(device, compileAndCheck) {
  const restirParamBGL = device.createBindGroupLayout({
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: RESTIR_PARAM_BYTES },
    }],
  });

  const initBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'ro-storage' },
    ...commonTexBglSpecs(9, true),
  ]);

  const temporalBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'ro-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'ro-storage' },
    ...commonTexBglSpecs(9, false),
  ]);

  const spatialBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'ro-storage' },
    { binding: 7, kind: 'rw-storage' },
    ...commonTexBglSpecs(8, false),
  ]);

  const shadeBGL = makeRestirBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'ro-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'rw-storage' },
    ...commonTexBglSpecs(9, true),
  ]);

  const makePipe = async (label, code, entryPoint, bgl) => {
    const mod = await compileAndCheck(label, code);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl, restirParamBGL] });
    return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint } });
  };

  const [init, temporal, spatial, shade] = await Promise.all([
    makePipe('restir_init', RESTIR_INIT_WGSL, 'restirInitMain', initBGL),
    makePipe('restir_temporal', RESTIR_TEMPORAL_WGSL, 'restirTemporalMain', temporalBGL),
    makePipe('restir_spatial', RESTIR_SPATIAL_WGSL, 'restirSpatialMain', spatialBGL),
    makePipe('restir_shade', RESTIR_SHADE_WGSL, 'restirShadeMain', shadeBGL),
  ]);

  return {
    layouts: { restirParamBGL, initBGL, temporalBGL, spatialBGL, shadeBGL },
    pipelines: { init, temporal, spatial, shade },
  };
}

/**
 * Encodes one full-frame sample of ReSTIR DI (init -> [temporal] -> spatial*P -> shade) into `enc`.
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
  sampleIdx,
  isFirstSample,
  enableTemporal,
  savePrev,
  prevCam,
  hasAnalytic,
  hasEmissive,
  candidates = 32,
  spatialPasses = 2,
  spatialNeighbors = 5,
  spatialRadius = 20,
  maxBounces = 5,
  frameSeed = 1,
  maxTemporalM = 20.0,
}) {
  const clampedSpatial = Math.max(0, Math.min(2, Math.round(Number(spatialPasses) || 0)));
  const totalSlots = 1 + (enableTemporal ? 1 : 0) + clampedSpatial + 1;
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

  const writeSlot = (slotIdx, passIdx, flags) => {
    const off = slotIdx * strideF32;
    f32.set([p[0] || 0, p[1] || 0, p[2] || 0, p[14] || 0], off);
    f32.set([p[3] || 0, p[4] || 0, p[5] || -1, rLen2], off + 4);
    f32.set([p[6] || 1, p[7] || 0, p[8] || 0, uLen2], off + 8);
    f32.set([p[9] || 0, p[10] || 1, p[11] || 0, fLen2], off + 12);
    u32.set([sampleIdx >>> 0, passIdx >>> 0, flags >>> 0, Math.max(1, candidates | 0) >>> 0], off + 16);
    u32.set([
      Math.max(1, Math.min(8, spatialNeighbors | 0)) >>> 0,
      Math.max(1, spatialRadius | 0) >>> 0,
      Math.max(1, maxBounces | 0) >>> 0,
      frameSeed >>> 0,
    ], off + 20);
    f32.set([pAnalytic, pEmissive, maxTemporalM, 0], off + 24);
  };

  let bank = 0;
  let slot = 0;
  const initFlag = isFirstSample ? 1 : 0;

  const initSlot = slot++;
  writeSlot(initSlot, 0, initFlag);

  let tempSlot = -1;
  if (enableTemporal) {
    tempSlot = slot++;
    writeSlot(tempSlot, 0, initFlag | 2);
    bank = 1;
  }

  const spatialSlots = [];
  for (let sp = 0; sp < clampedSpatial; sp++) {
    const sSlot = slot++;
    writeSlot(sSlot, sp, initFlag | (bank << 3));
    spatialSlots.push(sSlot);
    bank ^= 1;
  }

  const shadeSlot = slot++;
  writeSlot(shadeSlot, 0, initFlag | (savePrev ? 4 : 0) | (bank << 3));

  device.queue.writeBuffer(paramUniformBuf, 0, buf);

  const wx = Math.ceil(width / 8);
  const wy = Math.ceil(height / 8);
  const run = (pipe, bg, sl) => {
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.setBindGroup(1, bindGroups.restirParamBG, [sl * paramAlign]);
    pass.dispatchWorkgroups(wx, wy);
    pass.end();
  };

  run(pipelines.init, bindGroups.initBG, initSlot);
  if (tempSlot >= 0) {
    run(pipelines.temporal, bindGroups.temporalBG, tempSlot);
  }
  for (let i = 0; i < spatialSlots.length; i++) {
    run(pipelines.spatial, bindGroups.spatialBG, spatialSlots[i]);
  }
  run(pipelines.shade, bindGroups.shadeBG, shadeSlot);

  return { finalBank: bank, directBank: bank ^ 1 };
}
