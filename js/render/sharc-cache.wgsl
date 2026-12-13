// Stage 4: 3-Phase SHaRC 32-bit World-Space Radiance Cache
// Strict WebGPU 1.0 Core: <= 8 storage buffers per compute stage, pack2x16float HDR storage,
// 4% (5x5) sparse stochastic update, radial LOD voxel hashing with tombstone stale eviction,
// and bounce >= 1 cache query in Pass A before wfShade.

// === SECTION: SHARC_COMMON ===
struct SharcUniforms {
  p0: vec4<f32>, // camOrigin.xyz, baseVoxelSize
  p1: vec4<f32>, // lodScale, minQueryDistFactor, temporalAlpha, scaleRad
  u0: vec4<u32>, // capacityMask (cap-1), frameIdx, sparseOx, sparseOy
  u1: vec4<u32>, // maxAgeFrames, hasResolvedHistory, maxUpdateBounces, sparseStep
};

fn sharcPcg(v_in: u32) -> u32 {
  var state = v_in * 747796405u + 2891336453u;
  let word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  return (word >> 22u) ^ word;
}

fn sharcQuantizeNormal(n: vec3<f32>) -> u32 {
  let an = abs(n);
  if (an.x >= an.y && an.x >= an.z) {
    return select(1u, 0u, n.x >= 0.0);
  }
  if (an.y >= an.z) {
    return select(3u, 2u, n.y >= 0.0);
  }
  return select(5u, 4u, n.z >= 0.0);
}

fn sharcVoxelSizeAt(p: vec3<f32>, u: SharcUniforms) -> vec2<f32> {
  let dist = length(p - u.p0.xyz);
  let baseVs = max(u.p0.w, 1e-3);
  let scaled = max(1.0, dist * max(u.p1.x, 1e-4));
  let level = clamp(floor(log2(scaled)), 0.0, 7.0);
  return vec2<f32>(baseVs * exp2(level), level);
}

struct SharcKey {
  slotHash: u32,
  tag: u32,
  aux: vec2<u32>,
  voxelSize: f32,
};

const SHARC_TAG_LOCKED: u32 = 0xFFFFFFFFu;

fn sharcBuildKey(p: vec3<f32>, n: vec3<f32>, u: SharcUniforms) -> SharcKey {
  let vl = sharcVoxelSizeAt(p, u);
  let vs = vl.x;
  let lvl = u32(vl.y);
  let nrmId = sharcQuantizeNormal(n);
  let pJ = p + n * (vs * 0.05) + vec3<f32>(0.00137, 0.00173, 0.00191);
  let qi = clamp(vec3<i32>(floor(pJ / vs)), vec3<i32>(-131071), vec3<i32>(131071));
  let ux = u32(qi.x + 131072);
  let uy = u32(qi.y + 131072);
  let uz = u32(qi.z + 131072);
  let kLo = (ux & 0x3FFFFu) | ((uy & 0x3FFFu) << 18u);
  let kHi = ((uy >> 14u) & 0xFu) | ((uz & 0x3FFFFu) << 4u) | ((lvl & 0xFu) << 22u) | ((nrmId & 0x7u) << 26u) | 0x80000000u;
  let h0 = sharcPcg(kLo ^ sharcPcg(kHi));
  let slotHash = h0 & u.u0.x;
  // Reserve 0u = empty, 1u = tombstone, 0xFFFFFFFFu = insert-lock.
  var tag = max(sharcPcg(h0 ^ 0x9e3779b1u) | 2u, 3u);
  if (tag == SHARC_TAG_LOCKED) { tag = 3u; }
  return SharcKey(slotHash, tag, vec2<u32>(kLo, kHi), vs);
}

// === SECTION: SHARC_UPDATE ===
// 7 storage buffers (<= 8 WebGPU 1.0 Core limit)
// @include WGSL_CORE_STRUCTS
// @include WGSL_SHARC_COMMON

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> sceneAttrBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read> lightTreeBuf: array<vec4<u32>>;
@group(0) @binding(4) var<storage, read_write> sharcHashKeys: array<atomic<u32>>;
@group(0) @binding(5) var<storage, read_write> sharcHashAux: array<atomic<u32>>;
@group(0) @binding(6) var<storage, read_write> sharcAccum: array<atomic<u32>>;
@group(0) @binding(7) var<storage, read> sharcResolved: array<vec4<u32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var envTex: texture_2d<f32>;
@group(0) @binding(13) var texArr1: texture_2d_array<f32>;
@group(0) @binding(14) var texArr2: texture_2d_array<f32>;
@group(0) @binding(15) var clampSampler: sampler;
@group(0) @binding(16) var repeatClampSampler: sampler;
@group(0) @binding(17) var clampRepeatSampler: sampler;

@group(1) @binding(0) var<uniform> sharcU: SharcUniforms;

// @include WGSL_QMC_LIB
// @include WGSL_TEX_SAMPLING_LIB
// @include WGSL_ENV_EVAL_LIB
// @include WGSL_LIGHT_ACCESS_LIB
// @include WGSL_ENV_CDF_LIB
// @include WGSL_AABB_HELPER
// @include WGSL_INST_PREV_LIB
// @include WGSL_SCENE_ATTR_LIB
// @include WGSL_BVH_TRAVERSAL_LIB
// @include WGSL_SHADER_VM_CORE_LIB
// @include WGSL_LIGHT_BVH_LIB
// @include WGSL_SHADOW_TRANSMITTANCE_LIB
// @include WGSL_PRINCIPLED_BSDF_LIB
// @include WGSL_SHADOW_TERMINATOR_LIB

struct SharcVert {
  pt: vec3<f32>,
  store: u32,
  ns: vec3<f32>,
  hasCacheVal: u32,
  directOverPi: vec3<f32>,
  pad0: f32,
  refl: vec3<f32>,
  pad1: f32,
  emit: vec3<f32>,
  pad2: f32,
};

fn sharcHashAuxEqual(slot: u32, aux: vec2<u32>) -> bool {
  return atomicLoad(&sharcHashAux[slot * 2u]) == aux.x && atomicLoad(&sharcHashAux[slot * 2u + 1u]) == aux.y;
}

fn sharcWriteAux(slot: u32, aux: vec2<u32>, tag: u32) -> u32 {
  atomicStore(&sharcHashAux[slot * 2u], aux.x);
  atomicStore(&sharcHashAux[slot * 2u + 1u], aux.y);
  atomicStore(&sharcHashKeys[slot], tag);
  return slot;
}

