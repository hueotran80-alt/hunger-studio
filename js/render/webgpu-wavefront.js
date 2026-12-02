/**
 * Web Blender Studio - Wavefront Path Tracing Pipeline for WebGPU Cycles X
 *
 * Splits path tracing into 6 lean compute stages per bounce:
 *   1. wfPrepareIndirect : Computes GPU indirect workgroup counts & advances queues
 *   2. wfRayGen          : Primary QMC ray generation + O(1) Root-AABB Sky Cull
 *   3. wfIntersect       : Coherent BVH2/TLAS closest-hit traversal (reads/writes rays -> hits)
 *   4. wfShade           : Principled BSDF v2 + 19-ch tiered textures + Direct Light NEE emission + bounce compaction
 *   5. wfShadow          : Compacted 3-bank (Analytic/Emissive/HDRI) race-free shadow transmittance
 *   6. wfAccum           : Sample radiance + AOV accumulation + Cycles X adaptive convergence
 *
 * Strict WebGPU 1.0 Core compliance:
 *   - Every stage uses <= 8 storage buffers (counts: 2, 7, 5, 8, 7, 5)
 *   - Zero optional WebGPU features required
 *   - Automatic wave tiling caps scratch buffers safely below maxStorageBufferBindingSize at any resolution (even 4K+)
 *
 * File: js/render/webgpu-wavefront.js
 */

import {
  WGSL_CORE_STRUCTS,
  WGSL_QMC_LIB,
  WGSL_TEX_SAMPLING_LIB,
  WGSL_ENV_EVAL_LIB,
  WGSL_ENV_CDF_LIB,
  WGSL_AABB_HELPER,
  WGSL_INST_PREV_LIB,
  WGSL_LIGHT_BVH_LIB,
  WGSL_BVH_TRAVERSAL_LIB,
  WGSL_SHADOW_TRANSMITTANCE_LIB,
  WGSL_PRINCIPLED_BSDF_LIB,
  WGSL_SHADOW_TERMINATOR_LIB,
  WGSL_SSS_MATH_LIB,
  WGSL_RANDOM_WALK_SSS_LIB,
  WGSL_VOLUME_LIB,
} from './webgpu-wgsl-core.js';
import { WGSL_SHADER_VM_CORE_LIB, WGSL_SHADER_VM_LIB } from './webgpu-shader-vm.js';

export const MAX_WAVE_PATHS = 131072; // 128K concurrent paths/tile
export const WF_POOL_VEC4_PER_SLOT = 20; // 320 B/slot across 5 SoA regions (Ray, Hit, PathState, SampleAov, CanonicalGi)
export const WF_SHADOW_VEC4_PER_RAY = 3; // 48 B/shadow ray across 3 light-group banks
export const WF_CTRL_BYTES = 32; // 8 x u32 (active, next, shadow0..2, telemetry)
export const WF_INDIRECT_BYTES = 48; // 4 x 3 x u32 indirect dispatch args (separated for WebGPU sync scope)

/**
 * Computes a safe per-tile active path capacity that fits comfortably inside `maxStorageBufferBindingSize`
 * and `MAX_WAVE_PATHS` so 1080p/4K renders tile automatically without exceeding GPU binding limits.
 */
export function computeWaveTileCap(pixelCount, maxStorageBindingSize = 128 * 1024 * 1024, overrideCap = 0) {
  const nPix = Math.max(1, pixelCount | 0);
  const maxByBinding = Math.max(1, Math.floor((Number(maxStorageBindingSize) || (128 * 1024 * 1024)) / 384));
  const hardMax = Math.min(MAX_WAVE_PATHS, maxByBinding);
  const ov = Number(overrideCap) | 0;
  if (ov > 0) {
    return Math.max(1, Math.min(nPix, hardMax, ov));
  }
  return Math.max(1, Math.min(nPix, hardMax));
}

const WGSL_WF_STEP_STRUCT = /* wgsl */ `
struct WfStep {
  p0: vec4<u32>, // sampleIdx, bounce, tileStart, tileCount
  p1: vec4<u32>, // waveCap, readBank (0 or 1), modeFlags, shadowBankOrReset
};
`;

// ─── Stage 1: Indirect Dispatch Preparation & Queue Swap (2 storage buffers) ───
export const WF_PREP_INDIRECT_WGSL = /* wgsl */ `
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<storage, read_write> wfCtrl: array<u32>;
@group(0) @binding(1) var<storage, read_write> wfIndirect: array<u32>;
@group(1) @binding(0) var<uniform> wfStep: WfStep;

@compute @workgroup_size(1)
fn wfPrepIndirectMain() {
  let mode = wfStep.p1.z;
  if (mode == 3u) {
    // Reset per-sample queue counters before wfRayGen
    wfCtrl[0] = 0u;
    wfCtrl[1] = 0u;
    wfCtrl[2] = 0u;
    wfCtrl[3] = 0u;
    wfCtrl[4] = 0u;
    if (wfStep.p1.w != 0u) {
      wfCtrl[5] = 0u;
      wfCtrl[6] = 0u;
      wfCtrl[7] = 0u;
    }
  } else if (mode == 0u) {
    // After wfRayGen: prepare indirectRay for bounce 0 and clear next/shadow counters
    let a = wfCtrl[0];
    wfIndirect[0] = (a + 63u) >> 6u;
    wfIndirect[1] = 1u;
    wfIndirect[2] = 1u;
    wfCtrl[1] = 0u;
    wfCtrl[2] = 0u;
    wfCtrl[3] = 0u;
    wfCtrl[4] = 0u;
    wfCtrl[5] = wfCtrl[5] + a;
  } else if (mode == 1u) {
    // After wfShade: prepare indirectShadow0..2 before wfShadow banks run
    let s0 = wfCtrl[2];
    let s1 = wfCtrl[3];
    let s2 = wfCtrl[4];
    wfIndirect[3] = (s0 + 63u) >> 6u;
    wfIndirect[4] = 1u;
    wfIndirect[5] = 1u;
    wfIndirect[6] = (s1 + 63u) >> 6u;
    wfIndirect[7] = 1u;
    wfIndirect[8] = 1u;
    wfIndirect[9] = (s2 + 63u) >> 6u;
    wfIndirect[10] = 1u;
    wfIndirect[11] = 1u;
    wfCtrl[7] = wfCtrl[7] + s0 + s1 + s2;
  } else if (mode == 2u) {
    // After wfShadow: promote nextCount -> activeCount and prepare next bounce indirectRay
    let n = wfCtrl[1];
    wfCtrl[0] = n;
    wfCtrl[1] = 0u;
    wfCtrl[2] = 0u;
    wfCtrl[3] = 0u;
    wfCtrl[4] = 0u;
    wfIndirect[0] = (n + 63u) >> 6u;
    wfIndirect[1] = 1u;
    wfIndirect[2] = 1u;
    wfCtrl[6] = wfCtrl[6] + n;
  }
}
`;

// ─── Stage 2: Primary QMC Ray Generation & Root-AABB Sky Cull (7 storage buffers) ───
export const WF_RAYGEN_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read_write> accumBuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> gbuf: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> stateBuf: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> wfRayQueue: array<u32>;
@group(0) @binding(7) var<storage, read_write> wfCtrl: array<atomic<u32>>;
@group(0) @binding(8) var envTex: texture_2d<f32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_AABB_HELPER}
${WGSL_ENV_EVAL_LIB}

@compute @workgroup_size(64)
fn wfRayGenMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let w = U.dims.x;
  let h = U.dims.y;
  let pixelIdx = wfStep.p0.z + slotIdx;
  if (pixelIdx >= w * h) { return; }

  let gx = pixelIdx % w;
  let gy = pixelIdx / w;
  let gb = pixelIdx * 4u;
  let sampleIdx = wfStep.p0.x;
  let initPixel = (wfStep.p1.z & 1u) != 0u;
  let isOrtho = U.camRight.w > 0.5;
  let aperture = U.camOrigin.w;
  let focusDist = max(0.01, U.camFwd.w);
  let shutter = clamp(U.camUp.w, 0.0, 1.0);
  let bgMode = u32(round(U.prevUp.w));

  if (initPixel) {
    // Conservative Root-AABB Sky Cull (O(1) fast path matching traceMain; disabled when volume active)
    let hasVol = (wfStep.p1.z & 4u) != 0u;
    let canSkyCull = !hasVol && aperture <= 0.0 && shutter <= 1e-4 && arrayLength(&bvhNodes) > 0u;
    if (canSkyCull) {
      let ndcX = ((f32(gx) + 0.5) / f32(w)) * 2.0 - 1.0;
      let ndcY = 1.0 - ((f32(gy) + 0.5) / f32(h)) * 2.0;
      var roC = U.camOrigin.xyz;
      var rdC = normalize(U.camFwd.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY);
      if (isOrtho) {
        roC = U.camOrigin.xyz + U.camRight.xyz * ndcX + U.camUp.xyz * ndcY;
        rdC = normalize(U.camFwd.xyz);
      }
      let rb = cwbvhRootBounds(bvhNodes[0]);
      let rootMin = rb[0] - vec3<f32>(0.08);
      let rootMax = rb[1] + vec3<f32>(0.08);
      if (U.miscF2.y < -0.5 || hitAabb(rootMin, rootMax, roC, safeInvDir(rdC), 1e20) >= 1e29) {
        var bgRad = vec3<f32>(0.0);
        var bgA = 1.0;
        if (bgMode == 1u) { bgRad = U.bgColor.xyz; }
        else if (bgMode == 2u) { bgA = 0.0; }
        else { bgRad = evalEnv(rdC); }
        let lum = dot(bgRad, vec3<f32>(0.2126, 0.7152, 0.0722));
        accumBuf[pixelIdx] = vec4<f32>(bgRad, bgA);
        gbuf[gb] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        gbuf[gb + 1u] = vec4<f32>(0.0, 0.0, 0.0, 0.0);
        gbuf[gb + 2u] = vec4<f32>(0.0, 0.0, 0.0, -1.0);
        gbuf[gb + 3u] = vec4<f32>(lum, lum * lum, 1.0, 1.0);
        stateBuf[pixelIdx] = vec4<f32>(0.0, 0.0, 1.0, 2.0);
        return;
      }
    }
    accumBuf[pixelIdx] = vec4<f32>(0.0);
    gbuf[gb] = vec4<f32>(0.0);
    gbuf[gb + 1u] = vec4<f32>(0.0);
    gbuf[gb + 2u] = vec4<f32>(0.0, 0.0, 0.0, -1.0);
    gbuf[gb + 3u] = vec4<f32>(0.0);
    stateBuf[pixelIdx] = vec4<f32>(0.0);
  } else {
    let prevSt = stateBuf[pixelIdx];
    if (prevSt.w >= 0.5) {
      // Already sky-culled (>=1.5) or adaptively converged (>=0.5)
      return;
    }
  }

  let hasPrev = U.prevOrigin.w > 0.5;
  var q = makeQmc(gx, gy, sampleIdx, U.counts.x);
  let j = qmc2D(&q);
  let pxFlt = clamp(U.miscF2.w, 0.25, 1.0);
  let jPx = vec2<f32>(0.5) + (j - vec2<f32>(0.5)) * pxFlt;
  let ndcX = ((f32(gx) + jPx.x) / f32(w)) * 2.0 - 1.0;
  let ndcY = 1.0 - ((f32(gy) + jPx.y) / f32(h)) * 2.0;

  var cOrigin = U.camOrigin.xyz;
  var cFwd = U.camFwd.xyz;
  var cRight = U.camRight.xyz;
  var cUp = U.camUp.xyz;
  var tShut: f32 = 0.0;
  if (shutter > 1e-4 && (hasPrev || U.extra.z != 0u || U.miscF2.y >= 0.5)) {
    tShut = qmc1D(&q) * shutter;
    if (hasPrev) {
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

  let pxSpread = min(length(U.camRight.xyz) / max(f32(w), 1.0), length(U.camUp.xyz) / max(f32(h), 1.0)) * 2.0;
  let coneWidth = select(0.0, pxSpread, isOrtho);
  let coneSpread = select(pxSpread, 0.0, isOrtho);

  let C = wfStep.p1.x;
  let rBase = slotIdx * 2u;
  wfPool[rBase] = vec4<f32>(ro, tShut);
  wfPool[rBase + 1u] = vec4<f32>(rd, bitcast<f32>(pixelIdx));

  let pBase = 4u * C + slotIdx * 4u;
  wfPool[pBase] = vec4<f32>(1.0, 1.0, 1.0, 0.0);
  wfPool[pBase + 1u] = vec4<f32>(0.0, 0.0, 0.0, 1.0);
  wfPool[pBase + 2u] = vec4<f32>(0.0, 0.0, 0.0, coneWidth);
  wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(2u), 0.0);

  let aBase = 8u * C + slotIdx * 4u;
  wfPool[aBase] = vec4<f32>(0.0);
  wfPool[aBase + 1u] = vec4<f32>(0.0);
  wfPool[aBase + 2u] = vec4<f32>(0.0, 0.0, 0.0, -2.0);
  wfPool[aBase + 3u] = vec4<f32>(0.0);

  let giBase = 12u * C + slotIdx * 8u;
  wfPool[giBase + 6u] = vec4<f32>(0.0);

  let qPos = atomicAdd(&wfCtrl[0], 1u);
  wfRayQueue[qPos] = slotIdx;
}
`;

// ─── Stage 3: Coherent BVH2/TLAS Closest-Hit Traversal (5 storage buffers) ───
export const WF_INTERSECT_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> wfRayQueue: array<u32>;
@group(0) @binding(5) var<storage, read> wfCtrl: array<u32>;
@group(0) @binding(6) var prevTriTex: texture_2d<f32>;
@group(0) @binding(7) var instTex: texture_2d<f32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}

@compute @workgroup_size(64)
fn wfIntersectMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = wfCtrl[0];
  if (gid.x >= activeCount) { return; }

  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let slotIdx = wfRayQueue[readBank * C + gid.x];
  let pBase = 4u * C + slotIdx * 4u;
  if ((bitcast<u32>(wfPool[pBase + 3u].z) & 64u) != 0u) { return; }

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];

  let hit = intersectBvh(r0.xyz, r1.xyz, 1e20, r0.w);

  let hBase = 2u * C + slotIdx * 2u;
  wfPool[hBase] = vec4<f32>(hit.t, hit.u, hit.v, 0.0);
  wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(hit.tri), bitcast<f32>(hit.inst), 0.0, 0.0);
}
`;

// ─── Stage 3b: Dedicated Random-Walk Subsurface Scattering Stage (5 storage buffers, lazy-compiled on SSS scenes) ───
export const WF_SSS_WALK_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> wfRayQueue: array<u32>;
@group(0) @binding(5) var<storage, read> wfCtrl: array<u32>;
@group(0) @binding(6) var prevTriTex: texture_2d<f32>;
@group(0) @binding(7) var instTex: texture_2d<f32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_RANDOM_WALK_SSS_LIB}