fn sharcLookupResolvedInUpdate(p: vec3<f32>, n: vec3<f32>) -> vec4<f32> {
  let k = sharcBuildKey(p, n, sharcU);
  let mask = sharcU.u0.x;
  for (var probe: u32 = 0u; probe < 16u; probe += 1u) {
    let slot = (k.slotHash + probe) & mask;
    let cur = atomicLoad(&sharcHashKeys[slot]);
    if (cur == 0u) {
      return vec4<f32>(0.0);
    }
    if (cur == k.tag) {
      if (sharcHashAuxEqual(slot, k.aux)) {
        let rv = sharcResolved[slot];
        if (rv.z > 0u) {
          let rg = unpack2x16float(rv.x);
          let b0 = unpack2x16float(rv.y);
          return vec4<f32>(rg.x, rg.y, b0.x, 1.0);
        }
        return vec4<f32>(0.0);
      }
    }
  }
  return vec4<f32>(0.0);
}

fn sharcTryClaimSlot(slot: u32, expected: u32, k: SharcKey) -> u32 {
  let res = atomicCompareExchangeWeak(&sharcHashKeys[slot], expected, SHARC_TAG_LOCKED);
  if (res.exchanged) {
    return sharcWriteAux(slot, k.aux, k.tag);
  }
  if (res.old_value == k.tag && sharcHashAuxEqual(slot, k.aux)) {
    return slot;
  }
  return 0xFFFFFFFFu;
}

fn sharcFindOrInsertSlot(k: SharcKey) -> u32 {
  let mask = sharcU.u0.x;
  var firstTomb: u32 = 0xFFFFFFFFu;
  for (var probe: u32 = 0u; probe < 16u; probe += 1u) {
    let slot = (k.slotHash + probe) & mask;
    let cur = atomicLoad(&sharcHashKeys[slot]);
    if (cur == SHARC_TAG_LOCKED) {
      continue;
    }
    if (cur == k.tag) {
      if (sharcHashAuxEqual(slot, k.aux)) {
        return slot;
      }
    } else if (cur == 0u) {
      let dstSlot = select(firstTomb, slot, firstTomb == 0xFFFFFFFFu);
      let expected = select(1u, 0u, firstTomb == 0xFFFFFFFFu);
      let claimed = sharcTryClaimSlot(dstSlot, expected, k);
      if (claimed != 0xFFFFFFFFu) {
        return claimed;
      }
      if (dstSlot != slot) {
        let claimed2 = sharcTryClaimSlot(slot, 0u, k);
        if (claimed2 != 0xFFFFFFFFu) {
          return claimed2;
        }
      }
    } else if (cur == 1u && firstTomb == 0xFFFFFFFFu) {
      firstTomb = slot;
    }
  }
  if (firstTomb != 0xFFFFFFFFu) {
    return sharcTryClaimSlot(firstTomb, 1u, k);
  }
  return 0xFFFFFFFFu;
}

fn sharcDeposit(p: vec3<f32>, n: vec3<f32>, irradOverPi: vec3<f32>) {
  let k = sharcBuildKey(p, n, sharcU);
  let slot = sharcFindOrInsertSlot(k);
  if (slot == 0xFFFFFFFFu) { return; }
  let scale = max(sharcU.p1.w, 64.0);
  let c = clamp(irradOverPi, vec3<f32>(0.0), vec3<f32>(256.0));
  let base = slot * 4u;
  // Cap per-frame sample count so sumR/G/B * scale never wraps 32-bit atomic unsigned ints
  if (atomicLoad(&sharcAccum[base + 3u]) >= 4096u) { return; }
  atomicAdd(&sharcAccum[base], u32(round(c.x * scale)));
  atomicAdd(&sharcAccum[base + 1u], u32(round(c.y * scale)));
  atomicAdd(&sharcAccum[base + 2u], u32(round(c.z * scale)));
  atomicAdd(&sharcAccum[base + 3u], 1u);
}