@compute @workgroup_size(64)
fn wfSssWalkMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = wfCtrl[0];
  if (gid.x >= activeCount) { return; }

  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let slotIdx = wfRayQueue[readBank * C + gid.x];

  let pBase = 4u * C + slotIdx * 4u;
  let ps3 = wfPool[pBase + 3u];
  let flags = bitcast<u32>(ps3.z);
  if ((flags & 64u) == 0u) { return; }

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];
  let hBase = 2u * C + slotIdx * 2u;
  let w = U.dims.x;
  let pixelIdx = bitcast<u32>(r1.w);
  let sss0 = wfPool[hBase];
  let sss1 = wfPool[hBase + 1u];
  let packedSss = unpack4x8unorm(bitcast<u32>(sss1.x));
  let sssAniso = clamp(packedSss.x * 2.0 - 1.0, -0.85, 0.85);
  let entryU = packedSss.y;
  let entryV = packedSss.z;
  let entryMat = bitcast<u32>(sss1.y);
  let entryTri = bitcast<u32>(sss1.z);
  let entryInst = bitcast<u32>(sss1.w);
  let ps2 = wfPool[pBase + 2u];
  let baseAlbedo = ps2.xyz;

  var q = makeQmc(pixelIdx % w, pixelIdx / w, wfStep.p0.x, U.counts.x);
  q.dim = bitcast<u32>(ps3.y);
  let walk = runRandomWalkSss(
    r0.xyz, r1.xyz, entryMat, baseAlbedo,
    sss0.xyz, sss0.w, sssAniso, r0.w, &q
  );
  wfPool[pBase + 2u] = vec4<f32>(0.0, 0.0, 0.0, ps2.w);
  var outFlags = flags & ~(64u | 128u | 256u | 512u);
  let curPs0 = wfPool[pBase];
  if (walk.exitKind == 0u) {
    outFlags = outFlags | 512u;
    wfPool[pBase] = vec4<f32>(0.0, 0.0, 0.0, curPs0.w);
    wfPool[hBase] = vec4<f32>(1e20, 0.0, 0.0, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(walk.hit.tri), bitcast<f32>(walk.hit.inst), 0.0, 0.0);
  } else if (walk.exitKind == 1u) {
    outFlags = outFlags | 128u;
    wfPool[pBase] = vec4<f32>(curPs0.xyz * walk.throughput, curPs0.w);
    wfPool[rBase] = vec4<f32>(walk.prevPt, r0.w);
    wfPool[rBase + 1u] = vec4<f32>(walk.stepDir, r1.w);
    wfPool[hBase] = vec4<f32>(walk.hit.t, walk.hit.u, walk.hit.v, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(walk.hit.tri), bitcast<f32>(walk.hit.inst), 0.0, 0.0);
  } else {
    outFlags = outFlags | 256u;
    wfPool[pBase] = vec4<f32>(curPs0.xyz * walk.throughput, curPs0.w);
    wfPool[rBase] = vec4<f32>(r0.xyz, r0.w);
    wfPool[rBase + 1u] = vec4<f32>(walk.stepDir, r1.w);
    wfPool[hBase] = vec4<f32>(0.0, entryU, entryV, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(entryTri), bitcast<f32>(entryInst), 0.0, 0.0);
  }
  wfPool[pBase + 3u] = vec4<f32>(ps3.x, bitcast<f32>(q.dim), bitcast<f32>(outFlags), ps3.w);
}
`;

// ─── Stage 3c: Lazy WebGPU Heterogeneous Volumetrics (6 storage buffers, Woodcock Delta Tracking + God Rays NEE) ───
export const WF_VOLUME_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> lights: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> wfRayQueue: array<u32>;
@group(0) @binding(6) var<storage, read> wfCtrl: array<u32>;
@group(0) @binding(7) var<uniform> volU: VolumeUniforms;
@group(0) @binding(8) var emissiveTex: texture_2d<f32>;
@group(0) @binding(9) var envTex: texture_2d<f32>;
@group(0) @binding(10) var prevTriTex: texture_2d<f32>;
@group(0) @binding(11) var instTex: texture_2d<f32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_ENV_EVAL_LIB}
${WGSL_LIGHT_BVH_LIB}
${WGSL_SSS_MATH_LIB}
${WGSL_VOLUME_LIB}

fn volEvalAnalyticLight(p: vec3<f32>, vDir: vec3<f32>, g: f32, tShut: f32, q: ptr<function, QmcSampler>) -> vec3<f32> {
  let numL = U.counts.y;
  if (numL == 0u) { return vec3<f32>(0.0); }
  var ls = LightBvhSample(0u, 1.0, 0u);
  if (U.miscF2.w > 0.5) {
    ls = sampleAnalyticLightBvh(p, vec3<f32>(0.0, 1.0, 0.0), true, qmc1D(q));
  } else {
    ls = LightBvhSample(min(u32(qmc1D(q) * f32(numL)), numL - 1u), 1.0 / f32(numL), 1u);
  }
  if (ls.valid == 0u || ls.pmf <= 0.0) { return vec3<f32>(0.0); }
  let lb = ls.idx * 4u;
  let l0 = lights[lb];
  let l1 = lights[lb + 1u];
  let l2 = lights[lb + 2u];
  let l3 = lights[lb + 3u];
  let kind = u32(round(l0.x));
  let lpos = vec3<f32>(l0.y, l0.z, l0.w);
  let lcol = vec3<f32>(l1.x, l1.y, l1.z);
  let ldirRaw = vec3<f32>(l1.w, l2.x, l2.y);
  let lrad = l2.z;
  let noShadow = (kind != 3u) && (l3.w > 0.5);
  let r2 = qmc2D(q);
  var wi = vec3<f32>(0.0);
  var dist: f32 = 1e20;
  var lradVal = vec3<f32>(0.0);
  var valid = false;

  if (kind == 1u) {
    let baseDir = normalize(ldirRaw);
    wi = baseDir;
    if (lrad > 1e-5) {
      let basisL = sssBuildBasis(baseDir);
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
    let to = lightPt - p;
    let d2 = dot(to, to);
    if (d2 > 1e-8) {
      dist = sqrt(d2);
      let rangeMax = l3.y;
      if (rangeMax <= 0.0 || dist < rangeMax) {
        wi = to / dist;
        var rangeWin: f32 = 1.0;
        if (rangeMax > 0.0) {
          let rNorm = dist / rangeMax;
          let r4 = rNorm * rNorm * rNorm * rNorm;
          let rf = clamp(1.0 - r4, 0.0, 1.0);
          rangeWin = rf * rf;
        }
        let rawDecay = l3.z;
        var decay: f32 = 2.0;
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
    let to = lightPt - p;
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

  if (!valid) { return vec3<f32>(0.0); }
  let tr = select(volShadowTransmittance(p, wi, dist, tShut, q), 1.0, noShadow);
  if (tr <= 0.0) { return vec3<f32>(0.0); }
  let phase = volPhaseHG(dot(vDir, wi), g);
  return lradVal * (phase * tr / ls.pmf);
}

@compute @workgroup_size(64)
fn wfVolumeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = wfCtrl[0];
  if (gid.x >= activeCount) { return; }
  let maj = max(volU.p0.x, 0.0);
  if (maj <= 1e-6) { return; }

  let sampleIdx = wfStep.p0.x;
  let bounce = wfStep.p0.y;
  let maxBounces = max(1u, U.dims.w);
  if (bounce >= maxBounces) { return; }
  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let slotIdx = wfRayQueue[readBank * C + gid.x];

  let pBase = 4u * C + slotIdx * 4u;
  let ps3 = wfPool[pBase + 3u];
  let flags = bitcast<u32>(ps3.z);
  if ((flags & (4u | 64u | 128u | 256u | 512u)) != 0u) { return; }

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];
  let ro = r0.xyz;
  let tShut = r0.w;
  let rd = r1.xyz;
  let pixelIdx = bitcast<u32>(r1.w);

  let hBase = 2u * C + slotIdx * 2u;
  let h0 = wfPool[hBase];
  let h1 = wfPool[hBase + 1u];
  let hitTri = bitcast<u32>(h1.x);
  let surfDist = select(h0.x, volU.p0.z, hitTri == 0xFFFFFFFFu);

  let seg = volIntersectDomain(ro, rd, surfDist);
  if (seg.y <= seg.x + 1e-5) { return; }

  let w = U.dims.x;
  var q = makeQmc(pixelIdx % w, pixelIdx / w, sampleIdx, U.counts.x);
  q.dim = bitcast<u32>(ps3.y);

  var t = seg.x;
  var scattered = false;
  var step: u32 = 0u;
  if (volU.p0.w <= 1e-5 && volU.p2.w <= 1e-4) {
    let dt = -log(max(1.0 - qmc1D(&q), 1e-7)) / maj;
    t += dt;
    if (t < seg.y) { scattered = true; }
  } else {
    while (step < 64u) {
      let dt = -log(max(1.0 - qmc1D(&q), 1e-7)) / maj;
      t += dt;
      if (t >= seg.y) { break; }
      let dLoc = volEvalDensity(ro + rd * t);
      if (qmc1D(&q) < clamp(dLoc / maj, 0.0, 1.0)) {
        scattered = true;
        break;
      }
      step += 1u;
    }
  }

  var aovDone = (flags & 1u) != 0u;
  if (!aovDone && bounce == 0u && hitTri == 0xFFFFFFFFu) {
    let aBase = 8u * C + slotIdx * 4u;
    wfPool[aBase] = vec4<f32>(1.0, 1.0, 1.0, 12.0);
    wfPool[aBase + 1u] = vec4<f32>(-rd, 1.0);
    wfPool[aBase + 2u] = vec4<f32>(ro + rd * 12.0, -3.0);
    wfPool[aBase + 3u] = vec4<f32>(1.0, 0.0, 0.0, 0.0);
    aovDone = true;
  }

  let ps0 = wfPool[pBase];
  var thr = ps0.xyz;
  if (!scattered) {
    if (step >= 64u && t < seg.y) {
      thr = thr * exp(-maj * (seg.y - t) * 0.5);
      wfPool[pBase] = vec4<f32>(thr, ps0.w);
    }
    let outFlagsMiss = (flags & ~1u) | (select(0u, 1u, aovDone));
    wfPool[pBase + 3u] = vec4<f32>(ps3.x, bitcast<f32>(q.dim), bitcast<f32>(outFlagsMiss), ps3.w);
    return;
  }

  let p = ro + rd * t;
  let ps1 = wfPool[pBase + 1u];
  var rad = ps1.xyz;
  let alpha = ps1.w;
  let alb = clamp(volU.p1.xyz, vec3<f32>(0.0), vec3<f32>(1.0));
  let emitVol = max(volU.p2.xyz, vec3<f32>(0.0));
  let g = clamp(volU.p0.y, -0.85, 0.85);

  rad = rad + thr * emitVol;
  thr = thr * alb;

  if (U.counts.y > 0u) {
    rad = rad + thr * volEvalAnalyticLight(p, rd, g, tShut, &q);
  }
  if ((bounce + 1u) >= maxBounces && U.bgColor.w > 0.0) {
    let wiEnv = sssSampleHenyeyGreenstein(rd, g, qmc2D(&q));
    let trEnv = volShadowTransmittance(p, wiEnv, max(volU.p0.z, 0.1), tShut, &q);
    rad = rad + thr * evalEnv(wiEnv) * trEnv;
  }

  let newDir = sssSampleHenyeyGreenstein(rd, g, qmc2D(&q));
  let hgPdf = max(volPhaseHG(dot(rd, newDir), g), 1e-4);

  let stashPrimaryAov = (bounce == 0u) && (hitTri != 0xFFFFFFFFu) && !aovDone;
  if (stashPrimaryAov) {
    let aBaseVol = 8u * C + slotIdx * 4u;
    wfPool[aBaseVol] = vec4<f32>(p, tShut);
    wfPool[aBaseVol + 1u] = vec4<f32>(newDir, r1.w);
  } else {
    let invalidId = U.counts.x * 0u + 0xFFFFFFFFu;
    wfPool[rBase] = vec4<f32>(p, tShut);
    wfPool[rBase + 1u] = vec4<f32>(newDir, r1.w);
    wfPool[hBase] = vec4<f32>(1e20, 0.0, 0.0, 0.0);
    wfPool[hBase + 1u] = vec4<f32>(bitcast<f32>(invalidId), bitcast<f32>(invalidId), 0.0, 0.0);
  }
  wfPool[pBase] = vec4<f32>(thr, hgPdf);
  wfPool[pBase + 1u] = vec4<f32>(rad, select(alpha, 1.0, bounce == 0u));
  let outFlags = (select(0u, 1u, aovDone)) | 8u | 1024u | (flags & 48u);
  wfPool[pBase + 3u] = vec4<f32>(ps3.x, bitcast<f32>(q.dim), bitcast<f32>(outFlags), ps3.w);
}
`;

// ─── Stage 4: Principled BSDF v2 + Tiered Textures + Direct Light Shadow Emission (8 storage buffers) ───
export const WF_SHADE_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(2) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(3) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> lights: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> wfRayQueue: array<u32>;
@group(0) @binding(7) var<storage, read_write> wfShadowBuf: array<vec4<f32>>;
@group(0) @binding(8) var<storage, read_write> wfCtrl: array<atomic<u32>>;
@group(0) @binding(9) var<uniform> texAtlas: TexAtlasUniforms;
@group(0) @binding(10) var texArr0: texture_2d_array<f32>;
@group(0) @binding(11) var atlasSampler: sampler;
@group(0) @binding(12) var envTex: texture_2d<f32>;
@group(0) @binding(13) var envCdfTex: texture_2d<f32>;
@group(0) @binding(14) var envRowCdfTex: texture_2d<f32>;
@group(0) @binding(15) var emissiveTex: texture_2d<f32>;
@group(0) @binding(16) var prevTriTex: texture_2d<f32>;
@group(0) @binding(17) var texArr1: texture_2d_array<f32>;
@group(0) @binding(18) var texArr2: texture_2d_array<f32>;
@group(0) @binding(19) var clampSampler: sampler;
@group(0) @binding(20) var repeatClampSampler: sampler;
@group(0) @binding(21) var clampRepeatSampler: sampler;
@group(0) @binding(22) var instTex: texture_2d<f32>;
@group(0) @binding(23) var shaderVmTex: texture_2d<f32>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_QMC_LIB}
${WGSL_TEX_SAMPLING_LIB}
${WGSL_SHADER_VM_LIB}
${WGSL_ENV_EVAL_LIB}
${WGSL_ENV_CDF_LIB}
${WGSL_INST_PREV_LIB}
${WGSL_LIGHT_BVH_LIB}
${WGSL_PRINCIPLED_BSDF_LIB}
${WGSL_SHADOW_TERMINATOR_LIB}

fn pushShadowRay(bank: u32, C: u32, slotIdx: u32, shOrg: vec3<f32>, tMax: f32, wi: vec3<f32>, tShut: f32, contrib: vec3<f32>) {
  let pos = atomicAdd(&wfCtrl[2u + bank], 1u);
  let sBase = (bank * C + pos) * 3u;
  wfShadowBuf[sBase] = vec4<f32>(shOrg, tMax);
  wfShadowBuf[sBase + 1u] = vec4<f32>(wi, tShut);
  wfShadowBuf[sBase + 2u] = vec4<f32>(contrib, bitcast<f32>(slotIdx));
}

fn pushNextRay(writeBank: u32, C: u32, slotIdx: u32, ro: vec3<f32>, tShut: f32, rd: vec3<f32>, pixelIdx: u32) {
  let rBase = slotIdx * 2u;
  wfPool[rBase] = vec4<f32>(ro, tShut);
  wfPool[rBase + 1u] = vec4<f32>(rd, bitcast<f32>(pixelIdx));
  let qPos = atomicAdd(&wfCtrl[1], 1u);
  wfRayQueue[writeBank * C + qPos] = slotIdx;
}

@compute @workgroup_size(64)
fn wfShadeMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let activeCount = atomicLoad(&wfCtrl[0]);
  if (gid.x >= activeCount) { return; }

  let sampleIdx = wfStep.p0.x;
  let bounce = wfStep.p0.y;
  let C = wfStep.p1.x;
  let readBank = wfStep.p1.y;
  let writeBank = readBank ^ 1u;
  let slotIdx = wfRayQueue[readBank * C + gid.x];

  let rBase = slotIdx * 2u;
  let r0 = wfPool[rBase];
  let r1 = wfPool[rBase + 1u];
  var ro = r0.xyz;
  let tShut = r0.w;
  var rd = r1.xyz;
  let pixelIdx = bitcast<u32>(r1.w);

  let w = U.dims.x;
  let gx = pixelIdx % w;
  let gy = pixelIdx / w;

  let hBase = 2u * C + slotIdx * 2u;
  let h0 = wfPool[hBase];
  let h1 = wfPool[hBase + 1u];
  let hitT = h0.x;
  let hitU = h0.y;
  let hitV = h0.z;
  let hitTri = bitcast<u32>(h1.x);
  let hitInst = bitcast<u32>(h1.y);

  let pBase = 4u * C + slotIdx * 4u;
  let ps0 = wfPool[pBase];
  let ps1 = wfPool[pBase + 1u];
  let ps2 = wfPool[pBase + 2u];
  let ps3 = wfPool[pBase + 3u];
  var thr = ps0.xyz;
  var lastBsdfPdf = ps0.w;
  var rad = ps1.xyz;
  var alpha = ps1.w;
  var mediumSigma = ps2.xyz;
  var coneWidth = ps2.w;
  var coneSpread = ps3.x;
  let savedDim = bitcast<u32>(ps3.y);
  let flags = bitcast<u32>(ps3.z);
  var aovDone = (flags & 1u) != 0u;
  var specularBounce = (flags & 2u) != 0u;
  var insideTrans = (flags & 4u) != 0u;
  var prevHasSss = (flags & 8u) != 0u;
  var prevShadeNOct = ps3.w;

  let maxBounces = max(1u, U.dims.w);
  let bgMode = u32(round(U.prevUp.w));
  let sceneEps = max(U.miscF2.x, 1e-5);
  let restirGiOn = (U.chunk.w & 4u) != 0u;
  let giBase = 12u * C + slotIdx * 8u;
  var curGiState: u32 = select(0u, bitcast<u32>(wfPool[giBase + 6u].z), restirGiOn);

  // 1. Ray missed scene geometry
  if (hitTri == 0xFFFFFFFFu) {
    if ((flags & 512u) != 0u) {
      if (curGiState == 1u) {
        rad = vec3<f32>(0.0);
        wfPool[giBase + 6u].z = bitcast<f32>(3u);
      }
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      let outFlagsAbs = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & 48u);
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(savedDim), bitcast<f32>(outFlagsAbs), prevShadeNOct);
      return;
    }
    if ((flags & 1024u) != 0u) {
      let outFlagsVol = (select(0u, 1u, aovDone)) | 8u | (flags & 48u);
      wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(savedDim), bitcast<f32>(outFlagsVol), prevShadeNOct);
      if ((bounce + 1u) < maxBounces && (thr.x + thr.y + thr.z > 1e-4)) {
        pushNextRay(writeBank, C, slotIdx, ro, tShut, rd, pixelIdx);
      }
      return;
    }
    if (bounce == 0u) {
      if (bgMode == 1u) { rad = rad + thr * U.bgColor.xyz; }
      else if (bgMode == 2u) { alpha = 0.0; }
      else { rad = rad + thr * evalEnv(rd); }
    } else {
      var envMis = 1.0;
      if (!specularBounce && U.miscF.z > 0.5) {
        let epdf = envPdf(rd);
        if (epdf > 0.0) {
          let effEpdf = select(epdf, epdf * 0.5, (flags & 32u) != 0u);
          envMis = powerHeuristic(lastBsdfPdf, effEpdf);
        }
      }
      let envCol = evalEnv(rd);
      if (curGiState == 1u) {
        let bw0 = wfPool[giBase + 5u].xyz;
        rad = rad + bw0 * envCol * envMis;
      } else {
        rad = rad + thr * envCol * envMis;
      }
      if (!aovDone && !prevHasSss) {
        let aBaseM = 8u * C + slotIdx * 4u;
        wfPool[aBaseM] = vec4<f32>(clamp(envCol, vec3<f32>(0.0), vec3<f32>(1.0)), 100.0);
        wfPool[aBaseM + 1u] = vec4<f32>(-rd, 1.0);
        wfPool[aBaseM + 2u] = vec4<f32>(ro, -2.0);
        wfPool[aBaseM + 3u] = vec4<f32>(0.1, 0.0, 0.0, 0.0);
        aovDone = true;
      }
    }
    wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
    let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & 48u);
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(savedDim), bitcast<f32>(outFlags), prevShadeNOct);
    return;
  }

  var q = makeQmc(gx, gy, sampleIdx, U.counts.x);
  q.dim = savedDim;

  // 2. Unpack hit geometry, instance transform, normals, Ray-Cone UV footprint & textures
  let tg = triGeom[hitTri];
  let ta = triAttr[hitTri];
  let pt = ro + rd * hitT;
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

  coneWidth = coneWidth + coneSpread * hitT;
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
  var opacity = m2.z;
  let texBase = sampleAtlas(m2.w, uv, uv1, uvFp);
  if (texBase.x >= 0.0) {
    base = base * texBase.rgb;
    opacity *= texBase.a;
  }

  var metal = clamp(m0.w, 0.0, 1.0);
  var rough = clamp(m1.x, 0.04, 1.0);
  let texRough = sampleAtlas(m3.y, uv, uv1, uvFp);
  if (texRough.x >= 0.0) { rough = clamp(rough * texRough.g, 0.04, 1.0); }
  let texMetal = sampleAtlas(m3.z, uv, uv1, uvFp);
  if (texMetal.x >= 0.0) { metal = clamp(metal * texMetal.b, 0.0, 1.0); }

  var emit = vec3<f32>(m1.y, m1.z, m1.w);
  let texEmit = sampleAtlas(m3.w, uv, uv1, uvFp);
  if (texEmit.x >= 0.0) { emit = emit * texEmit.rgb; }
  let texLight = sampleAtlas(m12.x, uv, uv1, uvFp);
  if (texLight.x >= 0.0) {
    emit = emit + base * texLight.rgb * ((1.0 - metal) * max(m12.y, 0.0));
  }

  var aoFactor: f32 = 1.0;
  let texAo = sampleAtlas(m10.x, uv, uv1, uvFp);
  if (texAo.x >= 0.0) {
    let aoVal = 1.0 - clamp(m10.y, 0.0, 1.0) * (1.0 - texAo.r);
    aoFactor *= clamp(aoVal, 0.0, 1.0);
  }
  var trans = clamp(m2.x, 0.0, 1.0);
  let texTrans = sampleAtlas(m10.z, uv, uv1, uvFp);
  if (texTrans.x >= 0.0) { trans = clamp(trans * texTrans.r, 0.0, 1.0); }
  var clearcoat = clamp(m4.x, 0.0, 1.0);
  let texCc = sampleAtlas(m10.w, uv, uv1, uvFp);
  if (texCc.x >= 0.0) { clearcoat = clamp(clearcoat * texCc.r, 0.0, 1.0); }
  let texAlp = sampleAtlas(m11.x, uv, uv1, uvFp);
  if (texAlp.x >= 0.0) { opacity *= texAlp.g; }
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

  // TBN Normal Mapping (+ independent clearcoat normal map)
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
    emit = vmOut.emit;
    if ((vmFlags & 1u) != 0u) {
      opacity = vmOut.alpha;
    }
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

  // Beer-Lambert volume absorption inside transmissive dielectric
  if (insideTrans && max(mediumSigma.x, max(mediumSigma.y, mediumSigma.z)) > 0.0) {
    thr = thr * exp(-mediumSigma * hitT);
  }

  // Alpha cutout: deterministic MASK when alphaCutoff > 0, else stochastic blend
  let alphaCutoff = clamp(m7.w, 0.0, 1.0);
  var alphaSkip = false;
  if (alphaCutoff > 0.0) {
    if (opacity < alphaCutoff) { alphaSkip = true; }
  } else if (opacity < 0.999 && qmc1D(&q) > opacity) {
    alphaSkip = true;
  }
  if (alphaSkip) {
    if (curGiState == 1u && alphaCutoff <= 0.0 && opacity < 0.999) {
      wfPool[giBase + 5u].w = wfPool[giBase + 5u].w * max(1.0 - opacity, 1e-4);
    }
    wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
    wfPool[pBase + 2u] = vec4<f32>(mediumSigma, coneWidth);
    let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & 48u);
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), prevShadeNOct);
    let aBaseS = 8u * C + slotIdx * 4u;
    wfPool[aBaseS + 3u].y = wfPool[aBaseS + 3u].y + hitT + hitEps;
    if (bounce < maxBounces) {
      pushNextRay(writeBank, C, slotIdx, pt + rd * hitEps, tShut, rd, pixelIdx);
    }
    return;
  }

  let ior = max(1.01, m2.y);

  let isVolPrimaryAov = (flags & 1024u) != 0u;
  let aBaseA = 8u * C + slotIdx * 4u;
  var volP = ro;
  var volDir = rd;
  if (isVolPrimaryAov) {
    volP = wfPool[aBaseA].xyz;
    volDir = wfPool[aBaseA + 1u].xyz;
  }
  let isDeltaForAov = (trans >= 0.5 && rough < 0.15) || (metal > 0.85 && rough < 0.12);
  if (!aovDone && (!isDeltaForAov || isVolPrimaryAov || bounce >= maxBounces)) {
    var prevWorldPt = pt;
    if (instIsIdentity) {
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
    let skipA = wfPool[aBaseA + 3u].y;
    wfPool[aBaseA] = vec4<f32>(base, hitT + skipA);
    wfPool[aBaseA + 1u] = vec4<f32>(ns, 1.0);
    wfPool[aBaseA + 2u] = vec4<f32>(prevWorldPt, f32(instMatIdx));
    wfPool[aBaseA + 3u] = vec4<f32>(rough, skipA, 0.0, 0.0);
    aovDone = true;
  }
  if (isVolPrimaryAov) {
    let outFlagsVol = (select(0u, 1u, aovDone)) | 8u | (flags & 48u);
    wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
    wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlagsVol), prevShadeNOct);
    if ((bounce + 1u) < maxBounces && (thr.x + thr.y + thr.z > 1e-4)) {
      pushNextRay(writeBank, C, slotIdx, volP, tShut, volDir, pixelIdx);
    }
    return;
  }

  let isSssExit = (flags & (128u | 256u)) != 0u;
  if (!isSssExit && dot(emit, emit) > 1e-6) {
    var emMis: f32 = 1.0;
    if (bounce > 0u && !specularBounce && U.extra.x > 0u && ta.emAreaPdf > 0.5) {
      let emEntryIdx = u32(round(ta.emAreaPdf)) - 1u;
      let prevN = decodeOctNormalF32(prevShadeNOct);
      let skipE = wfPool[8u * C + slotIdx * 4u + 3u].y;
      let prevShadeOrg = ro - rd * skipE;
      let effHitT = hitT + skipE;
      let areaPdf = evalEmissiveLightBvhPdf(emEntryIdx, prevShadeOrg, prevN, prevHasSss, ta.area);
      if (areaPdf > 1e-10) {
        let cosL = max(abs(dot(-rd, ng)), 1e-4);
        let solidPdf = areaPdf * (effHitT * effHitT) / cosL;
        emMis = powerHeuristic(lastBsdfPdf, solidPdf);
      }
    }
    if (curGiState == 1u) {
      let bw0 = wfPool[giBase + 5u].xyz;
      rad = rad + bw0 * emit * emMis;
    } else {
      rad = rad + thr * emit * emMis;
    }
  }
  if (bounce >= maxBounces && !isSssExit) {
    wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
    let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & 48u);
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), prevShadeNOct);
    return;
  }

  let v = -rd;
  var continuePath = true;
  var nextShadeNOct = prevShadeNOct;
  var nextHasSss = prevHasSss;
  var nextHdriHalf = false;
  var giPrimCapturedHere = false;
  var sssReq = false;

  if (!isSssExit && trans > 0.0 && qmc1D(&q) < trans * (1.0 - metal)) {
    if (curGiState == 1u) {
      thr = wfPool[giBase + 5u].xyz;
      wfPool[giBase + 6u].z = bitcast<f32>(3u);
      curGiState = 3u;
    }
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
    if (sin2t > 1.0 || qmc1D(&q) < fr) {
      rd = reflect(rd, hVec);
    } else {
      rd = normalize(eta * rd + (eta * cosI - sqrt(max(0.0, 1.0 - sin2t))) * hVec);
      refracted = true;
      if (front) { thr = thr * base; }
    }
    let entersSurface = dot(rd, ng) < 0.0;
    let offsetSign = select(1.0, -1.0, entersSurface);
    ro = pt + ng * (hitEps * offsetSign);
    insideTrans = select(!entersSurface, entersSurface, front);
    if (refracted) {
      if (front) {
        if (m6.z > 0.0) {
          let attCol = clamp(vec3<f32>(m5.w, m6.x, m6.y), vec3<f32>(1e-4), vec3<f32>(1.0));
          mediumSigma = -log(attCol) / m6.z;
        } else {
          mediumSigma = vec3<f32>(0.0);
        }
      } else {
        mediumSigma = vec3<f32>(0.0);
      }
    }
    let nlAbs = max(abs(dot(rd, ns)), 1e-4);
    thr = thr * smithG1(nlAbs, a2G);
    specularBounce = true;
    lastBsdfPdf = 1e6;
    coneSpread = min(coneSpread + rough * 0.5, 1.0);
    wfPool[8u * C + slotIdx * 4u + 3u].y = 0.0;
  } else {
    let nv = dot(ns, v);
    if (!isSssExit && nv <= 1e-4) {
      if (!aovDone) {
        let aBaseN = 8u * C + slotIdx * 4u;
        let skipN = wfPool[aBaseN + 3u].y;
        wfPool[aBaseN] = vec4<f32>(base, hitT + skipN);
        wfPool[aBaseN + 1u] = vec4<f32>(ns, 1.0);
        wfPool[aBaseN + 2u] = vec4<f32>(pt, f32(instMatIdx));
        wfPool[aBaseN + 3u] = vec4<f32>(rough, 0.0, 0.0, 0.0);
        aovDone = true;
      }
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & 48u);
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), prevShadeNOct);
      return;
    }

    wfPool[8u * C + slotIdx * 4u + 3u].y = 0.0;
    if (isSssExit) {
      if (dot(ng, rd) < 0.0) { ng = -ng; }
      if (dot(ns, ng) < 0.0) { ns = -ns; }
    }
    if (curGiState == 1u) {
      let giSecOk = (trans <= 0.01 && rough >= 0.15) || isSssExit;
      if (giSecOk) {
        wfPool[giBase + 5u] = vec4<f32>(rad, wfPool[giBase + 5u].w);
        wfPool[giBase + 4u] = vec4<f32>(pt, encodeOctNormalF32(ns));
        wfPool[giBase + 6u].z = bitcast<f32>(2u);
        curGiState = 2u;
        rad = vec3<f32>(0.0);
      } else {
        thr = wfPool[giBase + 5u].xyz;
        wfPool[giBase + 6u].z = bitcast<f32>(3u);
        curGiState = 3u;
      }
    }
    let vS = select(v, ns, isSssExit);
    let sssWeight = select(clamp(m7.y, 0.0, 1.0), 0.0, isSssExit);
    let useWalkSss = (U.dims.w >= 2u) && (sssWeight > 0.0);
    let sh = buildShade(
      ns, t1, t2, select(nCc, ns, isSssExit), vS,
      select(base, vec3<f32>(1.0), isSssExit),
      select(metal, 0.0, isSssExit),
      select(rough, 1.0, isSssExit),
      select(ior, 1.0, isSssExit),
      select(clearcoat, 0.0, isSssExit),
      select(ccRough, 0.1, isSssExit),
      select(m4.z, 0.0, isSssExit),
      sheenRough, sheenColor,
      select(specInt, 0.0, isSssExit),
      select(specColor, vec3<f32>(0.0), isSssExit),
      select(irid, 0.0, isSssExit),
      m9.y, iridThick,
      select(select(aoFactor, aoFactor * (1.0 - sssWeight), useWalkSss), 1.0, isSssExit),
      select(m7.x, 0.0, isSssExit),
      select(sssWeight, 0.0, useWalkSss)
    );

    // ─── Emit Direct-Light NEE Shadow Rays into 3 Race-Free Banks (0=Analytic, 1=Emissive, 2=HDRI) ───
    let p0W = select(xformPoint(instFwd, tg.p0), tg.p0, instIsIdentity);
    let p1W = select(xformPoint(instFwd, tg.p0 + tg.e1), tg.p0 + tg.e1, instIsIdentity);
    let p2W = select(xformPoint(instFwd, tg.p0 + tg.e2), tg.p0 + tg.e2, instIsIdentity);
    let n0Raw = select(xformNormal(instInv, ta.n0), ta.n0, instIsIdentity);
    let n1Raw = select(xformNormal(instInv, ta.n1), ta.n1, instIsIdentity);
    let n2Raw = select(xformNormal(instInv, ta.n2), ta.n2, instIsIdentity);
    let n0Base = select(ng, normalize(n0Raw), dot(n0Raw, n0Raw) > 1e-8);
    let n1Base = select(ng, normalize(n1Raw), dot(n1Raw, n1Raw) > 1e-8);
    let n2Base = select(ng, normalize(n2Raw), dot(n2Raw, n2Raw) > 1e-8);
    let n0W = select(n0Base, -n0Base, dot(n0Base, ng) < 0.0);
    let n1W = select(n1Base, -n1Base, dot(n1Base, ng) < 0.0);
    let n2W = select(n2Base, -n2Base, dot(n2Base, ng) < 0.0);
    let termOff = select(
      vec3<f32>(0.0),
      shadowTerminatorOffset(pt, ng, p0W, p1W, p2W, n0W, n1W, n2W, w0, hitU, hitV),
      (flags & 256u) == 0u
    );
    let origin = pt + termOff + ng * hitEps;
    let originBack = pt - ng * hitEps;
    let nTreeOct = encodeOctNormalF32(sh.n);
    let nTree = decodeOctNormalF32(nTreeOct);
    let hasSss = sh.subsurface > 0.0;
    nextShadeNOct = nTreeOct;
    nextHasSss = sssWeight > 0.0 || isSssExit;
    let minCos = select(0.0, -0.5, hasSss);
    let nl = U.counts.y;
    let hasAnalytic = nl > 0u;
    let hasHdri = U.miscF.z > 0.5 && U.bgColor.w > 0.0;
    let emCount = U.extra.x;
    let hasEmissive = emCount > 0u;

    let isPrimaryHit = (flags & 16u) == 0u;
    let restirPrimary = isPrimaryHit && ((U.chunk.w & 1u) != 0u);
    var doAnalytic = hasAnalytic && !restirPrimary;
    let doEmissive = hasEmissive && !restirPrimary;
    var doHdri = hasHdri;
    var groupScale: f32 = 1.0;
    if (bounce >= 1u && !restirPrimary && hasAnalytic && hasHdri) {
      if (qmc1D(&q) < 0.5) {
        doHdri = false;
      } else {
        doAnalytic = false;
      }
      groupScale = 2.0;
    }
    nextHdriHalf = groupScale > 1.5;

    if (doAnalytic) {
      let rLight = qmc1D(&q);
      let r2 = qmc2D(&q);
      let ls = sampleAnalyticLightBvh(origin, nTree, hasSss, rLight);
      if (ls.valid != 0u && ls.pmf > 0.0) {
      let li = ls.idx;
      let lb = li * 4u;
      let l0 = lights[lb];
      let l1 = lights[lb + 1u];
      let l2 = lights[lb + 2u];
      let l3 = lights[lb + 3u];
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
        let cosS = dot(sh.n, wi);
        if (cosS > minCos) {
          let effCos = select(1.0, cosS, cosS > 0.0);
          let termW = select(1.0, shadowTerminatorFactor(ng, sh.n, wi), cosS > 0.0);
          let contrib = thr * evalBsdf(sh, vS, wi) * lradVal * (effCos * termW * groupScale / ls.pmf);
          if (noShadow) {
            rad = rad + contrib;
          } else {
            let shOrg = select(originBack, origin, cosS > 0.0);
            let tmax = select(dist * 0.998, 1e20, kind == 1u);
            pushShadowRay(0u, C, slotIdx, shOrg, tmax, wi, tShut, contrib);
          }
        }
      }
      }
    }

    if (doEmissive) {
      let rSel = qmc1D(&q);
      let esL = sampleEmissiveLightBvh(origin, nTree, hasSss, rSel);
      if (esL.valid != 0u && esL.pmf > 0.0) {
      let ti = esL.idx;
      let areaPdf = esL.pmf / max(triAttr[ti].area, 1e-9);
      if (areaPdf > 1e-10) {
        let rTri = qmc2D(&q);
        let s0 = sqrt(clamp(rTri.x, 0.0, 1.0));
        let bu = 1.0 - s0;
        let bv = rTri.y * s0;
        let tgL = triGeom[ti];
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
          let cosS = dot(sh.n, wi);
          let cosL = abs(dot(-wi, ngEL));
          if (cosS > minCos && cosL > 1e-4) {
            let mbE = tgL.mat * 14u;
            let m1E = materials[mbE + 1u];
            let m3E = materials[mbE + 3u];
            var emCol = vec3<f32>(m1E.y, m1E.z, m1E.w);
            let vmEmFlags = vmMatFlags(tgL.mat);
            if ((vmEmFlags & 2u) != 0u) {
              let taE = triAttr[ti];
              let bw0 = 1.0 - bu - bv;
              let uvL = vec2<f32>(tgL.uv0x, tgL.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;
              let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;
              let pObjL = vmResolveObjPos(tgL.mat, lp, lp, true);
              emCol = evalShaderVmEmit(tgL.mat, uvL, uv1L, pObjL, lp, ngEL, clamp(cosL, 0.0, 1.0));
            } else if (m3E.w >= -0.5) {
              let taE = triAttr[ti];
              let bw0 = 1.0 - bu - bv;
              let uvL = vec2<f32>(tgL.uv0x, tgL.uv0y) * bw0 + vec2<f32>(taE.uv1x, taE.uv1y) * bu + vec2<f32>(taE.uv2x, taE.uv2y) * bv;
              let uv1L = taE.uv1_01.xy * bw0 + taE.uv1_01.zw * bu + taE.uv1_2_vc12.xy * bv;
              let tEm = sampleAtlas(m3E.w, uvL, uv1L, vec2<f32>(0.0));
              if (tEm.x >= 0.0) { emCol = emCol * tEm.rgb; }
            }
            let solidPdf = areaPdf * d2 / cosL;
            let misW = powerHeuristic(solidPdf, evalBsdfPdf(sh, vS, wi));
            let effCos = select(1.0, cosS, cosS > 0.0);
            let termW = select(1.0, shadowTerminatorFactor(ng, sh.n, wi), cosS > 0.0);
            let contrib = thr * evalBsdf(sh, vS, wi) * emCol * (effCos * termW * misW / solidPdf);
            let shOrg = select(originBack, origin, cosS > 0.0);
            pushShadowRay(1u, C, slotIdx, shOrg, dist * 0.996, wi, tShut, contrib);
          }
        }
      }
      }
    }

    if (doHdri) {
      let rEnv = qmc2D(&q);
      let es = sampleEnvCdf(rEnv.x, rEnv.y);
      if (es.valid > 0.5) {
        let cosS = dot(sh.n, es.dir);
        if (cosS > minCos) {
          let effCos = select(1.0, cosS, cosS > 0.0);
          let bsdfPdf = evalBsdfPdf(sh, vS, es.dir);
          let effEnvPdf = es.pdf / groupScale;
          let misW = powerHeuristic(effEnvPdf, bsdfPdf);
          let termW = select(1.0, shadowTerminatorFactor(ng, sh.n, es.dir), cosS > 0.0);
          let contrib = thr * evalBsdf(sh, vS, es.dir) * es.rad * (effCos * termW * misW * groupScale / es.pdf);
          let shOrg = select(originBack, origin, cosS > 0.0);
          pushShadowRay(2u, C, slotIdx, shOrg, 1e20, es.dir, tShut, contrib);
        }
      }
    }

    if (bounce >= maxBounces) {
      wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
      wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
      wfPool[pBase + 2u] = vec4<f32>(mediumSigma, coneWidth);
      let outFlagsDone = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, prevHasSss)) | (flags & 48u);
      wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlagsDone), prevShadeNOct);
      return;
    }

    // ─── Sample Next-Bounce BSDF Direction ───
    let rLobe = qmc1D(&q);
    let rBsdf = qmc2D(&q);
    var ndir = vec3<f32>(0.0);
    var bw = vec3<f32>(0.0);
    var bounceRough = 0.5;

    let nvDiff = max(dot(sh.n, vS), 1e-4);
    if (rLobe < sh.pCc) {
      let nvCc = max(dot(sh.nCc, v), 1e-4);
      let vl = vec3<f32>(dot(v, sh.t1Cc), dot(v, sh.t2Cc), nvCc);
      let hl = sampleGgxVndf(vl, sh.alphaCc, rBsdf.x, rBsdf.y);
      let hVec = normalize(sh.t1Cc * hl.x + sh.t2Cc * hl.y + sh.nCc * hl.z);
      ndir = reflect(-v, hVec);
      let nlS = dot(ns, ndir);
      let nlCc = dot(sh.nCc, ndir);
      if (nlS <= 1e-4 || nlCc <= 1e-4) {
        continuePath = false;
      } else {
        let fc = sh.clearcoat * schlickScalar(0.04, max(dot(v, hVec), 0.0));
        bw = vec3<f32>(fc * smithG1(nlCc, sh.alphaCc * sh.alphaCc) / sh.pCc);
        specularBounce = false;
        bounceRough = ccRough;
      }
    } else if (rLobe < sh.pCc + sh.ps) {
      let vl = vec3<f32>(dot(v, t1), dot(v, t2), nv);
      let hl = sampleVndfAniso(vl, sh.ax, sh.ay, rBsdf.x, rBsdf.y);
      let hVec = normalize(t1 * hl.x + t2 * hl.y + ns * hl.z);
      ndir = reflect(-v, hVec);
      let nlS = dot(ns, ndir);
      if (nlS <= 1e-4) {
        continuePath = false;
      } else {
        let ll = vec3<f32>(dot(ndir, t1), dot(ndir, t2), nlS);
        let vhSpec = max(dot(v, hVec), 0.0);
        var f = schlick(sh.f0, vhSpec);
        if (sh.irid > 0.0) {
          let iridCol = evalIridescence(vhSpec, sh.iridIor, sh.iridThick);
          f = mix(f, max(f, iridCol), sh.irid);
        }
        let coatAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, max(dot(sh.nCc, v), 1e-4));
        bw = f * sh.msComp * (coatAtten * smithG1Aniso(ll, sh.ax, sh.ay) / sh.ps);
        specularBounce = false;
        bounceRough = rough;
      }
    } else {
      let kd = vec3<f32>(1.0) - schlick(sh.f0, nvDiff);
      let coatAtten = 1.0 - sh.clearcoat * schlickScalar(0.04, max(dot(sh.nCc, vS), 1e-4));
      let pDiff = max(1.0 - sh.ps - sh.pCc, 1e-4);
      var takeSss = false;
      if (useWalkSss && (bounce + 1u) < maxBounces) {
        takeSss = qmc1D(&q) < sssWeight;
      }
      if (takeSss) {
        sssReq = true;
        var sssInW = kd * ((1.0 - sh.metal) * aoFactor);
        if (sh.sheen > 0.0) {
          let sheenMax = max(sh.sheenColor.x, max(sh.sheenColor.y, sh.sheenColor.z));
          let sheenAtten = 1.0 - clamp(sh.sheen * sheenMax * 0.45, 0.0, 0.9);
          sssInW = sssInW * sheenAtten;
        }
        bw = sssInW * (coatAtten / pDiff);
        ndir = -ng;
        specularBounce = false;
      } else {
        let r = sqrt(rBsdf.x);
        let phi = TWO_PI * rBsdf.y;
        ndir = normalize(t1 * (r * cos(phi)) + t2 * (r * sin(phi)) + ns * sqrt(max(0.0, 1.0 - rBsdf.x)));
        let sssFront = select(1.0, 1.0 - sh.subsurface * (1.0 / 6.0), U.dims.w < 2u);
        var diffW = sh.base * kd * ((1.0 - sh.metal) * select(sh.ao, aoFactor, useWalkSss) * sssFront);
        if (sh.sheen > 0.0) {
          let sheenMax = max(sh.sheenColor.x, max(sh.sheenColor.y, sh.sheenColor.z));
          let sheenAtten = 1.0 - clamp(sh.sheen * sheenMax * 0.45, 0.0, 0.9);
          let hSheen = normalize(ndir + vS);
          let nhSheen = max(dot(ns, hSheen), 0.0);
          let nlSheen = max(dot(ns, ndir), 1e-4);
          let sv = charlieD(nhSheen, sh.sheenRough) / max(4.0 * (nlSheen + nvDiff - nlSheen * nvDiff), 0.1);
          diffW = diffW * sheenAtten + sh.sheenColor * (sh.sheen * sv * PI);
        }
        bw = diffW * (coatAtten / pDiff);
        specularBounce = false;
      }
    }

    if (continuePath) {
      coneSpread = min(coneSpread + bounceRough * 0.5, 1.0);
      lastBsdfPdf = select(evalBsdfPdf(sh, vS, ndir), 1.0 * INV_PI, sssReq);
      ro = pt + ng * hitEps;
      rd = ndir;
    }

    if (restirGiOn && isPrimaryHit && curGiState == 0u && !sssReq && trans <= 0.01 && (metal < 0.85 || rough >= 0.15)) {
      let hasSssGi = sh.subsurface > 0.0;
      let metaPackGi = select(0u, 1u, hasSssGi) | ((instMatIdx & 0xFFFFFFu) << 8u);
      let roughEstGi = clamp(sqrt(max(sh.alphaEff, 1e-4)), 0.04, 1.0);
      let iorNormGi = clamp((clamp(ior, 1.01, 5.0) - 1.0) * 0.25, 0.0, 1.0);
      let baseAoGi = clamp(sh.base * sh.ao, vec3<f32>(0.0), vec3<f32>(1.0));
      let p0PackGi = pack4x8unorm(vec4<f32>(baseAoGi, roughEstGi));
      let p1PackGi = pack4x8unorm(vec4<f32>(clamp(sh.metal, 0.0, 1.0), clamp(sh.subsurface, 0.0, 1.0), iorNormGi, clamp(sh.clearcoat, 0.0, 1.0)));
      let primDistGi = max(wfPool[8u * C + slotIdx * 4u].w, hitT);
      wfPool[giBase] = vec4<f32>(pt, primDistGi);
      wfPool[giBase + 1u] = vec4<f32>(sh.n, bitcast<f32>(metaPackGi));
      wfPool[giBase + 2u] = vec4<f32>(bitcast<f32>(p0PackGi), bitcast<f32>(p1PackGi), encodeOctNormalF32(ng), encodeOctNormalF32(v));
      wfPool[giBase + 3u] = vec4<f32>(bitcast<f32>(hitTri), bitcast<f32>(hitInst), hitU, hitV);
      if (continuePath) {
        wfPool[giBase + 5u] = vec4<f32>(bw, 1.0);
        wfPool[giBase + 6u] = vec4<f32>(lastBsdfPdf, tShut, bitcast<f32>(1u), 0.0);
        thr = vec3<f32>(1.0);
        giPrimCapturedHere = true;
      } else {
        wfPool[giBase + 6u] = vec4<f32>(0.0, tShut, bitcast<f32>(3u), 0.0);
      }
    } else if (continuePath) {
      thr = thr * bw;
    }
  }

  if (continuePath && bounce >= 2u && !giPrimCapturedHere) {
    let pSurv = clamp(max(thr.x, max(thr.y, thr.z)), 0.05, 0.95);
    if (qmc1D(&q) > pSurv) {
      continuePath = false;
    } else {
      thr = thr / pSurv;
    }
  }

  wfPool[pBase] = vec4<f32>(thr, lastBsdfPdf);
  wfPool[pBase + 1u] = vec4<f32>(rad, alpha);
  if (continuePath && sssReq) {
    let hBaseW = 2u * C + slotIdx * 2u;
    let sssRadiusW = max(vec3<f32>(m5.w, m6.x, m6.y), vec3<f32>(0.005));
    let sssScaleW = max(m6.z, 1e-4);
    let sssPack = pack4x8unorm(vec4<f32>(
      clamp(m9.w, -0.85, 0.85) * 0.5 + 0.5,
      clamp(hitU, 0.0, 1.0),
      clamp(hitV, 0.0, 1.0),
      0.0
    ));
    wfPool[hBaseW] = vec4<f32>(sssRadiusW, sssScaleW);
    wfPool[hBaseW + 1u] = vec4<f32>(bitcast<f32>(sssPack), bitcast<f32>(instMatIdx), bitcast<f32>(hitTri), bitcast<f32>(hitInst));
    wfPool[pBase + 2u] = vec4<f32>(base, coneWidth);
    let outFlagsSss = (select(0u, 1u, aovDone)) | (select(0u, 8u, nextHasSss)) | 16u | 64u;
    wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlagsSss), nextShadeNOct);
    pushNextRay(writeBank, C, slotIdx, pt, tShut, ng, pixelIdx);
    return;
  }
  wfPool[pBase + 2u] = vec4<f32>(mediumSigma, coneWidth);
  let outFlags = (select(0u, 1u, aovDone)) | (select(0u, 2u, specularBounce)) | (select(0u, 4u, insideTrans)) | (select(0u, 8u, nextHasSss)) | 16u | (select(0u, 32u, nextHdriHalf));
  wfPool[pBase + 3u] = vec4<f32>(coneSpread, bitcast<f32>(q.dim), bitcast<f32>(outFlags), nextShadeNOct);

  if (continuePath) {
    pushNextRay(writeBank, C, slotIdx, ro, tShut, rd, pixelIdx);
  }
}
`;

// ─── Stage 5: Compacted Race-Free Shadow Transmittance (7 storage buffers) ───
export const WF_SHADOW_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read> bvhNodes: array<CwbvhNode>;
@group(0) @binding(2) var<storage, read> triGeom: array<TriGeom>;
@group(0) @binding(3) var<storage, read> triAttr: array<TriAttr>;
@group(0) @binding(4) var<storage, read> materials: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> wfShadowBuf: array<vec4<f32>>;
@group(0) @binding(6) var<storage, read_write> wfPool: array<vec4<f32>>;
@group(0) @binding(7) var<storage, read> wfCtrl: array<u32>;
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

@group(1) @binding(0) var<uniform> wfStep: WfStep;

${WGSL_TEX_SAMPLING_LIB}
${WGSL_AABB_HELPER}
${WGSL_INST_PREV_LIB}
${WGSL_BVH_TRAVERSAL_LIB}
${WGSL_SHADER_VM_CORE_LIB}
${WGSL_SHADOW_TRANSMITTANCE_LIB}

@compute @workgroup_size(64)
fn wfShadowMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let bank = wfStep.p1.w;
  let cnt = wfCtrl[2u + bank];
  if (gid.x >= cnt) { return; }

  let C = wfStep.p1.x;
  let sBase = (bank * C + gid.x) * 3u;
  let s0 = wfShadowBuf[sBase];
  let s1 = wfShadowBuf[sBase + 1u];
  let s2 = wfShadowBuf[sBase + 2u];
  let slotIdx = bitcast<u32>(s2.w);

  let trSh = shadowTransmittance(s0.xyz, s1.xyz, s0.w, s1.w);
  if (trSh.x + trSh.y + trSh.z > 0.0) {
    let pBase = 4u * C + slotIdx * 4u;
    let cur = wfPool[pBase + 1u];
    wfPool[pBase + 1u] = vec4<f32>(cur.xyz + s2.xyz * trSh, cur.w);
  }
}
`;