fn evalSharcDirectOverPi(
  origin: vec3<f32>, originBack: vec3<f32>, ng: vec3<f32>, ns: vec3<f32>, tShut: f32,
  hasAnalytic: bool, hasEmissive: bool, hasHdri: bool, q: ptr<function, QmcSampler>
) -> vec3<f32> {
  var irradOverPi = vec3<f32>(0.0);

  if (hasAnalytic) {
    let rLight = qmc1D(q);
    let r2 = qmc2D(q);
    let ls = sampleAnalyticLightBvh(origin, ns, false, rLight);
    if (ls.valid != 0u && ls.pmf > 0.0) {
      let lb = ls.idx * 4u;
      let l0 = loadLightVec4(lb);
      let l1 = loadLightVec4(lb + 1u);
      let l2 = loadLightVec4(lb + 2u);
      let l3 = loadLightVec4(lb + 3u);
      let kind = u32(round(l0.x));
      let lpos = vec3<f32>(l0.y, l0.z, l0.w);
      let lcol = vec3<f32>(l1.x, l1.y, l1.z);
      let ldirRaw = vec3<f32>(l1.w, l2.x, l2.y);
      let lrad = l2.z;
      let noShadow = (kind != 3u) && (l3.w > 0.5);
      var wi = vec3<f32>(0.0);
      var dist = 1e20;
      var lradVal = vec3<f32>(0.0);
      var valid = false;

      if (kind == 1u) {
        let baseDir = normalize(ldirRaw);
        wi = baseDir;
        if (lrad > 1e-5) {
          let basisL = buildBasis(baseDir);
          let r = sqrt(r2.x) * sin(lrad);
          let phi = TWO_PI * r2.y;
          wi = normalize(baseDir + basisL[0] * (r * cos(phi)) + basisL[1] * (r * sin(phi)));
        }
        lradVal = lcol;
        valid = true;
      } else if (kind == 0u || kind == 2u) {
        var lightPt = lpos;
        if (lrad > 1e-5) {
          let z = 1.0 - 2.0 * r2.x;
          let r = sqrt(max(0.0, 1.0 - z * z));
          let phi = TWO_PI * r2.y;
          lightPt = lpos + vec3<f32>(r * cos(phi), r * sin(phi), z) * lrad;
        }
        let to = lightPt - origin;
        let d2 = dot(to, to);
        if (d2 > 1e-8) {
          dist = sqrt(d2);
          let rangeMax = l3.y;
          if (rangeMax <= 0.0 || dist < rangeMax) {
            wi = to / dist;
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
            if (kind == 2u) {
              let cosA = dot(-wi, normalize(ldirRaw));
              let cosOuter = l2.w;
              let cosInner = l3.x;
              if (cosA <= cosOuter) { atten = 0.0; }
              else if (cosA < cosInner) {
                let t = clamp((cosA - cosOuter) / max(cosInner - cosOuter, 1e-5), 0.0, 1.0);
                atten *= t * t * (3.0 - 2.0 * t);
              }
            }
            lradVal = lcol * atten;
            valid = atten > 0.0;
          }
        }
      } else if (kind == 3u) {
        let lnorm = normalize(ldirRaw);
        let hw = l2.w;
        let hh = l3.x;
        let uAx = normalize(vec3<f32>(l3.y, l3.z, l3.w));
        let vAx = cross(lnorm, uAx);
        let lightPt = lpos + uAx * ((r2.x * 2.0 - 1.0) * hw) + vAx * ((r2.y * 2.0 - 1.0) * hh);
        let to = lightPt - origin;
        let d2 = dot(to, to);
        if (d2 > 1e-8) {
          dist = sqrt(d2);
          wi = to / dist;
          let cosL = dot(-wi, lnorm);
          if (cosL > 1e-4) {
            let area = 4.0 * hw * hh;
            lradVal = lcol * (area * cosL / d2);
            valid = true;
          }
        }
      }

      if (valid) {
        let cosS = dot(ns, wi);
        if (cosS > 0.0) {
          let termW = shadowTerminatorFactor(ng, ns, wi);
          let shOrg = select(originBack, origin, cosS > 0.0);
          let tmax = select(dist * 0.998, 1e20, kind == 1u);
          let tr = select(shadowTransmittance(shOrg, wi, tmax, tShut), vec3<f32>(1.0), noShadow);
          irradOverPi = irradOverPi + lradVal * tr * (cosS * INV_PI * termW / ls.pmf);
        }
      }
    }
  }

  if (hasEmissive) {
    let rSel = qmc1D(q);
    let esL = sampleEmissiveLightBvh(origin, ns, false, rSel);
    if (esL.valid != 0u && esL.pmf > 0.0) {
      let ti = esL.idx;
      let areaPdf = esL.pmf / max(loadTriArea(ti), 1e-9);
      if (areaPdf > 1e-10) {
        let rTri = qmc2D(q);
        let s0 = sqrt(clamp(rTri.x, 0.0, 1.0));
        let bu = 1.0 - s0;
        let bv = rTri.y * s0;
        let tgL = loadTriGeom(ti);
        var p0 = tgL.p0;
        var e1 = tgL.e1;
        var e2 = tgL.e2;
        if (tShut > 1e-4 && U.extra.z != 0u) {
          let pv = loadPrevTri(ti);
          p0 = mix(p0, pv[0], tShut);
          e1 = mix(e1, pv[1], tShut);
          e2 = mix(e2, pv[2], tShut);
        }
        let lp = p0 + e1 * bu + e2 * bv;
        let ngEL = normalize(cross(e1, e2));
        let to = lp - origin;
        let d2 = dot(to, to);
        if (d2 > 1e-8) {
          let dist = sqrt(d2);
          let wi = to / dist;
          let cosS = dot(ns, wi);
          let cosL = abs(dot(-wi, ngEL));
          if (cosS > 0.0 && cosL > 1e-4) {
            let mbE = tgL.mat * 14u;
            let m1E = loadMatVec4(mbE + 1u);
            let m3E = loadMatVec4(mbE + 3u);
            var emCol = vec3<f32>(m1E.y, m1E.z, m1E.w);
            let vmEmFlags = vmMatFlags(tgL.mat);
            if ((vmEmFlags & 2u) != 0u) {
              let taE = loadTriAttr(ti);
              let bw0 = 1.0 - bu - bv;
              let uvL = vec2<f32>(tgL.uv0x, tgL.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;
              let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;
              let pObjL = vmResolveObjPos(tgL.mat, lp, lp, true);
              emCol = evalShaderVmEmit(tgL.mat, uvL, uv1L, pObjL, lp, ngEL, clamp(cosL, 0.0, 1.0));
            } else if (m3E.w >= -0.5) {
              let taE = loadTriAttr(ti);
              let bw0 = 1.0 - bu - bv;
              let uvL = vec2<f32>(tgL.uv0x, tgL.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;
              let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;
              let tEm = sampleAtlas(m3E.w, uvL, uv1L, vec2<f32>(0.0));
              if (tEm.x >= 0.0) { emCol = emCol * tEm.rgb; }
            }
            let solidPdf = areaPdf * d2 / cosL;
            let cosPdf = cosS * INV_PI;
            let misW = powerHeuristic(solidPdf, cosPdf);
            let termW = shadowTerminatorFactor(ng, ns, wi);
            let tr = shadowTransmittance(origin, wi, dist * 0.996, tShut);
            irradOverPi = irradOverPi + emCol * tr * (cosPdf * termW * misW / solidPdf);
          }
        }
      }
    }
  }

  if (hasHdri) {
    let rEnv = qmc2D(q);
    let es = sampleEnvCdf(rEnv.x, rEnv.y);
    if (es.valid > 0.5) {
      let cosS = dot(ns, es.dir);
      if (cosS > 0.0) {
        let cosPdf = cosS * INV_PI;
        let misW = powerHeuristic(es.pdf, cosPdf);
        let termW = shadowTerminatorFactor(ng, ns, es.dir);
        let tr = shadowTransmittance(origin, es.dir, 1e20, tShut);
        irradOverPi = irradOverPi + es.rad * tr * (cosPdf * termW * misW / es.pdf);
      }
    }
  }

  return irradOverPi;
}

@compute @workgroup_size(8, 8, 1)
fn sharcUpdateMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let w = U.dims.x;
  let h = U.dims.y;
  let stepN = max(1u, sharcU.u1.w);
  let gx = gid.x * stepN + sharcU.u0.z;
  let gy = gid.y * stepN + sharcU.u0.w;
  if (gx >= w || gy >= h) { return; }

  let frameIdx = sharcU.u0.y;
  var q = makeQmc(gx, gy, frameIdx, U.counts.x ^ 0x517cc1b7u);

  let isOrtho = U.camRight.w > 0.5;
  let shutter = clamp(U.camUp.w, 0.0, 1.0);
  let tShut = select(0.0, qmc1D(&q) * shutter, shutter > 1e-4);
  let jit = qmc2D(&q) - vec2<f32>(0.5);
  let ndcX = ((f32(gx) + 0.5 + jit.x) / f32(w)) * 2.0 - 1.0;
  let ndcY = 1.0 - ((f32(gy) + 0.5 + jit.y) / f32(h)) * 2.0;

  var ro = U.camOrigin.xyz;
  var rd = normalize(U.camFwd.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY);
  if (isOrtho) {
    ro = U.camOrigin.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY;
    rd = normalize(U.camFwd.xyz);
  }
  let sceneEps = max(U.miscF2.x, 1e-5);
  let hasAnalytic = U.counts.y > 0u;
  let hasEmissive = (U.extra.x > 0u) && ((U.chunk.z & 4u) != 0u);
  let hasHdri = (U.miscF.z > 0.5) && (U.bgColor.w > 0.0);
  let bgMode = u32(round(U.prevUp.w));
  let maxVerts = clamp(sharcU.u1.z, 1u, 4u);
  let hasResolvedHist = sharcU.u1.y != 0u;

  var verts: array<SharcVert, 4>;
  var vertCount: u32 = 0u;
  var terminalRad = vec3<f32>(0.0);
  var lastBsdfPdf: f32 = 1e6;
  var prevShadeN = vec3<f32>(0.0, 1.0, 0.0);
  var prevOrigin = ro;
  var prevWasDelta = true;
  var insideTrans = false;
  var mediumSigma = vec3<f32>(0.0);

  for (var b: u32 = 0u; b < maxVerts; b += 1u) {
    var hitInfo = HitInfo(1e20, 0.0, 0.0, 0xFFFFFFFFu, 0xFFFFFFFFu);
    var pt = vec3<f32>(0.0);
    var ng = vec3<f32>(0.0, 1.0, 0.0);
    var ns = vec3<f32>(0.0, 1.0, 0.0);
    var t1 = vec3<f32>(1.0, 0.0, 0.0);
    var t2 = vec3<f32>(0.0, 0.0, 1.0);
    var front = true;
    var hitEps = sceneEps;
    var base = vec3<f32>(0.0);
    var metal = 0.0;
    var rough = 0.5;
    var emit = vec3<f32>(0.0);
    var trans = 0.0;
    var ior = 1.5;
    var aoFactor = 1.0;
    var clearcoat = 0.0;
    var sheen = 0.0;
    var specInt = 0.5;
    var specColor = vec3<f32>(1.0);
    var sssW = 0.0;
    var attCol = vec3<f32>(1.0);
    var attDist = 0.0;
    var emAreaPdf = 0.0;
    var triArea = 1.0;
    var accumDist = 0.0;
    var hitValid = false;

    for (var alphaHop: u32 = 0u; alphaHop < 4u; alphaHop += 1u) {
      let h = intersectBvh(ro, rd, 1e20, tShut);
      if (h.tri == 0xFFFFFFFFu) {
        if (b >= 1u) {
          var skyMis: f32 = 1.0;
          if (!prevWasDelta && hasHdri) {
            skyMis = powerHeuristic(lastBsdfPdf, envPdf(rd));
          }
          if (bgMode == 1u) { terminalRad = U.bgColor.xyz * skyMis; }
          else { terminalRad = evalEnv(rd) * skyMis; }
        }
        break;
      }

      accumDist += h.t;
      if (insideTrans && max(mediumSigma.x, max(mediumSigma.y, mediumSigma.z)) > 0.0) {
        // Ignore Beer-Lambert on terminal if any, handle via refl below.
      }

      let tg = loadTriGeom(h.tri);
      let ta = loadTriAttr(h.tri);
      pt = ro + rd * h.t;
      hitEps = rayOriginEps(pt, sceneEps);
      let w0 = 1.0 - h.u - h.v;

      var instMatIdx = tg.mat;
      var instTint = vec3<f32>(1.0);
      var instEmBase: f32 = 0.0;
      var instFlags: u32 = 0u;
      var instIsIdentity = true;
      var instFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
      var instInv = instFwd;
      if (U.miscF2.y >= 0.5 && h.inst != 0xFFFFFFFFu) {
        let iMeta = loadInstTexel(h.inst, 6u);
        instFlags = bitcast<u32>(iMeta.y);
        instIsIdentity = (instFlags & 1u) != 0u;
        let matOv = bitcast<u32>(iMeta.z);
        if (matOv != 0xFFFFFFFFu) { instMatIdx = matOv; }
        let instT7 = loadInstTexel(h.inst, 7u);
        instTint = instT7.rgb;
        instEmBase = instT7.w;
        if (!instIsIdentity) {
          let xf = getInstanceXforms(h.inst, instFlags, tShut > 1e-4, tShut);
          instFwd = xf.fwd;
          instInv = xf.inv;
        }
      }

      let ngL = cross(tg.e1, tg.e2);
      let nsL = ta.n0 * w0 + ta.n1 * h.u + ta.n2 * h.v;
      ng = normalize(select(xformNormal(instInv, ngL), ngL, instIsIdentity));
      let nsMapped = select(xformNormal(instInv, nsL), nsL, instIsIdentity);
      ns = select(ng, normalize(nsMapped), dot(nsMapped, nsMapped) > 1e-8);
      if (dot(ns, ng) < 0.0) { ns = -ns; }
      front = dot(ng, rd) < 0.0;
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
      let m10 = loadMatVec4(mb + 10u);
      let m11 = loadMatVec4(mb + 11u);
      let m13 = loadMatVec4(mb + 13u);

      let uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * h.u + vec2<f32>(ta.uv2x, ta.uv2y) * h.v;
      let uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * h.u + ta.uv1_2_vc12.xy * h.v;
      let vcol = unpackVcol(ta.vc0) * w0 + unpackVcol(ta.uv1_2_vc12.z) * h.u + unpackVcol(ta.uv1_2_vc12.w) * h.v;
      let uvFp = vec2<f32>(0.0);

      base = m0.rgb * vcol * instTint;
      var opacity = m2.z;
      let texBase = sampleAtlas(m2.w, uv, uv1, uvFp);
      if (texBase.x >= 0.0) {
        base = base * texBase.rgb;
        opacity *= texBase.a;
      }
      let texAlp = sampleAtlas(m11.x, uv, uv1, uvFp);
      if (texAlp.x >= 0.0) { opacity *= texAlp.g; }

      metal = clamp(m0.w, 0.0, 1.0);
      rough = clamp(m1.x, 0.04, 1.0);
      let texRough = sampleAtlas(m3.y, uv, uv1, uvFp);
      if (texRough.x >= 0.0) { rough = clamp(rough * texRough.g, 0.04, 1.0); }
      let texMetal = sampleAtlas(m3.z, uv, uv1, uvFp);
      if (texMetal.x >= 0.0) { metal = clamp(metal * texMetal.b, 0.0, 1.0); }
      emit = vec3<f32>(m1.y, m1.z, m1.w);
      let texEmit = sampleAtlas(m3.w, uv, uv1, uvFp);
      if (texEmit.x >= 0.0) { emit = emit * texEmit.rgb; }

      aoFactor = 1.0;
      let texAo = sampleAtlas(m10.x, uv, uv1, uvFp);
      if (texAo.x >= 0.0) { aoFactor = clamp(1.0 - clamp(m10.y, 0.0, 1.0) * (1.0 - texAo.r), 0.0, 1.0); }
      trans = clamp(m2.x, 0.0, 1.0);
      ior = max(1.01, m2.y);
      clearcoat = clamp(m4.x, 0.0, 1.0);
      sheen = clamp(m4.z, 0.0, 1.0);
      specInt = m8.x;
      specColor = m8.yzw;
      sssW = clamp(m7.y, 0.0, 1.0);
      attCol = clamp(vec3<f32>(m5.w, m6.x, m6.y), vec3<f32>(1e-4), vec3<f32>(1.0));
      attDist = m6.z;
      if (instIsIdentity) {
        emAreaPdf = ta.emAreaPdf;
        triArea = ta.area;
      } else if (instEmBase > 0.5 && ta.emAreaPdf > 0.5) {
        emAreaPdf = f32((u32(round(instEmBase)) - 1u) + (u32(round(ta.emAreaPdf)) - 1u) + 1u);
        triArea = max(0.5 * length(cross(xformDir(instFwd, tg.e1), xformDir(instFwd, tg.e2))), 1e-9);
      } else {
        emAreaPdf = 0.0;
        triArea = ta.area;
      }

      let vmFlags = vmMatFlags(instMatIdx);
      let basis = buildBasis(ns);
      t1 = basis[0];
      t2 = basis[1];
      if ((vmFlags & 32u) != 0u) {
        let pLocal = tg.p0 + tg.e1 * h.u + tg.e2 * h.v;
        let pObj = vmResolveObjPos(instMatIdx, pt, pLocal, instIsIdentity);
        let cosNV = clamp(abs(dot(ns, -rd)), 0.0, 1.0);
        let vmOut = evalShaderVmCore(instMatIdx, uv, uv1, uvFp, pObj, pt, ns, cosNV);
        base = vmOut.base * vcol * instTint;
        metal = vmOut.metal;
        rough = vmOut.rough;
        if ((vmFlags & 1u) != 0u) { opacity = vmOut.alpha; }
        if ((vmFlags & 2u) != 0u) { emit = vmOut.emit; }
      }

      let alphaCutoff = clamp(m7.w, 0.0, 1.0);
      var alphaSkip = false;
      if (alphaCutoff > 0.0) {
        if (opacity < alphaCutoff) { alphaSkip = true; }
      } else if (opacity < 0.999 && qmc1D(&q) > opacity) {
        alphaSkip = true;
      }
      if (alphaSkip) {
        ro = pt + rd * hitEps;
        continue;
      }
      hitInfo = h;
      hitValid = true;
      break;
    }

    if (!hitValid) { break; }

    var beerAbs = vec3<f32>(1.0);
    if (insideTrans && max(mediumSigma.x, max(mediumSigma.y, mediumSigma.z)) > 0.0) {
      beerAbs = exp(-mediumSigma * accumDist);
    }

    var emMis: f32 = 1.0;
    if (b >= 1u && !prevWasDelta && dot(emit, emit) > 1e-6 && U.extra.x > 0u && emAreaPdf > 0.5) {
      let emEntryIdx = u32(round(emAreaPdf)) - 1u;
      let areaPdf = evalEmissiveLightBvhPdf(emEntryIdx, prevOrigin, prevShadeN, false, triArea);
      if (areaPdf > 1e-10) {
        let cosL = max(abs(dot(-rd, ng)), 1e-4);
        let solidPdf = areaPdf * (accumDist * accumDist) / cosL;
        emMis = powerHeuristic(lastBsdfPdf, solidPdf);
      }
    }

    let emitTerm = emit * emMis;

    // Transmissive glass or mirror specular vertex: trace delta/glossy bounce without polluting diffuse cache.
    if (trans > 0.0 && qmc1D(&q) < trans * (1.0 - metal)) {
      let v = -rd;
      let eta = select(ior, 1.0 / ior, front);
      let alphaG = clamp(rough, 0.02, 1.0) * clamp(rough, 0.02, 1.0);
      let a2G = alphaG * alphaG;
      let rG = qmc2D(&q);
      let vl = vec3<f32>(dot(v, t1), dot(v, t2), max(dot(v, ns), 1e-4));
      let hl = sampleGgxVndf(vl, alphaG, rG.x, rG.y);
      let hVec = normalize(t1 * hl.x + t2 * hl.y + ns * hl.z);
      let cosI = clamp(dot(v, hVec), 0.0, 1.0);
      let fr = fresnelDielectric(cosI, eta);
      let sin2t = eta * eta * (1.0 - cosI * cosI);
      var refracted = false;
      var reflTint = beerAbs;
      if (sin2t > 1.0 || qmc1D(&q) < fr) {
        rd = reflect(rd, hVec);
      } else {
        rd = normalize(eta * rd + (eta * cosI - sqrt(max(0.0, 1.0 - sin2t))) * hVec);
        refracted = true;
        if (front) { reflTint = reflTint * base; }
      }
      let entersSurface = dot(rd, ng) < 0.0;
      let offsetSign = select(1.0, -1.0, entersSurface);
      ro = pt + ng * (hitEps * offsetSign);
      insideTrans = select(!entersSurface, entersSurface, front);
      if (refracted) {
        if (front && attDist > 0.0) { mediumSigma = -log(attCol) / attDist; }
        else { mediumSigma = vec3<f32>(0.0); }
      }
      let nlAbs = max(abs(dot(rd, ns)), 1e-4);
      reflTint = reflTint * smithG1(nlAbs, a2G);

      verts[vertCount] = SharcVert(pt, 0u, ns, 0u, vec3<f32>(0.0), 0.0, reflTint, 0.0, emitTerm * beerAbs, 0.0);
      vertCount += 1u;
      lastBsdfPdf = 1e6;
      prevWasDelta = true;
      continue;
    }

    let v = -rd;
    if (dot(ns, v) <= 1e-4) {
      verts[vertCount] = SharcVert(pt, 0u, ns, 0u, vec3<f32>(0.0), 0.0, vec3<f32>(0.0), 0.0, emitTerm * beerAbs, 0.0);
      vertCount += 1u;
      break;
    }

    let isDiffuseStorable = (trans <= 0.01) && (metal < 0.35) && (rough >= 0.35) && (clearcoat < 0.2) && (sheen < 0.2) && (sssW <= 0.01);

    let origin = pt + ng * hitEps;
    let originBack = pt - ng * hitEps;
    let directOverPi = evalSharcDirectOverPi(origin, originBack, ng, ns, tShut, hasAnalytic, hasEmissive, hasHdri, &q);

    let nv = max(dot(ns, v), 1e-4);
    let f0d = (ior - 1.0) / (ior + 1.0);
    let f0Spec = clamp(specColor * (f0d * f0d) * clamp(specInt, 0.0, 2.0), vec3<f32>(0.0), vec3<f32>(1.0));
    let f0 = mix(f0Spec, base, metal);
    let fNv = schlick(f0, nv);
    let rEff = clamp(rough, 0.04, 1.0);
    let dfg = envBrdfApprox2(rEff, nv);
    let ess = ggxSingleScatterAlbedo(nv, rEff * rEff);
    let msComp = vec3<f32>(1.0) + f0 * ((1.0 / ess) - 1.0);
    let coatAtten = 1.0 - clearcoat * schlickScalar(0.04, nv);
    let diffRefl = base * (1.0 - metal) * (vec3<f32>(1.0) - fNv) * aoFactor * coatAtten;
    let specRefl = clamp((f0 * dfg.x + vec3<f32>(dfg.y)) * msComp, vec3<f32>(0.0), vec3<f32>(1.0)) * coatAtten;
    let totalRefl = (diffRefl + specRefl) * beerAbs;

    // On final bounce for deep paths (maxBounces >= 4), bootstrap higher bounces from resolved SHaRC cache.
    var cacheBoost = vec4<f32>(0.0);
    if ((b + 1u >= maxVerts) && (U.dims.w >= 4u) && hasResolvedHist && isDiffuseStorable) {
      cacheBoost = sharcLookupResolvedInUpdate(pt, ns);
    }

    var vDirect = directOverPi;
    var vRefl = totalRefl;
    var vGlossySplit: f32 = 0.0;
    var nextRo = origin;
    var nextRd = rd;
    var stopBounce = b + 1u >= maxVerts;
    var nextBsdfPdf = lastBsdfPdf;
    var nextDelta = prevWasDelta;

    if (!stopBounce) {
      if (isDiffuseStorable) {
        let rC = qmc2D(&q);
        let phi = TWO_PI * rC.x;
        let sinT = sqrt(clamp(rC.y, 0.0, 1.0));
        let cosT = sqrt(max(0.0, 1.0 - rC.y));
        let lDir = normalize(t1 * (cos(phi) * sinT) + t2 * (sin(phi) * sinT) + ns * cosT);
        if (dot(lDir, ng) <= 0.0) {
          stopBounce = true;
        } else {
          nextBsdfPdf = max(cosT * INV_PI, 1e-6);
          nextDelta = false;
          nextRd = lDir;
        }
      } else {
        let rG = qmc2D(&q);
        let alphaR = rEff * rEff;
        let vl = vec3<f32>(dot(v, t1), dot(v, t2), nv);
        let hl = sampleGgxVndf(vl, alphaR, rG.x, rG.y);
        let hVec = normalize(t1 * hl.x + t2 * hl.y + ns * hl.z);
        let lDir = reflect(-v, hVec);
        let nlS = dot(ns, lDir);
        if (dot(lDir, ng) <= 0.0 || nlS <= 0.0) {
          stopBounce = true;
        } else {
          let dVal = ggxDAniso(hl, alphaR, alphaR);
          let gVal = smithG1Aniso(vl, alphaR, alphaR);
          nextBsdfPdf = max((dVal * gVal) / (4.0 * nv), 1e-6);
          nextDelta = rough < 0.12;
          let llS = vec3<f32>(dot(lDir, t1), dot(lDir, t2), nlS);
          let vhS = max(dot(v, hVec), 0.0);
          vRefl = schlick(f0, vhS) * msComp * (smithG1Aniso(llS, alphaR, alphaR) * coatAtten) * beerAbs;
          vDirect = diffRefl * directOverPi * beerAbs;
          vGlossySplit = 1.0;
          nextRd = lDir;
        }
      }
    }

    verts[vertCount] = SharcVert(
      pt,
      select(0u, 1u, isDiffuseStorable && (maxVerts < 3u || b + 1u < maxVerts)),
      ns,
      select(0u, 1u, cacheBoost.w > 0.5),
      vDirect,
      vGlossySplit,
      vRefl,
      0.0,
      emitTerm * beerAbs,
      0.0
    );
    if (cacheBoost.w > 0.5) {
      terminalRad = cacheBoost.rgb;
    }
    vertCount += 1u;
    if (stopBounce) { break; }
    lastBsdfPdf = nextBsdfPdf;
    prevWasDelta = nextDelta;
    prevOrigin = origin;
    prevShadeN = ns;
    ro = nextRo;
    rd = nextRd;
  }

  // Propagate radiosity backwards from last vertex to primary vertex and deposit (E_in / PI).
  var runningOut = terminalRad;
  var ri: u32 = vertCount;
  while (ri > 0u) {
    ri -= 1u;
    let vt = verts[ri];
    if (vt.pad0 > 0.5) {
      runningOut = vt.emit + vt.directOverPi + vt.refl * runningOut;
    } else {
      var totalInOverPi = vt.directOverPi + runningOut;
      if (vt.hasCacheVal != 0u && ri + 1u == vertCount) {
        totalInOverPi = terminalRad;
      }
      if (vt.store != 0u) {
        sharcDeposit(vt.pt, vt.ns, totalInOverPi);
      }
      runningOut = vt.emit + vt.refl * totalInOverPi;
    }
  }
}

// === SECTION: SHARC_RESOLVE ===
// 4 storage buffers (<= 8 WebGPU 1.0 Core limit)
// @include WGSL_SHARC_COMMON

@group(0) @binding(0) var<storage, read_write> sharcHashKeys: array<u32>;
@group(0) @binding(1) var<storage, read_write> sharcHashAux: array<vec2<u32>>;
@group(0) @binding(2) var<storage, read_write> sharcAccum: array<u32>;
@group(0) @binding(3) var<storage, read_write> sharcResolved: array<vec4<u32>>;
@group(1) @binding(0) var<uniform> sharcU: SharcUniforms;

@compute @workgroup_size(64)
fn sharcResolveMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let idx = gid.x;
  let cap = sharcU.u0.x + 1u;
  if (idx >= cap) { return; }

  let aBase = idx * 4u;
  let cnt = sharcAccum[aBase + 3u];
  let sumR = sharcAccum[aBase];
  let sumG = sharcAccum[aBase + 1u];
  let sumB = sharcAccum[aBase + 2u];

  // Clear staging counters cleanly for the next frame.
  sharcAccum[aBase] = 0u;
  sharcAccum[aBase + 1u] = 0u;
  sharcAccum[aBase + 2u] = 0u;
  sharcAccum[aBase + 3u] = 0u;

  let key = sharcHashKeys[idx];
  if (key == 0xFFFFFFFFu) {
    sharcHashKeys[idx] = 0u;
    sharcResolved[idx] = vec4<u32>(0u);
    return;
  }
  if (key <= 1u) {
    sharcResolved[idx] = vec4<u32>(0u);
    return;
  }

  let prev = sharcResolved[idx];
  let prevRg = unpack2x16float(prev.x);
  let prevB0 = unpack2x16float(prev.y);
  let prevRad = vec3<f32>(prevRg.x, prevRg.y, prevB0.x);
  let prevWt = prev.z;
  let lastFrame = prev.w;
  let curFrame = sharcU.u0.y;
  let maxAge = max(1u, sharcU.u1.x);

  if (cnt > 0u) {
    let scale = max(sharcU.p1.w, 64.0);
    let newRad = vec3<f32>(f32(sumR), f32(sumG), f32(sumB)) / (f32(cnt) * scale);
    var merged = newRad;
    var newWt = min(cnt, 64u);
    if (prevWt > 0u) {
      let capHist = min(f32(prevWt), max(1.0, (1.0 / clamp(sharcU.p1.z, 0.02, 1.0)) - f32(cnt)));
      let w = clamp(f32(cnt) / (capHist + f32(cnt)), 0.02, 1.0);
      merged = mix(prevRad, newRad, w);
      newWt = min(prevWt + cnt, 128u);
    }
    let clamped = clamp(merged, vec3<f32>(0.0), vec3<f32>(65000.0));
    sharcResolved[idx] = vec4<u32>(
      pack2x16float(vec2<f32>(clamped.x, clamped.y)),
      pack2x16float(vec2<f32>(clamped.z, 0.0)),
      newWt,
      curFrame
    );
    return;
  }

  let age = select(0u, curFrame - lastFrame, curFrame >= lastFrame);
  if (prevWt == 0u || age > maxAge) {
    // Evict stale entry using tombstone (1u) so later linear-probe chains stay intact.
    sharcHashKeys[idx] = 1u;
    sharcHashAux[idx] = vec2<u32>(0u);
    sharcResolved[idx] = vec4<u32>(0u);
  }
}

// === SECTION: SHARC_QUERY ===
// 8 storage buffers (<= 8 WebGPU 1.0 Core limit)
// @include WGSL_CORE_STRUCTS
// @include WGSL_WF_STEP_STRUCT
// @include WGSL_SHARC_COMMON

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> accelBuf: array<vec4<u32>>;
@group(0) @binding(2) var<storage, read> sceneAttrBuf: array<vec4<u32>>;
@group(0) @binding(3) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> wfRayQueue: array<u32>;
@group(0) @binding(5) var<storage, read> wfCtrl: array<u32>;
@group(0) @binding(6) var<storage, read> sharcHashKeys: array<u32>;
@group(0) @binding(7) var<storage, read> sharcHashAux: array<vec2<u32>>;
@group(0) @binding(8) var<storage, read> sharcResolved: array<vec4<u32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var texArr1: texture_2d_array<f32>;
@group(0) @binding(13) var texArr2: texture_2d_array<f32>;
@group(0) @binding(14) var clampSampler: sampler;
@group(0) @binding(15) var repeatClampSampler: sampler;
@group(0) @binding(16) var clampRepeatSampler: sampler;

@group(1) @binding(0) var<uniform> wfStep: WfStep;
@group(2) @binding(0) var<uniform> sharcU: SharcUniforms;