// ─── Stage 6: Sample Radiance + AOV Accumulation & Cycles X Adaptive Convergence (5 storage buffers) ───
export const WF_ACCUM_WGSL = /* wgsl */ `
${WGSL_CORE_STRUCTS}
${WGSL_WF_STEP_STRUCT}

@group(0) @binding(0) var<uniform> U: Uniforms;
@group(0) @binding(1) var<storage, read_write> accumBuf: array<vec4<f32>>;
@group(0) @binding(2) var<storage, read_write> gbuf: array<vec4<f32>>;
@group(0) @binding(3) var<storage, read_write> stateBuf: array<vec4<f32>>;
@group(0) @binding(4) var<storage, read> wfPool: array<vec4<f32>>;
@group(0) @binding(5) var<storage, read> restirRes: array<vec4<f32>>;

@group(1) @binding(0) var<uniform> wfStep: WfStep;

@compute @workgroup_size(64)
fn wfAccumMain(@builtin(global_invocation_id) gid: vec3<u32>) {
  let slotIdx = gid.x;
  let tileCount = wfStep.p0.w;
  if (slotIdx >= tileCount) { return; }

  let w = U.dims.x;
  let h = U.dims.y;
  let pixelIdx = wfStep.p0.z + slotIdx;
  if (pixelIdx >= w * h) { return; }

  let prevSt = stateBuf[pixelIdx];
  if (prevSt.w >= 1.5) {
    return;
  }

  let gb = pixelIdx * 4u;
  let sampleIdx = wfStep.p0.x;
  let C = wfStep.p1.x;
  let isFinal = (wfStep.p1.z & 2u) != 0u;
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
  var accAlb = pg0.rgb;
  var accHitDist = pg0.w;
  var accNrm = pg1.rgb;
  var hitCount = pg1.w;
  var accHitPos = pg2.xyz;
  var primaryMatId = pg2.w;
  var lumSum = pg3.x;
  var lumSqSum = pg3.y;
  var accRough = pg3.w;
  var evenLum = prevSt.x;
  var oddLum = prevSt.y;
  var actualSpp = u32(round(prevSt.z));
  var convergedFlag = prevSt.w;

  if (convergedFlag < 0.5) {
    actualSpp = sampleIdx + 1u;
    let ps1 = wfPool[4u * C + slotIdx * 4u + 1u];
    var rad = ps1.rgb;
    if ((U.chunk.w & 1u) != 0u) {
      let dirBank = (U.chunk.w >> 1u) & 1u;
      rad = rad + restirRes[dirBank * (w * h * 2u) + pixelIdx * 2u].rgb;
    }
    let alpha = ps1.a;
    let maxC = max(rad.x, max(rad.y, rad.z));
    if (maxC > clampVal) { rad = rad * (clampVal / maxC); }
    accRad = accRad + rad;
    accAlpha += alpha;

    let aBase = 8u * C + slotIdx * 4u;
    let a1 = wfPool[aBase + 1u];
    if (a1.w > 0.5) {
      let a0 = wfPool[aBase];
      let a2 = wfPool[aBase + 2u];
      let a3 = wfPool[aBase + 3u];
      accAlb = accAlb + a0.rgb;
      accHitDist += a0.w;
      accNrm = accNrm + a1.rgb;
      accHitPos = accHitPos + a2.xyz;
      if (a2.w >= -1.5) { primaryMatId = a2.w; }
      accRough += a3.x;
      hitCount += 1.0;
    }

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
    gbuf[gb] = vec4<f32>(accAlb, accHitDist);
    gbuf[gb + 1u] = vec4<f32>(accNrm, hitCount);
    gbuf[gb + 2u] = vec4<f32>(accHitPos, primaryMatId);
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

export const WAVEFRONT_WGSL_SHADERS = Object.freeze({
  wfPrepIndirect: WF_PREP_INDIRECT_WGSL,
  wfRayGen: WF_RAYGEN_WGSL,
  wfIntersect: WF_INTERSECT_WGSL,
  wfSssWalk: WF_SSS_WALK_WGSL,
  wfVolume: WF_VOLUME_WGSL,
  wfShade: WF_SHADE_WGSL,
  wfShadow: WF_SHADOW_WGSL,
  wfAccum: WF_ACCUM_WGSL,
});

export async function createWavefrontSssPipeline(device, compileAndCheck, layouts) {
  const mod = await compileAndCheck('wf_sss_walk', WF_SSS_WALK_WGSL);
  const layout = device.createPipelineLayout({ bindGroupLayouts: [layouts.intersectBGL, layouts.wfStepBGL] });
  return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint: 'wfSssWalkMain' } });
}

export async function createWavefrontVolumePipeline(device, compileAndCheck, wfStepBGL) {
  const volumeBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'rw-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'ro-storage' },
    { binding: 7, kind: 'uniform' },
    { binding: 8, kind: 'tex-2d-unfilterable' },
    { binding: 9, kind: 'tex-2d-unfilterable' },
    { binding: 10, kind: 'tex-2d-unfilterable' },
    { binding: 11, kind: 'tex-2d-unfilterable' },
  ]);
  const mod = await compileAndCheck('wf_volume', WF_VOLUME_WGSL);
  const layout = device.createPipelineLayout({ bindGroupLayouts: [volumeBGL, wfStepBGL] });
  const pipeline = await device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint: 'wfVolumeMain' } });
  return { volumeBGL, pipeline };
}

function makeBgl(device, specs) {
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

export function createWfStepBgl(device) {
  return device.createBindGroupLayout({
    entries: [{
      binding: 0,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 32 },
    }],
  });
}

/**
 * Compiles all 6 Wavefront compute pipelines using explicit bind-group layouts compliant with
 * strict WebGPU 1.0 Core storage-buffer & unfilterable float32 texture rules.
 */
export async function createWavefrontPipelines(device, compileAndCheck, existingWfStepBGL = null) {
  const wfStepBGL = existingWfStepBGL || createWfStepBgl(device);

  const prepBGL = makeBgl(device, [
    { binding: 0, kind: 'rw-storage' },
    { binding: 1, kind: 'rw-storage' },
  ]);
  const rayGenBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'rw-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'rw-storage' },
    { binding: 5, kind: 'rw-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'tex-2d-unfilterable' },
  ]);
  const intersectBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'tex-2d-unfilterable' },
    { binding: 7, kind: 'tex-2d-unfilterable' },
  ]);
  const shadeBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'rw-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'rw-storage' },
    { binding: 8, kind: 'rw-storage' },
    { binding: 9, kind: 'uniform' },
    { binding: 10, kind: 'tex-2d-array' },
    { binding: 11, kind: 'sampler' },
    { binding: 12, kind: 'tex-2d-unfilterable' },
    { binding: 13, kind: 'tex-2d-unfilterable' },
    { binding: 14, kind: 'tex-2d-unfilterable' },
    { binding: 15, kind: 'tex-2d-unfilterable' },
    { binding: 16, kind: 'tex-2d-unfilterable' },
    { binding: 17, kind: 'tex-2d-array' },
    { binding: 18, kind: 'tex-2d-array' },
    { binding: 19, kind: 'sampler' },
    { binding: 20, kind: 'sampler' },
    { binding: 21, kind: 'sampler' },
    { binding: 22, kind: 'tex-2d-unfilterable' },
    { binding: 23, kind: 'tex-2d-unfilterable' },
  ]);
  const shadowBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'ro-storage' },
    { binding: 2, kind: 'ro-storage' },
    { binding: 3, kind: 'ro-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
    { binding: 6, kind: 'rw-storage' },
    { binding: 7, kind: 'ro-storage' },
    { binding: 8, kind: 'uniform' },
    { binding: 9, kind: 'tex-2d-array' },
    { binding: 10, kind: 'sampler' },
    { binding: 11, kind: 'tex-2d-unfilterable' },
    { binding: 12, kind: 'tex-2d-array' },
    { binding: 13, kind: 'tex-2d-array' },
    { binding: 14, kind: 'sampler' },
    { binding: 15, kind: 'sampler' },
    { binding: 16, kind: 'sampler' },
    { binding: 17, kind: 'tex-2d-unfilterable' },
    { binding: 18, kind: 'tex-2d-unfilterable' },
  ]);
  const accumBGL = makeBgl(device, [
    { binding: 0, kind: 'uniform' },
    { binding: 1, kind: 'rw-storage' },
    { binding: 2, kind: 'rw-storage' },
    { binding: 3, kind: 'rw-storage' },
    { binding: 4, kind: 'ro-storage' },
    { binding: 5, kind: 'ro-storage' },
  ]);

  const layouts = { wfStepBGL, prepBGL, rayGenBGL, intersectBGL, shadeBGL, shadowBGL, accumBGL };

  const makePipe = async (label, code, entryPoint, bgl) => {
    const mod = await compileAndCheck(label, code);
    const layout = device.createPipelineLayout({ bindGroupLayouts: [bgl, wfStepBGL] });
    return device.createComputePipelineAsync({ layout, compute: { module: mod, entryPoint } });
  };

  const [prepIndirect, rayGen, intersect, shade, shadow, accum] = await Promise.all([
    makePipe('wf_prep_indirect', WF_PREP_INDIRECT_WGSL, 'wfPrepIndirectMain', prepBGL),
    makePipe('wf_raygen', WF_RAYGEN_WGSL, 'wfRayGenMain', rayGenBGL),
    makePipe('wf_intersect', WF_INTERSECT_WGSL, 'wfIntersectMain', intersectBGL),
    makePipe('wf_shade', WF_SHADE_WGSL, 'wfShadeMain', shadeBGL),
    makePipe('wf_shadow', WF_SHADOW_WGSL, 'wfShadowMain', shadowBGL),
    makePipe('wf_accum', WF_ACCUM_WGSL, 'wfAccumMain', accumBGL),
  ]);

  return {
    layouts,
    pipelines: { prepIndirect, rayGen, intersect, shade, shadow, accum },
  };
}

/**
 * Encodes one progressive sample chunk for a single screen tile `[tileStart, tileStart + tileCount)`
 * into `enc` and updates `wfStep` dynamic-offset buffer ahead of submission.
 */
export function encodeWavefrontTileChunk({
  device,
  enc,
  pipelines,
  bindGroups,
  wfIndirectBuf,
  stepUniformBuf,
  stepAlign,
  tileStart,
  tileCount,
  waveCap,
  sampleStart,
  sampleEnd,
  maxBounces,
  isFirstChunk,
  isLastChunk,
  hasAnalytic,
  hasEmissive,
  hasHdri,
  hasSss = false,
  sssWalkPipe = null,
  hasVolume = false,
  volPipe = null,
  volBG = null,
  giCapturePipe = null,
  giCaptureBG = null,
}) {
  const mb = Math.max(1, Math.round(Number(maxBounces) || 1));
  const batchSpp = Math.max(1, sampleEnd - sampleStart);
  const perSampleSlots = 1 + (mb + 1) + 1;
  const totalSlots = 8 + batchSpp * perSampleSlots;
  const stepStrideU32 = stepAlign >> 2;
  const stepData = new Uint32Array(totalSlots * stepStrideU32);

  const writeSlot = (slotIdx, s, b, tStart, tCount, cap, readBank, modeFlags, shadowOrReset) => {
    const off = slotIdx * stepStrideU32;
    stepData[off] = s >>> 0;
    stepData[off + 1] = b >>> 0;
    stepData[off + 2] = tStart >>> 0;
    stepData[off + 3] = tCount >>> 0;
    stepData[off + 4] = cap >>> 0;
    stepData[off + 5] = readBank >>> 0;
    stepData[off + 6] = modeFlags >>> 0;
    stepData[off + 7] = shadowOrReset >>> 0;
  };

  // Static prep & shadow slots (0..7)
  writeSlot(0, 0, 0, tileStart, tileCount, waveCap, 0, 3, 1); // reset queue + telemetry
  writeSlot(1, 0, 0, tileStart, tileCount, waveCap, 0, 3, 0); // reset queue only
  writeSlot(2, 0, 0, tileStart, tileCount, waveCap, 0, 0, 0); // prep indirectRay after rayGen
  writeSlot(3, 0, 0, tileStart, tileCount, waveCap, 0, 1, 0); // prep indirectShadow after shade
  writeSlot(4, 0, 0, tileStart, tileCount, waveCap, 0, 2, 0); // prep advance bounce after shadow
  writeSlot(5, 0, 0, tileStart, tileCount, waveCap, 0, 0, 0); // shadow bank 0 (Analytic)
  writeSlot(6, 0, 0, tileStart, tileCount, waveCap, 0, 0, 1); // shadow bank 1 (Emissive)
  writeSlot(7, 0, 0, tileStart, tileCount, waveCap, 0, 0, 2); // shadow bank 2 (HDRI)

  let cursor = 8;
  const sampleMeta = [];
  for (let s = sampleStart; s < sampleEnd; s++) {
    const rgSlot = cursor++;
    const initPixel = ((isFirstChunk && s === 0) ? 1 : 0) | (hasVolume ? 4 : 0);
    writeSlot(rgSlot, s, 0, tileStart, tileCount, waveCap, 0, initPixel, 0);

    const bounceSlots = [];
    for (let b = 0; b <= mb; b++) {
      const bSlot = cursor++;
      writeSlot(bSlot, s, b, tileStart, tileCount, waveCap, b & 1, 0, 0);
      bounceSlots.push(bSlot);
    }

    const accSlot = cursor++;
    const isFinalSample = (isLastChunk && s === sampleEnd - 1) ? 2 : 0;
    writeSlot(accSlot, s, 0, tileStart, tileCount, waveCap, 0, isFinalSample, 0);
    sampleMeta.push({ rgSlot, bounceSlots, accSlot });
  }

  device.queue.writeBuffer(stepUniformBuf, 0, stepData);

  const { prepIndirect, rayGen, intersect, shade, shadow, accum } = pipelines;
  const { prepBG, rayGenBG, intersectBG, shadeBG, shadowBG, accumBG, wfStepBG } = bindGroups;
  const tileWg = Math.ceil(tileCount / 64);

  const runCompute = (pipe, bg, slot, wgX) => {
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.setBindGroup(1, wfStepBG, [slot * stepAlign]);
    pass.dispatchWorkgroups(wgX, 1, 1);
    pass.end();
  };
  const runIndirect = (pipe, bg, slot, indByteOff) => {
    const pass = enc.beginComputePass();
    pass.setPipeline(pipe);
    pass.setBindGroup(0, bg);
    pass.setBindGroup(1, wfStepBG, [slot * stepAlign]);
    pass.dispatchWorkgroupsIndirect(wfIndirectBuf, indByteOff);
    pass.end();
  };

  for (let si = 0; si < sampleMeta.length; si++) {
    const sm = sampleMeta[si];
    const resetSlot = (isFirstChunk && si === 0 && tileStart === 0) ? 0 : 1;
    runCompute(prepIndirect, prepBG, resetSlot, 1);
    runCompute(rayGen, rayGenBG, sm.rgSlot, tileWg);
    runCompute(prepIndirect, prepBG, 2, 1);

    for (let b = 0; b <= mb; b++) {
      const bSlot = sm.bounceSlots[b];
      runIndirect(intersect, intersectBG, bSlot, 0);
      if (hasSss && b >= 1 && sssWalkPipe) {
        runIndirect(sssWalkPipe, intersectBG, bSlot, 0);
      }
      if (hasVolume && b < mb && volPipe && volBG) {
        runIndirect(volPipe, volBG, bSlot, 0);
      }
      runIndirect(shade, shadeBG, bSlot, 0);
      if (b < mb) {
        if (hasAnalytic || hasEmissive || hasHdri) {
          runCompute(prepIndirect, prepBG, 3, 1);
          if (hasAnalytic) runIndirect(shadow, shadowBG, 5, 12);
          if (hasEmissive) runIndirect(shadow, shadowBG, 6, 24);
          if (hasHdri) runIndirect(shadow, shadowBG, 7, 36);
        }
        runCompute(prepIndirect, prepBG, 4, 1);
      }
    }

    if (giCapturePipe && giCaptureBG) {
      runCompute(giCapturePipe, giCaptureBG, sm.accSlot, tileWg);
    } else {
      runCompute(accum, accumBG, sm.accSlot, tileWg);
    }
  }
}