// @include WGSL_TEX_SAMPLING_LIB
// @include WGSL_AABB_HELPER
// @include WGSL_INST_PREV_LIB
// @include WGSL_SCENE_ATTR_LIB
// @include WGSL_SHADER_VM_META_LIB
// @include WGSL_PRINCIPLED_BSDF_LIB

@compute @workgroup_size(64)
fn sharcQueryMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = wfCtrl[0];
  if (gid.x >= activeCount) { return; }

  let bounce = wfStep.p0.y;
  if (bounce < 1u) { return; }

  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let slotIdx = wfRayQueue[readBank * C + gid.x];

  let hBase = 2u * C + slotIdx * 2u;
  let h0 = wfPool[hBase];
  let h1 = wfPool[hBase + 1u];
  let hitT = h0.x;
  let hitU = h0.y;
  let hitV = h0.z;
  let hitTri = bitcast<u32>(h1.x);
  let hitInst = bitcast<u32>(h1.y);
  if (hitTri == 0xFFFFFFFFu || hitTri == 0x7EFFFFFFu) { return; }

  let pBase = 4u * C + slotIdx * 4u;
  let ps0 = wfPool[pBase];
  let ps1 = wfPool[pBase + 1u];
  let ps2 = wfPool[pBase + 2u];
  let ps3 = wfPool[pBase + 3u];
  let thr = ps0.xyz;
  let rad = ps1.xyz;
  let alpha = ps1.w;
  let mediumSigma = ps2.xyz;
  let coneWidth = ps2.w;
  let coneSpread = ps3.x;
  let flags = bitcast<u32>(ps3.z);

  // Only query SHaRC after a clean non-specular diffuse bounce; keep SSS, glass, mirror & volume exact.
  if ((flags & 16u) == 0u || (flags & (2u | 4u | 64u | 128u | 256u | 1024u)) != 0u) {
    return;
  }

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];
  let ro = r0.xyz;
  let tShut = r0.w;
  let rd = r1.xyz;
  let pt = ro + rd * hitT;

  let tg = loadTriGeom(hitTri);
  var instMatIdx = tg.mat;
  var instTint = vec3<f32>(1.0);
  var instIsIdentity = true;
  var instFwd = Affine3x4(vec4<f32>(1.0, 0.0, 0.0, 0.0), vec4<f32>(0.0, 1.0, 0.0, 0.0), vec4<f32>(0.0, 0.0, 1.0, 0.0));
  var instInv = instFwd;
  if (U.miscF2.y >= 0.5 && hitInst != 0xFFFFFFFFu) {
    let iMeta = loadInstTexel(hitInst, 6u);
    let instFlags = bitcast<u32>(iMeta.y);
    instIsIdentity = (instFlags & 1u) != 0u;
    let matOv = bitcast<u32>(iMeta.z);
    if (matOv != 0xFFFFFFFFu) { instMatIdx = matOv; }
    instTint = loadInstTexel(hitInst, 7u).rgb;
    if (!instIsIdentity) {
      let xf = getInstanceXforms(hitInst, instFlags, tShut > 1e-4, tShut);
      instFwd = xf.fwd;
      instInv = xf.inv;
    }
  }

  // Defer ShaderGraph VM materials to wfShadeMain for 100% bytecode parity.
  if (vmMatFlags(instMatIdx) != 0u) { return; }

  let ta = loadTriAttr(hitTri);
  let w0 = 1.0 - hitU - hitV;
  let ngL = cross(tg.e1, tg.e2);
  let nsL = ta.n0 * w0 + ta.n1 * hitU + ta.n2 * hitV;
  var ng = normalize(select(xformNormal(instInv, ngL), ngL, instIsIdentity));
  let nsMapped = select(xformNormal(instInv, nsL), nsL, instIsIdentity);
  var ns = select(ng, normalize(nsMapped), dot(nsMapped, nsMapped) > 1e-8);
  if (dot(ns, ng) < 0.0) { ns = -ns; }
  if (dot(ng, rd) >= 0.0) { ng = -ng; ns = -ns; }
  if (dot(ns, -rd) <= 1e-4) { return; }

  let mb = instMatIdx * 14u;
  let m0 = loadMatVec4(mb);
  let m1 = loadMatVec4(mb + 1u);
  let m2 = loadMatVec4(mb + 2u);
  let m3 = loadMatVec4(mb + 3u);
  let m4 = loadMatVec4(mb + 4u);
  let m7 = loadMatVec4(mb + 7u);
  let m8 = loadMatVec4(mb + 8u);
  let m10 = loadMatVec4(mb + 10u);
  let m11 = loadMatVec4(mb + 11u);

  let coneWidthNext = coneWidth + coneSpread * hitT;
  let worldArea2 = select(length(cross(xformDir(instFwd, tg.e1), xformDir(instFwd, tg.e2))), length(ngL), instIsIdentity);
  let duv0_1 = vec2<f32>(ta.uv1x - tg.uv0x, ta.uv1y - tg.uv0y);
  let duv0_2 = vec2<f32>(ta.uv2x - tg.uv0x, ta.uv2y - tg.uv0y);
  let uv0Area2 = abs(duv0_1.x * duv0_2.y - duv0_1.y * duv0_2.x);
  let duv1_1 = ta.uv1_01.zw - ta.uv1_01.xy;
  let duv1_2 = ta.uv1_2_vc12.xy - ta.uv1_01.xy;
  let uv1Area2 = abs(duv1_1.x * duv1_2.y - duv1_1.y * duv1_2.x);
  let cosInc = max(abs(dot(rd, ng)), 0.15);
  let surfFp = coneWidthNext / cosInc;
  let uvFp = vec2<f32>(
    select(0.0, surfFp * sqrt(uv0Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12),
    select(0.0, surfFp * sqrt(uv1Area2 / max(worldArea2, 1e-12)), worldArea2 > 1e-12)
  );
  let uv = vec2<f32>(tg.uv0x, tg.uv0y) * w0 + vec2<f32>(ta.uv1x, ta.uv1y) * hitU + vec2<f32>(ta.uv2x, ta.uv2y) * hitV;
  let uv1 = ta.uv1_01.xy * w0 + ta.uv1_01.zw * hitU + ta.uv1_2_vc12.xy * hitV;
  let vcol = unpackVcol(ta.vc0) * w0 + unpackVcol(ta.uv1_2_vc12.z) * hitU + unpackVcol(ta.uv1_2_vc12.w) * hitV;

  var base = m0.rgb * vcol * instTint;
  var opacity = m2.z;
  let texBase = sampleAtlas(m2.w, uv, uv1, uvFp);
  if (texBase.x >= 0.0) {
    base = base * texBase.rgb;
    opacity *= texBase.a;
  }
  let texAlp = sampleAtlas(m11.x, uv, uv1, uvFp);
  if (texAlp.x >= 0.0) { opacity *= texAlp.g; }

  // Skip transparent/alpha-cutout hits so wfShadeMain resolves stochastic opacity properly.
  if (clamp(m7.w, 0.0, 1.0) > 0.0 || opacity < 0.999) { return; }

  var metal = clamp(m0.w, 0.0, 1.0);
  var rough = clamp(m1.x, 0.04, 1.0);
  let texRough = sampleAtlas(m3.y, uv, uv1, uvFp);
  if (texRough.x >= 0.0) { rough = clamp(rough * texRough.g, 0.04, 1.0); }
  let texMetal = sampleAtlas(m3.z, uv, uv1, uvFp);
  if (texMetal.x >= 0.0) { metal = clamp(metal * texMetal.b, 0.0, 1.0); }
  var emit = vec3<f32>(m1.y, m1.z, m1.w);
  let texEmit = sampleAtlas(m3.w, uv, uv1, uvFp);
  if (texEmit.x >= 0.0) { emit = emit * texEmit.rgb; }

  var trans = clamp(m2.x, 0.0, 1.0);
  let texTrans = sampleAtlas(m10.z, uv, uv1, uvFp);
  if (texTrans.x >= 0.0) { trans = clamp(trans * texTrans.r, 0.0, 1.0); }
  var clearcoat = clamp(m4.x, 0.0, 1.0);
  let texCc = sampleAtlas(m10.w, uv, uv1, uvFp);
  if (texCc.x >= 0.0) { clearcoat = clamp(clearcoat * texCc.r, 0.0, 1.0); }
  let sheen = clamp(m4.z, 0.0, 1.0);
  let sssW = clamp(m7.y, 0.0, 1.0);

  // Skip emissive, transmissive, glossy, metallic, clearcoat, sheen, or SSS surfaces.
  if (dot(emit, emit) > 1e-6 || trans > 0.01 || metal >= 0.35 || rough < 0.35 || clearcoat >= 0.2 || sheen >= 0.2 || sssW > 0.01) {
    return;
  }

  let key = sharcBuildKey(pt, ns, sharcU);
  // Reject tight corners near baffles/crevices so Monte Carlo finishes short hops accurately.
  if (hitT < key.voxelSize * max(sharcU.p1.y, 1.0)) {
    return;
  }

  let mask = sharcU.u0.x;
  var foundSlot: u32 = 0xFFFFFFFFu;
  for (var probe: u32 = 0u; probe < 16u; probe += 1u) {
    let slot = (key.slotHash + probe) & mask;
    let cur = sharcHashKeys[slot];
    if (cur == 0u) { break; }
    if (cur == key.tag) {
      let aux = sharcHashAux[slot];
      if (aux.x == key.aux.x && aux.y == key.aux.y) {
        foundSlot = slot;
        break;
      }
    }
  }
  if (foundSlot == 0xFFFFFFFFu) { return; }

  let rv = sharcResolved[foundSlot];
  if (rv.z == 0u) { return; }

  let rg = unpack2x16float(rv.x);
  let b0 = unpack2x16float(rv.y);
  let cacheIrradOverPi = vec3<f32>(rg.x, rg.y, b0.x);

  var aoFactor: f32 = 1.0;
  let texAo = sampleAtlas(m10.x, uv, uv1, uvFp);
  if (texAo.x >= 0.0) { aoFactor = clamp(1.0 - clamp(m10.y, 0.0, 1.0) * (1.0 - texAo.r), 0.0, 1.0); }
  let ior = max(1.01, m2.y);
  let specInt = m8.x;
  let specColor = m8.yzw;
  let nv = max(dot(ns, -rd), 1e-4);
  let f0d = (ior - 1.0) / (ior + 1.0);
  let f0Spec = clamp(specColor * (f0d * f0d) * clamp(specInt, 0.0, 2.0), vec3<f32>(0.0), vec3<f32>(1.0));
  let f0 = mix(f0Spec, base, metal);
  let fNv = schlick(f0, nv);
  let dfg = envBrdfApprox2(rough, nv);
  let ess = ggxSingleScatterAlbedo(nv, rough * rough);
  let msComp = vec3<f32>(1.0) + f0 * ((1.0 / ess) - 1.0);
  let coatAtten = 1.0 - clearcoat * schlickScalar(0.04, nv);
  let specAlb = clamp((f0 * dfg.x + vec3<f32>(dfg.y)) * msComp, vec3<f32>(0.0), vec3<f32>(1.0));
  let refl = (base * (1.0 - metal) * (vec3<f32>(1.0) - fNv) * aoFactor + specAlb) * coatAtten;

  wfPool[pBase + 1u] = vec4<f32>(rad + thr * refl * cacheIrradOverPi, alpha);
  wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(0x7EFFFFFFu), h1.y, h1.z, h1.w);
}
